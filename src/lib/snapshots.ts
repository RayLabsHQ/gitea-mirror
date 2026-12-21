/**
 * The snapshots force-push protection takes before a sync: listing them and
 * finding one by id (#810). Restoring one is in snapshot-restore.ts.
 *
 * Snapshots are files only, `<root>/<user>/<owner>/<repo>/<time>.bundle`,
 * with an info file beside each one taken since v3.89.0 (SnapshotInfo). Older
 * snapshots have none, so they belong to whatever repository the folder is
 * named after.
 */
import { open, readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import type { Config } from "@/types/config";
import {
  sanitizePathSegment,
  snapshotInfoPath,
  snapshotUserRoot,
  type SnapshotInfo,
  type SnapshotReason,
} from "./repo-backup";

export interface BundleRef {
  oid: string;
  name: string;
}

/** What the list shows for one snapshot. */
export interface SnapshotSummary {
  /** `<owner folder>/<repo folder>/<file>`, unique per account. */
  id: string;
  createdAt: string;
  size: number;
  /** Where the mirror was on the destination when the snapshot was taken. */
  owner: string;
  name: string;
  /** From the info file; null for snapshots taken before it existed. */
  repositoryId: string | null;
  repositoryName: string | null;
  reason: SnapshotReason | null;
  branchCount: number;
  tagCount: number;
  /** The branch a restore makes the default, when the snapshot says. */
  defaultBranch: string | null;
  /** When it doesn't: the branches to pick from. */
  defaultBranchChoices: string[];
  /** False when the file is not a git bundle we can read. */
  readable: boolean;
}

const BUNDLE_SIGNATURES = ["# v2 git bundle", "# v3 git bundle"];
// The header lists every ref. 32 MB is far above any real repository's.
const MAX_HEADER_BYTES = 32 * 1024 * 1024;
const READ_CHUNK = 64 * 1024;
const SEGMENT = /^[A-Za-z0-9._-]+$/;

/**
 * The refs a bundle holds, read from its header: the lines before the first
 * empty one, where the pack starts. Much cheaper than `git bundle
 * list-heads`, which is a process per file.
 */
export async function readBundleRefs(file: string): Promise<BundleRef[]> {
  const handle = await open(file, "r");
  try {
    const chunks: Buffer[] = [];
    let length = 0;
    let end = -1;
    let previousEndedWithNewline = false;
    while (end === -1 && length < MAX_HEADER_BYTES) {
      const chunk = Buffer.alloc(READ_CHUNK);
      const { bytesRead } = await handle.read(chunk, 0, READ_CHUNK, length);
      if (bytesRead === 0) break;
      const read = chunk.subarray(0, bytesRead);
      if (previousEndedWithNewline && read[0] === 0x0a) {
        end = length - 1;
      } else {
        const at = read.indexOf("\n\n");
        if (at !== -1) end = length + at;
      }
      chunks.push(read);
      length += bytesRead;
      previousEndedWithNewline = read[read.length - 1] === 0x0a;
    }
    if (end === -1) throw new Error("no end of the bundle header");
    const lines = Buffer.concat(chunks, length).subarray(0, end).toString("utf8").split("\n");
    if (!BUNDLE_SIGNATURES.includes(lines[0] ?? "")) throw new Error("not a git bundle");

    const refs: BundleRef[] = [];
    for (const line of lines.slice(1)) {
      // "@" lines are v3 capabilities, "-" lines prerequisites.
      if (line.startsWith("@") || line.startsWith("-")) continue;
      const match = /^([0-9a-f]{40}|[0-9a-f]{64}) (.+)$/.exec(line);
      if (match) refs.push({ oid: match[1], name: match[2] });
    }
    return refs;
  } finally {
    await handle.close();
  }
}

/**
 * Branch and tag counts, and which branch a restore should make the default:
 * the one the info file recorded, the only branch, or the only branch at the
 * commit HEAD pointed to. Otherwise the person restoring picks.
 */
export function summarizeRefs(refs: BundleRef[], recordedDefault: string | null) {
  const branches = refs
    .filter((ref) => ref.name.startsWith("refs/heads/"))
    .map((ref) => ({ name: ref.name.slice("refs/heads/".length), oid: ref.oid }));
  const tagCount = refs.filter((ref) => ref.name.startsWith("refs/tags/")).length;

  let defaultBranch: string | null = null;
  let defaultBranchChoices: string[] = [];
  if (recordedDefault && branches.some((branch) => branch.name === recordedDefault)) {
    defaultBranch = recordedDefault;
  } else if (branches.length === 1) {
    defaultBranch = branches[0].name;
  } else if (branches.length > 1) {
    const head = refs.find((ref) => ref.name === "HEAD");
    const atHead = head ? branches.filter((branch) => branch.oid === head.oid) : [];
    if (atHead.length === 1) defaultBranch = atHead[0].name;
    else defaultBranchChoices = (atHead.length > 0 ? atHead : branches).map((branch) => branch.name);
  }
  return { branchCount: branches.length, tagCount, defaultBranch, defaultBranchChoices };
}

/** "2026-02-25T18-34-22-123Z.bundle" back to a date, for snapshots without an info file. */
function timeFromFileName(file: string): Date | null {
  const match = /^(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z\.bundle$/.exec(file);
  if (!match) return null;
  const date = new Date(`${match[1]}T${match[2]}:${match[3]}:${match[4]}.${match[5]}Z`);
  return Number.isNaN(date.getTime()) ? null : date;
}

async function readInfo(bundlePath: string): Promise<Partial<SnapshotInfo> | null> {
  try {
    const parsed = JSON.parse(await readFile(snapshotInfoPath(bundlePath), "utf8"));
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

function text(value: unknown): string | null {
  return typeof value === "string" && value ? value : null;
}

const REASONS: SnapshotReason[] = ["force-push", "before-sync", "approval"];

async function summarize(root: string, id: string): Promise<SnapshotSummary | null> {
  const [ownerDir, repoDir, file] = id.split("/");
  const bundlePath = path.join(root, ownerDir, repoDir, file);
  let size: number;
  let mtime: Date;
  try {
    const info = await stat(bundlePath);
    if (!info.isFile()) return null;
    size = info.size;
    mtime = info.mtime;
  } catch {
    return null;
  }

  const info = await readInfo(bundlePath);
  let refs: BundleRef[] | null = null;
  try {
    refs = await readBundleRefs(bundlePath);
  } catch {
    refs = null;
  }
  const summary = summarizeRefs(refs ?? [], text(info?.defaultBranch));
  const createdAt = text(info?.createdAt) ?? (timeFromFileName(file) ?? mtime).toISOString();
  const reason = REASONS.find((value) => value === info?.reason) ?? null;

  return {
    id,
    createdAt,
    size,
    owner: text(info?.owner) ?? ownerDir,
    name: text(info?.name) ?? repoDir,
    repositoryId: text(info?.repositoryId),
    repositoryName: text(info?.repositoryName),
    reason,
    ...summary,
    readable: refs !== null && summary.branchCount > 0,
  };
}

async function directories(dir: string): Promise<string[]> {
  try {
    const entries = await readdir(dir, { withFileTypes: true });
    return entries.filter((entry) => entry.isDirectory() && SEGMENT.test(entry.name)).map((entry) => entry.name);
  } catch {
    return [];
  }
}

/** Every snapshot of one account, newest first. */
export async function listSnapshots(config: Partial<Config>): Promise<SnapshotSummary[]> {
  const root = snapshotUserRoot(config);
  const ids: string[] = [];
  for (const ownerDir of await directories(root)) {
    for (const repoDir of await directories(path.join(root, ownerDir))) {
      let files: string[] = [];
      try {
        files = await readdir(path.join(root, ownerDir, repoDir));
      } catch {
        continue;
      }
      for (const file of files) {
        if (file.endsWith(".bundle") && SEGMENT.test(file)) ids.push(`${ownerDir}/${repoDir}/${file}`);
      }
    }
  }
  const summaries = await Promise.all(ids.map((id) => summarize(root, id)));
  return summaries
    .filter((summary): summary is SnapshotSummary => summary !== null)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

/**
 * One snapshot by id, with its path. The id never becomes a path unless each
 * of its three parts is a plain file or folder name, so it cannot point
 * outside the account's folder.
 */
export async function findSnapshot(
  config: Partial<Config>,
  id: string
): Promise<(SnapshotSummary & { path: string }) | null> {
  const parts = id.split("/");
  if (
    parts.length !== 3 ||
    parts.some((part) => !SEGMENT.test(part) || part === "." || part === "..") ||
    !parts[2].endsWith(".bundle")
  ) {
    return null;
  }
  const root = snapshotUserRoot(config);
  const summary = await summarize(root, id);
  return summary ? { ...summary, path: path.join(root, ...parts) } : null;
}

/** The folder name a location's snapshots go in, as repo-backup writes it. */
export function snapshotFolder(owner: string, name: string): string {
  return `${sanitizePathSegment(owner)}/${sanitizePathSegment(name)}`;
}

/**
 * Whether a snapshot belongs to a repository: by the id its info file
 * recorded, or for an older snapshot without one, by the folder of the
 * mirror's current location.
 */
export function snapshotBelongsTo(
  snapshot: Pick<SnapshotSummary, "id" | "repositoryId">,
  repository: { id: string; location: { owner: string; name: string } | null }
): boolean {
  if (snapshot.repositoryId) return snapshot.repositoryId === repository.id;
  if (!repository.location) return false;
  const folder = snapshot.id.split("/").slice(0, 2).join("/");
  return folder === snapshotFolder(repository.location.owner, repository.location.name);
}

/**
 * The snapshots force-push protection takes before a sync: listing them and
 * finding one by id (#810). Restoring one is in snapshot-restore.ts.
 *
 * Snapshots are files only, `<root>/<user>/<owner>/<repo>/<time>.bundle`,
 * with an info file beside each one taken since v3.89.0 (SnapshotInfo). Older
 * snapshots have none, so they belong to whatever repository the folder is
 * named after.
 */
import { open, readdir, readFile, rm, stat } from "node:fs/promises";
import path from "node:path";
import type { Config } from "@/types/config";
import {
  sanitizePathSegment,
  snapshotInfoPath,
  snapshotUserRoot,
  type SnapshotInfo,
  type SnapshotReason,
} from "./repo-backup";
import { processInParallel } from "./utils/concurrency";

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

/** One entry of GET /api/snapshots. */
export interface SnapshotListItem extends SnapshotSummary {
  /** The repository it belongs to, when that is still in gitea-mirror. */
  repository: { id: string; fullName: string; location: string | null } | null;
  /** The snapshot names a repository that is no longer in gitea-mirror. */
  removed: boolean;
}

/** A snapshot looked up by id: its file, and the branches in it. */
export interface FoundSnapshot extends SnapshotSummary {
  path: string;
  branches: string[];
}

/** The snapshot folder exists but could not be read. */
export class SnapshotFolderError extends Error {}

const BUNDLE_SIGNATURES = ["# v2 git bundle", "# v3 git bundle"];
// The header lists every ref. 32 MB is far above any real repository's.
const MAX_HEADER_BYTES = 32 * 1024 * 1024;
const READ_CHUNK = 64 * 1024;
const SEGMENT = /^[A-Za-z0-9._-]+$/;
// An account can have thousands of snapshots, each up to a header in memory.
const READ_AT_ONCE = 32;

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
  return {
    branches: branches.map((branch) => branch.name),
    tagCount,
    defaultBranch,
    defaultBranchChoices,
  };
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

/** A recorded time as an ISO date, or null when it is not one. */
function recordedTime(value: unknown): string | null {
  const date = new Date(text(value) ?? Number.NaN);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

const REASONS: SnapshotReason[] = ["force-push", "before-sync", "approval"];

/** `keep` sees the info file first, so a snapshot nobody asked for is never opened. */
async function inspect(
  root: string,
  id: string,
  keep: (snapshot: Pick<SnapshotSummary, "id" | "repositoryId">) => boolean = () => true
): Promise<FoundSnapshot | null> {
  const [ownerDir, repoDir, file] = id.split("/");
  const bundlePath = path.join(root, ownerDir, repoDir, file);
  const info = await readInfo(bundlePath);
  const repositoryId = text(info?.repositoryId);
  if (!keep({ id, repositoryId })) return null;

  let size: number;
  let mtime: Date;
  try {
    const stats = await stat(bundlePath);
    if (!stats.isFile()) return null;
    size = stats.size;
    mtime = stats.mtime;
  } catch {
    return null;
  }

  let refs: BundleRef[] | null = null;
  try {
    refs = await readBundleRefs(bundlePath);
  } catch {
    refs = null;
  }
  const summary = summarizeRefs(refs ?? [], text(info?.defaultBranch));
  const createdAt = recordedTime(info?.createdAt) ?? (timeFromFileName(file) ?? mtime).toISOString();
  const reason = REASONS.find((value) => value === info?.reason) ?? null;

  return {
    id,
    createdAt,
    size,
    owner: text(info?.owner) ?? ownerDir,
    name: text(info?.name) ?? repoDir,
    repositoryId,
    repositoryName: text(info?.repositoryName),
    reason,
    ...summary,
    branchCount: summary.branches.length,
    readable: refs !== null,
    path: bundlePath,
  };
}

/** The names in a folder, none when it does not exist. */
async function namesIn(dir: string, kind: "folders" | "files"): Promise<string[]> {
  try {
    const entries = await readdir(dir, { withFileTypes: true });
    return entries
      .filter((entry) => SEGMENT.test(entry.name) && (kind === "files" || entry.isDirectory()))
      .map((entry) => entry.name);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

/**
 * The ids of an account's snapshots. Throws SnapshotFolderError when the
 * account's folder cannot be read, which must not look like having none.
 */
async function snapshotIds(root: string): Promise<string[]> {
  let ownerDirs: string[];
  try {
    ownerDirs = await namesIn(root, "folders");
  } catch (error) {
    console.error(`Could not read the snapshot folder ${root}:`, error);
    throw new SnapshotFolderError(
      `The snapshot folder could not be read (${(error as NodeJS.ErrnoException).code ?? "unknown error"}). Check that the app has access to its backup directory.`
    );
  }

  const ids: string[] = [];
  const skipped: string[] = [];
  const inside = (dir: string, kind: "folders" | "files") =>
    namesIn(path.join(root, dir), kind).catch(() => {
      skipped.push(dir);
      return [];
    });
  for (const ownerDir of ownerDirs) {
    for (const repoDir of await inside(ownerDir, "folders")) {
      for (const file of await inside(`${ownerDir}/${repoDir}`, "files")) {
        if (file.endsWith(".bundle")) ids.push(`${ownerDir}/${repoDir}/${file}`);
      }
    }
  }
  if (skipped.length > 0) {
    console.warn(`Could not read ${skipped.length} snapshot folder(s) under ${root}, first ${skipped[0]}: their snapshots are not listed`);
  }
  return ids;
}

/**
 * The snapshots of one account, newest first; `keep` narrows them down by id
 * and recorded repository. Throws SnapshotFolderError like snapshotIds.
 */
export async function listSnapshots(
  config: Partial<Config>,
  keep?: (snapshot: Pick<SnapshotSummary, "id" | "repositoryId">) => boolean
): Promise<SnapshotSummary[]> {
  const root = snapshotUserRoot(config);
  const ids = await snapshotIds(root);
  const found = await processInParallel(ids, (id) => inspect(root, id, keep), READ_AT_ONCE);
  return found
    .filter((snapshot) => snapshot !== null)
    .map(({ path: _path, branches: _branches, ...summary }) => summary)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

/**
 * An id never becomes a path unless each of its three parts is a plain file
 * or folder name, so it cannot point outside the account's folder.
 */
function isSnapshotId(id: string): boolean {
  const parts = id.split("/");
  return (
    parts.length === 3 &&
    parts.every((part) => SEGMENT.test(part) && part !== "." && part !== "..") &&
    parts[2].endsWith(".bundle")
  );
}

/** One snapshot by id, with its path. */
export async function findSnapshot(config: Partial<Config>, id: string): Promise<FoundSnapshot | null> {
  return isSnapshotId(id) ? inspect(snapshotUserRoot(config), id) : null;
}

export interface SnapshotTotals {
  count: number;
  size: number;
}

/** A snapshot's size and age without opening it; null when it is gone. */
async function fileOf(root: string, id: string): Promise<{ id: string; size: number; mtimeMs: number } | null> {
  try {
    const stats = await stat(path.join(root, id));
    return stats.isFile() ? { id, size: stats.size, mtimeMs: stats.mtimeMs } : null;
  } catch {
    return null;
  }
}

/** How many snapshots an account has and what they take on disk (#880). */
export async function measureSnapshots(config: Partial<Config>): Promise<SnapshotTotals> {
  const root = snapshotUserRoot(config);
  const files = await processInParallel(await snapshotIds(root), (id) => fileOf(root, id), READ_AT_ONCE);
  const found = files.filter((file) => file !== null);
  return { count: found.length, size: found.reduce((sum, file) => sum + file.size, 0) };
}

export interface SnapshotDeletion {
  /** The snapshots that are gone now, those already gone before included. */
  deletedIds: string[];
  freed: number;
  /** How many are still there because the file could not be removed. */
  failed: number;
}

/** Delete snapshots with their info files. Ids that are not one are ignored. */
export async function deleteSnapshots(config: Partial<Config>, ids: string[]): Promise<SnapshotDeletion> {
  const root = snapshotUserRoot(config);
  const result: SnapshotDeletion = { deletedIds: [], freed: 0, failed: 0 };
  for (const id of new Set(ids.filter(isSnapshotId))) {
    const file = await fileOf(root, id);
    const bundlePath = path.join(root, id);
    try {
      await rm(bundlePath, { force: true });
      await rm(snapshotInfoPath(bundlePath), { force: true });
      result.deletedIds.push(id);
      result.freed += file?.size ?? 0;
    } catch (error) {
      result.failed++;
      console.warn(`Could not delete the snapshot ${bundlePath}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return result;
}

/**
 * Apply the retention settings to every repository (#880): keep its newest
 * `count`, and of those only the ones younger than `days` (0 for any age), but
 * always the newest. Taking a snapshot prunes only the folder it goes in, so
 * without this a repository that never needs another one keeps its old ones
 * for good, whatever the settings say now.
 * Snapshots `ownerOf` finds no repository for stay: they can be the only copy
 * left of a repository that was removed.
 */
export async function pruneSnapshots(
  config: Partial<Config>,
  ownerOf: (snapshot: Pick<SnapshotSummary, "id" | "repositoryId">) => { id: string } | undefined,
  { count, days }: { count: number; days: number }
): Promise<SnapshotDeletion> {
  const root = snapshotUserRoot(config);
  const files = await processInParallel(
    await snapshotIds(root),
    async (id) => {
      const file = await fileOf(root, id);
      if (!file) return null;
      const info = await readInfo(path.join(root, id));
      return { ...file, owner: ownerOf({ id, repositoryId: text(info?.repositoryId) })?.id };
    },
    READ_AT_ONCE
  );

  const cutoff = days > 0 ? Date.now() - days * 86_400_000 : 0;
  const newer = new Map<string, number>();
  const extra: string[] = [];
  for (const file of files.filter((entry) => entry !== null).sort((a, b) => b.mtimeMs - a.mtimeMs)) {
    if (!file.owner) continue;
    const position = newer.get(file.owner) ?? 0;
    if (position > 0 && (position >= count || file.mtimeMs < cutoff)) extra.push(file.id);
    newer.set(file.owner, position + 1);
  }
  return deleteSnapshots(config, extra);
}

/** The folder name a location's snapshots go in, as repo-backup writes it. */
function snapshotFolder(owner: string, name: string): string {
  return `${sanitizePathSegment(owner)}/${sanitizePathSegment(name)}`;
}

/**
 * Finds the repository a snapshot belongs to: by the id its info file
 * recorded, or for an older snapshot without one, by the folder of the
 * mirror's current location.
 */
export function snapshotOwnerLookup<T extends { id: string; location: { owner: string; name: string } | null }>(
  repositories: T[]
): (snapshot: Pick<SnapshotSummary, "id" | "repositoryId">) => T | undefined {
  const byId = new Map(repositories.map((repository) => [repository.id, repository]));
  const byFolder = new Map<string, T>();
  for (const repository of repositories) {
    if (!repository.location) continue;
    const folder = snapshotFolder(repository.location.owner, repository.location.name);
    if (!byFolder.has(folder)) byFolder.set(folder, repository);
  }
  return ({ id, repositoryId }) =>
    repositoryId ? byId.get(repositoryId) : byFolder.get(id.slice(0, id.lastIndexOf("/")));
}

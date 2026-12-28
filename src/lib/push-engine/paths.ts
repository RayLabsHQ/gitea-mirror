/**
 * Where the push engine keeps its bare clones.
 *
 * One clone per repository and account under
 * `<data dir>/mirrors/<user id>/<source host>/<owner>/<name>.git`, next to the
 * SQLite file so a backup of the data directory carries the clones too.
 * `MIRROR_CLONE_DIR` moves the whole tree elsewhere. Two accounts never share
 * a clone, or its lock: what one fetched is not for the other to push.
 */
import path from "node:path";
import { getRepositorySource, type RepositorySourceFields } from "@/lib/source-providers/kinds";
import { resolveDbPath } from "@/lib/db/path";

/** The directory the SQLite database lives in. */
export function resolveDataDir(): string {
  return path.dirname(resolveDbPath());
}

export function resolveMirrorCloneRoot(): string {
  const configured = process.env.MIRROR_CLONE_DIR?.trim();
  return path.resolve(configured || path.join(resolveDataDir(), "mirrors"));
}

/** Keep directory names to a safe character set; anything else becomes "_". */
export function sanitizePathSegment(input: string): string {
  const cleaned = input.replace(/[^a-zA-Z0-9._-]/g, "_").replace(/^\.+/, "_");
  return cleaned || "_";
}

function hostOf(url: string): string {
  try {
    return new URL(url).host.toLowerCase();
  } catch {
    return "unknown-host";
  }
}

export interface ClonePathInput {
  /** The account the repository belongs to. */
  userId: string;
  /** Base URL of the source host, e.g. https://github.com. */
  sourceUrl: string;
  owner: string;
  name: string;
}

export type CloneRepositoryFields = RepositorySourceFields & { userId: string; owner: string; name: string };

/** The clone path for a stored repository row: its account, source host, owner and name. */
export function clonePathForRepository(repo: CloneRepositoryFields, root?: string): string {
  return clonePathFor(
    { userId: repo.userId, sourceUrl: getRepositorySource(repo).url, owner: repo.owner, name: repo.name },
    root
  );
}

/** Absolute path of the bare clone for a repository. */
export function clonePathFor(input: ClonePathInput, root: string = resolveMirrorCloneRoot()): string {
  if (!input.userId) throw new Error("A clone path needs the account the repository belongs to");
  return path.join(root, sanitizePathSegment(input.userId), sharedPath(input));
}

/** Where versions up to 3.99.4 kept the clone, one for all accounts. */
export function sharedClonePathForRepository(repo: CloneRepositoryFields, root: string = resolveMirrorCloneRoot()): string {
  return path.join(root, sharedPath({ sourceUrl: getRepositorySource(repo).url, owner: repo.owner, name: repo.name }));
}

function sharedPath(input: Omit<ClonePathInput, "userId">): string {
  return path.join(
    sanitizePathSegment(hostOf(input.sourceUrl)),
    sanitizePathSegment(input.owner),
    `${sanitizePathSegment(input.name.replace(/\.git$/i, ""))}.git`
  );
}

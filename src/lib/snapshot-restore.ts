/**
 * Restoring a snapshot into a new repository on the destination (#810).
 *
 * A pull mirror is read-only, so a snapshot never goes back into it: the
 * restore creates a new private repository and pushes the snapshot's
 * branches and tags there. Measured on Gitea 1.27 and Forgejo 17:
 *   - a push into a new repository runs the workflows in it on the
 *     destination's runners, so Actions is turned off, and read back,
 *     before anything is pushed;
 *   - pushing every branch at once makes the first by name the default, so
 *     the default branch goes first, on its own;
 *   - nothing is ever pushed into a repository that already existed, and
 *     nothing is forced.
 */
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { Config } from "@/types/config";
import { getDecryptedGiteaToken } from "./utils/config-encryption";
import { HttpError, httpGet, httpPatch, httpPost } from "./http-client";
import { GitCommandError, runGit } from "./push-engine/git";
import { OWNER_NAME_PATTERN } from "./destination-owner-name";
import {
  DESTINATION_PROVIDER_LABELS,
  isPushDestinationKind,
  normalizeDestinationProviderKind,
} from "./destination-kinds";
import { createMirrorJob, touchMirrorJobCheckpoint, updateMirrorJobProgress } from "./helpers";
import { triggerJobNotification } from "./notification-service";
import { runInBackground } from "./utils/background-task";
import { JOB_HEARTBEAT_INTERVAL_MS } from "./interrupted-job-detection";
import { findSnapshot, readBundleRefs, type SnapshotSummary } from "./snapshots";

export class SnapshotRestoreError extends Error {
  constructor(
    message: string,
    public readonly status: number,
    public readonly code: string,
    public readonly extra: Record<string, unknown> = {}
  ) {
    super(message);
    this.name = "SnapshotRestoreError";
  }
}

/** A step that failed, with the message the activity entry shows. */
class RestoreStepError extends Error {}

const REPOSITORY_NAME_PATTERN = /^[A-Za-z0-9._-]{1,100}$/;
const RESERVED_SUFFIXES = [".git", ".wiki", ".rss", ".atom"];

/** Why Gitea or Forgejo would refuse a repository name, or null. */
export function repositoryNameProblem(name: string): string | null {
  if (!REPOSITORY_NAME_PATTERN.test(name) || name === "." || name === "..") {
    return "Repository names use only letters, digits, dots, dashes and underscores, and are at most 100 characters long";
  }
  const suffix = RESERVED_SUFFIXES.find((value) => name.toLowerCase().endsWith(value));
  if (suffix) return `Repository names cannot end in ${suffix}`;
  return null;
}

/** The message a Gitea or Forgejo error carries, else the status. */
function destinationMessage(error: unknown): string {
  if (error instanceof HttpError) {
    try {
      const body = JSON.parse(error.response ?? "");
      if (body && typeof body.message === "string" && body.message) return body.message;
    } catch {
      // Not JSON: the status says enough.
    }
    return error.status ? `HTTP ${error.status}` : error.message;
  }
  return error instanceof Error ? error.message : String(error);
}

function isNotFound(error: unknown): boolean {
  return error instanceof HttpError && error.status === 404;
}

export interface RestoreRequest {
  userId: string;
  config: Partial<Config>;
  snapshotId: string;
  owner: string;
  name: string;
  /** Needed only when the snapshot does not say which branch was the default. */
  defaultBranch?: string | null;
  /** The repository row the activity entry belongs to, when it still exists. */
  repositoryId?: string | null;
  /** That row's name, which activity entries go by. */
  repositoryName?: string | null;
}

export interface RestoreStarted {
  jobId: string;
  owner: string;
  name: string;
  url: string;
  defaultBranch: string;
}

/**
 * Checks what can be checked at once (the names, the snapshot, the owner
 * exists, the name is free), records the restore in the activity log, and
 * runs it in the background. Throws SnapshotRestoreError for anything the
 * person restoring has to change.
 */
export async function startSnapshotRestore(request: RestoreRequest): Promise<RestoreStarted> {
  const { config, owner, name } = request;
  const provider = normalizeDestinationProviderKind(config.giteaConfig?.provider);
  if (isPushDestinationKind(provider)) {
    throw new SnapshotRestoreError("Snapshots exist only for Gitea and Forgejo destinations", 400, "unsupported");
  }
  const label = DESTINATION_PROVIDER_LABELS[provider];
  const baseUrl = config.giteaConfig?.url?.trim().replace(/\/+$/, "");
  const token = config.giteaConfig?.token ? getDecryptedGiteaToken(config as Config) : "";
  if (!baseUrl || !token) {
    throw new SnapshotRestoreError(`Set the ${label} URL and token before restoring`, 400, "not-configured");
  }
  if (!OWNER_NAME_PATTERN.test(owner)) {
    throw new SnapshotRestoreError(`${owner || "An empty name"} is not a valid owner on ${label}`, 400, "invalid-owner");
  }
  const nameProblem = repositoryNameProblem(name);
  if (nameProblem) throw new SnapshotRestoreError(nameProblem, 400, "invalid-name");

  const snapshot = await findSnapshot(config, request.snapshotId);
  if (!snapshot) throw new SnapshotRestoreError("Snapshot not found", 404, "not-found");
  if (!snapshot.readable) {
    throw new SnapshotRestoreError(
      "This snapshot cannot be read as a git bundle, so it cannot be restored",
      422,
      "unreadable"
    );
  }

  const branches = (await readBundleRefs(snapshot.path))
    .filter((ref) => ref.name.startsWith("refs/heads/"))
    .map((ref) => ref.name.slice("refs/heads/".length));
  const chosen = request.defaultBranch?.trim() || null;
  if (chosen && !branches.includes(chosen)) {
    throw new SnapshotRestoreError(`The snapshot has no branch named ${chosen}`, 400, "unknown-branch");
  }
  const defaultBranch = chosen ?? snapshot.defaultBranch;
  if (!defaultBranch) {
    throw new SnapshotRestoreError(
      "The snapshot does not say which branch was the default. Pick one.",
      400,
      "default-branch-needed",
      { choices: snapshot.defaultBranchChoices }
    );
  }

  const auth = { Authorization: `token ${token}` };
  let login: string;
  try {
    login = (await httpGet<{ login?: string }>(`${baseUrl}/api/v1/user`, auth)).data.login ?? "";
  } catch (error) {
    throw new SnapshotRestoreError(`${label} did not accept the token: ${destinationMessage(error)}`, 502, "destination");
  }
  const forAccount = owner.toLowerCase() === login.toLowerCase();
  if (!forAccount) {
    try {
      await httpGet(`${baseUrl}/api/v1/orgs/${owner}`, auth);
    } catch (error) {
      if (isNotFound(error)) {
        throw new SnapshotRestoreError(
          `${owner} is not an organization on ${label}, and not your account (${login})`,
          400,
          "owner-not-found"
        );
      }
      throw new SnapshotRestoreError(`Could not look up ${owner} on ${label}: ${destinationMessage(error)}`, 502, "destination");
    }
  }
  try {
    await httpGet(`${baseUrl}/api/v1/repos/${owner}/${name}`, auth);
    throw new SnapshotRestoreError(`${owner}/${name} already exists on ${label}. Pick another name.`, 409, "name-taken");
  } catch (error) {
    if (error instanceof SnapshotRestoreError) throw error;
    if (!isNotFound(error)) {
      throw new SnapshotRestoreError(`Could not check ${owner}/${name} on ${label}: ${destinationMessage(error)}`, 502, "destination");
    }
  }

  const location = `${owner}/${name}`;
  const from = `${snapshot.owner}/${snapshot.name}`;
  // Activity entries go by the repository's own name, like a sync's.
  const repositoryName =
    request.repositoryName ?? snapshot.repositoryName?.split("/").pop() ?? snapshot.name;
  const jobId = await createMirrorJob({
    userId: request.userId,
    repositoryId: request.repositoryId ?? undefined,
    repositoryName,
    message: `Restoring a snapshot of ${from} into ${location}`,
    details: `From the snapshot taken ${snapshot.createdAt}.`,
    status: "syncing",
    jobType: "restore",
    inProgress: true,
    skipNotification: true,
  });

  const url = `${baseUrl}/${location}`;
  runInBackground("Snapshot restore", () =>
    runRestore({
      userId: request.userId,
      jobId,
      snapshot,
      owner,
      name,
      defaultBranch,
      forAccount,
      baseUrl,
      token,
      label,
      repositoryName,
    })
  );
  return { jobId, owner, name, url, defaultBranch };
}

async function runRestore({
  userId,
  jobId,
  snapshot,
  owner,
  name,
  defaultBranch,
  forAccount,
  baseUrl,
  token,
  label,
  repositoryName,
}: {
  userId: string;
  jobId: string;
  snapshot: SnapshotSummary & { path: string };
  owner: string;
  name: string;
  defaultBranch: string;
  forAccount: boolean;
  baseUrl: string;
  token: string;
  label: string;
  repositoryName: string;
}): Promise<void> {
  const location = `${owner}/${name}`;
  const from = `${snapshot.owner}/${snapshot.name}`;
  const auth = { Authorization: `token ${token}` };
  const repoApi = `${baseUrl}/api/v1/repos/${owner}/${name}`;
  // A restore writes no checkpoints of its own, and a big one can outlast
  // the window after which a job without one counts as interrupted.
  const heartbeat = setInterval(() => {
    touchMirrorJobCheckpoint(jobId).catch(() => {});
  }, JOB_HEARTBEAT_INTERVAL_MS);
  heartbeat.unref?.();
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "gitea-mirror-restore-"));
  let created = false;

  try {
    // Unpack first: a damaged snapshot stops here, before anything exists
    // on the destination.
    const clonePath = path.join(tmpDir, "repo.git");
    try {
      await runGit(["clone", "--mirror", "--no-hardlinks", snapshot.path, clonePath]);
    } catch (error) {
      throw new RestoreStepError(
        `The snapshot could not be unpacked, so nothing was created: ${error instanceof Error ? error.message : String(error)}`
      );
    }

    try {
      await httpPost(
        `${baseUrl}/api/v1/${forAccount ? "user/repos" : `orgs/${owner}/repos`}`,
        {
          name,
          private: true,
          auto_init: false,
          description: `Restored by gitea-mirror from a snapshot of ${from} taken ${snapshot.createdAt}`,
        },
        auth
      );
    } catch (error) {
      if (error instanceof HttpError && error.status === 409) {
        throw new RestoreStepError(`${location} was created on ${label} in the meantime. Nothing was pushed into it.`);
      }
      throw new RestoreStepError(`${label} did not create ${location}: ${destinationMessage(error)}`);
    }
    created = true;

    try {
      await httpPatch(repoApi, { has_actions: false }, auth);
    } catch (error) {
      throw new RestoreStepError(
        `Could not turn off Actions for ${location}, so nothing was pushed (its workflows would run): ${destinationMessage(error)}`
      );
    }
    const settings = await httpGet<{ has_actions?: boolean }>(repoApi, auth);
    if (settings.data.has_actions === true) {
      throw new RestoreStepError(
        `${label} kept Actions on for ${location}, so nothing was pushed: the snapshot's workflows would run on your runners.`
      );
    }

    const credentials = { username: process.env.PRE_SYNC_BACKUP_GIT_USERNAME || "oauth2", token };
    const pushUrl = `${baseUrl}/${location}.git`;
    try {
      // The default branch on its own first: the first branch pushed into an
      // empty repository becomes its default.
      await runGit(
        ["-C", clonePath, "push", "--no-progress", pushUrl, `refs/heads/${defaultBranch}:refs/heads/${defaultBranch}`],
        { credentials }
      );
      // Branches and tags only, not forced: the snapshot also holds Gitea's
      // own refs, like refs/pull/*, which a push cannot write.
      await runGit(
        ["-C", clonePath, "push", "--no-progress", pushUrl, "refs/heads/*:refs/heads/*", "refs/tags/*:refs/tags/*"],
        { credentials }
      );
    } catch (error) {
      const stderr = error instanceof GitCommandError ? error.stderr : "";
      const hint = /\b413\b/.test(stderr)
        ? " The server or a proxy in front of it refused the size of the push (HTTP 413): raise its request body limit, for example client_max_body_size in nginx."
        : "";
      throw new RestoreStepError(`Pushing the snapshot failed: ${error instanceof Error ? error.message : String(error)}${hint}`);
    }

    // Belt and braces: the order above sets it, but say so if it did not.
    try {
      const repo = await httpGet<{ default_branch?: string }>(repoApi, auth);
      if (repo.data.default_branch !== defaultBranch) {
        await httpPatch(repoApi, { default_branch: defaultBranch }, auth);
      }
    } catch (error) {
      console.warn(`Restored ${location}, but could not check its default branch: ${destinationMessage(error)}`);
    }

    const message = `Restored ${location} from a snapshot of ${from}`;
    const details =
      `${baseUrl}/${location}\n` +
      `${snapshot.branchCount} ${snapshot.branchCount === 1 ? "branch" : "branches"} and ${snapshot.tagCount} ${snapshot.tagCount === 1 ? "tag" : "tags"} from the snapshot taken ${snapshot.createdAt}, with ${defaultBranch} as the default branch. ` +
      "The repository is private, its Actions are off, and it does not sync. LFS files are not in snapshots.";
    await updateMirrorJobProgress({ jobId, status: "synced", message, details, isCompleted: true });
    console.log(`Restored a snapshot of ${from} into ${location}`);
    triggerJobNotification({ userId, status: "synced", repositoryName, message, details }).catch(() => {});
  } catch (error) {
    const reason = error instanceof RestoreStepError ? error.message : error instanceof Error ? error.message : String(error);
    const leftover = created
      ? ` ${location} was created on ${label} and may be incomplete: delete it there before restoring into the same name again.`
      : "";
    const message = `Restoring ${location} failed`;
    const details = `${reason}${leftover}`;
    console.warn(`${message}: ${details}`);
    await updateMirrorJobProgress({ jobId, status: "failed", message, details, isCompleted: true }).catch((updateError) => {
      console.error(`Could not record the failed restore of ${location}:`, updateError);
    });
    triggerJobNotification({ userId, status: "failed", repositoryName, message, details }).catch(() => {});
  } finally {
    clearInterval(heartbeat);
    await rm(tmpDir, { recursive: true, force: true });
  }
}

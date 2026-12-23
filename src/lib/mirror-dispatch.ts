/**
 * One entry point per operation, whatever the destination.
 *
 * Gitea and Forgejo are pull mirrors: the existing functions in gitea.ts
 * ask the destination to fetch. GitHub and GitLab are push targets served
 * by the push engine. Every route, the scheduler and recovery go through
 * here so the choice is made in one place, and tests can inject the
 * implementations to assert which path a destination takes.
 */
import type { Octokit } from "@octokit/rest";
import type { Config, Repository } from "@/lib/db/schema";
import type { SyncPlan } from "@/lib/change-detection";
import { usesPushEngine } from "@/lib/destination-connection";
import { isRepositoryFailureRecorded, withRepositoryLog } from "@/lib/log-context";
import { isRateLimitError } from "@/lib/rate-limit-gate";
import { currentBatchQueuedAt, leaveRepositoryQueue } from "@/lib/repository-queue";
import { ALREADY_DONE_SKIP } from "@/lib/utils/in-flight-skip";
import type { ActivityStatus } from "@/types/Repository";

export interface MirrorRepositoryArgs {
  config: Partial<Config>;
  octokit: Octokit | null;
  repository: Repository;
  /** Set when the caller already resolved the destination organization. */
  orgName?: string;
  /** Set when the caller already created the Gitea organization. */
  giteaOrgId?: number;
}

export interface SyncRepositoryArgs {
  config: Partial<Config>;
  repository: Repository;
  /** The steps a scheduled sync runs (#740). Push targets only have the code. */
  plan?: SyncPlan;
}

export interface MirrorDispatchDeps {
  push: (args: { config: Partial<Config>; repository: Repository; mode: "mirror" | "sync" }) => Promise<unknown>;
  giteaMirror: (args: { config: Partial<Config>; octokit: Octokit | null; repository: Repository }) => Promise<unknown>;
  giteaOrgMirror: (args: {
    config: Partial<Config>;
    octokit: Octokit | null;
    repository: Repository;
    orgName: string;
    giteaOrgId?: number;
  }) => Promise<unknown>;
  giteaSync: (args: SyncRepositoryArgs) => Promise<unknown>;
  /** When the repository last finished a mirror or sync, in ms. Without it nothing is skipped. */
  lastMirroredAt?: (repositoryId: string) => Promise<number | null>;
  /** What the repository shows before the work, for the Activity Log (#835). Never throws. */
  settledStatus?: (repositoryId: string | undefined) => Promise<ActivityStatus | undefined>;
  /** Write that it failed to the Activity Log. */
  recordFailure?: (args: { config: Partial<Config>; repository: Repository; mode: "mirror" | "sync"; error: unknown }) => Promise<void>;
}

export type MirrorTransport = "pull" | "push";

/** Which transport a config's destination uses. */
export function resolveMirrorTransport(config: Partial<Config> | null | undefined): MirrorTransport {
  return usesPushEngine(config) ? "push" : "pull";
}

// Every line written while one repository is mirrored or synced names it (#652).
export function createMirrorDispatcher(deps: MirrorDispatchDeps) {
  /**
   * Whether another run finished this repository after the batch running it
   * queued it (#781): a Sync on a repository already waiting in a bigger
   * run, or the same repository in several jobs a restart resumes. Work
   * outside a batch always runs.
   */
  async function doneSinceQueued(repository: Repository): Promise<boolean> {
    const queuedAt = currentBatchQueuedAt();
    if (queuedAt === undefined || !repository.id || !deps.lastMirroredAt) return false;
    let at: number | null;
    try {
      at = await deps.lastMirroredAt(repository.id);
    } catch (error) {
      console.debug(
        `Could not read when ${repository.fullName} last synced, so it syncs again: ${
          error instanceof Error ? error.message : String(error)
        }`
      );
      return false;
    }
    // Stored in whole seconds: only a later second counts, so a run that
    // finished in the second the batch was queued does not stand in for it.
    if (at === null || Math.floor(at / 1000) <= Math.floor(queuedAt / 1000)) return false;
    console.log(`Skipping ${repository.fullName}: another run synced it after this one queued it`);
    return true;
  }

  /**
   * The work writes its own failures to the Activity Log, except those from
   * before it got going, like a repository whose source was removed. Without
   * an entry, the run it is in would end well.
   */
  async function run(
    { config, repository, mode }: { config: Partial<Config>; repository: Repository; mode: "mirror" | "sync" },
    work: () => Promise<unknown>,
  ): Promise<unknown> {
    const previousStatus = await deps.settledStatus?.(repository.id);
    return withRepositoryLog(repository.fullName, async () => {
      try {
        return await work();
      } catch (error) {
        if (deps.recordFailure && !isRateLimitError(error) && !isRepositoryFailureRecorded()) {
          await deps.recordFailure({ config, repository, mode, error }).catch((recordError: unknown) => {
            console.warn(`Could not add the failure of ${repository.fullName} to the Activity Log:`, recordError);
          });
        }
        throw error;
      }
    }, previousStatus);
  }

  return {
    async mirror({ config, octokit, repository, orgName, giteaOrgId }: MirrorRepositoryArgs): Promise<unknown> {
      // Started, so no longer waiting in a batch (#733).
      leaveRepositoryQueue(config.userId, repository.id);
      if (await doneSinceQueued(repository)) return ALREADY_DONE_SKIP;
      return run({ config, repository, mode: "mirror" }, () => {
        if (resolveMirrorTransport(config) === "push") {
          return deps.push({ config, repository, mode: "mirror" });
        }
        if (orgName) {
          return deps.giteaOrgMirror({ config, octokit, repository, orgName, giteaOrgId });
        }
        return deps.giteaMirror({ config, octokit, repository });
      });
    },
    async sync({ config, repository, plan }: SyncRepositoryArgs): Promise<unknown> {
      leaveRepositoryQueue(config.userId, repository.id);
      if (await doneSinceQueued(repository)) return ALREADY_DONE_SKIP;
      return run({ config, repository, mode: "sync" }, () => {
        if (resolveMirrorTransport(config) === "push") {
          return deps.push({ config, repository, mode: "sync" });
        }
        return deps.giteaSync(plan ? { config, repository, plan } : { config, repository });
      });
    },
  };
}

/** The production dispatcher. Imports are lazy so this module stays cheap to load and cycle free. */
const defaultDispatcher = createMirrorDispatcher({
  push: async (args) => {
    const { pushMirrorRepository } = await import("@/lib/push-engine/mirror");
    return pushMirrorRepository(args);
  },
  giteaMirror: async ({ config, octokit, repository }) => {
    const { mirrorGithubRepoToGitea } = await import("@/lib/gitea");
    return mirrorGithubRepoToGitea({ config, octokit, repository });
  },
  giteaOrgMirror: async ({ config, octokit, repository, orgName, giteaOrgId }) => {
    const gitea = await import("@/lib/gitea");
    if (giteaOrgId !== undefined) {
      return gitea.mirrorGitHubRepoToGiteaOrg({ config, octokit, repository, orgName, giteaOrgId });
    }
    return gitea.mirrorGitHubOrgRepoToGiteaOrg({ config, octokit, repository, orgName });
  },
  giteaSync: async ({ config, repository, plan }) => {
    const { syncGiteaRepo } = await import("@/lib/gitea");
    return syncGiteaRepo({ config, repository, plan });
  },
  lastMirroredAt: async (repositoryId) => {
    const { db, repositories } = await import("@/lib/db");
    const { eq } = await import("drizzle-orm");
    const [row] = await db
      .select({ lastMirrored: repositories.lastMirrored })
      .from(repositories)
      .where(eq(repositories.id, repositoryId))
      .limit(1);
    return row?.lastMirrored ? new Date(row.lastMirrored).getTime() : null;
  },
  settledStatus: async (repositoryId) => {
    const { settledRepositoryStatus } = await import("@/lib/settled-status");
    return settledRepositoryStatus(repositoryId);
  },
  recordFailure: async ({ config, repository, mode, error }) => {
    if (!config.userId) return;
    const { createMirrorJob } = await import("@/lib/helpers");
    await createMirrorJob({
      kind: mode,
      userId: config.userId,
      repositoryId: repository.id,
      repositoryName: repository.name,
      message: `Failed to ${mode} repository: ${repository.name}`,
      details: `Repository ${repository.name} failed to ${mode}. Error: ${error instanceof Error ? error.message : String(error)}`,
      status: "failed",
      jobType: mode,
      // Its run says so in the app; these never sent one.
      skipNotification: true,
    });
  },
});

/** Create or update the mirror of one repository on the configured destination. */
export function mirrorRepositoryToDestination(args: MirrorRepositoryArgs): Promise<unknown> {
  return defaultDispatcher.mirror(args);
}

/** Bring an existing mirror up to date on the configured destination. */
export function syncRepositoryOnDestination(args: SyncRepositoryArgs): Promise<unknown> {
  return defaultDispatcher.sync(args);
}

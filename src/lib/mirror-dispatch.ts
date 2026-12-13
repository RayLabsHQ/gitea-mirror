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
import { withRepositoryLog } from "@/lib/log-context";
import { currentBatchQueuedAt, leaveRepositoryQueue } from "@/lib/repository-queue";
import { ALREADY_DONE_SKIP } from "@/lib/utils/in-flight-skip";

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

  return {
    async mirror({ config, octokit, repository, orgName, giteaOrgId }: MirrorRepositoryArgs): Promise<unknown> {
      // Started, so no longer waiting in a batch (#733).
      leaveRepositoryQueue(config.userId, repository.id);
      if (await doneSinceQueued(repository)) return ALREADY_DONE_SKIP;
      return withRepositoryLog(repository.fullName, () => {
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
      return withRepositoryLog(repository.fullName, () => {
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
});

/** Create or update the mirror of one repository on the configured destination. */
export function mirrorRepositoryToDestination(args: MirrorRepositoryArgs): Promise<unknown> {
  return defaultDispatcher.mirror(args);
}

/** Bring an existing mirror up to date on the configured destination. */
export function syncRepositoryOnDestination(args: SyncRepositoryArgs): Promise<unknown> {
  return defaultDispatcher.sync(args);
}

/**
 * Recovery mechanism for interrupted jobs
 * This module handles detecting and resuming jobs that were interrupted by container restarts
 */

import { completeResumedJob, findInterruptedJobs, resumeInterruptedJob } from './helpers';
import { closeInterruptedRuns, holdWaitingRun } from './activity-run';
import { resetStuckMirrorStatuses } from './stuck-status-recovery';
import { db, repositories, mirrorJobs, configs, organizations } from './db';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { buildAbandonedJobsCondition, MAX_RESUMES_WITHOUT_PROGRESS } from './interrupted-job-detection';
import { runSideBySide } from './side-by-side';
import { mirrorRepositoryToDestination, syncRepositoryOnDestination } from './mirror-dispatch';
import { createGitHubClient, createPublicGitHubClient } from './github';
import { createGitHubAppClient } from './github-app-client';
import { isGitHubAppCredential } from './github-app-credentials';
import type { Octokit } from '@octokit/rest';
import {
  decryptSourceToken,
  findSourceForRepository,
  listSources,
  resolveGitHubApiBaseUrl,
} from './sources';
import { processWithResilience } from './utils/concurrency';
import { queueRepositories } from './repository-queue';
import { isRateLimitError } from './rate-limit-gate';
import { repositoryVisibilityEnum, repoStatusEnum } from '@/types/Repository';
import type { MembershipRole } from '@/types/organizations';
import { isBlockReason } from './organization-block';

/** Each one can hold a large repository's listings in memory, so not more. */
const RESUMED_JOBS_AT_ONCE = 2;

// Recovery state tracking
let recoveryInProgress = false;
let lastRecoveryAttempt: Date | null = null;

/**
 * Validates database connection before attempting recovery
 */
async function validateDatabaseConnection(): Promise<boolean> {
  try {
    // Simple query to test database connectivity
    await db.select().from(mirrorJobs).limit(1);
    return true;
  } catch (error) {
    console.error('Database connection validation failed:', error);
    return false;
  }
}

/**
 * Close jobs a shutdown left unfinished but marked as not running (#610), so
 * the activity log stops showing them as in progress. Runs once per start,
 * from the startup recovery script and the middleware's first request,
 * because recovery itself only runs when there are jobs to resume.
 */
export async function closeAbandonedJobs(): Promise<number> {
  const closed = await db
    .update(mirrorJobs)
    .set({
      status: "failed",
      completedAt: new Date(),
      message: "Interrupted by a restart and never resumed",
      details:
        "A shutdown stopped this job and it was not picked up again. Its repositories sync on their own schedule.",
    })
    .where(buildAbandonedJobsCondition(mirrorJobs))
    .returning({ id: mirrorJobs.id });

  const count = closed.length + (await closeInterruptedRuns());
  if (count > 0) {
    console.log(`Closed ${count} jobs a restart had left unfinished`);
  }
  return count;
}

/**
 * Initialize the recovery system with enhanced error handling and resilience
 * This should be called when the application starts
 */
export async function initializeRecovery(options: {
  maxRetries?: number;
  retryDelay?: number;
  skipIfRecentAttempt?: boolean;
} = {}): Promise<boolean> {
  const { maxRetries = 3, retryDelay = 5000, skipIfRecentAttempt = true } = options;

  // Prevent concurrent recovery attempts
  if (recoveryInProgress) {
    console.debug('Recovery already in progress, skipping...');
    return false;
  }

  // Skip if recent attempt (within last 5 minutes) unless forced
  if (skipIfRecentAttempt && lastRecoveryAttempt) {
    const timeSinceLastAttempt = Date.now() - lastRecoveryAttempt.getTime();
    if (timeSinceLastAttempt < 5 * 60 * 1000) {
      console.debug('Recent recovery attempt detected, skipping...');
      return false;
    }
  }

  recoveryInProgress = true;
  lastRecoveryAttempt = new Date();

  console.debug('Initializing recovery system...');

  let attempt = 0;
  while (attempt < maxRetries) {
    try {
      attempt++;
      console.debug(`Recovery attempt ${attempt}/${maxRetries}`);

      // Validate database connection first
      const dbConnected = await validateDatabaseConnection();
      if (!dbConnected) {
        throw new Error('Database connection validation failed');
      }

      // Reset repositories/organizations stuck in an in-flight status
      // ("mirroring"/"syncing") with no live process behind them (issue
      // #339). Job-level recovery below only reconciles mirrorJobs rows;
      // repository.status is never reconciled by it, so rows orphaned by
      // a crash would otherwise stay "syncing" forever. Never throws.
      await resetStuckMirrorStatuses();

      // Find interrupted jobs (with per-job logging — this is the
      // active recovery path that will immediately try to resume them)
      const interruptedJobs = await findInterruptedJobs({ logFound: true });

      if (interruptedJobs.length === 0) {
        console.debug('No interrupted jobs found.');
        await closeInterruptedRuns();
        recoveryInProgress = false;
        return true;
      }

      console.log(`Found ${interruptedJobs.length} interrupted jobs. Starting recovery...`);

      // Two jobs resume at a time, oldest first. The repositories of all of
      // them show as queued from the start (#781), and a job still waiting
      // says so in the Activity Log.
      const jobs = interruptedJobs.toSorted((a, b) => (jobQueuedAt(a)?.getTime() ?? 0) - (jobQueuedAt(b)?.getTime() ?? 0));
      const waiting = new Map(
        jobs.map((job) => [
          job.id,
          queueRepositories(job.userId, remainingItemIds(job), job.jobType === 'sync' ? 'sync' : 'mirror'),
        ])
      );
      const startsNow = new Map(jobs.map((job) => [job.id, holdWaitingRun(job.batchId ?? job.id)]));

      // Process each interrupted job with individual error handling
      let successCount = 0;
      let failureCount = 0;
      let pausedCount = 0;

      const resumeJob = async (job: (typeof jobs)[number]) => {
        try {
          startsNow.get(job.id)?.();
          const resumeData = await resumeInterruptedJob(job);

          if (!resumeData) {
            // Restores are never resumed; resumeInterruptedJob marked it failed.
            if (job.jobType !== 'restore') {
              console.warn(`Job ${job.id} could not be resumed.`);
              failureCount++;
            }
            return;
          }

          const { job: updatedJob, remainingItemIds } = resumeData;

          // Handle different job types
          switch (updatedJob.jobType) {
            case 'mirror':
              await recoverMirrorJob(updatedJob, remainingItemIds);
              break;
            case 'sync':
              await recoverSyncJob(updatedJob, remainingItemIds);
              break;
            case 'retry':
              await recoverRetryJob(updatedJob, remainingItemIds);
              break;
            default:
              console.warn(`Unknown job type: ${updatedJob.jobType}`);
              failureCount++;
              return;
          }

          successCount++;
        } catch (jobError) {
          if (isRateLimitError(jobError)) {
            // A pause, not a failure (#660): processWithResilience closed the
            // job as a warning and the repositories went back where they were.
            pausedCount++;
            console.warn(
              `Resuming job ${job.id} stopped at the source rate limit; the rest waits for the next run: ${
                jobError instanceof Error ? jobError.message : String(jobError)
              }`
            );
            return;
          }

          console.error(`Error recovering individual job ${job.id}:`, jobError);
          failureCount++;

          // Mark the job as failed if recovery fails
          try {
            await db
              .update(mirrorJobs)
              .set({
                inProgress: false,
                completedAt: new Date(),
                status: "failed",
                message: `Job recovery failed: ${jobError instanceof Error ? jobError.message : String(jobError)}`
              })
              .where(eq(mirrorJobs.id, job.id));
          } catch (updateError) {
            console.error(`Failed to mark job ${job.id} as failed:`, updateError);
          }
        } finally {
          waiting.get(job.id)?.();
        }
      };

      try {
        const planned = [];
        for (const job of jobs) {
          planned.push({
            items: await repositoriesOfJob(job),
            alone: (job.resumeAttempts ?? 0) >= MAX_RESUMES_WITHOUT_PROGRESS - 1,
            run: () => resumeJob(job),
          });
        }
        await runSideBySide(planned, RESUMED_JOBS_AT_ONCE);
      } finally {
        for (const job of jobs) {
          startsNow.get(job.id)?.();
          waiting.get(job.id)?.();
        }
      }

      // The runs whose jobs could not be resumed.
      await closeInterruptedRuns();

      (failureCount > 0 || pausedCount > 0 ? console.warn : console.log)(
        `Recovery process completed. Success: ${successCount}, Failures: ${failureCount}` +
          (pausedCount > 0 ? `, Stopped at the rate limit: ${pausedCount}` : "")
      );
      recoveryInProgress = false;
      return true;

    } catch (error) {
      console.error(`Recovery attempt ${attempt} failed:`, error);

      if (attempt < maxRetries) {
        console.warn(`Retrying in ${retryDelay}ms...`);
        await new Promise(resolve => setTimeout(resolve, retryDelay));
      } else {
        console.error('All recovery attempts failed');
        recoveryInProgress = false;
        return false;
      }
    }
  }

  recoveryInProgress = false;
  return false;
}

/** The repositories a job works on; one for organizations works on all of theirs. */
async function repositoriesOfJob(job: { userId: string; itemIds?: unknown; completedItemIds?: unknown }): Promise<Set<string>> {
  const ids = remainingItemIds(job);
  if (ids.length === 0) return new Set();
  const rows = await db
    .select({ id: repositories.id })
    .from(repositories)
    .innerJoin(organizations, and(eq(organizations.name, repositories.organization), eq(organizations.userId, repositories.userId)))
    .where(and(eq(repositories.userId, job.userId), inArray(organizations.id, ids)));
  return new Set([...ids, ...rows.map(({ id }) => id)]);
}

/** The items a job has not finished yet. */
function remainingItemIds(job: { itemIds?: unknown; completedItemIds?: unknown }): string[] {
  const items = Array.isArray(job.itemIds) ? (job.itemIds as string[]) : [];
  const done = new Set(Array.isArray(job.completedItemIds) ? (job.completedItemIds as string[]) : []);
  return items.filter((id) => !done.has(id));
}

/**
 * When a job first asked for its items. A repository another run finished
 * after that, such as one in two jobs a restart left, is skipped (#781).
 */
function jobQueuedAt(job: { timestamp?: unknown }): Date | undefined {
  return job.timestamp instanceof Date ? job.timestamp : undefined;
}

/**
 * Recover a mirror job. Errors go up to initializeRecovery, which logs them
 * once and marks the job failed.
 */
async function recoverMirrorJob(job: any, remainingItemIds: string[]) {
  console.log(`Recovering mirror job ${job.id} with ${remainingItemIds.length} remaining items`);

  // Get the config for this user — prefer active and most-recently-updated
  // to avoid picking a stale inactive stub when multiple rows exist (see issue #271).
  const userConfigs = await db
    .select()
    .from(configs)
    .where(eq(configs.userId, job.userId))
    .orderBy(sql`${configs.isActive} DESC`, sql`${configs.updatedAt} DESC`)
    .limit(1);

  if (userConfigs.length === 0) {
    throw new Error(`No configuration found for user ${job.userId}`);
  }

  const config = userConfigs[0];
  if (!config.id) {
    throw new Error(`Configuration missing id for user ${job.userId}`);
  }

  // Get repositories to process with validation
  const repos = await db
    .select()
    .from(repositories)
    .where(inArray(repositories.id, remainingItemIds));

  // Mirroring whole organizations is a job of organizations (#867).
  if (repos.length === 0 && (await recoverOrganizationMirrorJob(job, config, remainingItemIds))) return;

  if (repos.length === 0) {
    console.warn(`No repositories found for remaining item IDs: ${remainingItemIds.join(', ')}`);
    // Mark job as completed since there's nothing to process
    await completeResumedJob(job, "Job completed - no repositories found to process");
    return;
  }

  console.log(`Found ${repos.length} repositories to process for recovery`);

  // No source-token check here: the client is resolved from each
  // repository's own source below, and a public-only source has none.
  // Only GitHub sources use an API client while mirroring (metadata).
  // Other hosts get code-only mirrors through Gitea, so no client is built.
  // Repositories picked by bare id can span sources, so the sources are
  // loaded once here and the client is resolved per repository below.
  const sources = await listSources(job.userId);

  // Process repositories with resilience and reduced concurrency for recovery
  await processWithResilience(
    repos,
    async (repo) => {
      // Prepare repository data with validation
      const repoData = {
        ...repo,
        status: repoStatusEnum.parse("imported"),
        organization: repo.organization ?? undefined,
        lastMirrored: repo.lastMirrored ?? undefined,
        errorMessage: repo.errorMessage ?? undefined,
        forkedFrom: repo.forkedFrom ?? undefined,
        visibility: repositoryVisibilityEnum.parse(repo.visibility || "public"),
        mirroredLocation: repo.mirroredLocation || "",
      };

      let octokit: Octokit | null = null;
      const repoSource = findSourceForRepository(repo, sources);
      if (repoSource?.provider === 'github') {
        try {
          const decryptedToken = decryptSourceToken(repoSource.token);
          // A tokenless GitHub source gets the anonymous public client
          // (60 req/hr), the same resolution the job routes use; an empty
          // token must never reach createGitHubClient, which would send
          // `auth: ""` and 401 on every call.
          octokit = isGitHubAppCredential(decryptedToken)
            ? createGitHubAppClient(decryptedToken, {
                userId: config.userId || undefined,
                apiBaseUrl: resolveGitHubApiBaseUrl(repoSource.url),
              })
            : decryptedToken
            ? createGitHubClient(
                decryptedToken,
                config.userId || undefined,
                repoSource.username || undefined,
                resolveGitHubApiBaseUrl(repoSource.url)
              )
            : createPublicGitHubClient(resolveGitHubApiBaseUrl(repoSource.url));
        } catch (error) {
          throw new Error(`Failed to create GitHub client: ${error instanceof Error ? error.message : String(error)}`);
        }
      }

      await mirrorRepositoryToDestination({
        octokit,
        repository: repoData,
        config,
      });

      return repo;
    },
    {
      userId: job.userId,
      jobType: 'mirror',
      getItemId: (repo) => repo.id,
      getItemName: (repo) => repo.name,
      resumeFromJobId: job.id,
      queuedAt: jobQueuedAt(job),
      concurrencyLimit: 2, // Reduced concurrency for recovery to be more stable
      maxRetries: 3, // Increased retries for recovery
      retryDelay: 3000, // Longer delay for recovery
    }
  );

  console.log(`Successfully recovered mirror job ${job.id}`);
}

/**
 * Resume a job that mirrors whole organizations. Returns false when none of
 * the ids is one. Its finished repositories are only brought up to date.
 */
async function recoverOrganizationMirrorJob(
  job: any,
  config: typeof configs.$inferSelect,
  remainingItemIds: string[],
): Promise<boolean> {
  const found = await db.select().from(organizations).where(inArray(organizations.id, remainingItemIds));
  if (found.length === 0) return false;
  // A blocked organization's name belongs to another account now (#714).
  const orgs = found.filter((org) => !isBlockReason(org.errorMessage));
  if (orgs.length === 0) throw new Error(found.map((org) => org.errorMessage).join(" "));

  const { mirrorGitHubOrgToGitea } = await import('./gitea');
  const { createRepositoryOctokitResolver } = await import('./organization-sync');
  const { mirrorProjectBoards } = await import('./project-boards');
  const resolveRepositoryOctokit = createRepositoryOctokitResolver(job.userId, await listSources(job.userId));

  await processWithResilience(
    orgs,
    async (org) => {
      await mirrorGitHubOrgToGitea({
        config,
        octokit: null,
        resolveRepositoryOctokit,
        organization: {
          ...org,
          status: "imported",
          membershipRole: org.membershipRole as MembershipRole,
          lastMirrored: org.lastMirrored ?? undefined,
          errorMessage: org.errorMessage ?? undefined,
        },
      });
      return org;
    },
    {
      userId: job.userId,
      jobType: 'mirror',
      getItemId: (org) => org.id,
      getItemName: (org) => org.name,
      showInQueue: false,
      resumeFromJobId: job.id,
      concurrencyLimit: 1,
      maxRetries: 2,
      retryDelay: 3000,
      checkpointInterval: 1,
    }
  );
  await mirrorProjectBoards(job.userId);
  return true;
}

/**
 * Recover a sync job. Errors go up to initializeRecovery, which logs them once
 * and marks the job failed.
 */
async function recoverSyncJob(job: any, remainingItemIds: string[]) {
  console.log(`Recovering sync job ${job.id} with ${remainingItemIds.length} remaining items`);

  // Get the config for this user — prefer active and most-recently-updated
  // to avoid picking a stale inactive stub when multiple rows exist (see issue #271).
  const userConfigs = await db
    .select()
    .from(configs)
    .where(eq(configs.userId, job.userId))
    .orderBy(sql`${configs.isActive} DESC`, sql`${configs.updatedAt} DESC`)
    .limit(1);

  if (userConfigs.length === 0) {
    throw new Error(`No configuration found for user ${job.userId}`);
  }

  const config = userConfigs[0];
  if (!config.id) {
    throw new Error(`Configuration missing id for user ${job.userId}`);
  }

  // Get repositories to process with validation
  const repos = await db
    .select()
    .from(repositories)
    .where(inArray(repositories.id, remainingItemIds));

  if (repos.length === 0) {
    console.warn(`No repositories found for remaining item IDs: ${remainingItemIds.join(', ')}`);
    // Mark job as completed since there's nothing to process
    await completeResumedJob(job, "Job completed - no repositories found to process");
    return;
  }

  console.log(`Found ${repos.length} repositories to process for sync recovery`);

  // Process repositories with resilience and reduced concurrency for recovery
  await processWithResilience(
    repos,
    async (repo) => {
      // Prepare repository data with validation
      const repoData = {
        ...repo,
        status: repoStatusEnum.parse(repo.status || "imported"),
        organization: repo.organization ?? undefined,
        lastMirrored: repo.lastMirrored ?? undefined,
        errorMessage: repo.errorMessage ?? undefined,
        forkedFrom: repo.forkedFrom ?? undefined,
        visibility: repositoryVisibilityEnum.parse(repo.visibility || "public"),
        mirroredLocation: repo.mirroredLocation || "",
      };

      // Sync the repository
      await syncRepositoryOnDestination({
        config,
        repository: repoData,
      });

      return repo;
    },
    {
      userId: job.userId,
      jobType: 'sync',
      getItemId: (repo) => repo.id,
      getItemName: (repo) => repo.name,
      resumeFromJobId: job.id,
      queuedAt: jobQueuedAt(job),
      concurrencyLimit: 3, // Reduced concurrency for recovery
      maxRetries: 3, // Increased retries for recovery
      retryDelay: 3000, // Longer delay for recovery
    }
  );

  console.log(`Successfully recovered sync job ${job.id}`);
}

/**
 * Recover a retry job, the same way as a mirror job.
 */
async function recoverRetryJob(job: any, remainingItemIds: string[]) {
  console.log(`Recovering retry job ${job.id} with ${remainingItemIds.length} remaining items`);

  // For now, retry jobs are treated similarly to mirror jobs
  // In the future, this could have specific retry logic
  await recoverMirrorJob(job, remainingItemIds);
  console.log(`Successfully recovered retry job ${job.id}`);
}

/**
 * Get recovery system status
 */
export function getRecoveryStatus() {
  return {
    inProgress: recoveryInProgress,
    lastAttempt: lastRecoveryAttempt,
  };
}

/**
 * Force recovery to run (bypassing recent attempt check)
 */
export async function forceRecovery(): Promise<boolean> {
  return initializeRecovery({ skipIfRecentAttempt: false });
}

/**
 * Check if there are any jobs that need recovery
 */
export async function hasJobsNeedingRecovery(): Promise<boolean> {
  try {
    const interruptedJobs = await findInterruptedJobs();
    return interruptedJobs.length > 0;
  } catch (error) {
    console.error('Error checking for jobs needing recovery:', error);
    return false;
  }
}

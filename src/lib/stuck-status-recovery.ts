/**
 * Stuck in-flight status recovery (issue #339).
 *
 * Repositories are marked "mirroring"/"syncing" (organizations: "mirroring")
 * in the DB before long-running network work starts. Every in-process failure
 * path resets the status via catch blocks, but a hard interruption (container
 * restart, OOM kill, host reboot, deploy) kills the process before the catch
 * runs and leaves the row stuck in an in-flight status forever:
 *
 *   - the scheduler's sync pool only selects mirrored/synced/failed/pending
 *     (scheduler-service.ts), so a stuck repo is never picked up again;
 *   - the UI disables the Sync/Mirror button for in-flight statuses
 *     (RepositoryTable.tsx), so the user cannot restart it either;
 *   - job-level recovery (recovery.ts) only reconciles mirrorJobs rows — the
 *     scheduler's sync path does not create resilient job records at all, so
 *     an interrupted scheduled sync leaves nothing for recovery to find.
 *
 * This module resets those orphaned rows to "failed" (with an explanatory
 * errorMessage) so the scheduler's next run and the UI's Retry button can
 * pick them up again. It is invoked from:
 *
 *   1. the scheduler loop (every minute) — heals stuck rows at runtime;
 *   2. initializeRecovery() — heals on the startup/middleware recovery path;
 *   3. scripts/startup-recovery.ts — heals before the app starts serving.
 *
 * Cutoff semantics: a row is only reset when its updatedAt is older than
 * max(process start, now - 2h). Rows written by the current process are
 * therefore never touched while the process is younger than the threshold,
 * and long-lived processes use the same 2-hour staleness window that
 * isRepoCurrentlyMirroring (gitea.ts) already applies to in-flight statuses.
 */

import { db, repositories, organizations, mirrorJobs } from "@/lib/db";
import { and, inArray, eq } from "drizzle-orm";
import { repoStatusEnum } from "@/types/Repository";
import { createMirrorJob } from "@/lib/helpers";
import { getProcessStart } from "@/lib/process-start";
import { buildInterruptedJobsCondition, hasExhaustedResumes } from "@/lib/interrupted-job-detection";
import { formatLogTime } from "@/lib/log-time";

export { getProcessStart };

/** Repository statuses that indicate in-flight work. */
export const IN_FLIGHT_REPO_STATUSES = ["mirroring", "syncing"] as const;

/** Organization statuses that indicate in-flight work. */
export const IN_FLIGHT_ORG_STATUSES = ["mirroring"] as const;

/**
 * How long an in-flight status may go without an update before it is
 * considered stuck. Matches the 2-hour staleness window used by
 * isRepoCurrentlyMirroring in gitea.ts.
 */
export const STUCK_IN_FLIGHT_THRESHOLD_MS = 2 * 60 * 60 * 1000;

/**
 * Compute the cutoff before which an in-flight status counts as stuck:
 * max(processStart, now - threshold).
 *
 * - Early in the process lifetime the cutoff is the process start, so rows
 *   stuck by a PREVIOUS process are reset immediately after a restart while
 *   rows written by THIS process are never touched.
 * - Once the process has been up longer than the threshold, the cutoff is
 *   now - threshold, healing operations that stalled at runtime.
 */
export function computeStuckStatusCutoff(
  now: Date,
  processStart: Date = getProcessStart(),
  thresholdMs: number = STUCK_IN_FLIGHT_THRESHOLD_MS
): Date {
  return new Date(Math.max(processStart.getTime(), now.getTime() - thresholdMs));
}

/**
 * Whether a row with an in-flight status counts as stuck relative to the
 * cutoff. A missing updatedAt is treated as stuck (nothing can prove the
 * work is still alive).
 */
export function isStuckInFlight(
  row: { status: string; updatedAt: Date | null },
  cutoff: Date
): boolean {
  if (
    !(IN_FLIGHT_REPO_STATUSES as readonly string[]).includes(row.status) &&
    !(IN_FLIGHT_ORG_STATUSES as readonly string[]).includes(row.status)
  ) {
    return false;
  }
  if (!row.updatedAt) {
    return true;
  }
  return new Date(row.updatedAt).getTime() < cutoff.getTime();
}

/** Human-readable explanation stored in errorMessage on reset. */
export function buildStuckResetErrorMessage(previousStatus: string): string {
  const operation = previousStatus === "syncing" ? "sync" : "mirror";
  return (
    `Detected interrupted ${operation}: status was stuck at "${previousStatus}" ` +
    `(the application was likely restarted or crashed mid-operation). ` +
    `The status was reset automatically; the next scheduled run will retry, ` +
    `or you can use Retry to run it now.`
  );
}

/** The DB update payload applied to a stuck row. */
export function buildStuckResetUpdate(
  previousStatus: string,
  now: Date
): { status: "failed"; errorMessage: string; updatedAt: Date } {
  return {
    status: repoStatusEnum.parse("failed") as "failed",
    errorMessage: buildStuckResetErrorMessage(previousStatus),
    updatedAt: now,
  };
}

type InterruptedWork = "syncing" | "mirroring";

/** The note on a row an interrupted job is about to pick up again (#620). */
function resumeNote(doing: InterruptedWork): string {
  return (
    `Interrupted by a restart while ${doing}. ` +
    `The job it was part of resumes on its own; nothing to do.`
  );
}

/** errorMessage for a row an interrupted job picks up again (#620). */
export function buildResumeResetUpdate(
  previousStatus: string,
  now: Date
): { status: "failed"; errorMessage: string; updatedAt: Date } {
  const doing = previousStatus === "syncing" ? "syncing" : "mirroring";
  return {
    // Not "failed" in spirit, but the row has to leave its in-flight status
    // for the resumed job to claim it, and "failed" is what a job's own
    // failure handling and the scheduler already expect.
    status: repoStatusEnum.parse("failed") as "failed",
    errorMessage: resumeNote(doing),
    updatedAt: now,
  };
}

/** errorMessage once the resumed job stopped at the source rate limit (#660). */
export function buildResumeStoppedByRateLimitMessage(doing: InterruptedWork): string {
  return (
    `Interrupted by a restart while ${doing}, and the resumed job stopped at the source rate limit. ` +
    `The next scheduled run will retry, or you can use Retry once the limit resets.`
  );
}

/** Which work a row's resume note names, or null when it carries none. */
function interruptedWorkOf(errorMessage: string | null): InterruptedWork | null {
  if (errorMessage === resumeNote("syncing")) return "syncing";
  if (errorMessage === resumeNote("mirroring")) return "mirroring";
  return null;
}

/**
 * A job closed at the source rate limit no longer resumes the rows it did not
 * finish (#660), so the ones still telling the user it will are told what
 * happens instead. They stay failed, like an interrupted row with no job to
 * resume it. Never throws: the job is already closed.
 */
export async function retireResumeNotes(jobId: string): Promise<number> {
  try {
    const [job] = await db
      .select({ itemIds: mirrorJobs.itemIds, completedItemIds: mirrorJobs.completedItemIds })
      .from(mirrorJobs)
      .where(eq(mirrorJobs.id, jobId))
      .limit(1);
    const done = new Set(job?.completedItemIds ?? []);
    const left = (job?.itemIds ?? []).filter((id) => !done.has(id));
    if (left.length === 0) return 0;

    const now = new Date();
    let retired = 0;
    const repoRows = await db
      .select({ id: repositories.id, errorMessage: repositories.errorMessage })
      .from(repositories)
      .where(and(inArray(repositories.id, left), eq(repositories.status, "failed")));
    for (const row of repoRows) {
      const doing = interruptedWorkOf(row.errorMessage);
      if (!doing) continue;
      await db
        .update(repositories)
        .set({ errorMessage: buildResumeStoppedByRateLimitMessage(doing), updatedAt: now })
        .where(eq(repositories.id, row.id));
      retired += 1;
    }
    const orgRows = await db
      .select({ id: organizations.id, errorMessage: organizations.errorMessage })
      .from(organizations)
      .where(and(inArray(organizations.id, left), eq(organizations.status, "failed")));
    for (const row of orgRows) {
      const doing = interruptedWorkOf(row.errorMessage);
      if (!doing) continue;
      await db
        .update(organizations)
        .set({ errorMessage: buildResumeStoppedByRateLimitMessage(doing), updatedAt: now })
        .where(eq(organizations.id, row.id));
      retired += 1;
    }
    return retired;
  } catch (error) {
    console.warn(`[StuckStatusRecovery] Could not update the rows job ${jobId} left at the rate limit:`, error);
    return 0;
  }
}

/**
 * Ids of the repositories and organizations that interrupted jobs still have
 * to process (#620). Recovery resumes those jobs right after this reset, so
 * their rows are told so instead of being reported as failed and left for a
 * retry. A job that used up its resumes is left out: recovery fails it.
 */
export async function findItemsAwaitingResume(): Promise<Set<string>> {
  const jobs = await db
    .select({
      itemIds: mirrorJobs.itemIds,
      completedItemIds: mirrorJobs.completedItemIds,
      resumeAttempts: mirrorJobs.resumeAttempts,
    })
    .from(mirrorJobs)
    .where(buildInterruptedJobsCondition(mirrorJobs));

  const ids = new Set<string>();
  for (const job of jobs) {
    if (hasExhaustedResumes(job.resumeAttempts)) continue;
    const done = new Set(job.completedItemIds ?? []);
    for (const id of job.itemIds ?? []) {
      if (!done.has(id)) ids.add(id);
    }
  }
  return ids;
}

export interface StuckStatusResetResult {
  /** Rows reset for a retry by the scheduler or by hand. */
  repositories: number;
  organizations: number;
  /** Rows reset for an interrupted job that resumes them (#620). */
  resuming: number;
}

/**
 * Reset repositories and organizations stuck in an in-flight status to
 * "failed" so the scheduler and the UI's Retry action can pick them up.
 * Rows an interrupted job still has to process are reset too, so the resumed
 * job can claim them, but they get a note that they resume instead of an
 * activity entry asking for a retry (#620).
 *
 * Never throws: errors are logged and reflected as zero counts so callers
 * (scheduler loop, recovery) are never blocked by this housekeeping step.
 */
export async function resetStuckMirrorStatuses(options: {
  cutoff?: Date;
  now?: Date;
  /** Defaults to findItemsAwaitingResume(). */
  awaitingResume?: Set<string>;
} = {}): Promise<StuckStatusResetResult> {
  const now = options.now ?? new Date();
  const cutoff = options.cutoff ?? computeStuckStatusCutoff(now);
  const result: StuckStatusResetResult = { repositories: 0, organizations: 0, resuming: 0 };

  let awaitingResume = options.awaitingResume;
  if (!awaitingResume) {
    try {
      awaitingResume = await findItemsAwaitingResume();
    } catch (error) {
      console.warn("[StuckStatusRecovery] Could not read interrupted jobs:", error);
      awaitingResume = new Set();
    }
  }

  // --- Repositories ---
  try {
    const inFlightRepos = await db
      .select({
        id: repositories.id,
        userId: repositories.userId,
        name: repositories.name,
        fullName: repositories.fullName,
        status: repositories.status,
        updatedAt: repositories.updatedAt,
      })
      .from(repositories)
      .where(inArray(repositories.status, [...IN_FLIGHT_REPO_STATUSES]));

    const stuckRepos = inFlightRepos.filter((repo) =>
      isStuckInFlight(repo, cutoff)
    );

    for (const repo of stuckRepos) {
      if (awaitingResume.has(repo.id)) {
        await db
          .update(repositories)
          .set(buildResumeResetUpdate(repo.status, now))
          .where(eq(repositories.id, repo.id));
        console.log(
          `[StuckStatusRecovery] ${repo.fullName ?? repo.name} was interrupted by a restart while ${repo.status}; its job resumes it`
        );
        result.resuming += 1;
        continue;
      }

      await db
        .update(repositories)
        .set(buildStuckResetUpdate(repo.status, now))
        .where(eq(repositories.id, repo.id));

      // Activity-log entry + SSE event so the UI updates live. Push
      // notifications are skipped: a restart can reset many rows at once
      // and this is internal housekeeping, not a user-triggered failure.
      await createMirrorJob({
        kind: "reset",
        userId: repo.userId,
        repositoryId: repo.id,
        repositoryName: repo.name,
        message: `Reset stuck repository status: ${repo.fullName ?? repo.name}`,
        details:
          `Repository was stuck at "${repo.status}" since ` +
          `${repo.updatedAt ? formatLogTime(new Date(repo.updatedAt)) : "an unknown time"} ` +
          `with no active job — most likely an application restart or crash interrupted it. ` +
          `Status was reset to "failed" so it can be retried.`,
        status: "failed",
        skipNotification: true,
      });

      console.warn(
        `[StuckStatusRecovery] Reset repository ${repo.fullName ?? repo.name} from "${repo.status}" to "failed" (stuck since ${
          repo.updatedAt ? new Date(repo.updatedAt).toISOString() : "unknown"
        })`
      );
    }

    result.repositories = stuckRepos.filter((repo) => !awaitingResume.has(repo.id)).length;
  } catch (error) {
    console.error(
      "[StuckStatusRecovery] Failed to reset stuck repository statuses:",
      error
    );
  }

  // --- Organizations ---
  try {
    const inFlightOrgs = await db
      .select({
        id: organizations.id,
        userId: organizations.userId,
        name: organizations.name,
        status: organizations.status,
        updatedAt: organizations.updatedAt,
      })
      .from(organizations)
      .where(inArray(organizations.status, [...IN_FLIGHT_ORG_STATUSES]));

    const stuckOrgs = inFlightOrgs.filter((org) => isStuckInFlight(org, cutoff));

    for (const org of stuckOrgs) {
      if (awaitingResume.has(org.id)) {
        await db
          .update(organizations)
          .set(buildResumeResetUpdate(org.status, now))
          .where(eq(organizations.id, org.id));
        console.log(
          `[StuckStatusRecovery] ${org.name} was interrupted by a restart while ${org.status}; its job resumes it`
        );
        result.resuming += 1;
        continue;
      }

      await db
        .update(organizations)
        .set(buildStuckResetUpdate(org.status, now))
        .where(eq(organizations.id, org.id));

      await createMirrorJob({
        kind: "reset",
        userId: org.userId,
        organizationId: org.id,
        organizationName: org.name,
        message: `Reset stuck organization status: ${org.name}`,
        details:
          `Organization was stuck at "${org.status}" since ` +
          `${org.updatedAt ? formatLogTime(new Date(org.updatedAt)) : "an unknown time"} ` +
          `with no active job — most likely an application restart or crash interrupted it. ` +
          `Status was reset to "failed" so it can be retried.`,
        status: "failed",
        skipNotification: true,
      });

      console.warn(
        `[StuckStatusRecovery] Reset organization ${org.name} from "${org.status}" to "failed" (stuck since ${
          org.updatedAt ? new Date(org.updatedAt).toISOString() : "unknown"
        })`
      );
    }

    result.organizations = stuckOrgs.filter((org) => !awaitingResume.has(org.id)).length;
  } catch (error) {
    console.error(
      "[StuckStatusRecovery] Failed to reset stuck organization statuses:",
      error
    );
  }

  return result;
}

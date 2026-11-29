/**
 * Decides which in-progress mirror jobs count as interrupted and should be
 * resumed by recovery (issue #372).
 *
 * A job is interrupted when either of these holds:
 *   - it has a checkpoint older than the cutoff, or
 *   - it has no checkpoint and started before the cutoff (or has no
 *     recorded start at all, as legacy rows may).
 *
 * The cutoff is the later of two moments: the checkpoint window ago, and
 * the start of this process (#564). With SQLite there is one app process,
 * so a job last touched before this process started was left by one that
 * is gone, and is resumed at once instead of after the window. The window
 * still covers jobs this process started and then stopped advancing.
 *
 * A job that keeps checkpointing is alive, however long ago it started.
 * Running jobs refresh their checkpoint on a heartbeat between items, so a
 * missing or old checkpoint is the only evidence that the process behind a
 * job is gone. There used to be a third rule, "started more than two hours
 * ago, whatever the checkpoint says", which resumed large jobs while they
 * were still running: the resumed pass then re-processed the same
 * repositories alongside the original, which is one way release assets got
 * duplicated (#417). A job that hangs without ever finishing an item is a
 * different problem and is not what recovery is for.
 *
 * The grace period for jobs without a checkpoint is the point of this
 * module. Checkpoints are written when an item completes, so a job that has
 * just started, or is on a single long item, has none yet. Treating "no
 * checkpoint" as "interrupted" made request-time recovery resume jobs that
 * were still running.
 *
 * The rule exists twice on purpose: `isJobInterrupted` is the readable,
 * directly testable form, and `buildInterruptedJobsCondition` is the SQL
 * used by `findInterruptedJobs`. The test suite checks they agree.
 */
import { and, eq, inArray, isNull, lt, or, type SQL } from "drizzle-orm";
import type { mirrorJobs } from "@/lib/db/schema";
import { getProcessStart } from "@/lib/process-start";

/** A job with no checkpoint newer than this is considered inactive. */
export const INTERRUPTED_CHECKPOINT_AGE_MS = 10 * 60 * 1000;

/**
 * How often a running job refreshes its checkpoint between item
 * completions. Kept well inside the checkpoint window so one missed beat
 * does not make a live job look interrupted.
 */
export const JOB_HEARTBEAT_INTERVAL_MS = 2 * 60 * 1000;

/**
 * How many times in a row recovery resumes a job that finishes no item
 * before giving up on it (#564). When the resumed work itself takes the app
 * down, for example by running it out of memory, every restart resumed the
 * same job and crashed again, with no end.
 */
export const MAX_RESUMES_WITHOUT_PROGRESS = 3;

/** True when a job has used up its resumes without finishing an item. */
export function hasExhaustedResumes(resumeAttempts: number | null | undefined): boolean {
  return (resumeAttempts ?? 0) >= MAX_RESUMES_WITHOUT_PROGRESS;
}

export interface InterruptedJobCutoffs {
  /** Checkpoints (or starts, for jobs without one) before this are too old. */
  checkpointCutoff: Date;
}

export function computeInterruptedJobCutoffs(
  now: Date = new Date(),
  processStart: Date = getProcessStart(),
): InterruptedJobCutoffs {
  // mirror_jobs stores times in whole seconds, so a job this process started
  // in its first second reads back as slightly before processStart. Compare
  // against the start of that second instead.
  const processStartSecond = Math.floor(processStart.getTime() / 1000) * 1000;
  return {
    checkpointCutoff: new Date(
      Math.max(now.getTime() - INTERRUPTED_CHECKPOINT_AGE_MS, processStartSecond),
    ),
  };
}

export interface JobLivenessFields {
  inProgress: boolean | null | undefined;
  startedAt: Date | null | undefined;
  lastCheckpoint: Date | null | undefined;
}

/**
 * Pure form of the interrupted-job rule. Must stay equivalent to
 * `buildInterruptedJobsCondition`.
 */
export function isJobInterrupted(
  job: JobLivenessFields,
  now: Date = new Date(),
  processStart: Date = getProcessStart(),
): boolean {
  if (!job.inProgress) return false;

  const { checkpointCutoff } = computeInterruptedJobCutoffs(now, processStart);

  // A checkpoint is the job's own proof of life; its age decides on its own.
  if (job.lastCheckpoint) return job.lastCheckpoint < checkpointCutoff;

  // No checkpoint yet: give the job the same window it would get after a
  // checkpoint. A row with no start time either has nothing to prove it
  // is alive, so it is treated as interrupted.
  return !job.startedAt || job.startedAt < checkpointCutoff;
}

/**
 * SQL form of the interrupted-job rule for `findInterruptedJobs`. Takes the
 * table so tests can run it against an in-memory database without the
 * application database module.
 */
export function buildInterruptedJobsCondition(
  table: typeof mirrorJobs,
  now: Date = new Date(),
  processStart: Date = getProcessStart(),
): SQL {
  const { checkpointCutoff } = computeInterruptedJobCutoffs(now, processStart);

  return and(
    eq(table.inProgress, true),
    or(
      // No checkpoint yet, and old enough that one should exist by now
      // (or no recorded start to judge by).
      and(
        isNull(table.lastCheckpoint),
        or(isNull(table.startedAt), lt(table.startedAt, checkpointCutoff)),
      ),
      // Checkpoint present but too old.
      lt(table.lastCheckpoint, checkpointCutoff),
    ),
  )!;
}

/** What a shutdown writes on a job it stops; recovery resumes it on restart. */
export const SHUTDOWN_INTERRUPTED_MESSAGE =
  "Job interrupted by application shutdown - will resume on restart";

/**
 * Jobs a shutdown stopped and marked as not running, without finishing them
 * (#610). Before v3.57.0 a shutdown set them to not in progress, and recovery
 * resumes only jobs in progress, so they stayed "Mirroring in progress" in the
 * activity log for good. The message is what tells them apart from the per
 * repository "started" events, which are never in progress either.
 */
export function buildAbandonedJobsCondition(table: typeof mirrorJobs): SQL {
  return and(
    eq(table.inProgress, false),
    isNull(table.completedAt),
    inArray(table.status, ["mirroring", "syncing", "imported"]),
    eq(table.message, SHUTDOWN_INTERRUPTED_MESSAGE),
  )!;
}

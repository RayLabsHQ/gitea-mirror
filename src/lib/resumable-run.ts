/**
 * A job row for a run that does not go through processWithResilience, so a
 * restart resumes what the run had not finished (#620).
 *
 * Scheduled runs used to record no job. A restart left the repositories they
 * were working on "failed", and nothing picked them up before the next
 * scheduled run. With a job row, recovery resumes the rest on the next start,
 * like a job started from the UI, with the same limit on resumes that make no
 * progress (#564).
 *
 * The bookkeeping never fails the run: when the database refuses a write, a
 * warning is logged and the run carries on, as it did without a job.
 */
import { runOutcome, withActivityRun } from "@/lib/activity-run";
import { inQueuedBatch, queueRepositories } from "@/lib/repository-queue";
import { JOB_HEARTBEAT_INTERVAL_MS } from "@/lib/interrupted-job-detection";

export interface ResumableRun {
  /** The job's id, or null when it could not be created. */
  readonly jobId: string | null;
  /** How many items were marked done so far. */
  readonly doneCount: number;
  /**
   * Run the work on one item. A repository another run finished after this
   * run started is skipped instead (#781).
   */
  item<T>(work: () => T): T;
  /** Record an item as handled, whatever its outcome, so a resume skips it. */
  done(itemId: string, itemName?: string): Promise<void>;
  /** Close the job. Items not marked done are left to the next run. */
  finish(message: string): Promise<void>;
}

export async function startResumableRun({
  userId,
  jobType,
  itemIds,
  skipped,
  message,
}: {
  userId: string;
  /** What recovery resumes the remaining items with: a mirror or a sync. */
  jobType: "mirror" | "sync";
  itemIds: string[];
  /** Repositories left out because nothing had changed. */
  skipped?: number;
  message: string;
}): Promise<ResumableRun> {
  // Imported here, not at the top: the test preload replaces @/lib/helpers
  // with a stub that only has createMirrorJob.
  const helpers = await import("@/lib/helpers");
  const shutdown = await import("@/lib/shutdown-manager");
  // The repositories waiting for this run show as queued (#733); each
  // leaves when the dispatcher starts on it, the rest at finish.
  const leaveQueue = queueRepositories(userId, itemIds, jobType);
  const queuedAt = Date.now();
  let jobId: string | null = null;
  // The entries each repository writes belong to this run in the log.
  const item = <T>(work: () => T): T => withActivityRun(jobId, () => inQueuedBatch(queuedAt, work));

  try {
    jobId = await helpers.createMirrorJob({
      userId,
      kind: jobType,
      message,
      details: `${itemIds.length} items. A restart resumes the ones not finished yet.`,
      status: "mirroring",
      jobType,
      totalItems: itemIds.length,
      skippedItems: skipped,
      itemIds,
      inProgress: true,
    });
  } catch (error) {
    console.warn(`Could not record a job for "${message}"; a restart will not resume it:`, error);
  }

  let doneCount = 0;
  if (!jobId) {
    return {
      jobId: null,
      get doneCount() {
        return doneCount;
      },
      item,
      done: async () => {
        doneCount += 1;
      },
      finish: async () => {
        leaveQueue();
      },
    };
  }

  const id = jobId;
  shutdown.registerActiveJob(id);
  // Items only write the job when they finish, so one long item would let
  // the job look abandoned and be resumed while it still runs (#372).
  const heartbeat = setInterval(() => {
    helpers.touchMirrorJobCheckpoint(id).catch((error: unknown) => {
      console.warn(`Failed to refresh checkpoint for job ${id}:`, error);
    });
  }, JOB_HEARTBEAT_INTERVAL_MS);
  heartbeat.unref?.();

  let finished = false;
  return {
    jobId: id,
    get doneCount() {
      return doneCount;
    },
    item,
    async done(itemId, itemName) {
      if (finished) return;
      doneCount += 1;
      try {
        await helpers.updateMirrorJobProgress({
          jobId: id,
          completedItemId: itemId,
          message: `Processed item: ${itemName ?? itemId}`,
          silent: true,
        });
      } catch (error) {
        console.warn(`Could not record progress on job ${id}:`, error);
      }
    },
    async finish(finalMessage) {
      if (finished) return;
      finished = true;
      clearInterval(heartbeat);
      leaveQueue();
      try {
        await helpers.updateMirrorJobProgress({
          jobId: id,
          status: await runOutcome(id, jobType === "sync" ? "synced" : "mirrored"),
          message: finalMessage,
          inProgress: false,
          isCompleted: true,
        });
      } catch (error) {
        console.warn(`Could not close job ${id}:`, error);
      } finally {
        shutdown.unregisterActiveJob(id);
      }
    },
  };
}

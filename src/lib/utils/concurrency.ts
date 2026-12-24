import {
  JOB_HEARTBEAT_INTERVAL_MS,
  SHUTDOWN_INTERRUPTED_MESSAGE,
} from "@/lib/interrupted-job-detection";
import { closeActivityRun, runOutcome, withActivityRun, withActivityTrigger } from "@/lib/activity-run";
import type { ActivityTrigger } from "@/lib/activity-kinds";
import type { ActivityKind } from "@/lib/activity-kinds";
import { isRateLimitError } from "@/lib/rate-limit-gate";
import { createQueuePicker, inQueuedBatch, queueRepositories } from "@/lib/repository-queue";

/**
 * Thrown by processWithRetry when a batch stopped because the source is rate
 * limited. Carries the results gathered so far so a caller can still count
 * what was done. Shaped like a GitHub refusal so isRateLimitError matches it.
 */
export class RateLimitedBatchError<R = unknown> extends Error {
  readonly status = 403;
  declare readonly results: R[];
  declare readonly cause: unknown;

  constructor(cause: unknown, results: R[], remaining: number) {
    super(
      `Rate limit hit while processing items; stopped with ${remaining} item(s) left ` +
        `(${cause instanceof Error ? cause.message : String(cause)})`
    );
    this.name = "RateLimitedBatchError";
    // Not enumerable, so logging the error does not print every partial
    // result and the whole source response it carries.
    Object.defineProperty(this, "cause", { value: cause, enumerable: false });
    Object.defineProperty(this, "results", { value: results, enumerable: false });
  }
}

/**
 * Utility for processing items in parallel with concurrency control
 *
 * @param items Array of items to process
 * @param processItem Function to process each item
 * @param concurrencyLimit Maximum number of concurrent operations
 * @param onProgress Optional callback for progress updates
 * @returns Promise that resolves when all items are processed
 */
export async function processInParallel<T, R>(
  items: T[],
  processItem: (item: T) => Promise<R>,
  concurrencyLimit: number = 5, // Safe default for GitHub API (max 100 concurrent, but 5-10 recommended)
  onProgress?: (completed: number, total: number, result?: R) => void,
  /**
   * Asked before each batch. Returning true ends the loop with the results
   * gathered so far; the remaining items are not started.
   */
  shouldStop?: () => boolean
): Promise<R[]> {
  const results: R[] = [];
  let completed = 0;
  const total = items.length;

  // Process items in batches to control concurrency
  for (let i = 0; i < total; i += concurrencyLimit) {
    if (shouldStop?.()) {
      console.warn(`[Batch] Stopping before item ${i} of ${total}: source is rate limited`);
      break;
    }

    const batch = items.slice(i, i + concurrencyLimit);

    const batchPromises = batch.map(async (item) => {
      try {
        const result = await processItem(item);
        completed++;

        if (onProgress) {
          onProgress(completed, total, result);
        }

        return result;
      } catch (error) {
        completed++;

        if (onProgress) {
          onProgress(completed, total);
        }

        throw error;
      }
    });

    // Wait for the current batch to complete before starting the next batch
    const batchResults = await Promise.allSettled(batchPromises);

    // Process results and handle errors
    for (let j = 0; j < batchResults.length; j++) {
      const result = batchResults[j];
      if (result.status === 'fulfilled') {
        results.push(result.value);
      } else {
        const itemIndex = i + j;
        const reason = result.reason;
        // A rate limit stops the batch on purpose and is reported where it
        // is handled, and an error processWithRetry already reported needs
        // no second line (#612).
        if (isRateLimitError(reason) || reportedItemErrors.has(reason)) {
          console.debug(`[Batch] Item ${itemIndex + 1} of ${total} did not finish: ${describeError(reason)}`);
          continue;
        }
        console.error(`[Batch] Item ${itemIndex + 1} of ${total} failed: ${describeError(reason)}`);
        if (reason instanceof Error && reason.message.includes('JSON')) {
          console.error("[Batch] That is a JSON parsing error: Gitea answered with something other than JSON.");
        }
      }
    }
  }

  return results;
}

/** Errors processWithRetry already logged, so the batch loop does not repeat them. */
const reportedItemErrors = new WeakSet<object>();

function describeError(error: unknown): string {
  if (error instanceof Error) {
    const type = error.constructor?.name;
    return type && type !== "Error" ? `${type}: ${error.message}` : error.message;
  }
  return String(error);
}

/** A free slot takes one item and holds it through retries and checkpointing. */
async function processPool<T, R>(
  items: T[],
  processItem: (item: T) => Promise<R>,
  concurrencyLimit: number,
  pickNext: () => number,
  shouldStop: () => boolean,
  onProgress?: (completed: number, total: number, result?: R) => void,
): Promise<R[]> {
  if (!Number.isInteger(concurrencyLimit) || concurrencyLimit < 1) {
    throw new RangeError("Concurrency limit must be a positive integer");
  }
  const results: R[] = [];
  let started = 0;
  let completed = 0;
  async function worker() {
    while (started < items.length && !shouldStop()) {
      const index = pickNext();
      started++;
      try {
        results[index] = await processItem(items[index]);
      } catch (error) {
        // Exhausted retries are already reported. Let unexpected failures
        // (such as a broken retry callback) reach the caller after draining.
        if (!shouldStop() && !(error instanceof Error && reportedItemErrors.has(error))) throw error;
      }
      completed++;
      onProgress?.(completed, items.length, results[index]);
    }
  }

  // A picker or progress callback can throw. Drain every slot before the
  // job is closed and its queue and heartbeat are cleaned up.
  const workers = Array.from({ length: Math.min(concurrencyLimit, items.length) }, worker);
  const failure = (await Promise.allSettled(workers)).find((result) => result.status === "rejected");
  if (failure) throw failure.reason;
  // Skip holes left by failed or unstarted items, retaining input order
  // and successful results whose value was undefined.
  return results.filter(() => true);
}

/**
 * Utility for processing items in parallel with automatic retry for failed operations
 *
 * @param items Array of items to process
 * @param processItem Function to process each item
 * @param options Configuration options
 * @returns Promise that resolves when all items are processed
 */
export async function processWithRetry<T, R>(
  items: T[],
  processItem: (item: T) => Promise<R>,
  options: {
    concurrencyLimit?: number;
    maxRetries?: number;
    retryDelay?: number;
    onProgress?: (completed: number, total: number, result?: R) => void;
    onRetry?: (item: T, error: Error, attempt: number) => void;
    /** Opt into a rolling pool, taking one original item index per call. */
    pickNext?: () => number;
    isShuttingDown?: () => boolean;
    jobId?: string; // Optional job ID for checkpointing
    getItemId?: (item: T) => string; // Function to get a unique ID for each item
    getItemName?: (item: T) => string; // What the log calls an item, instead of its ID
    /**
     * Called once for EVERY completed item, so a resume knows exactly what is
     * done. `publish` is true every `checkpointInterval` items: the callback
     * uses it to throttle progress events, not the checkpoint itself. It used
     * to be called only for the item that tripped the interval, and a resume
     * re-processed everything finished since the previous checkpoint.
     */
    onCheckpoint?: (jobId: string, completedItemId: string, publish: boolean) => Promise<void>;
    checkpointInterval?: number; // How many completed items between published progress events
  } = {}
): Promise<R[]> {
  const {
    concurrencyLimit = 5,
    maxRetries = 3,
    retryDelay = 1000,
    onProgress,
    onRetry,
    pickNext,
    isShuttingDown,
    jobId,
    getItemId,
    getItemName = getItemId,
    onCheckpoint,
    checkpointInterval = 1 // Default to checkpointing after each item
  } = options;

  // Track checkpoint counter
  let itemsProcessedSinceLastCheckpoint = 0;
  // A job whose row is gone fails every checkpoint; it is said once.
  let checkpointFailed = false;

  // The first rate limit refusal ends the run: retrying it, or starting the
  // items behind it, would only send more requests into the same wall
  // (issue #437). The caller gets a RateLimitedBatchError with what finished.
  let rateLimitError: unknown = null;

  // Wrap the process function with retry logic
  const processWithRetryLogic = async (item: T): Promise<R> => {
    let lastError: Error | null = null;

    for (let attempt = 1; attempt <= maxRetries + 1; attempt++) {
      if (isShuttingDown?.()) throw new Error("Processing interrupted by application shutdown");
      if (pickNext && rateLimitError) throw rateLimitError;
      try {
        const result = await processItem(item);

        // Record every completed item; publish progress on the interval.
        if (jobId && getItemId && onCheckpoint) {
          const itemId = getItemId(item);
          itemsProcessedSinceLastCheckpoint++;

          const publish = itemsProcessedSinceLastCheckpoint >= checkpointInterval;
          if (publish) {
            itemsProcessedSinceLastCheckpoint = 0;
          }
          // The item is done: failing to record it must not run it again
          // (#756). At worst a resume after a restart repeats it.
          try {
            await onCheckpoint(jobId, itemId, publish);
          } catch (error) {
            (checkpointFailed ? console.debug : console.warn)(
              `[Batch] Could not record ${itemId} as done in job ${jobId}: ${describeError(error)}`
            );
            checkpointFailed = true;
          }
        }

        return result;
      } catch (error) {
        lastError = error instanceof Error ? error : new Error(String(error));

        if (isRateLimitError(error)) {
          if (!rateLimitError) {
            rateLimitError = error;
            console.warn(
              `[Batch] Rate limit hit on ${getItemName ? getItemName(item) : "an item"}; not retrying and not starting the remaining items`
            );
          }
          throw lastError;
        }

        if (attempt <= maxRetries) {
          if (onRetry) {
            onRetry(item, lastError, attempt);
          }

          // Exponential backoff
          const delay = retryDelay * Math.pow(2, attempt - 1);
          await new Promise(resolve => setTimeout(resolve, delay));
        } else {
          // One line per failed item; the stack is detail.
          console.error(
            `[Batch] ${getItemName ? getItemName(item) : "An item"} failed after ${maxRetries + 1} attempt(s): ${describeError(lastError)}`
          );
          if (lastError.message.includes('JSON')) {
            console.error("[Batch] That is a JSON parsing error: Gitea answered with something other than JSON.");
          }
          console.debug(lastError.stack);
          reportedItemErrors.add(lastError);

          throw lastError;
        }
      }
    }

    // This should never be reached due to the throw in the catch block
    throw lastError || new Error('Unknown error occurred');
  };

  const results = pickNext
    ? await processPool(
        items, processWithRetryLogic, concurrencyLimit, pickNext,
        () => rateLimitError !== null || !!isShuttingDown?.(), onProgress
      )
    : await processInParallel(items, processWithRetryLogic, concurrencyLimit, onProgress, () => rateLimitError !== null);

  if (isShuttingDown?.() && results.length < items.length) {
    throw new Error("Processing interrupted by application shutdown");
  }

  if (rateLimitError) {
    throw new RateLimitedBatchError(rateLimitError, results, items.length - results.length);
  }

  return results;
}

/**
 * Process items in parallel with resilience to container restarts
 * This version supports resuming from a previous checkpoint
 */
export async function processWithResilience<T, R>(
  items: T[],
  processItem: (item: T) => Promise<R>,
  options: {
    concurrencyLimit?: number;
    maxRetries?: number;
    retryDelay?: number;
    onProgress?: (completed: number, total: number, result?: R) => void;
    onRetry?: (item: T, error: Error, attempt: number) => void;
    userId: string; // Required for creating mirror jobs
    jobType: "mirror" | "sync";
    /** What the Activity Log calls the run. The job type when left out. */
    kind?: ActivityKind;
    /** The organization the run is for, when it is one. */
    organization?: { id: string; name: string };
    getItemId: (item: T) => string; // Required function to get a unique ID for each item
    getItemName: (item: T) => string; // Required function to get a display name for each item
    checkpointInterval?: number;
    resumeFromJobId?: string; // Optional job ID to resume from
    /**
     * When the items were asked for; a resumed job passes when it was first
     * created. An item another run finished after this is skipped (#781).
     */
    queuedAt?: Date;
    /** False when the items are not repositories, so they take no place in the repository queue. */
    showInQueue?: boolean;
  }
): Promise<R[]> {
  const {
    userId,
    jobType,
    kind = jobType,
    organization,
    getItemId,
    getItemName,
    resumeFromJobId,
    queuedAt = new Date(),
    showInQueue = true,
    checkpointInterval = 10, // Increased from 5 to reduce event frequency
    ...otherOptions
  } = options;

  // Import helpers for job management and shutdown handling
  const { createMirrorJob, updateMirrorJobProgress, touchMirrorJobCheckpoint } = await import('@/lib/helpers');

  // Import shutdown manager (with fallback for testing)
  let registerActiveJob: (jobId: string) => void = () => {};
  let unregisterActiveJob: (jobId: string) => void = () => {};
  let isShuttingDown: () => boolean = () => false;

  try {
    const shutdownManager = await import('@/lib/shutdown-manager');
    registerActiveJob = shutdownManager.registerActiveJob;
    unregisterActiveJob = shutdownManager.unregisterActiveJob;
    isShuttingDown = shutdownManager.isShuttingDown;
  } catch {
    // Use fallback functions during testing
    console.log('Using fallback shutdown manager functions (testing mode)');
  }

  // Get item IDs for all items
  const allItemIds = items.map(getItemId);

  // Create or resume a job
  let jobId: string;
  // The run the entries belong to: this job, or the one it was started in.
  let runId: string;
  // A resumed job goes on for whoever started it, not for the restart.
  let resumedTrigger: ActivityTrigger | null | undefined;
  let completedItemIds: string[] = [];
  let itemsToProcess = [...items];

  if (resumeFromJobId) {
    // We're resuming an existing job
    jobId = resumeFromJobId;

    // Get the job from the database to find completed items
    const { db, mirrorJobs } = await import('@/lib/db');
    const { eq } = await import('drizzle-orm');
    const [job] = await db
      .select()
      .from(mirrorJobs)
      .where(eq(mirrorJobs.id, resumeFromJobId));

    runId = job?.batchId ?? jobId;
    resumedTrigger = job?.trigger;

    if (job && job.completedItemIds) {
      completedItemIds = job.completedItemIds;

      // Filter out already completed items
      itemsToProcess = items.filter(item => !completedItemIds.includes(getItemId(item)));

      console.log(`Resuming job ${jobId} with ${itemsToProcess.length} remaining items`);

      // Update the job to show it's being resumed
      await updateMirrorJobProgress({
        jobId,
        message: `Resuming job with ${itemsToProcess.length} remaining items`,
        details: `Job is being resumed. ${completedItemIds.length} of ${items.length} items were already processed.`,
        inProgress: true,
      });
    }
  } else {
    // Create a new job
    jobId = await createMirrorJob({
      kind,
      userId,
      organizationId: organization?.id,
      organizationName: organization?.name,
      message: `Started ${jobType} job with ${items.length} items`,
      details: `Processing ${items.length} items in parallel with checkpointing`,
      status: "mirroring",
      jobType,
      totalItems: items.length,
      itemIds: allItemIds,
      inProgress: true,
    });

    runId = jobId;
    console.debug(`Created new job ${jobId} with ${items.length} items`);
  }

  // Register the job with the shutdown manager
  registerActiveJob(jobId);

  // What the batch has not started yet shows as queued (#733).
  const pendingIds = itemsToProcess.map(getItemId);
  const leaveQueue = queueRepositories(userId, showInQueue ? pendingIds : [], jobType);

  // Heartbeat while items are processing. Checkpoints are only written when
  // an item completes, so a single long item would otherwise let the job
  // cross the interrupted-job cutoff and be "resumed" by recovery while it
  // is still running (issue #372).
  const heartbeat = setInterval(() => {
    touchMirrorJobCheckpoint(jobId).catch((error: unknown) => {
      console.warn(`Failed to refresh checkpoint for job ${jobId}:`, error);
    });
  }, JOB_HEARTBEAT_INTERVAL_MS);

  // Define the checkpoint function. Every completed item is written to the
  // job row so a resume skips exactly what is done; only every
  // checkpointInterval-th write also publishes a progress event.
  const onCheckpoint = async (jobId: string, completedItemId: string, publish: boolean = true) => {
    const itemName = items.find(item => getItemId(item) === completedItemId)
      ? getItemName(items.find(item => getItemId(item) === completedItemId)!)
      : 'unknown';

    await updateMirrorJobProgress({
      jobId,
      completedItemId,
      message: `Processed item: ${itemName}`,
      silent: !publish,
    });
  };

  // A restart ended the run this job was part of, such as an organization
  // sync, so nothing else says how that one ended.
  const closeOuterRun = async () => {
    if (!resumeFromJobId || runId === jobId) return;
    await closeActivityRun(runId, {
      status: await runOutcome(runId, jobType === "sync" ? "synced" : "mirrored"),
    });
  };

  try {
    // Check if shutdown is in progress before starting
    if (isShuttingDown()) {
      console.warn(`⚠️  Shutdown in progress, aborting job ${jobId}`);
      throw new Error('Job aborted due to application shutdown');
    }

    // Process the items with checkpointing
    const results = await processWithRetry(
      itemsToProcess,
      (item) => {
        const work = () => withActivityRun(runId, () => inQueuedBatch(queuedAt, () => processItem(item)));
        return resumedTrigger ? withActivityTrigger(resumedTrigger, work) : work();
      },
      {
        ...otherOptions,
        pickNext: createQueuePicker(userId, pendingIds),
        isShuttingDown,
        jobId,
        getItemId,
        getItemName,
        onCheckpoint,
        checkpointInterval,
      }
    );

    // Mark the job as completed. An item that gave up without an entry of its
    // own still makes it a failed run.
    const ended =
      results.length < itemsToProcess.length
        ? "failed"
        : await runOutcome(jobId, jobType === "sync" ? "synced" : "mirrored");
    await updateMirrorJobProgress({
      jobId,
      status: ended,
      message: `Completed ${jobType} job with ${items.length} items`,
      inProgress: false,
      isCompleted: true,
    });
    await closeOuterRun();

    return results;
  } catch (error) {
    const isShutdownError = error instanceof Error && error.message.includes('shutdown');

    if (isShutdownError) {
      // Leave the job in progress: recovery resumes only jobs still marked as
      // running, so marking it stopped here meant it never resumed and stayed
      // in the activity log as unfinished (#568, #610).
      await updateMirrorJobProgress({
        jobId,
        message: SHUTDOWN_INTERRUPTED_MESSAGE,
      });
    } else if (isRateLimitError(error)) {
      // A pause, not a failure (#660): the items it reached were put back
      // where they were, and the ones it did not reach were never touched.
      // Closed rather than left running, so recovery does not resume it into
      // the same limit.
      await updateMirrorJobProgress({
        jobId,
        status: "warning",
        message: `Stopped ${jobType} job at the source rate limit; the rest was left as it was: ${
          error instanceof Error ? error.message : String(error)
        }`,
        inProgress: false,
        isCompleted: true,
      });
      // Rows a restart left for this job to resume now wait for the next run.
      const { retireResumeNotes } = await import("@/lib/stuck-status-recovery");
      await retireResumeNotes(jobId);
      await closeOuterRun();
    } else {
      await updateMirrorJobProgress({
        jobId,
        status: "failed",
        message: `Failed ${jobType} job: ${error instanceof Error ? error.message : String(error)}`,
        inProgress: false,
        isCompleted: true,
      });
      await closeOuterRun();
    }

    throw error;
  } finally {
    clearInterval(heartbeat);
    leaveQueue();
    unregisterActiveJob(jobId);
  }
}

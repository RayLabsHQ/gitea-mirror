/**
 * Which run an Activity Log entry belongs to, and what started it.
 *
 * A scheduled sync of 24 repositories is one thing that happened, but every
 * repository writes its own entry from deep inside the sync. The run's row id
 * follows the work through awaits, and `createMirrorJob` stores it in the
 * entry's `batch_id`, so the log can show one row per run with its
 * repositories inside. No code between the two has to pass it on.
 *
 * The run's own row has no `batch_id`. A run started inside another one, like
 * the batches of an organization sync, belongs to the outer one.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import type { ActivityStatus } from "@/types/Repository";
import type { ActivityTrigger } from "./activity-kinds";

interface ActivityContext {
  runId?: string;
  trigger?: ActivityTrigger;
}

// The server entry, the middleware and the startup scripts can each carry a
// copy of this module; they must share one store.
const STORE_KEY = Symbol.for("gitea-mirror.activity-run");

function store(): AsyncLocalStorage<ActivityContext> {
  const holder = globalThis as unknown as Record<symbol, AsyncLocalStorage<ActivityContext> | undefined>;
  return (holder[STORE_KEY] ??= new AsyncLocalStorage<ActivityContext>());
}

/** The run and trigger entries written now belong to. */
export function currentActivityContext(): ActivityContext {
  return store().getStore() ?? {};
}

/** Run `work` with its entries saying what started it. */
export function withActivityTrigger<T>(trigger: ActivityTrigger, work: () => T): T {
  return store().run({ ...currentActivityContext(), trigger }, work);
}

/** Run `work` with its entries belonging to the run `runId`, unless a run is already around it. */
export function withActivityRun<T>(runId: string | null | undefined, work: () => T): T {
  const context = currentActivityContext();
  if (!runId || context.runId) return work();
  return store().run({ ...context, runId }, work);
}

/**
 * How a run ended, from the last entry of each of its repositories: failed
 * when one of them did, a warning when one could not do all of it, `clean`
 * otherwise. The last entry counts, so a repository that failed and then
 * worked on the second try is fine. A sync held back by a force push has its
 * own row in the log and does not count against the run.
 */
export async function runOutcome(runId: string, clean: ActivityStatus): Promise<ActivityStatus> {
  const { db, mirrorJobs } = await import("./db");
  const { eq, sql } = await import("drizzle-orm");
  const entries = await db
    .select({ repositoryId: mirrorJobs.repositoryId, status: mirrorJobs.status, kind: mirrorJobs.kind })
    .from(mirrorJobs)
    .where(eq(mirrorJobs.batchId, runId))
    .orderBy(sql`${mirrorJobs.timestamp} ASC, ${mirrorJobs}.rowid ASC`);

  const last = new Map<string, string>();
  let warned = false;
  for (const entry of entries) {
    // A sync that went on after its snapshot failed left something undone.
    if (entry.status === "warning" || (entry.status === "failed" && entry.kind === "snapshot")) warned = true;
    if (entry.repositoryId) last.set(entry.repositoryId, entry.status);
  }
  if ([...last.values()].includes("failed")) return "failed";
  return warned ? "warning" : clean;
}

/**
 * Close a run whose own row is only a heading, such as an organization sync:
 * the work inside it has its own rows, and this one says how it ended.
 */
export async function closeActivityRun(
  runId: string,
  end: { status: ActivityStatus; message?: string; details?: string },
): Promise<void> {
  try {
    const { db, mirrorJobs } = await import("./db");
    const { eq } = await import("drizzle-orm");
    await db
      .update(mirrorJobs)
      .set({
        status: end.status,
        ...(end.message ? { message: end.message } : {}),
        ...(end.details ? { details: end.details } : {}),
        completedAt: new Date(),
      })
      .where(eq(mirrorJobs.id, runId));
  } catch (error) {
    // The log is wrong about one run; the work itself is done.
    console.warn(`Could not record how run ${runId} ended:`, error);
  }
}

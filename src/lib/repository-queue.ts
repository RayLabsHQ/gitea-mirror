/**
 * Repositories waiting in a batch (#733). A Sync, Mirror or Retry of many
 * repositories, a scheduled run and recovery each work through their list
 * a few at a time; the ones not started yet are queued here, so the
 * Repositories page can say which are next and how many are left.
 *
 * Kept in memory: a batch only lives in this process, and recovery queues
 * what a restart left again when it resumes the batch. A repository leaves
 * the queue when work on it starts, and whatever a batch did not reach (a
 * rate limit, a failure) leaves when the batch ends.
 *
 * Several batches can hold the same repository: a Sync on one that is
 * already queued starts it at once, and a restart resumes every job that
 * was cut short. Each item of a batch runs inside `inQueuedBatch` with the
 * time the batch queued it, so the dispatcher can skip a repository that
 * another run brought up to date since (#781).
 */

import { AsyncLocalStorage } from "node:async_hooks";

export type QueueKind = "mirror" | "sync";

interface QueueEntry {
  kind: QueueKind;
  /** The batches waiting to work on this repository. */
  batches: Set<number>;
}

/** Per user, in the order the repositories were queued. */
const queues = new Map<string, Map<string, QueueEntry>>();
let lastBatch = 0;

/**
 * Queues `ids` for one batch. Returns the function that ends the batch,
 * taking whatever it left out of the queue; it is safe to call twice.
 */
export function queueRepositories(userId: string | null | undefined, ids: readonly string[], kind: QueueKind): () => void {
  if (!userId || ids.length === 0) return () => {};
  const batch = ++lastBatch;
  let queue = queues.get(userId);
  if (!queue) {
    queue = new Map();
    queues.set(userId, queue);
  }
  for (const id of ids) {
    const entry = queue.get(id);
    if (entry) entry.batches.add(batch);
    else queue.set(id, { kind, batches: new Set([batch]) });
  }
  return () => {
    const current = queues.get(userId);
    if (!current) return;
    for (const id of ids) {
      const entry = current.get(id);
      if (!entry) continue;
      entry.batches.delete(batch);
      if (entry.batches.size === 0) current.delete(id);
    }
    if (current.size === 0) queues.delete(userId);
  };
}

/** Work on a repository started: it is no longer waiting. */
export function leaveRepositoryQueue(userId: string | null | undefined, id: string | null | undefined): void {
  if (!userId || !id) return;
  const queue = queues.get(userId);
  if (!queue?.delete(id)) return;
  if (queue.size === 0) queues.delete(userId);
}

/** The user's waiting repositories, next first. */
export function queuedRepositories(userId: string): Array<{ id: string; kind: QueueKind }> {
  return [...(queues.get(userId) ?? [])].map(([id, entry]) => ({ id, kind: entry.kind }));
}

// The server entry, the middleware and the startup scripts can each carry a
// copy of this module; they must share one store.
const BATCH_KEY = Symbol.for("gitea-mirror.queued-batch");

function batchStore(): AsyncLocalStorage<{ queuedAt: number }> {
  const holder = globalThis as unknown as Record<symbol, AsyncLocalStorage<{ queuedAt: number }> | undefined>;
  return (holder[BATCH_KEY] ??= new AsyncLocalStorage<{ queuedAt: number }>());
}

/** Run one item of a batch that queued its repositories at `queuedAt`. */
export function inQueuedBatch<T>(queuedAt: Date | number, work: () => T): T {
  const at = queuedAt instanceof Date ? queuedAt.getTime() : queuedAt;
  if (!Number.isFinite(at)) return work();
  return batchStore().run({ queuedAt: at }, work);
}

/** When the batch running the current item queued it, in ms; undefined outside a batch. */
export function currentBatchQueuedAt(): number | undefined {
  return batchStore().getStore()?.queuedAt;
}

export function resetRepositoryQueueForTests(): void {
  queues.clear();
}

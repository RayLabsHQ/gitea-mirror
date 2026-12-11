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
 */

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

export function resetRepositoryQueueForTests(): void {
  queues.clear();
}

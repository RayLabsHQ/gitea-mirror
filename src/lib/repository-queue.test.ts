/**
 * The repositories waiting in a batch (#733): queued when the batch starts,
 * out when work on them starts, and nothing left once the batch ends.
 */
import { afterEach, describe, expect, test } from "bun:test";
import {
  createQueuePicker,
  leaveRepositoryQueue,
  moveInQueue,
  queueRepositories,
  queuedRepositories,
  resetRepositoryQueueForTests,
} from "./repository-queue";
import { startResumableRun } from "./resumable-run";
import { processWithResilience } from "./utils/concurrency";

const ids = () => queuedRepositories("u1").map((entry) => entry.id);

afterEach(() => resetRepositoryQueueForTests());

describe("the queue", () => {
  test("keeps the order repositories were queued in, per user", () => {
    queueRepositories("u1", ["a", "b", "c"], "sync");
    queueRepositories("u2", ["z"], "mirror");
    expect(queuedRepositories("u1")).toEqual([
      { id: "a", kind: "sync" },
      { id: "b", kind: "sync" },
      { id: "c", kind: "sync" },
    ]);
    expect(queuedRepositories("u2")).toEqual([{ id: "z", kind: "mirror" }]);
    expect(queuedRepositories("nobody")).toEqual([]);
  });

  test("a repository leaves when work on it starts, the rest when the batch ends", () => {
    const end = queueRepositories("u1", ["a", "b", "c"], "sync");
    leaveRepositoryQueue("u1", "a");
    expect(ids()).toEqual(["b", "c"]);
    end();
    end();
    expect(ids()).toEqual([]);
  });

  test("a repository two batches wait for stays until both are done with it", () => {
    const first = queueRepositories("u1", ["a", "b"], "sync");
    const second = queueRepositories("u1", ["b", "c"], "sync");
    first();
    expect(ids()).toEqual(["b", "c"]);
    second();
    expect(ids()).toEqual([]);
  });

  test("moves a group in queue order and preserves shared entries and other users", () => {
    const first = queueRepositories("u1", ["a", "b", "c", "d"], "sync");
    const second = queueRepositories("u1", ["b", "e"], "mirror");
    queueRepositories("u2", ["a", "b"], "sync");
    leaveRepositoryQueue("u1", "c");
    expect(moveInQueue("u1", ["d", "b", "c", "b", "missing"], "first")).toBe(2);
    expect(ids()).toEqual(["b", "d", "a", "e"]);
    expect(moveInQueue("u1", ["e", "b", "d"], "last")).toBe(3);
    expect(ids()).toEqual(["a", "b", "d", "e"]);
    expect(moveInQueue("u1", ["c"], "first")).toBe(0);
    expect(moveInQueue("nobody", ["b"], "last")).toBe(0);
    expect(queuedRepositories("u2").map(entry => entry.id)).toEqual(["a", "b"]);
    first();
    expect(queuedRepositories("u1")).toEqual([{ id: "b", kind: "sync" }, { id: "e", kind: "mirror" }]);
    second();
    expect(ids()).toEqual([]);
  });

  test("a batch follows the shared order, then takes ids another run removed exactly once", () => {
    queueRepositories("u1", ["other", "b", "a", "c"], "sync");
    const pickNext = createQueuePicker("u1", ["a", "b", "c"]);
    expect(pickNext()).toBe(1);
    leaveRepositoryQueue("u1", "a");
    expect(pickNext()).toBe(2);
    expect(pickNext()).toBe(0);
    expect(ids()).toEqual(["other"]);
  });

  test("ignores a missing user or an empty list", () => {
    queueRepositories(undefined, ["a"], "sync")();
    queueRepositories("u1", [], "sync")();
    leaveRepositoryQueue(null, "a");
    expect(ids()).toEqual([]);
  });
});

describe("batches", () => {
  test("a Sync, Mirror or Retry batch queues what it has not started and leaves nothing behind", async () => {
    const seen: string[][] = [];
    await processWithResilience(
      ["a", "b", "c"],
      async (id) => {
        seen.push(ids());
        return id;
      },
      { userId: "u1", jobType: "sync", getItemId: (id) => id, getItemName: (id) => id, concurrencyLimit: 1, maxRetries: 0 }
    );
    expect(seen).toEqual([["b", "c"], ["c"], []]);
    expect(ids()).toEqual([]);
  });

  test("a batch that fails partway leaves nothing queued", async () => {
    const error = console.error;
    console.error = () => {};
    try {
      await processWithResilience(
        ["a", "b", "c"],
        async (id) => {
          if (id === "a") throw new Error("boom");
          return id;
        },
        { userId: "u1", jobType: "mirror", getItemId: (id) => id, getItemName: (id) => id, concurrencyLimit: 1, maxRetries: 0 }
      ).catch(() => undefined);
    } finally {
      console.error = error;
    }
    expect(ids()).toEqual([]);
  });

  test("a scheduled run queues its repositories until it finishes", async () => {
    const run = await startResumableRun({ userId: "u1", jobType: "sync", itemIds: ["x", "y"], message: "Scheduled sync" });
    expect(ids()).toEqual(["x", "y"]);
    leaveRepositoryQueue("u1", "x");
    await run.done("x");
    expect(ids()).toEqual(["y"]);
    await run.finish("Scheduled sync handled 1 of 2 repositories");
    expect(ids()).toEqual([]);
  });
});

describe("repository pool", () => {
  const options = {
    userId: "u1",
    jobType: "sync" as const,
    getItemId: (id: string) => id,
    getItemName: (id: string) => id,
    concurrencyLimit: 2,
    maxRetries: 0,
  };

  test("a free slot takes the new front immediately while a slow repository is still running", async () => {
    const slow = Promise.withResolvers<void>();
    const starts: string[] = [];
    const progress: number[] = [];
    let active = 0;
    let peak = 0;
    const results = await processWithResilience(["a", "b", "c", "d"], async (id) => {
      starts.push(id);
      peak = Math.max(peak, ++active);
      if (id === "a") await slow.promise;
      if (id === "b") moveInQueue("u1", ["d"], "first");
      if (id === "d") slow.resolve();
      active--;
      return id;
    }, { ...options, onProgress: (completed) => progress.push(completed) });

    expect(starts).toEqual(["a", "b", "d", "c"]);
    expect(peak).toBe(2);
    expect(results).toEqual(["a", "b", "c", "d"]);
    expect(progress).toEqual([1, 2, 3, 4]);
    expect(ids()).toEqual([]);
  });

  test("a rate limit clears the rest of this batch while preserving other claims", async () => {
    queueRepositories("u1", ["other"], "mirror");
    const starts: string[] = [];
    const work = processWithResilience(["a", "b", "c"], async (id) => {
      starts.push(id);
      queueRepositories("u1", ["c"], "sync");
      throw Object.assign(new Error("Too many requests"), { status: 429 });
    }, { ...options, concurrencyLimit: 1, maxRetries: 2 });
    await expect(work).rejects.toMatchObject({ name: "RateLimitedBatchError", results: [] });
    expect(starts).toEqual(["a"]);
    expect(ids()).toEqual(["other", "c"]);
  });

  test("a retry holds its slot and a missing id still reaches the dispatcher", async () => {
    const attempts: string[] = [];
    const results = await processWithResilience(["a", "b", "c"], async (id) => {
      attempts.push(id);
      if (attempts.length === 1) {
        leaveRepositoryQueue("u1", "b");
        throw new Error("try again");
      }
      return id;
    }, { ...options, concurrencyLimit: 1, maxRetries: 1 });
    expect(attempts).toEqual(["a", "a", "c", "b"]);
    expect(results).toEqual(["a", "b", "c"]);
    expect(ids()).toEqual([]);
  });
});

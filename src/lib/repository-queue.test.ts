/**
 * The repositories waiting in a batch (#733): queued when the batch starts,
 * out when work on them starts, and nothing left once the batch ends.
 */
import { afterEach, describe, expect, test } from "bun:test";
import {
  leaveRepositoryQueue,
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

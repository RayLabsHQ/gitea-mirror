import { describe, expect, test } from "bun:test";
import {
  currentLogRepository,
  outsideRepositoryLog,
  repositoryTag,
  currentRepositoryPreviousStatus,
  withRepositoryLog,
} from "./log-context";

describe("repository log context (#652)", () => {
  test("follows the work through awaits and timers, and ends with it", async () => {
    const seen = await withRepositoryLog("bar/foo", async () => {
      const before = currentLogRepository();
      await new Promise((resolve) => setTimeout(resolve, 1));
      const afterTimer = await new Promise((resolve) => setTimeout(() => resolve(currentLogRepository()), 1));
      return [before, afterTimer, currentLogRepository()];
    });
    expect(seen).toEqual(["bar/foo", "bar/foo", "bar/foo"]);
    expect(currentLogRepository()).toBeUndefined();
  });

  test("two repositories at once each keep their own", async () => {
    const run = (name: string) =>
      withRepositoryLog(name, async () => {
        const seen: Array<string | undefined> = [];
        for (let i = 0; i < 3; i++) {
          await new Promise((resolve) => setTimeout(resolve, i));
          seen.push(currentLogRepository());
        }
        return seen;
      });
    expect(await Promise.all([run("a/one"), run("b/two")])).toEqual([
      ["a/one", "a/one", "a/one"],
      ["b/two", "b/two", "b/two"],
    ]);
  });

  test("an inner repository wins until its work ends, and outside clears it", () => {
    withRepositoryLog("org/outer", () => {
      expect(withRepositoryLog("org/inner", () => currentLogRepository())).toBe("org/inner");
      expect(outsideRepositoryLog(() => currentLogRepository())).toBeUndefined();
      expect(currentLogRepository()).toBe("org/outer");
    });
  });

  test("no name means no context", () => {
    expect(withRepositoryLog(undefined, () => currentLogRepository())).toBeUndefined();
    expect(withRepositoryLog("  ", () => currentLogRepository())).toBeUndefined();
  });

  test("the tag is left out when the message names the repository already, in any case", () => {
    withRepositoryLog("Bar/Foo", () => {
      expect(repositoryTag("[Pull Requests] Could not sync PR #18174")).toBe("[Bar/Foo] ");
      expect(repositoryTag("[Discussions] bar/foo: 3 listed")).toBe("");
    });
    expect(repositoryTag("[Scheduler] started")).toBe("");
  });

  test("the status before the work is known inside it only", () => {
    expect(withRepositoryLog("x/y", () => currentRepositoryPreviousStatus(), "failed")).toBe("failed");
    expect(withRepositoryLog("x/y", () => currentRepositoryPreviousStatus())).toBeUndefined();
    expect(currentRepositoryPreviousStatus()).toBeUndefined();
  });

  test("every copy of the module shares one store", () => {
    const store = (globalThis as any)[Symbol.for("gitea-mirror.log-context")];
    expect(withRepositoryLog("x/y", () => store.getStore()?.repository)).toBe("x/y");
  });
});

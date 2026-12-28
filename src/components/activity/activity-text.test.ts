import { describe, expect, test } from "bun:test";
import { createTranslator } from "use-intl/core";
import { getMessages } from "@/i18n/messages";
import type { ActivityRow, ActivityRunSummary } from "@/types/activities";
import { activityBadge, activityDuration, activityLine, activityPercent, activitySubject, activityTitle, formatElapsed, runRepositories, statusChange } from "./activity-text";
import { mergeNewestPage, rowsToRefresh } from "./useActivityRows";

const t = createTranslator({ locale: "en", messages: getMessages("en"), namespace: "activity" }) as unknown as Parameters<typeof activityTitle>[1];
const label = (status: string) => status;

const row = (values: Partial<ActivityRow>): ActivityRow => ({
  id: "1", userId: "u", status: "synced", message: "message", timestamp: new Date(0), jobType: "sync", completedItems: 0, inProgress: false, ...values,
});
const run = (values: Partial<ActivityRunSummary>): ActivityRunSummary => ({
  total: 24, done: 24, failed: 0, failedNames: [], warnings: 0, pulled: 0, unchanged: 0, mirrored: 0, heldBack: 0, ...values,
});

describe("what a row says", () => {
  test("a scheduled run names what failed", () => {
    const activity = row({
      kind: "sync", trigger: "schedule", status: "failed", run: run({ failed: 5, failedNames: ["a", "b", "c"], pulled: 6, unchanged: 13 }),
    });
    expect(activityTitle(activity, t)).toBe("Scheduled sync");
    expect(activitySubject(activity, t)).toBe("24 repositories");
    expect(activityLine(activity, t)).toBe("a, b, c and 2 more failed. 6 updated, 13 had no new pushes.");
    expect(activityBadge(activity, t, label)).toMatchObject({ label: "5 failed", variant: "destructive" });
  });

  test("a scheduled run says how many it left out (#875)", () => {
    const activity = row({ kind: "sync", trigger: "schedule", run: run({ pulled: 6, unchanged: 18, skipped: 240 }) });
    expect(activityLine(activity, t)).toBe("6 updated, 18 had no new pushes, 240 unchanged.");
    expect(activityLine({ ...activity, status: "syncing", inProgress: true, run: run({ done: 6, skipped: 240 }) }, t)).toBe("6 of 24 done");
  });

  test("an organization's run only knows the repositories it got to, and a run can wait (#867)", () => {
    const activity = row({
      kind: "mirror", trigger: "user", status: "mirroring", inProgress: true, startedAt: new Date(0), run: run({ total: 8, done: 8, totalOpen: true }),
    });
    expect(activityLine(activity, t)).toBe("8 done so far, started by you");
    expect(activityPercent(activity)).toBeNull();
    const waiting = { ...activity, waiting: true as const };
    expect(activityLine(waiting, t)).toBe("Waiting for another job to finish");
    expect(activityBadge(waiting, t, label).label).toBe(label("queued"));
    expect(activityPercent(waiting)).toBeNull();
    expect(activityDuration(waiting, 5000)).toBeNull();
  });

  test("a run going on says how far it is", () => {
    const activity = row({ kind: "sync", trigger: "user", status: "syncing", inProgress: true, run: run({ total: 4, done: 1 }) });
    expect(activityLine(activity, t)).toBe("1 of 4 done, started by you");
    expect(activityPercent(activity)).toBe(25);
    expect(activityPercent({ ...activity, run: run({ total: 1, done: 0 }) })).toBeNull();
    const progress = { step: "pull-requests" as const, done: 3200, total: 18273 };
    expect(activityLine({ ...activity, run: run({ total: 1, done: 0 }), progress }, t)).toBe("Pull requests: 3,200 of 18,273");
    expect(activityLine({ ...activity, run: run({ total: 1, done: 0 }) }, t)).toBe("In progress, started by you");
    expect(activityBadge(activity, t, label).label).toBe("syncing");
  });

  test("a started entry that was never followed up does not look like it is still going (#610)", () => {
    expect(activityBadge(row({ kind: "mirror", status: "mirroring" }), t, label).label).toBe("Started");
  });

  test("a failed entry says why, without the words around it", () => {
    const details = "Repository demo failed to mirror. Error: HTTP 403\n  Forbidden";
    expect(activityLine(row({ kind: "mirror", status: "failed", details }), t)).toBe("HTTP 403 Forbidden");
  });

  test("an entry from before kinds were kept shows its message", () => {
    expect(activityTitle(row({ message: "Something happened" }), t)).toBe("Something happened");
  });
});

test("how long it took", () => {
  const startedAt = new Date(1000);
  expect(activityDuration({ startedAt, completedAt: new Date(4000), inProgress: false }, 9000)).toBe(3000);
  expect(activityDuration({ startedAt, inProgress: true }, 9000)).toBe(8000);
  expect(activityDuration({ startedAt, inProgress: false }, 9000)).toBeNull();
  expect(formatElapsed(400, "en")).toBe("1s");
  expect(formatElapsed(206_000, "en")).toBe("3m 26s");
  expect(formatElapsed(3_840_000, "en")).toBe("1h 4m");
});

test("an opened run lists what failed first, and each repository once", () => {
  const entry = (id: string, repositoryId: string | undefined, status: ActivityRow["status"]) =>
    row({ id, repositoryId, repositoryName: repositoryId, status });
  const list = runRepositories([
    entry("7", "zeta", "failed"),
    entry("6", "beta", "synced"),
    entry("5", "alpha", "synced"),
    entry("4", "beta", "warning"),
    entry("3", "alpha", "syncing"),
    entry("2", undefined, "synced"),
  ]);
  expect(list.map(({ key, also }) => [key, also.length])).toEqual([["zeta", 0], ["beta", 1], ["alpha", 0]]);
});

test("a repository's status before a run and after it (#835)", () => {
  const entry = (status: ActivityRow["status"], previousStatus?: ActivityRow["previousStatus"]) =>
    row({ kind: "sync", repositoryId: "alpha", status, previousStatus });
  const change = (...entries: ActivityRow[]) => statusChange(runRepositories(entries)[0]!);
  expect(change(entry("synced", "failed"), entry("syncing"))).toEqual({ before: "failed", after: "synced" });
  expect(change(entry("synced", "synced"))).toEqual({ before: "synced", after: "synced" });
  // The second try found it failed; before the run it was synced.
  expect(change(entry("mirrored", "failed"), entry("failed", "synced"))).toEqual({ before: "synced", after: "mirrored" });
  // The first try could not tell, so the second one's "failed" is not from before the run.
  expect(change(entry("synced", "failed"), entry("failed"))).toBeNull();
  expect(change(entry("failed", "failed"), entry("failed", "failed"), entry("failed"))).toBeNull();
  // A snapshot that failed on the way is not a try.
  expect(change(entry("synced", "synced"), { ...entry("failed"), kind: "snapshot" })).toEqual({ before: "synced", after: "synced" });
  // An old entry, and a pause after a failed try: neither says what it ended as.
  expect(change(entry("synced"))).toBeNull();
  expect(change(entry("warning"), entry("failed", "synced"))).toBeNull();
});

test("a refresh reaches down to the last row that can still change", () => {
  const list = (count: number, running?: number) =>
    Array.from({ length: count }, (_, i) => ({ id: String(i), status: "synced", inProgress: i === running }) as ActivityRow);
  expect(rowsToRefresh([], false)).toBe(50);
  expect(rowsToRefresh(list(150), false)).toBe(50);
  expect(rowsToRefresh(list(150, 60), false)).toBe(100);
  expect(rowsToRefresh(list(150), true)).toBe(200);
  expect(rowsToRefresh(list(3000), true)).toBe(1000);
});

test("a refresh keeps the pages below the newest one, and reports a gap", () => {
  const rows = (...ids: string[]) => ids.map((id) => row({ id }));
  const ids = (list: ActivityRow[] | null) => list?.map(({ id }) => id);
  expect(ids(mergeNewestPage(rows("3", "2", "1"), { activities: rows("4", "3"), nextCursor: "x" }))).toEqual(["4", "3", "2", "1"]);
  // A row that no longer matches the filters goes.
  expect(ids(mergeNewestPage(rows("3", "2", "1"), { activities: rows("4", "2"), nextCursor: "x" }))).toEqual(["4", "2", "1"]);
  expect(ids(mergeNewestPage(rows("3", "2"), { activities: rows("2"), nextCursor: null }))).toEqual(["2"]);
  expect(mergeNewestPage(rows("1"), { activities: rows("9", "8"), nextCursor: "x" })).toBeNull();
});

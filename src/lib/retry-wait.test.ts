import { describe, expect, it } from "bun:test";
import {
  capRetryWaits,
  describeRetryWait,
  isRetryDue,
  noteRetryFailure,
  parseRetryWaits,
  retryWaitMs,
  type RetryWaits,
} from "./retry-wait";
import { parseRepositoryMetadataState, serializeRepositoryMetadataState, createDefaultMetadataState } from "./metadata-state";

const HOUR = 60 * 60 * 1000;
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();

describe("retry waits (#701)", () => {
  it("doubles from an hour up to a day", () => {
    expect([1, 2, 3, 4, 5, 6, 7, 50].map((n) => retryWaitMs(n) / HOUR)).toEqual([1, 2, 4, 8, 16, 24, 24, 24]);
    expect(retryWaitMs(0)).toBe(HOUR);
    expect(retryWaitMs(Number.NaN)).toBe(HOUR);
    expect([1, 2, 6].map(describeRetryWait)).toEqual(["1 hour", "2 hours", "1 day"]);
  });

  it("is due without a wait, after it, a few minutes early, or once the item changed", () => {
    const now = new Date();
    expect(isRetryDue(undefined, now)).toBe(true);
    expect(isRetryDue({ attempts: 1, failedAt: ago(30 * 60 * 1000) }, now)).toBe(false);
    expect(isRetryDue({ attempts: 1, failedAt: ago(55 * 60 * 1000) }, now)).toBe(true);
    expect(isRetryDue({ attempts: 3, failedAt: ago(3 * HOUR) }, now)).toBe(false);
    expect(isRetryDue({ attempts: 3, failedAt: ago(3 * HOUR) }, now, ago(HOUR))).toBe(true);
    expect(isRetryDue({ attempts: 3, failedAt: ago(3 * HOUR) }, now, ago(4 * HOUR))).toBe(false);
    expect(isRetryDue({ attempts: 1, failedAt: "not a date" }, now)).toBe(true);
  });

  it("counts failures in a row", () => {
    const waits: RetryWaits = {};
    const now = new Date();
    expect(noteRetryFailure(waits, 5, now)).toEqual({ attempts: 1, failedAt: now.toISOString() });
    expect(noteRetryFailure(waits, "5", now).attempts).toBe(2);
  });

  it("reads back only sound entries and keeps the newest when there are too many", () => {
    expect(parseRetryWaits(undefined)).toBeUndefined();
    expect(parseRetryWaits([])).toBeUndefined();
    expect(
      parseRetryWaits({ "1": { attempts: 2, failedAt: ago(0) }, "2": { attempts: 0, failedAt: ago(0) }, "3": { attempts: 1 }, "4": null })
    ).toEqual({ "1": { attempts: 2, failedAt: expect.any(String) } });
    const many: RetryWaits = {};
    for (let i = 0; i < 1005; i++) many[String(i)] = { attempts: 1, failedAt: ago((1005 - i) * 1000) };
    const capped = capRetryWaits(many)!;
    expect(Object.keys(capped)).toHaveLength(1000);
    expect(capped["0"]).toBeUndefined();
    expect(capped["1004"]).toBeDefined();
    expect(capRetryWaits({})).toBeUndefined();
  });

  it("survives a round trip through the stored metadata state", () => {
    const state = createDefaultMetadataState();
    const failedAt = ago(HOUR);
    state.syncCursors.pullRequests = { lastPassStartedAt: failedAt, lastFullPassStartedAt: failedAt, retryWaits: { "5": { attempts: 2, failedAt } } };
    state.passProgress.issues = { mode: "full", startedAt: failedAt, done: [[1, 3]], retryWaits: { "7": { attempts: 1, failedAt } } };
    state.uploadsRetry = { issues: [4], comments: [9], waits: { i4: { attempts: 1, failedAt }, c9: { attempts: 3, failedAt } } };
    const back = parseRepositoryMetadataState(serializeRepositoryMetadataState(state));
    expect(back.syncCursors.pullRequests!.retryWaits).toEqual({ "5": { attempts: 2, failedAt } });
    expect(back.passProgress.issues!.retryWaits).toEqual({ "7": { attempts: 1, failedAt } });
    expect(back.uploadsRetry).toEqual(state.uploadsRetry);

    // State written before #701 has no waits and still reads.
    const old = parseRepositoryMetadataState(JSON.stringify({ uploadsRetry: { issues: [4], comments: [] } }));
    expect(old.uploadsRetry).toEqual({ issues: [4], comments: [] });
  });
});

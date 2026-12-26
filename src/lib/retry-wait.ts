/**
 * Waits between tries of an item that keeps failing (#701).
 *
 * An issue or pull request that failed, a pull request issue GitHub did not
 * give everything for, or an upload that could not be copied used to be tried
 * again on every sync. With hourly syncs, one that keeps failing cost the same
 * requests 24 times a day. Now each failure in a row doubles the wait before
 * the next try: 1 hour, 2, 4, 8, 16, then once a day. An item that changed on
 * the source since it last failed is tried right away, since the change may be
 * what it needed.
 */

/** One item that keeps failing: how many times in a row, and when it last did. */
export interface RetryWait {
  attempts: number;
  failedAt: string;
  /** What failed, as short fingerprints, so the same failure is not reported as new again (#852). */
  failures?: string[];
  /** Gitea kept an older full description, which itself does not show that it is behind (#867). */
  stale?: true;
}

/** Waits by item: a GitHub number, or a prefixed id where kinds share a map. */
export type RetryWaits = Record<string, RetryWait>;

const HOUR_MS = 60 * 60 * 1000;
export const RETRY_WAIT_FIRST_MS = HOUR_MS;
export const RETRY_WAIT_MAX_MS = 24 * HOUR_MS;

/** A sync that starts a few minutes before the wait ends still counts as on time. */
const RETRY_WAIT_SLACK_MS = 10 * 60 * 1000;

/** How many waits one map keeps; the oldest failures are dropped first. */
export const MAX_RETRY_WAITS = 1000;

/** How many failures one item remembers. */
const MAX_FAILURES_PER_ITEM = 100;

/** The wait after `attempts` failures in a row. */
export function retryWaitMs(attempts: number): number {
  const n = Number.isFinite(attempts) ? Math.max(1, Math.floor(attempts)) : 1;
  return Math.min(RETRY_WAIT_FIRST_MS * 2 ** Math.min(n - 1, 10), RETRY_WAIT_MAX_MS);
}

/** When the item may be tried again, in milliseconds. */
export function retryDueAt(wait: RetryWait): number {
  return Date.parse(wait.failedAt) + retryWaitMs(wait.attempts);
}

/**
 * Whether an item may be tried in this run: it has no wait, its wait is over,
 * or it changed on the source after it last failed.
 */
export function isRetryDue(wait: RetryWait | undefined, now: Date, changedAt?: string | null): boolean {
  if (!wait) return true;
  const failedMs = Date.parse(wait.failedAt);
  if (!Number.isFinite(failedMs)) return true;
  const changedMs = changedAt ? Date.parse(changedAt) : NaN;
  if (Number.isFinite(changedMs) && changedMs > failedMs) return true;
  return now.getTime() >= retryDueAt(wait) - RETRY_WAIT_SLACK_MS;
}

/** Record one more failure in a row for `key`. */
export function noteRetryFailure(waits: RetryWaits, key: string | number, now: Date, failures?: string[]): RetryWait {
  const id = String(key);
  const wait: RetryWait = { attempts: (waits[id]?.attempts ?? 0) + 1, failedAt: now.toISOString() };
  if (failures?.length) wait.failures = failures.slice(0, MAX_FAILURES_PER_ITEM);
  waits[id] = wait;
  return wait;
}

/** The wait in words, for a log line: "1 hour", "4 hours", "1 day". */
export function describeRetryWait(attempts: number): string {
  const hours = Math.round(retryWaitMs(attempts) / HOUR_MS);
  if (hours >= 24) return "1 day";
  return hours === 1 ? "1 hour" : `${hours} hours`;
}

/** Stored waits, checked; undefined when there are none. */
export function parseRetryWaits(raw: unknown): RetryWaits | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const entries: Array<[string, RetryWait]> = [];
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!value || typeof value !== "object") continue;
    const { attempts, failedAt, failures, stale } = value as { attempts?: unknown; failedAt?: unknown; failures?: unknown; stale?: unknown };
    if (typeof attempts !== "number" || !Number.isInteger(attempts) || attempts < 1) continue;
    if (typeof failedAt !== "string" || !Number.isFinite(Date.parse(failedAt))) continue;
    const known = Array.isArray(failures) ? failures.filter((f): f is string => typeof f === "string") : [];
    entries.push([key, { attempts, failedAt, ...(known.length > 0 ? { failures: known } : {}), ...(stale === true ? { stale } : {}) }]);
  }
  return entries.length > 0 ? capRetryWaits(Object.fromEntries(entries)) : undefined;
}

/** Waits to store: undefined when empty, and at most the newest MAX_RETRY_WAITS. */
export function capRetryWaits(waits: RetryWaits): RetryWaits | undefined {
  const entries = Object.entries(waits);
  if (entries.length === 0) return undefined;
  if (entries.length <= MAX_RETRY_WAITS) return { ...waits };
  entries.sort((a, b) => Date.parse(b[1].failedAt) - Date.parse(a[1].failedAt));
  return Object.fromEntries(entries.slice(0, MAX_RETRY_WAITS));
}

/**
 * In-memory gate for source rate limits (issue #437).
 *
 * A GitHub primary rate limit resets at a fixed time that can be close to an
 * hour away. Sleeping through that window inside an Octokit request holds the
 * scheduler lock for the whole run, and every following tick logs "Scheduler
 * is already running, skipping this cycle" until the process restarts.
 *
 * The throttle handler records the reset here and fails the request instead of
 * sleeping. The scheduler reads the gate between batches and between
 * repositories, ends the run early and schedules the next one just after the
 * reset, so nothing is stuck and the lock is released as usual.
 *
 * The state is process local on purpose: it is a coordination hint for the
 * work running right now, not durable state. RateLimitManager
 * (src/lib/rate-limit-manager.ts) still persists the per-user numbers.
 */

import { formatLogTime } from "@/lib/log-time";

/**
 * Longest wait a request may sleep through inside the throttling plugin.
 * A primary rate limit resets at a fixed time that is often tens of minutes
 * away; sleeping that long inside the request holds the scheduler lock for the
 * whole run (issue #437), so anything longer is handed to the rate limit gate
 * and the request fails fast instead.
 */
export const RATE_LIMIT_FAST_FAIL_THRESHOLD_SECONDS = 120;

/** Gate key for clients built without a user, such as tokenless public sources. */
export const TOKENLESS_RATE_LIMIT_KEY = "anonymous";

/** Reset time (epoch ms) per key, for the keys that are currently limited. */
const resetTimesByKey = new Map<string, number>();

/**
 * The gate key for a user. Clients created without a userId share one key, so
 * a tokenless source that runs into the anonymous limit still pauses.
 */
export function rateLimitGateKey(userId?: string | null): string {
  const trimmed = typeof userId === "string" ? userId.trim() : "";
  return trimmed === "" ? TOKENLESS_RATE_LIMIT_KEY : trimmed;
}

/**
 * GraphQL, used for discussions (#632), has a budget of its own. When it runs
 * out only GraphQL requests wait, on this key; REST work goes on.
 */
export function graphqlRateLimitKey(key: string): string {
  return `${key}:graphql`;
}

/** Whether a request goes to GitHub's GraphQL endpoint. */
export function isGraphqlRoute(url: string): boolean {
  return /(^|\/)graphql(\?|$)/.test(url);
}

/**
 * Record that this key is rate limited until `resetAt`. A reset that is
 * further out than the one already recorded wins: two endpoints can report
 * different windows and the work has to wait for the later one.
 */
export function markRateLimited(key: string, resetAt: Date | number): void {
  const resetMs = resetAt instanceof Date ? resetAt.getTime() : resetAt;
  if (!Number.isFinite(resetMs)) {
    return;
  }

  const current = resetTimesByKey.get(key);
  if (current !== undefined && current >= resetMs) {
    return;
  }

  resetTimesByKey.set(key, resetMs);
}

/**
 * The reset time while the key is still rate limited, otherwise null. A reset
 * that has passed is forgotten on read, so the gate opens on its own.
 */
export function rateLimitedUntil(key: string, now: Date = new Date()): Date | null {
  const resetMs = resetTimesByKey.get(key);
  if (resetMs === undefined) {
    return null;
  }

  if (resetMs <= now.getTime()) {
    resetTimesByKey.delete(key);
    return null;
  }

  return new Date(resetMs);
}

/** Open the gate for one key, for example after a request came back with budget left. */
export function clearRateLimit(key: string): void {
  resetTimesByKey.delete(key);
}

/** Open the gate for every key. Used by tests and by a full restart of the scheduler. */
export function clearAllRateLimits(): void {
  resetTimesByKey.clear();
}

/**
 * Whether an error is a rate limit refusal from the source.
 *
 * Octokit raises 403 with "rate limit" in the message for the primary and
 * secondary limits and 429 for too many requests. Callers in between re-throw
 * some of those with only the message (gitea.ts wraps mirror failures in a
 * plain Error), so the message alone has to be enough when no status survived.
 */
export function isRateLimitError(error: unknown): boolean {
  if (!error) {
    return false;
  }

  const candidate = error as { status?: unknown; response?: { status?: unknown }; message?: unknown };
  const rawStatus = candidate.status ?? candidate.response?.status;
  const status = typeof rawStatus === "number" ? rawStatus : undefined;

  if (status === 429) {
    return true;
  }

  const message =
    typeof candidate.message === "string" ? candidate.message : String(error);
  const mentionsRateLimit = /rate limit/i.test(message);

  if (!mentionsRateLimit) {
    return false;
  }

  // With a status attached, only the ones GitHub uses of the phrase count;
  // GraphQL says it with a 200.
  // Without one the error has been re-thrown along the way, and the message is
  // all that is left to go on.
  return status === undefined || status === 403 || status === 200;
}

/**
 * The error a gated request fails with before anything is sent. Shaped like
 * Octokit's own primary rate limit refusal (status 403, "rate limit" in the
 * message) so every existing `isRateLimitError` check treats it the same.
 */
export class RateLimitPausedError extends Error {
  readonly status = 403;
  readonly resetAt: Date;

  constructor(resetAt: Date, endpoint?: string) {
    super(
      `GitHub API rate limit exceeded; requests are paused until ${formatLogTime(resetAt)}` +
        (endpoint ? ` (not sent: ${endpoint})` : "")
    );
    this.name = "RateLimitPausedError";
    this.resetAt = resetAt;
  }
}

/**
 * Endpoints that never count against the limit and are needed to learn when
 * it opens again. Everything else is held while the gate is closed.
 */
const GATE_EXEMPT_ROUTES = [/\/rate_limit(\?|$)/];

export interface RateLimitGateOptions {
  /** Gate key of this client, from rateLimitGateKey(). */
  key: string;
  /**
   * A closed gate that opens again within this many milliseconds is waited
   * out inside the request instead of failing it, so a short primary or
   * secondary limit stays invisible to the caller. Longer waits fail at once.
   */
  maxWaitMs: number;
  /** Injectable for tests. */
  sleep?: (ms: number) => Promise<void>;
  now?: () => Date;
}

/**
 * Hold one request while the gate is closed: a reset within `maxWaitMs` is
 * waited out, a longer one throws RateLimitPausedError before anything is sent.
 */
export async function waitForRateLimitGate(
  options: RateLimitGateOptions,
  endpoint: string
): Promise<void> {
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const now = options.now ?? (() => new Date());

  const until = rateLimitedUntil(options.key, now());
  if (!until) return;

  const waitMs = until.getTime() - now().getTime();
  if (waitMs > options.maxWaitMs) {
    throw new RateLimitPausedError(until, endpoint);
  }
  // Small cushion: GitHub's reset is second precision.
  await sleep(waitMs + 1000);
}

/**
 * When a raw GitHub response says the request was refused for a rate limit, the
 * time it can be sent again, otherwise null. For the few requests that go around
 * Octokit, whose throttle handler reads this for everything else.
 *
 * Both limits answer 403 or 429: a secondary limit sends retry-after, a primary
 * one sends x-ratelimit-remaining: 0 with x-ratelimit-reset. A 403 with neither
 * is a permission failure, and a bare 429 gets the minute GitHub asks for.
 */
export function rateLimitResetFromResponse(
  response: Pick<Response, "status" | "headers">,
  now: Date = new Date()
): Date | null {
  if (response.status !== 403 && response.status !== 429) {
    return null;
  }

  const retryAfter = Number(response.headers.get("retry-after"));
  if (Number.isFinite(retryAfter) && retryAfter > 0) {
    return new Date(now.getTime() + retryAfter * 1000);
  }

  if (response.headers.get("x-ratelimit-remaining") === "0") {
    const reset = Number(response.headers.get("x-ratelimit-reset"));
    if (Number.isFinite(reset) && reset > 0) {
      return new Date(reset * 1000);
    }
  }

  return response.status === 429 ? new Date(now.getTime() + 60_000) : null;
}

/**
 * GitHub's rate limit refusals go on after the first sentence with a support
 * note, the request ID, a terms of service paragraph and two links (#646).
 * Only the start says what happened, so cut the message there. Other messages
 * are returned as they are.
 */
export function shortenGitHubMessage(message: string): string {
  const cut = message.search(/\s+If you reach out to GitHub Support|\s+For more on scraping GitHub/);
  return cut === -1 ? message : message.slice(0, cut);
}

/** Shorten a GitHub error's message in place (see shortenGitHubMessage). */
function shortenErrorMessage(error: unknown): void {
  if (!(error instanceof Error)) return;
  const short = shortenGitHubMessage(error.message);
  if (short === error.message) return;
  try {
    error.message = short;
  } catch {
    // A frozen error keeps its message.
  }
}

/**
 * Hold every request of an Octokit client while its gate is closed
 * (issue #437, second report).
 *
 * The throttle handler records a reset time when a request is refused, but
 * on its own that only affects the one request: every other call queued in
 * the same run still went to GitHub and came back 403, and the retry helper
 * sent each of them three more times. GitHub counts requests made while
 * limited toward abuse detection, and one reporter's account was suspended
 * that way. This wrap runs before the network: a closed gate either waits
 * (short reset) or throws (long reset), and nothing leaves the process.
 */
export function installRateLimitGate(octokit: unknown, options: RateLimitGateOptions): void {
  const hook = (octokit as { hook?: { wrap?: unknown } })?.hook;
  if (typeof hook?.wrap !== "function") return;

  (hook.wrap as (name: string, wrapper: (request: any, requestOptions: any) => Promise<any>) => void)(
    "request",
    async (request, requestOptions) => {
      const url = String(requestOptions?.url ?? "");
      if (GATE_EXEMPT_ROUTES.some((route) => route.test(url))) {
        return request(requestOptions);
      }

      const endpoint = `${requestOptions?.method ?? "GET"} ${url}`;
      await waitForRateLimitGate(options, endpoint);
      // A GraphQL request also waits for its own budget; REST never does.
      if (isGraphqlRoute(url)) {
        await waitForRateLimitGate({ ...options, key: graphqlRateLimitKey(options.key) }, endpoint);
      }

      try {
        return await request(requestOptions);
      } catch (error) {
        shortenErrorMessage(error);
        throw error;
      }
    }
  );
}

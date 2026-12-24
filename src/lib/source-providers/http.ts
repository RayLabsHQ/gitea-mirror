/**
 * Small fetch wrapper shared by the GitLab and Gitea adapters.
 *
 * Deliberately built on the global fetch so tests can swap it out, and free
 * of database imports so the adapters stay pure.
 */

import { safeFetch } from "@/lib/utils/outbound-url";

export const DEFAULT_SOURCE_TIMEOUT_MS = 30_000;
/**
 * The longest a request waits for a source's rate limit to reset. GitLab's
 * limits count per minute, so its waits are short; a source that asks for
 * longer stops the run as before, and the next one goes on from there.
 */
export const MAX_RATE_LIMIT_WAIT_MS = 5 * 60_000;
/** The wait when a 429 names none (#830). The limits of sources count per minute. */
const DEFAULT_RATE_LIMIT_WAIT_MS = 60_000;
/** Waits one request goes through before its 429 is given up on. */
const MAX_RATE_LIMIT_WAITS = 5;

export class SourceApiError extends Error {
  constructor(
    message: string,
    public readonly status: number,
    public readonly url: string,
    public readonly body?: string
  ) {
    super(message);
    this.name = "SourceApiError";
  }
}

export function isSourceNotFound(error: unknown): boolean {
  return error instanceof SourceApiError && error.status === 404;
}

/** A source answer larger than the caller reads; the request is aborted. */
export class SourceTooLargeError extends Error {
  constructor(
    public readonly url: string,
    public readonly maxBytes: number
  ) {
    super(`Response from ${url} is larger than ${maxBytes} bytes`);
    this.name = "SourceTooLargeError";
  }
}

export interface SourceFetchInit {
  method?: string;
  headers?: Record<string, string>;
  /** A JSON body, such as a GraphQL query; sent with its Content-Type. */
  json?: unknown;
  timeoutMs?: number;
  /** Statuses the caller expects and handles, logged at debug instead of warn. */
  quietStatuses?: number[];
  /**
   * Follow one redirect to the same host, the answer a renamed or moved
   * repository's old address gets from Gitea, Forgejo and GitLab.
   */
  followSameHostRedirect?: boolean;
}

export interface SourceFetchResult<T> {
  data: T;
  response: Response;
}

/** GET JSON from a source host, throwing SourceApiError on a non-2xx status. */
export async function sourceFetch<T>(
  url: string,
  init: SourceFetchInit = {}
): Promise<SourceFetchResult<T>> {
  const { method = "GET", headers = {}, timeoutMs = DEFAULT_SOURCE_TIMEOUT_MS, quietStatuses = [], json } = init;
  const body = json === undefined ? undefined : JSON.stringify(json);
  const request = (): RequestInit => ({
    method,
    headers: { Accept: "application/json", ...(body === undefined ? {} : { "Content-Type": "application/json" }), ...headers },
    ...(body === undefined ? {} : { body }),
    signal: AbortSignal.timeout(timeoutMs),
  });

  // Source URLs are stored by signed in users, so they go through the same
  // outbound guard as every other user supplied URL: link local and
  // metadata addresses are refused, plain http is pinned to the checked
  // address and redirects are not followed (GHSA-p7w3-46pg-mv6h), except one
  // to the same host when the caller asks for it.
  let target = url;
  let response = await fetchWaitingOutRateLimit(target, request);
  const next = init.followSameHostRedirect && method === "GET" ? sameHostRedirect(target, response) : null;
  if (next) {
    await response.text().catch(() => "");
    target = next;
    response = await fetchWaitingOutRateLimit(target, request);
  }

  if (!response.ok) await failed(response, method, target, quietStatuses);

  if (response.status === 204) {
    return { data: undefined as T, response };
  }

  const data = (await response.json()) as T;
  return { data, response };
}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

/** Where a redirect leads, when it stays on the host it came from. */
function sameHostRedirect(from: string, response: Response): string | null {
  const location = REDIRECT_STATUSES.has(response.status) ? response.headers.get("location") : null;
  if (!location) return null;
  try {
    const next = new URL(location, from);
    return next.origin === new URL(from).origin ? next.toString() : null;
  } catch {
    return null;
  }
}

/**
 * GET a text answer from a source host and hand it over in pieces as it
 * arrives, so a large one is never held whole. More than `maxBytes` aborts
 * the request with SourceTooLargeError; a non-2xx status throws
 * SourceApiError, as sourceFetch does.
 */
export async function sourceFetchText(
  url: string,
  init: SourceFetchInit & { maxBytes: number; onText: (text: string) => void }
): Promise<void> {
  const { headers = {}, timeoutMs = DEFAULT_SOURCE_TIMEOUT_MS, quietStatuses = [], maxBytes, onText } = init;
  // Aborting is what closes the connection; cancelling the reader does not
  // in Bun, and a large answer would keep downloading behind it.
  const abort = new AbortController();
  const response = await fetchWaitingOutRateLimit(url, () => ({
    method: "GET",
    headers: { Accept: "text/plain", ...headers },
    signal: AbortSignal.any([abort.signal, AbortSignal.timeout(timeoutMs)]),
  }));
  if (!response.ok) await failed(response, "GET", url, quietStatuses);

  const tooLarge = () => {
    abort.abort();
    return new SourceTooLargeError(url, maxBytes);
  };
  if (Number(response.headers.get("content-length") ?? 0) > maxBytes) throw tooLarge();
  if (!response.body) return;
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) throw tooLarge();
      onText(decoder.decode(value, { stream: true }));
    }
    onText(decoder.decode());
  } catch (error) {
    abort.abort();
    throw error;
  }
}

/** Hosts whose rate limit is being waited out, and until when. */
const pausedHosts = new Map<string, { until: number; done: Promise<void> }>();
/** When each host's pause was last logged at info; the ones within the hour after go to debug. */
const pauseToldAt = new Map<string, number>();
const PAUSE_TOLD_FOR_MS = 60 * 60_000;
/** When a 429 of each host was last logged at warn; requests that ran next to it go to debug (#830). */
const refusalToldAt = new Map<string, number>();
const REFUSAL_TOLD_FOR_MS = 60_000;

function toldOfRefusal(url: string): boolean {
  const { host } = new URL(url);
  const toldAt = refusalToldAt.get(host);
  if (toldAt !== undefined && Date.now() - toldAt < REFUSAL_TOLD_FOR_MS) return true;
  refusalToldAt.set(host, Date.now());
  return false;
}

/**
 * How long a 429 asks to wait, in milliseconds: Retry-After, in seconds or
 * as a date, or else RateLimit-Reset, which GitLab sends as a Unix time and
 * the IETF draft as seconds from now. Null when it says neither.
 */
export function rateLimitWaitMs(headers: Headers, now = Date.now()): number | null {
  const retryAfter = headers.get("retry-after")?.trim();
  if (retryAfter) {
    if (/^\d+$/.test(retryAfter)) return Number(retryAfter) * 1000;
    const date = Date.parse(retryAfter);
    if (!Number.isNaN(date)) return Math.max(0, date - now);
  }
  for (const name of ["ratelimit-reset", "x-ratelimit-reset"]) {
    const value = headers.get(name)?.trim();
    if (!value || !/^\d+$/.test(value)) continue;
    const seconds = Number(value);
    return seconds > 1_000_000_000 ? Math.max(0, seconds * 1000 - now) : seconds * 1000;
  }
  return null;
}

/**
 * safeFetch, waiting when the source answers 429, unless it says its limit
 * resets later than MAX_RATE_LIMIT_WAIT_MS from now (#735). Every request to that host waits
 * with it, so the rest of a sync goes on after the reset instead of
 * stopping until the next run. Anything else comes back as it is.
 */
async function fetchWaitingOutRateLimit(url: string, init: () => RequestInit): Promise<Response> {
  const host = new URL(url).host;
  for (let waits = 0; ; waits += 1) {
    await rateLimitPauseOver(host);
    const response = await safeFetch(url, init());
    if (response.status !== 429) return response;
    const wait = waitAfterRefusal(host, response.headers, waits);
    if ("gaveUp" in wait) {
      gaveUpBecause.set(response, wait.gaveUp);
      return response;
    }
    // A small answer; reading it releases the connection.
    await response.text().catch(() => "");
    await wait.done;
  }
}

/** Why a 429 was handed back instead of waited out, for its error message. */
const gaveUpBecause = new WeakMap<Response, string>();

/**
 * Wait until no pause holds requests to `host`. Looks again after each one:
 * a request refused meanwhile may have started a longer pause (#830).
 */
export async function rateLimitPauseOver(host: string): Promise<void> {
  for (let pause = pausedHosts.get(host); pause; pause = pausedHosts.get(host)) await pause.done;
}

/**
 * What to do after a 429 from `host` that already waited `waits` times:
 * a pause every request to the host shares, or why waiting is no use.
 */
export function waitAfterRefusal(
  host: string,
  headers: Headers,
  waits: number
): { done: Promise<void> } | { gaveUp: string } {
  if (waits >= MAX_RATE_LIMIT_WAITS) return { gaveUp: `still refused after waiting ${waits} times` };
  const waitMs = rateLimitWaitMs(headers) ?? DEFAULT_RATE_LIMIT_WAIT_MS;
  if (waitMs > MAX_RATE_LIMIT_WAIT_MS) {
    return { gaveUp: `the limit resets in ${Math.ceil(waitMs / 60_000)} minutes, too long to wait for` };
  }
  return { done: pauseHost(host, waitMs + 1000, headers) };
}

/** Hold every request to `host` for `waitMs`, saying so once per pause. */
function pauseHost(host: string, waitMs: number, headers: Headers): Promise<void> {
  const until = Date.now() + waitMs;
  const current = pausedHosts.get(host);
  // Requests that ran in parallel hit the same limit: one pause covers them.
  if (current && current.until >= until - 1000) return current.done;
  const limit = headers.get("ratelimit-limit");
  const unauthenticated = /unauthenticated/i.test(headers.get("ratelimit-name") ?? "");
  const toldAt = pauseToldAt.get(host);
  const told = toldAt !== undefined && Date.now() - toldAt < PAUSE_TOLD_FOR_MS;
  if (!told) pauseToldAt.set(host, Date.now());
  (told ? console.debug : console.log)(
    `[Source] ${host} rate limit reached${limit ? ` (${limit} requests)` : ""}; waiting ${Math.ceil(waitMs / 1000)}s, then going on` +
      (unauthenticated ? `. A token on the source raises the limit.` : "")
  );
  const entry = { until, done: new Promise<void>((resolve) => setTimeout(resolve, waitMs)) };
  pausedHosts.set(host, entry);
  void entry.done.then(() => {
    if (pausedHosts.get(host) === entry) pausedHosts.delete(host);
  });
  return entry.done;
}

export function resetSourceRateLimitsForTests(): void {
  pausedHosts.clear();
  pauseToldAt.clear();
  refusalToldAt.clear();
}

/** Log a failed answer and throw it as SourceApiError. */
async function failed(response: Response, method: string, url: string, quietStatuses: number[]): Promise<never> {
  let body = "";
  try {
    body = await response.text();
  } catch {
    // The status is what matters; the body is only for diagnostics.
  }
  // The body stays on the error for logs and callers that inspect it and
  // never goes into the message, which can reach API clients.
  const gaveUp = gaveUpBecause.get(response);
  const detail = [summarizeErrorBody(body), gaveUp && `gave up, ${gaveUp}`].filter(Boolean).join("; ");
  if (detail) {
    const quiet = quietStatuses.includes(response.status) || (response.status === 429 && toldOfRefusal(url));
    const log = quiet ? console.debug : console.warn;
    log(`[Source] ${method} ${url} failed with status ${response.status}: ${detail}`);
  }
  // A page only a browser gets past. Nothing here can solve it, so say who can (#832).
  const message = isCloudflareCheck(response, body)
    ? `Cloudflare's bot check on ${new URL(url).host} is blocking the API (status ${response.status}). Ask its admin to let /api/ through.`
    : `Request to ${url} failed with status ${response.status}${gaveUp ? ` (${gaveUp})` : ""}`;
  throw new SourceApiError(message, response.status, url, body);
}

function isCloudflareCheck(response: Response, body: string): boolean {
  return (
    response.headers.get("cf-mitigated") === "challenge" ||
    (response.headers.get("server") === "cloudflare" && /<title>Just a moment\.\.\.<\/title>/i.test(body))
  );
}

const HTML_ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };

/**
 * What a failed answer says, short. An HTML page, such as the one Forgejo
 * shows when it crashes or a bot check in front of it, is named by its title
 * rather than logged as markup (#727).
 */
export function summarizeErrorBody(body: string): string {
  if (!body) return "";
  try {
    const parsed = JSON.parse(body) as { message?: unknown; error?: unknown };
    const message = parsed.message ?? parsed.error;
    if (typeof message === "string") return message.slice(0, 200);
  } catch {
    // Not JSON.
  }
  if (/^\s*<(!doctype html|html)[\s>]/i.test(body)) {
    const title = body
      .match(/<title[^>]*>([^<]*)<\/title>/i)?.[1]
      ?.replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (entity, name: string) => {
        if (name[0] !== "#") return HTML_ENTITIES[name.toLowerCase()] ?? entity;
        const code = name[1] === "x" || name[1] === "X" ? Number.parseInt(name.slice(2), 16) : Number(name.slice(1));
        return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : entity;
      })
      .replace(/\s+/g, " ")
      .trim();
    return title ? `an HTML page titled "${title.slice(0, 160)}"` : "an HTML page";
  }
  return body.slice(0, 200);
}

/** Append query parameters, skipping undefined values. */
export function withQuery(
  url: string,
  params: Record<string, string | number | boolean | undefined>
): string {
  const entries = Object.entries(params).filter(
    (entry): entry is [string, string | number | boolean] => entry[1] !== undefined
  );
  if (entries.length === 0) return url;
  const query = entries
    .map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(String(value))}`)
    .join("&");
  return `${url}${url.includes("?") ? "&" : "?"}${query}`;
}

/** Coerce an API timestamp to a Date, falling back to now. */
/** A date from an API field, or undefined when it is missing or unreadable. */
export function toOptionalDate(value: unknown): Date | undefined {
  if (typeof value !== "string" && typeof value !== "number") return undefined;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? undefined : date;
}

export function toDate(value: unknown): Date {
  if (typeof value === "string" || typeof value === "number") {
    const date = new Date(value);
    if (!Number.isNaN(date.getTime())) return date;
  }
  return new Date();
}

/** Strip a trailing ".git" from a repository name segment. */
export function stripGitSuffix(segment: string): string {
  return segment.replace(/\.git$/i, "");
}

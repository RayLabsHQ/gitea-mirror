/**
 * One debug line for each HTTP request the server sends (#780), like the
 * lines Octokit writes for GitHub's API:
 *
 *   DEBUG [acme/tool] GET https://gitea.example.com/api/v1/repos/acme/tool/issues?state=all&limit=50&page=3 - 200 in 85ms
 *
 * A long sync is mostly requests to the destination, and without these the
 * log went quiet for as long as it read thousands of issues and comments.
 * The time is until the answer's headers arrived, not its whole body.
 *
 * The URL loses what could let someone in: a user and password in it, and
 * the value of any query parameter that looks like a token or a signature,
 * such as the signed links release downloads redirect to.
 */

const SECRET_PARAM = /token|secret|pass|sig|credential|key|auth|jwt|session|code/i;

/** The URL as it goes in the log, without credentials. */
export function urlForLog(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return raw.split("?")[0];
  }
  let changed = false;
  if (url.username || url.password) {
    url.username = "";
    url.password = "";
    changed = true;
  }
  for (const key of new Set(url.searchParams.keys())) {
    if (SECRET_PARAM.test(key)) {
      url.searchParams.set(key, "***");
      changed = true;
    }
  }
  return changed ? url.toString() : raw;
}

/** Log one request: its answer's status, or why it got none. */
export function logRequest(method: string | undefined, url: string, startedAt: number, outcome: Response | unknown): void {
  // Tests send thousands of requests to stubs; their lines would bury the output.
  if (process.env.NODE_ENV === "test") return;
  const ms = Math.round(performance.now() - startedAt);
  const result =
    outcome instanceof Response
      ? `${outcome.status} in ${ms}ms`
      : `failed after ${ms}ms: ${outcome instanceof Error ? outcome.message : String(outcome)}`;
  console.debug(`${(method || "GET").toUpperCase()} ${urlForLog(url)} - ${result}`);
}

/** `fetch` that logs each request, for the few that do not go through guardedFetch. */
export function withRequestLog(doFetch: typeof fetch): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const method = init?.method ?? (input instanceof Request ? input.method : undefined);
    const startedAt = performance.now();
    try {
      const response = await doFetch(input, init);
      logRequest(method, url, startedAt, response);
      return response;
    } catch (error) {
      logRequest(method, url, startedAt, error);
      throw error;
    }
  }) as typeof fetch;
}

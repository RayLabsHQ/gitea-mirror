/**
 * sourceFetch goes through the outbound guard (GHSA-p7w3-46pg-mv6h): the
 * source URL is stored by a signed in user, so it gets the same treatment
 * as every other user supplied URL, and the upstream body never lands in
 * the error message.
 */

import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { OutboundUrlError } from "@/lib/utils/outbound-url";
import {
  rateLimitPauseOver,
  rateLimitWaitMs,
  resetSourceRateLimitsForTests,
  sourceFetch,
  sourceFetchText,
  SourceApiError,
  SourceTooLargeError,
  summarizeErrorBody,
  waitAfterRefusal,
} from "./http";

const realFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = realFetch;
});

describe("sourceFetch", () => {
  it("refuses a link local source before any request leaves", async () => {
    let called = false;
    globalThis.fetch = (async () => {
      called = true;
      return new Response("{}", { status: 200 });
    }) as unknown as typeof fetch;

    await expect(
      sourceFetch("http://169.254.169.254/api/v1/orgs/x")
    ).rejects.toBeInstanceOf(OutboundUrlError);
    expect(called).toBe(false);
  });

  it("never follows redirects", async () => {
    let redirect: RequestRedirect | undefined;
    globalThis.fetch = (async (_input: any, init?: RequestInit) => {
      redirect = init?.redirect;
      return new Response("[]", {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;

    const { data } = await sourceFetch<unknown[]>("http://192.168.1.10:3000/api/v1/user/repos");
    expect(data).toEqual([]);
    expect(redirect).toBe("manual");
  });

  it("keeps the upstream body out of the error message", async () => {
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ message: "Forbidden: token lacks scope. cluster=prod" }), {
        status: 403,
        headers: { "content-type": "application/json" },
      })) as unknown as typeof fetch;

    let caught: unknown;
    try {
      await sourceFetch("http://192.168.1.10:3000/api/v1/orgs/any/repos");
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(SourceApiError);
    const error = caught as SourceApiError;
    expect(error.status).toBe(403);
    expect(error.message).toBe(
      "Request to http://192.168.1.10:3000/api/v1/orgs/any/repos failed with status 403"
    );
    expect(error.body).toContain("token lacks scope");
  });
});

/** Forgejo's page when a request panics, as it does for #727. */
const CRASH_PAGE = `<!DOCTYPE html>
<html lang="en-US" data-theme="forgejo-auto">
<head>
	<meta name="viewport" content="width=device-width, initial-scale=1">
	<title>Internal server error - Eden: A Community Emulator</title>
	<link rel="icon" href="/assets/img/favicon.svg" type="image/svg+xml">`;

describe("summarizeErrorBody", () => {
  it("names an HTML page by its title instead of logging markup", () => {
    expect(summarizeErrorBody(CRASH_PAGE)).toBe('an HTML page titled "Internal server error - Eden: A Community Emulator"');
    expect(summarizeErrorBody("<!doctype html><html><head><title>Making sure you&#39;re not a bot! &amp;c</title>")).toBe(
      `an HTML page titled "Making sure you're not a bot! &c"`
    );
    expect(summarizeErrorBody("<html><body>no title</body></html>")).toBe("an HTML page");
  });

  it("keeps a JSON message and short text as they are", () => {
    expect(summarizeErrorBody(JSON.stringify({ message: "token lacks scope" }))).toBe("token lacks scope");
    expect(summarizeErrorBody("plain text")).toBe("plain text");
  });

  it("logs the title when a request fails with a page", async () => {
    globalThis.fetch = (async () => new Response(CRASH_PAGE, { status: 500 })) as unknown as typeof fetch;
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      await expect(sourceFetch("http://192.168.1.10:3000/api/v1/repos/a/b/pulls/1/files")).rejects.toBeInstanceOf(SourceApiError);
      expect(warn.mock.calls.map((call) => String(call[0]))).toEqual([
        '[Source] GET http://192.168.1.10:3000/api/v1/repos/a/b/pulls/1/files failed with status 500: an HTML page titled "Internal server error - Eden: A Community Emulator"',
      ]);
    } finally {
      warn.mockRestore();
    }
  });
});

describe("sourceFetchText", () => {
  const DIFF_URL = "http://192.168.1.10:3000/api/v1/repos/a/b/pulls/1.diff";

  /** A response that streams `pieces`, recording how far it was read and whether the request was aborted. */
  function streaming(pieces: string[], headers: Record<string, string> = {}) {
    const state = { sent: 0, aborted: false };
    globalThis.fetch = (async (_input: any, init?: RequestInit) => {
      init?.signal?.addEventListener("abort", () => {
        state.aborted = true;
      });
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (state.sent >= pieces.length) return controller.close();
          controller.enqueue(new TextEncoder().encode(pieces[state.sent++]));
        },
      });
      return new Response(body, { status: 200, headers });
    }) as unknown as typeof fetch;
    return state;
  }

  it("hands the text over in pieces as it arrives", async () => {
    streaming(["diff --git a/x b/x\n", "caf\u00e9\n"]);
    const seen: string[] = [];
    await sourceFetchText(DIFF_URL, { maxBytes: 1024, onText: (text) => seen.push(text) });
    expect(seen.join("")).toBe("diff --git a/x b/x\ncaf\u00e9\n");
  });

  it("aborts the request once the text is larger than it reads", async () => {
    const state = streaming(Array.from({ length: 100 }, () => "x".repeat(100)));
    let read = 0;
    const failure = await sourceFetchText(DIFF_URL, { maxBytes: 1000, onText: (text) => (read += text.length) }).catch((e) => e);
    expect(failure).toBeInstanceOf(SourceTooLargeError);
    expect(read).toBeLessThanOrEqual(1000);
    expect(state.aborted).toBe(true);
    expect(state.sent).toBeLessThan(100);
  });

  it("refuses a declared length over the limit before reading", async () => {
    const state = streaming(["small"], { "content-length": "5000" });
    let read = 0;
    const failure = await sourceFetchText(DIFF_URL, { maxBytes: 1000, onText: (text) => (read += text.length) }).catch((e) => e);
    expect(failure).toBeInstanceOf(SourceTooLargeError);
    expect(read).toBe(0);
    expect(state.aborted).toBe(true);
  });

  it("throws SourceApiError on a failed status, quietly when asked", async () => {
    globalThis.fetch = (async () => new Response(CRASH_PAGE, { status: 500 })) as unknown as typeof fetch;
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    const debug = spyOn(console, "debug").mockImplementation(() => {});
    try {
      const failure = await sourceFetchText(DIFF_URL, { maxBytes: 1000, onText: () => {}, quietStatuses: [500] }).catch((e) => e);
      expect(failure).toBeInstanceOf(SourceApiError);
      expect((failure as SourceApiError).status).toBe(500);
      expect(warn).not.toHaveBeenCalled();
      expect(debug).toHaveBeenCalledTimes(1);
    } finally {
      warn.mockRestore();
      debug.mockRestore();
    }
  });
});

describe("rate limits (#735)", () => {
  const LIST = "http://192.168.1.10:3000/api/v4/projects/1/issues";
  const NOW = Date.UTC(2026, 11, 11, 12, 0, 30);

  /** gitlab.com's answer once the minute's requests without a token are used up. */
  const limited = (resetIn = 30) =>
    new Response(JSON.stringify({ message: "Retry later" }), {
      status: 429,
      headers: {
        "content-type": "application/json",
        "ratelimit-limit": "500",
        "ratelimit-name": "throttle_unauthenticated_api",
        "ratelimit-remaining": "0",
        "ratelimit-reset": String(Math.floor(Date.now() / 1000) + resetIn),
      },
    });
  const ok = () => new Response("[]", { status: 200, headers: { "content-type": "application/json" } });

  function quiet() {
    const log = spyOn(console, "log").mockImplementation(() => {});
    const debug = spyOn(console, "debug").mockImplementation(() => {});
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    return {
      log,
      debug,
      restore() {
        log.mockRestore();
        debug.mockRestore();
        warn.mockRestore();
      },
    };
  }

  afterEach(() => resetSourceRateLimitsForTests());

  it("reads Retry-After in seconds or as a date, and GitLab's RateLimit-Reset", () => {
    expect(rateLimitWaitMs(new Headers({ "retry-after": "42" }), NOW)).toBe(42_000);
    expect(rateLimitWaitMs(new Headers({ "retry-after": new Date(NOW + 10_000).toUTCString() }), NOW)).toBe(10_000);
    expect(rateLimitWaitMs(new Headers({ "ratelimit-reset": String(NOW / 1000 + 30) }), NOW)).toBe(30_000);
    expect(rateLimitWaitMs(new Headers({ "ratelimit-reset": "15" }), NOW)).toBe(15_000);
    expect(rateLimitWaitMs(new Headers({ "x-ratelimit-reset": String(NOW / 1000 + 5) }), NOW)).toBe(5_000);
    expect(rateLimitWaitMs(new Headers({ "retry-after": "soon" }), NOW)).toBeNull();
    expect(rateLimitWaitMs(new Headers(), NOW)).toBeNull();
  });

  it("waits for the reset and goes on, saying so once", async () => {
    let calls = 0;
    globalThis.fetch = (async () => (++calls === 1 ? limited() : ok())) as unknown as typeof fetch;
    const logs = quiet();
    try {
      const { data } = await sourceFetch<unknown[]>(LIST);
      expect(data).toEqual([]);
      expect(calls).toBe(2);
      expect(logs.log.mock.calls.map((call) => String(call[0]))).toEqual([
        "[Source] 192.168.1.10:3000 rate limit reached (500 requests); waiting 31s, then going on. A token on the source raises the limit.",
      ]);
    } finally {
      logs.restore();
    }
  });

  it("holds requests in parallel to the same host under one pause", async () => {
    let limitedOnce = 0;
    globalThis.fetch = (async () => (limitedOnce++ < 3 ? limited() : ok())) as unknown as typeof fetch;
    const logs = quiet();
    try {
      const results = await Promise.all([sourceFetch(LIST), sourceFetch(LIST), sourceFetch(LIST)]);
      expect(results).toHaveLength(3);
      expect(logs.log).toHaveBeenCalledTimes(1);
    } finally {
      logs.restore();
    }
  });

  it("keeps a waiting request back when another refusal makes the pause longer (#830)", async () => {
    const timers: Array<() => void> = [];
    const timeout = spyOn(globalThis, "setTimeout").mockImplementation(((run: () => void) => timers.push(run)) as never);
    const logs = quiet();
    try {
      const host = "192.168.1.10:3000";
      waitAfterRefusal(host, new Headers({ "retry-after": "30" }), 0);
      let over = false;
      const waiting = rateLimitPauseOver(host).then(() => (over = true));
      waitAfterRefusal(host, new Headers({ "retry-after": "90" }), 0);
      timers[0]();
      await Bun.sleep(1);
      expect(over).toBe(false);
      timers[1]();
      await waiting;
    } finally {
      timeout.mockRestore();
      logs.restore();
    }
  });

  it("logs a later pause within the hour at debug", async () => {
    let calls = 0;
    globalThis.fetch = (async () => (++calls % 2 === 1 ? limited() : ok())) as unknown as typeof fetch;
    const logs = quiet();
    try {
      await sourceFetch(LIST);
      await sourceFetch(LIST);
      expect(logs.log).toHaveBeenCalledTimes(1);
      expect(logs.debug.mock.calls.some((call) => String(call[0]).includes("rate limit reached"))).toBe(true);
    } finally {
      logs.restore();
    }
  });

  it("gives up as before when the reset is far off, unnamed, or keeps coming", async () => {
    const logs = quiet();
    try {
      globalThis.fetch = (async () => limited(3600)) as unknown as typeof fetch;
      expect(await sourceFetch(LIST).catch((e) => e)).toMatchObject({
        status: 429,
        message: expect.stringMatching(/the limit resets in \d+ minutes, too long to wait for/),
      });

      let calls = 0;
      globalThis.fetch = (async () => {
        calls += 1;
        return limited();
      }) as unknown as typeof fetch;
      const error = await sourceFetch(LIST).catch((e) => e);
      expect(error).toBeInstanceOf(SourceApiError);
      expect(error.message).toContain("still refused after waiting 5 times");
      expect(calls).toBe(6);
    } finally {
      logs.restore();
    }
  });

  it("waits when a 429 names no time, and warns once when requests side by side give up (#830)", async () => {
    const logs = quiet();
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      let calls = 0;
      globalThis.fetch = (async () => (++calls === 1 ? new Response("Slow down", { status: 429 }) : ok())) as unknown as typeof fetch;
      expect((await sourceFetch(LIST)).data).toEqual([]);
      expect(calls).toBe(2);

      globalThis.fetch = (async () => limited(3600)) as unknown as typeof fetch;
      await Promise.all([1, 2, 3].map(() => sourceFetch(LIST).catch((e) => e)));
      expect(warn).toHaveBeenCalledTimes(1);
    } finally {
      warn.mockRestore();
      logs.restore();
    }
  });
});

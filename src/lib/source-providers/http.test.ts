/**
 * sourceFetch goes through the outbound guard (GHSA-p7w3-46pg-mv6h): the
 * source URL is stored by a signed in user, so it gets the same treatment
 * as every other user supplied URL, and the upstream body never lands in
 * the error message.
 */

import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { OutboundUrlError } from "@/lib/utils/outbound-url";
import { sourceFetch, sourceFetchText, SourceApiError, SourceTooLargeError, summarizeErrorBody } from "./http";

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

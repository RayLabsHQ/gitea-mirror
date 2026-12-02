/**
 * The request wrap that holds every GitHub call while the gate is closed
 * (issue #437, second report). Tested against a hand made hook so the
 * clock and the sleep are under control.
 */

import { beforeEach, describe, expect, test } from "bun:test";
import {
  RateLimitPausedError,
  clearAllRateLimits,
  installRateLimitGate,
  isRateLimitError,
  markRateLimited,
  shortenGitHubMessage,
} from "@/lib/rate-limit-gate";

type Wrapper = (request: (o: any) => Promise<any>, options: any) => Promise<any>;

function fakeOctokit() {
  const holder: { wrapper?: Wrapper } = {};
  return {
    holder,
    octokit: {
      hook: {
        wrap: (_name: string, wrapper: Wrapper) => {
          holder.wrapper = wrapper;
        },
      },
    },
  };
}

describe("installRateLimitGate", () => {
  const key = "user-gate";
  const base = new Date("2026-09-24T10:00:00.000Z");

  beforeEach(() => {
    clearAllRateLimits();
  });

  test("an open gate passes the request straight through", async () => {
    const { octokit, holder } = fakeOctokit();
    const sleeps: number[] = [];
    installRateLimitGate(octokit, { key, maxWaitMs: 120_000, sleep: async (ms) => void sleeps.push(ms), now: () => base });

    const sent: any[] = [];
    const result = await holder.wrapper!(async (o) => { sent.push(o); return "ok"; }, { method: "GET", url: "/repos/a/b" });
    expect(result).toBe("ok");
    expect(sent).toHaveLength(1);
    expect(sleeps).toEqual([]);
  });

  test("a long pause fails the request without calling the inner request", async () => {
    const { octokit, holder } = fakeOctokit();
    installRateLimitGate(octokit, { key, maxWaitMs: 120_000, sleep: async () => {}, now: () => base });
    markRateLimited(key, base.getTime() + 3_263_000);

    let inner = 0;
    let caught: unknown;
    try {
      await holder.wrapper!(async () => { inner += 1; return "no"; }, { method: "GET", url: "/repos/a/b/issues" });
    } catch (error) {
      caught = error;
    }
    expect(inner).toBe(0);
    expect(caught).toBeInstanceOf(RateLimitPausedError);
    expect((caught as RateLimitPausedError).status).toBe(403);
    expect((caught as RateLimitPausedError).message).toContain("paused until 2026-09-24T10:54:23.000Z");
    expect((caught as RateLimitPausedError).message).toContain("GET /repos/a/b/issues");
    // The rest of the code base classifies it like GitHub's own refusal.
    expect(isRateLimitError(caught)).toBe(true);
  });

  test("a short pause is slept off with a one second cushion, then the request goes out", async () => {
    const { octokit, holder } = fakeOctokit();
    const sleeps: number[] = [];
    installRateLimitGate(octokit, { key, maxWaitMs: 120_000, sleep: async (ms) => void sleeps.push(ms), now: () => base });
    markRateLimited(key, base.getTime() + 45_000);

    let inner = 0;
    const result = await holder.wrapper!(async () => { inner += 1; return "sent"; }, { method: "GET", url: "/repos/a/b" });
    expect(result).toBe("sent");
    expect(inner).toBe(1);
    expect(sleeps).toEqual([46_000]);
  });

  test("exactly the threshold still waits; one millisecond more fails", async () => {
    const { octokit, holder } = fakeOctokit();
    const sleeps: number[] = [];
    installRateLimitGate(octokit, { key, maxWaitMs: 120_000, sleep: async (ms) => void sleeps.push(ms), now: () => base });

    markRateLimited(key, base.getTime() + 120_000);
    await holder.wrapper!(async () => "a", { method: "GET", url: "/x" });
    expect(sleeps).toEqual([121_000]);

    clearAllRateLimits();
    markRateLimited(key, base.getTime() + 120_001);
    await expect(holder.wrapper!(async () => "b", { method: "GET", url: "/x" })).rejects.toBeInstanceOf(RateLimitPausedError);
  });

  test("the rate limit probe is exempt so the pause can be checked", async () => {
    const { octokit, holder } = fakeOctokit();
    installRateLimitGate(octokit, { key, maxWaitMs: 120_000, sleep: async () => {}, now: () => base });
    markRateLimited(key, base.getTime() + 3_600_000);

    let inner = 0;
    await holder.wrapper!(async () => { inner += 1; return "probe"; }, { method: "GET", url: "/rate_limit" });
    expect(inner).toBe(1);
    await expect(holder.wrapper!(async () => "no", { method: "GET", url: "/rate_limited_looking/but/not" })).rejects.toBeInstanceOf(RateLimitPausedError);
  });

  test("keys are independent: another user's pause does not hold this client", async () => {
    const { octokit, holder } = fakeOctokit();
    installRateLimitGate(octokit, { key, maxWaitMs: 120_000, sleep: async () => {}, now: () => base });
    markRateLimited("someone-else", base.getTime() + 3_600_000);

    let inner = 0;
    await holder.wrapper!(async () => { inner += 1; return "ok"; }, { method: "GET", url: "/repos/a/b" });
    expect(inner).toBe(1);
  });

  test("a client without a hook system is left alone", () => {
    expect(() => installRateLimitGate({}, { key, maxWaitMs: 1 })).not.toThrow();
    expect(() => installRateLimitGate(undefined, { key, maxWaitMs: 1 })).not.toThrow();
  });
});

describe("GitHub's long rate limit message (#646)", () => {
  const primary =
    "API rate limit exceeded for user ID 123. If you reach out to GitHub Support for help, please include the request ID " +
    "ABCD:1234 and timestamp 2026-12-02 00:44:53 UTC. For more on scraping GitHub and how it may affect your rights, please " +
    "review our Terms of Service (https://docs.github.com/en/site-policy/github-terms/github-terms-of-service) - " +
    "https://docs.github.com/en/rest/using-the-rest-api/getting-started-with-the-rest-api#rate-limiting";
  const secondary =
    "You have exceeded a secondary rate limit. Please wait a few minutes before you try again. If you reach out to GitHub " +
    "Support for help, please include the request ID ABCD:1234. - https://docs.github.com/rest";

  test("keeps what happened and drops the support note and links", () => {
    expect(shortenGitHubMessage(primary)).toBe("API rate limit exceeded for user ID 123.");
    expect(shortenGitHubMessage(secondary)).toBe(
      "You have exceeded a secondary rate limit. Please wait a few minutes before you try again."
    );
  });

  test("other messages are left alone", () => {
    const notFound = "Not Found - https://docs.github.com/rest/repos/repos#get-a-repository";
    expect(shortenGitHubMessage(notFound)).toBe(notFound);
  });

  test("the request wrap shortens the error it rethrows, which still counts as a rate limit", async () => {
    clearAllRateLimits();
    const { octokit, holder } = fakeOctokit();
    installRateLimitGate(octokit, { key: "user-short", maxWaitMs: 120_000, sleep: async () => {}, now: () => new Date() });

    const refusal = Object.assign(new Error(primary), { status: 403 });
    let caught: unknown;
    try {
      await holder.wrapper!(async () => { throw refusal; }, { method: "GET", url: "/repos/a/b/pulls/1/files" });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBe(refusal);
    expect((caught as Error).message).toBe("API rate limit exceeded for user ID 123.");
    expect(isRateLimitError(caught)).toBe(true);
  });
});

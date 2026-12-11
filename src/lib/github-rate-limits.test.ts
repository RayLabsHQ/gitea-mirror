import { afterEach, describe, expect, mock, test } from "bun:test";
import { readSourceRateLimits } from "./github-rate-limits";
import { clearAllRateLimits, markRateLimited } from "./rate-limit-gate";
import type { SourceRecord } from "./sources";

const RESET = 1_800_000_000; // seconds, as GitHub sends it

function source(overrides: Partial<SourceRecord> = {}): SourceRecord {
  return {
    id: "source-1",
    userId: "user-1",
    provider: "github",
    name: "GitHub",
    url: "https://github.com",
    username: "octo",
    token: "ghp_example",
    ...overrides,
  } as SourceRecord;
}

function answer(status: number, body: unknown) {
  return mock(async (_url: string, _init: RequestInit) =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })
  );
}

const resources = {
  core: { limit: 5000, used: 1234, remaining: 3766, reset: RESET },
  graphql: { limit: 5000, used: 3, remaining: 4997, reset: RESET - 600 },
};

afterEach(() => clearAllRateLimits());

describe("readSourceRateLimits", () => {
  test("reads the REST and GraphQL budgets with the source's token", async () => {
    const fetch = answer(200, { resources });
    const accessToken = mock(async () => "ghp_example");

    const limits = await readSourceRateLimits("user-1", source(), { fetch, accessToken });

    expect(limits).toEqual({
      sourceId: "source-1",
      state: "ok",
      rest: { limit: 5000, used: 1234, resetAt: new Date(RESET * 1000).toISOString(), pausedUntil: null },
      graphql: { limit: 5000, used: 3, resetAt: new Date((RESET - 600) * 1000).toISOString(), pausedUntil: null },
    });
    const [url, init] = fetch.mock.calls[0];
    expect(url).toBe("https://api.github.com/rate_limit");
    expect((init.headers as Record<string, string>).Authorization).toBe("Bearer ghp_example");
  });

  test("a GitHub Enterprise source asks its own server", async () => {
    const fetch = answer(200, { resources });
    await readSourceRateLimits("user-1", source({ url: "https://ghe.example.com/" }), {
      fetch,
      accessToken: async () => "token",
    });
    expect(fetch.mock.calls[0][0]).toBe("https://ghe.example.com/api/v3/rate_limit");
  });

  test("without a token it asks anonymously, and GraphQL needs a token", async () => {
    const fetch = answer(200, {
      resources: { core: { limit: 60, used: 1, reset: RESET }, graphql: { limit: 0, used: 0, reset: RESET } },
    });
    const accessToken = mock(async () => "never");

    const limits = await readSourceRateLimits("user-1", source({ token: "" }), { fetch, accessToken });

    expect(accessToken).not.toHaveBeenCalled();
    expect((fetch.mock.calls[0][1].headers as Record<string, string>).Authorization).toBeUndefined();
    expect(limits).toMatchObject({ state: "ok", rest: { limit: 60, used: 1 }, graphql: null });
  });

  test("says when Gitea Mirror is paused on either budget", async () => {
    const until = new Date(Date.now() + 20 * 60_000);
    markRateLimited("user-1", until);
    markRateLimited("user-1:graphql", until);

    const limits = await readSourceRateLimits("user-1", source(), {
      fetch: answer(200, { resources }),
      accessToken: async () => "token",
    });

    expect(limits).toMatchObject({
      state: "ok",
      rest: { pausedUntil: until.toISOString() },
      graphql: { pausedUntil: until.toISOString() },
    });
  });

  test("a source without a token reads the shared anonymous pause, not the user's", async () => {
    markRateLimited("user-1", new Date(Date.now() + 20 * 60_000));
    const limits = await readSourceRateLimits("user-1", source({ token: "" }), {
      fetch: answer(200, { resources }),
    });
    expect(limits).toMatchObject({ state: "ok", rest: { pausedUntil: null } });
  });

  test("a server with rate limiting turned off has no limit", async () => {
    const limits = await readSourceRateLimits("user-1", source({ url: "https://ghe.example.com" }), {
      fetch: answer(404, { message: "Rate limiting is not enabled." }),
      accessToken: async () => "token",
    });
    expect(limits).toEqual({ sourceId: "source-1", state: "unlimited" });
  });

  test("a refused token, a bad answer or a failed request is an error, never a throw", async () => {
    const accessToken = async () => "token";
    expect(
      await readSourceRateLimits("user-1", source(), { fetch: answer(401, { message: "Bad credentials" }), accessToken })
    ).toEqual({ sourceId: "source-1", state: "error", message: "GitHub answered 401: Bad credentials" });
    expect(await readSourceRateLimits("user-1", source(), { fetch: answer(200, {}), accessToken })).toMatchObject({
      state: "error",
    });
    expect(
      await readSourceRateLimits("user-1", source(), {
        fetch: async () => {
          throw new Error("connect ECONNREFUSED");
        },
        accessToken,
      })
    ).toEqual({ sourceId: "source-1", state: "error", message: "connect ECONNREFUSED" });
    expect(
      await readSourceRateLimits("user-1", source(), {
        fetch: answer(200, { resources }),
        accessToken: async () => {
          throw new Error("installation token refused");
        },
      })
    ).toMatchObject({ state: "error", message: "installation token refused" });
  });
});

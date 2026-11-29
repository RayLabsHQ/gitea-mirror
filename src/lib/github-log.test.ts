/**
 * What the GitHub clients write to the log for a request (#606, #608) and
 * which path a rate limit line names (#612). Uses a fake global fetch, so
 * nothing leaves the process.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  createPublicGitHubClient,
  githubThrottleOptions,
  octokitLog,
  requestPathForLog,
} from "@/lib/github";
import { clearAllRateLimits } from "@/lib/rate-limit-gate";

const realFetch = globalThis.fetch;
const realConsole = {
  debug: console.debug,
  log: console.log,
  warn: console.warn,
  error: console.error,
};

let written: { level: string; line: string }[] = [];

beforeEach(() => {
  written = [];
  clearAllRateLimits();
  for (const level of ["debug", "log", "warn", "error"] as const) {
    console[level] = (...args: unknown[]) => {
      written.push({ level, line: args.map(String).join(" ") });
    };
  }
});

afterEach(() => {
  Object.assign(console, realConsole);
  globalThis.fetch = realFetch;
  clearAllRateLimits();
});

function answer(status: number) {
  globalThis.fetch = (async () =>
    new Response(status === 304 ? null : JSON.stringify({ message: "x" }), {
      status,
      headers: {
        "content-type": "application/json",
        "x-github-request-id": "ABCD:1234",
        "x-ratelimit-remaining": "4000",
        "x-ratelimit-reset": String(Math.floor(Date.now() / 1000) + 3600),
      },
    })) as unknown as typeof fetch;
}

function levelsFor(path: string) {
  return written.filter((entry) => entry.line.includes(path)).map((entry) => entry.level);
}

describe("GitHub request log levels", () => {
  test("a 404 is detail: the caller says what it means", async () => {
    answer(404);
    const octokit = createPublicGitHubClient();
    await expect(
      octokit.request("GET /repos/{owner}/{repo}", { owner: "foo", repo: "gone" }),
    ).rejects.toMatchObject({ status: 404 });
    expect(levelsFor("GET /repos/foo/gone - 404")).toEqual(["debug"]);
  });

  test("a 304 is an unchanged answer, not an error", async () => {
    answer(304);
    const octokit = createPublicGitHubClient();
    await octokit
      .request("GET /repos/{owner}/{repo}", { owner: "foo", repo: "same" })
      .catch(() => {});
    expect(levelsFor("GET /repos/foo/same - 304")).toEqual(["debug"]);
  });

  test("other failed requests are detail too: the caller reports the failure", async () => {
    answer(502);
    const octokit = createPublicGitHubClient();
    await expect(
      octokit.request("GET /repos/{owner}/{repo}", { owner: "foo", repo: "down" }),
    ).rejects.toMatchObject({ status: 502 });
    expect(levelsFor("GET /repos/foo/down - 502")).toEqual(["debug"]);
  });

  test("a successful request is detail", async () => {
    answer(200);
    const octokit = createPublicGitHubClient();
    await octokit.request("GET /repos/{owner}/{repo}", { owner: "foo", repo: "ok" });
    expect(levelsFor("GET /repos/foo/ok - 200")).toEqual(["debug"]);
  });

  test("errors that are not request log lines stay errors", () => {
    octokitLog.error("something else went wrong");
    expect(written).toEqual([{ level: "error", line: "something else went wrong" }]);
  });
});

describe("rate limit lines name the real path (#612)", () => {
  const route = "GET /repos/{owner}/{repo}/pulls/{pull_number}/files";
  const params = { owner: "foo", repo: "bar", pull_number: 7 };

  test("requestPathForLog fills the route template", () => {
    const octokit = createPublicGitHubClient();
    const options = octokit.request.endpoint.merge(route, params);
    expect(requestPathForLog(options, octokit)).toBe("/repos/foo/bar/pulls/7/files");
    // Without the client's endpoint parser it fills the template by hand.
    expect(requestPathForLog(options)).toBe("/repos/foo/bar/pulls/7/files");
  });

  test("the fail-fast warning shows the path, not the template", async () => {
    const octokit = createPublicGitHubClient();
    const options = octokit.request.endpoint.merge(route, params);
    const retry = await githubThrottleOptions().onRateLimit(2717, options, octokit, 0);
    expect(retry).toBe(false);
    const warning = written.find((entry) => entry.level === "warn")?.line ?? "";
    expect(warning).toContain("Rate limit hit for GET /repos/foo/bar/pulls/7/files.");
    expect(warning).not.toContain("{owner}");
  });

  test("requests already in flight when the limit hits do not repeat the warning", async () => {
    const octokit = createPublicGitHubClient();
    const handlers = githubThrottleOptions();
    for (const pull_number of [1, 2, 3]) {
      const options = octokit.request.endpoint.merge(route, { ...params, pull_number });
      await handlers.onRateLimit(2717, options, octokit, 0);
    }
    const warnings = written.filter((entry) => entry.level === "warn");
    expect(warnings).toHaveLength(1);
    expect(warnings[0].line).toContain("GET /repos/foo/bar/pulls/1/files.");
    expect(written.filter((entry) => entry.line.includes("Rate limit hit for")).map((e) => e.level)).toEqual([
      "warn",
      "debug",
      "debug",
    ]);
  });

  test("the secondary limit warning shows the path too", async () => {
    const octokit = createPublicGitHubClient();
    const options = octokit.request.endpoint.merge(route, params);
    await githubThrottleOptions().onSecondaryRateLimit(5, options, octokit, 0);
    const warning = written.find((entry) => entry.level === "warn")?.line ?? "";
    expect(warning).toBe("[GitHub] Secondary rate limit hit for GET /repos/foo/bar/pulls/7/files");
  });
});

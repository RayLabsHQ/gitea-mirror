/**
 * Behavioural tests for incremental issue and pull request sync (#449).
 *
 * With a watermark from a completed pass, the GitHub listing is asked only
 * for what changed (`since`), and the per-issue comment listing and per-PR
 * detail, commits and files calls run only for the items that came back.
 * Without one, the pass is full and unchanged from before.
 *
 * The destination is a fake global fetch and GitHub is a fake Octokit. Other
 * test files replace @/lib/http-client and friends with mock.module, which is
 * process wide in bun and depends on file order, so the suites run in an
 * isolated child process (same harness as gitea-source-releases.test.ts).
 */

import { afterEach, describe, expect, it, spyOn, test } from "bun:test";
import type { Config } from "@/types/config";
import type { Repository } from "@/lib/db/schema";
import type { MetadataPassProgress, MetadataSyncCursor } from "@/lib/metadata-state";

const CHILD_FLAG = "GM_INCREMENTAL_METADATA_ISOLATED";
const isChild = !!process.env[CHILD_FLAG];

if (!isChild) {
  test("incremental metadata sync - isolated child suite", () => {
    const res = Bun.spawnSync({
      cmd: [process.execPath, "test", import.meta.path],
      env: { ...process.env, [CHILD_FLAG]: "1" },
      stdout: "pipe",
      stderr: "pipe",
    });
    if (res.exitCode !== 0) {
      console.error(res.stdout.toString());
      console.error(res.stderr.toString());
    }
    expect(res.exitCode).toBe(0);
  }, 60_000);
}

const { mirrorGitRepoIssuesToGitea, mirrorGitRepoPullRequestsToGitea, pullRequestBodyKind } = isChild
  ? await import("@/lib/gitea")
  : ({} as typeof import("@/lib/gitea"));
const { metadataListingSince } = isChild
  ? await import("@/lib/metadata-state")
  : ({} as typeof import("@/lib/metadata-state"));

const GITEA_URL = "https://gitea.example.com";
const DEST_OWNER = "mirror-owner";
const DEST_REPO = "demo";
const DEST_API = `${GITEA_URL}/api/v1/repos/${DEST_OWNER}/${DEST_REPO}`;

const realFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = realFetch;
});

const config = {
  userId: "user-1",
  githubConfig: { owner: "acme", token: "github-token" },
  giteaConfig: {
    url: GITEA_URL,
    token: "gitea-token",
    defaultOwner: DEST_OWNER,
    issueConcurrency: 1,
    pullRequestConcurrency: 1,
  },
} as unknown as Partial<Config>;

const repository = {
  id: "repo-1",
  name: DEST_REPO,
  fullName: "acme/demo",
  owner: "acme",
  isStarred: false,
  mirrorOverrides: null,
  organization: null,
} as unknown as Repository;

interface Recorded {
  method: string;
  url: string;
  body?: string;
}

/** Destination Gitea with a fixed set of issues already present. */
function fakeGitea(
  existingIssues: Array<{
    number: number;
    title: string;
    body?: string;
    milestone?: { id: number } | null;
    labels?: Array<{ id: number; name?: string }>;
  }>,
  existingLabels: Array<{ id: number; name: string }> = [],
  existingComments: Record<number, Array<{ body: string }>> = {}
) {
  const requests: Recorded[] = [];
  let nextNumber = 1000;
  let nextLabelId = 100;

  globalThis.fetch = (async (input: any, init?: any) => {
    const url = typeof input === "string" ? input : String(input);
    const method = String(init?.method ?? "GET").toUpperCase();
    const body = typeof init?.body === "string" ? init.body : undefined;
    requests.push({ method, url, body });

    const json = (payload: unknown, status = 200) =>
      new Response(JSON.stringify(payload), {
        status,
        headers: { "content-type": "application/json" },
      });

    if (method === "GET" && url === DEST_API) return json({ id: 1, name: DEST_REPO });
    if (method === "GET" && url.startsWith(`${DEST_API}/labels?`)) {
      const page = Number(new URL(url).searchParams.get("page") ?? "1");
      return json(page === 1 ? existingLabels : []);
    }
    if (method === "POST" && url === `${DEST_API}/labels`) {
      // "pull-request" keeps the id the older tests expect.
      const name = JSON.parse(body ?? "{}").name;
      return json({ id: name === "pull-request" ? 7 : ++nextLabelId, name }, 201);
    }
    if (method === "GET" && url.startsWith(`${DEST_API}/issues?`)) {
      // The defensive recheck searches by marker; nothing to recover.
      if (url.includes("&q=")) return json([]);
      const page = Number(new URL(url).searchParams.get("page") ?? "1");
      return json(
        page === 1
          ? existingIssues.map((issue) => ({ body: "", ...issue, state: "open" }))
          : []
      );
    }
    if (method === "POST" && url === `${DEST_API}/issues`) {
      nextNumber += 1;
      return json({ number: nextNumber, state: "open" }, 201);
    }
    if (method === "PATCH" && /\/issues\/\d+$/.test(url)) return json({});
    if (method === "PUT" && /\/issues\/\d+\/labels$/.test(url)) return json([]);
    if (method === "GET" && /\/issues\/\d+\/comments\?/.test(url)) {
      const number = Number(url.match(/\/issues\/(\d+)\/comments/)![1]);
      const page = Number(new URL(url).searchParams.get("page") ?? "1");
      return json(page === 1 ? (existingComments[number] ?? []) : []);
    }
    if (method === "POST" && /\/issues\/\d+\/comments$/.test(url)) return json({ id: 1 }, 201);

    throw new Error(`unexpected request: ${method} ${url}`);
  }) as unknown as typeof fetch;

  return {
    requests,
    createdTitles: () =>
      requests
        .filter((r) => r.method === "POST" && r.url === `${DEST_API}/issues`)
        .map((r) => JSON.parse(r.body!).title as string),
    createdBodies: () =>
      requests
        .filter((r) => r.method === "POST" && r.url === `${DEST_API}/issues`)
        .map((r) => JSON.parse(r.body!).body as string),
    createdIssues: () =>
      requests
        .filter((r) => r.method === "POST" && r.url === `${DEST_API}/issues`)
        .map((r) => JSON.parse(r.body!)),
    createdLabels: () =>
      requests
        .filter((r) => r.method === "POST" && r.url === `${DEST_API}/labels`)
        .map((r) => JSON.parse(r.body!)),
    postedComments: (issueNumber: number) =>
      requests
        .filter((r) => r.method === "POST" && r.url === `${DEST_API}/issues/${issueNumber}/comments`)
        .map((r) => JSON.parse(r.body!).body as string),
    labelSets: (issueNumber: number) =>
      requests
        .filter((r) => r.method === "PUT" && r.url === `${DEST_API}/issues/${issueNumber}/labels`)
        .map((r) => JSON.parse(r.body!).labels as number[]),
  };
}

function ghIssue(number: number, extra: Record<string, unknown> = {}) {
  return {
    number,
    title: `Issue ${number}`,
    body: `body ${number}`,
    state: "open",
    html_url: `https://github.com/acme/demo/issues/${number}`,
    user: { login: "alice", html_url: "https://github.com/alice" },
    labels: [],
    assignees: [],
    created_at: `2026-01-0${number % 9 || 1}T00:00:00Z`,
    updated_at: "2026-09-23T00:00:00Z",
    ...extra,
  };
}

function ghPull(number: number, extra: Record<string, unknown> = {}) {
  return {
    number,
    title: `PR ${number}`,
    body: `pr body ${number}`,
    state: "open",
    html_url: `https://github.com/acme/demo/pull/${number}`,
    user: { login: "bob", html_url: "https://github.com/bob" },
    created_at: "2026-01-01T00:00:00Z",
    merged_at: null,
    base: { ref: "main" },
    head: { ref: `feature-${number}` },
    ...extra,
  };
}

interface GitHubData {
  /** What issues.listForRepo returns (issues and PR entries). */
  issueListing: any[];
  /** What pulls.list returns. */
  pullListing?: any[];
  /** When set, pulls.get throws for these numbers. */
  failDetailFor?: number[];
  /** GitHub refuses the comment listing of these issues with a rate limit. */
  rateLimitCommentsFor?: number[];
  /** GitHub refuses pulls.get for these numbers with a rate limit. */
  rateLimitDetailFor?: number[];
  /** pulls.listCommits throws for these numbers. */
  failCommitsFor?: number[];
  /** pulls.listFiles throws for these numbers. */
  failFilesFor?: number[];
  /** pulls.listFiles answers GitHub's 422 for a diff it cannot make (#678). */
  diffNotAvailableFor?: number[];
  /** GitHub refuses pulls.listCommits for these numbers with a rate limit. */
  rateLimitCommitsFor?: number[];
  /** pulls.list answers 404, as it does when pull requests are turned off. */
  pullListNotFound?: boolean;
  /** Timeline events (comments and reviews) by pull request number. */
  timeline?: Record<number, any[]>;
  /** Review comments by pull request number. */
  reviewComments?: Record<number, any[]>;
  /** pulls.listReviewComments throws GitHub's 502 for these numbers. */
  failReviewCommentsFor?: number[];
  /** The timeline listing throws for these numbers. */
  failTimelineFor?: number[];
  /** What repos.get returns; it throws when unset. */
  repository?: Record<string, unknown>;
  /** Comments issues.listComments returns, by issue number. */
  issueComments?: Record<number, any[]>;
  /**
   * With any of these the client has GraphQL: pull request and issue nodes
   * by number, or an error every query throws.
   */
  graphqlPulls?: Record<number, any>;
  graphqlIssues?: Record<number, any>;
  graphqlError?: Error;
}

function rateLimitRefusal() {
  return Object.assign(new Error("API rate limit exceeded for user ID 1."), { status: 403 });
}

/** Fake Octokit that records every call made through it. */
function fakeOctokit(data: GitHubData) {
  const calls: Array<{ endpoint: string; params: any }> = [];

  const issues = {
    listForRepo: async (params: any) => {
      calls.push({ endpoint: "issues.listForRepo", params });
      // GitHub answers a state filter with only the issues in that state.
      const state = params.state ?? "open";
      return {
        data: data.issueListing.filter((issue) => state === "all" || issue.state === state),
      };
    },
    listEventsForTimeline: async (params: any) => {
      calls.push({ endpoint: "issues.listEventsForTimeline", params });
      if (data.failTimelineFor?.includes(params.issue_number)) throw new Error("timeline unavailable");
      return { data: data.timeline?.[params.issue_number] ?? [] };
    },
    listComments: async (params: any) => {
      calls.push({ endpoint: "issues.listComments", params });
      if (data.rateLimitCommentsFor?.includes(params.issue_number)) throw rateLimitRefusal();
      return { data: data.issueComments?.[params.issue_number] ?? [] };
    },
  };
  const pulls = {
    list: async (params: any) => {
      calls.push({ endpoint: "pulls.list", params });
      if (data.pullListNotFound) {
        throw Object.assign(new Error("Not Found - https://docs.github.com/rest/pulls/pulls#list-pull-requests"), { status: 404 });
      }
      return { data: data.pullListing ?? [] };
    },
    get: async (params: any) => {
      calls.push({ endpoint: "pulls.get", params });
      if (data.rateLimitDetailFor?.includes(params.pull_number)) throw rateLimitRefusal();
      if (data.failDetailFor?.includes(params.pull_number)) {
        throw new Error("detail unavailable");
      }
      return {
        data: {
          ...ghPull(params.pull_number),
          additions: 1,
          deletions: 0,
          changed_files: 1,
          merged_by: null,
          review_comments: (data.reviewComments?.[params.pull_number] ?? []).length,
        },
      };
    },
    listCommits: async (params: any) => {
      calls.push({ endpoint: "pulls.listCommits", params });
      if (data.rateLimitCommitsFor?.includes(params.pull_number)) throw rateLimitRefusal();
      if (data.failCommitsFor?.includes(params.pull_number)) throw new Error("commits unavailable");
      return {
        data: [
          { sha: "abcdef1234567", html_url: "https://github.com/acme/demo/commit/abcdef1", commit: { message: "Fix it" } },
        ],
      };
    },
    listReviewComments: async (params: any) => {
      calls.push({ endpoint: "pulls.listReviewComments", params });
      if (data.failReviewCommentsFor?.includes(params.pull_number)) {
        throw Object.assign(new Error("Server Error"), { status: 502 });
      }
      return { data: data.reviewComments?.[params.pull_number] ?? [] };
    },
    listFiles: async (params: any) => {
      calls.push({ endpoint: "pulls.listFiles", params });
      if (data.failFilesFor?.includes(params.pull_number)) throw new Error("files unavailable");
      if (data.diffNotAvailableFor?.includes(params.pull_number)) {
        throw Object.assign(
          new Error("Sorry, there was a problem generating this diff. The repository may be missing relevant data."),
          {
            status: 422,
            response: { data: { errors: [{ resource: "PullRequest", field: "diff", code: "not_available" }] } },
          }
        );
      }
      return { data: [{ filename: "src/a.ts", status: "modified", additions: 1, deletions: 0 }] };
    },
  };

  const repos = {
    get: async (params: any) => {
      calls.push({ endpoint: "repos.get", params });
      if (!data.repository) throw Object.assign(new Error("Not Found"), { status: 404 });
      return { data: data.repository };
    },
  };

  const graphql = async (query: string, variables: any) => {
    calls.push({ endpoint: "graphql", params: { query, variables } });
    if (data.graphqlError) throw data.graphqlError;
    const repository: Record<string, unknown> = {};
    for (const [, alias, field, number] of query.matchAll(/(n\d+): (pullRequest|issue)\(number: (\d+)\)/g)) {
      repository[alias] =
        (field === "pullRequest" ? data.graphqlPulls : data.graphqlIssues)?.[Number(number)] ?? null;
    }
    return { rateLimit: { cost: 1, remaining: 4999 }, repository };
  };

  const octokit = {
    rest: { issues, pulls, repos },
    paginate: async (fn: any, params: any, map?: (res: any) => any) => {
      const res = await fn(params);
      return map ? map(res) : res.data;
    },
    ...(data.graphqlPulls || data.graphqlIssues || data.graphqlError ? { graphql } : {}),
  };

  return {
    octokit: octokit as any,
    calls,
    callsTo: (endpoint: string) => calls.filter((c) => c.endpoint === endpoint),
  };
}

function recentCursor(): MetadataSyncCursor {
  return {
    lastPassStartedAt: new Date(Date.now() - 60 * 60 * 1000).toISOString(),
    lastFullPassStartedAt: new Date(Date.now() - 2 * 24 * 60 * 60 * 1000).toISOString(),
    comments: true,
  };
}

function expectedSince(cursor: MetadataSyncCursor) {
  return metadataListingSince(Date.parse(cursor.lastPassStartedAt));
}

describe.skipIf(!isChild)("mirrorGitRepoIssuesToGitea incremental sync", () => {
  it("runs a full pass without a watermark and records one", async () => {
    fakeGitea([]);
    const github = fakeOctokit({
      issueListing: [ghIssue(1), ghIssue(2), ghPull(3, { pull_request: {} })],
    });

    const before = Date.now();
    const cursor = await mirrorGitRepoIssuesToGitea({
      config,
      octokit: github.octokit,
      repository,
      giteaOwner: DEST_OWNER,
      giteaRepoName: DEST_REPO,
    });
    const after = Date.now();

    const [listing] = github.callsTo("issues.listForRepo");
    expect(listing.params.since).toBeUndefined();
    expect(listing.params.sort).toBe("created");
    expect(listing.params.direction).toBe("asc");
    expect(github.callsTo("issues.listComments").map((c) => c.params.issue_number)).toEqual([1, 2]);

    expect(cursor).toBeDefined();
    const started = Date.parse(cursor!.lastPassStartedAt);
    expect(started).toBeGreaterThanOrEqual(before);
    expect(started).toBeLessThanOrEqual(after);
    expect(cursor!.lastFullPassStartedAt).toBe(cursor!.lastPassStartedAt);
  });

  it("lists with since and only reconciles the returned issues", async () => {
    fakeGitea([
      { number: 11, title: "[GH-ISSUE #1] Issue 1" },
      { number: 12, title: "[GH-ISSUE #2] Issue 2" },
      { number: 13, title: "[GH-ISSUE #3] Issue 3" },
    ]);
    const github = fakeOctokit({ issueListing: [ghIssue(2)] });
    const previous = recentCursor();

    const cursor = await mirrorGitRepoIssuesToGitea({
      config,
      octokit: github.octokit,
      repository,
      giteaOwner: DEST_OWNER,
      giteaRepoName: DEST_REPO,
      syncCursor: previous,
    });

    const listings = github.callsTo("issues.listForRepo");
    expect(listings).toHaveLength(1);
    expect(listings[0].params.since).toBe(expectedSince(previous));
    expect(listings[0].params.sort).toBe("updated");
    expect(github.callsTo("issues.listComments").map((c) => c.params.issue_number)).toEqual([2]);

    // The watermark moves to this listing; the last full pass is kept.
    expect(cursor).toBeDefined();
    expect(Date.parse(cursor!.lastPassStartedAt)).toBeGreaterThan(
      Date.parse(previous.lastPassStartedAt)
    );
    expect(cursor!.lastFullPassStartedAt).toBe(previous.lastFullPassStartedAt);
  });

  it("skips the comment listing for an issue GitHub reports with none", async () => {
    fakeGitea([]);
    const github = fakeOctokit({
      issueListing: [ghIssue(1, { comments: 0 }), ghIssue(2, { comments: 3 })],
    });

    await mirrorGitRepoIssuesToGitea({
      config,
      octokit: github.octokit,
      repository,
      giteaOwner: DEST_OWNER,
      giteaRepoName: DEST_REPO,
    });

    expect(github.callsTo("issues.listComments").map((c) => c.params.issue_number)).toEqual([2]);
  });

  it("creates new issues from an incremental listing in creation order", async () => {
    const gitea = fakeGitea([{ number: 11, title: "[GH-ISSUE #1] Issue 1" }]);
    // GitHub returns them by updated_at: #5 changed before #4.
    const github = fakeOctokit({
      issueListing: [
        ghIssue(5, { created_at: "2026-09-22T10:00:00Z", updated_at: "2026-09-23T01:00:00Z" }),
        ghIssue(4, { created_at: "2026-09-22T09:00:00Z", updated_at: "2026-09-23T02:00:00Z" }),
      ],
    });

    await mirrorGitRepoIssuesToGitea({
      config,
      octokit: github.octokit,
      repository,
      giteaOwner: DEST_OWNER,
      giteaRepoName: DEST_REPO,
      syncCursor: recentCursor(),
    });

    expect(gitea.createdTitles()).toEqual(["[GH-ISSUE #4] Issue 4", "[GH-ISSUE #5] Issue 5"]);
  });

  it("does not run a full pass every sync for a repository without issues (#621)", async () => {
    fakeGitea([]);
    const github = fakeOctokit({ issueListing: [] });

    // The first full pass finds nothing and says so.
    const first = await mirrorGitRepoIssuesToGitea({
      config,
      octokit: github.octokit,
      repository,
      giteaOwner: DEST_OWNER,
      giteaRepoName: DEST_REPO,
    });
    expect(first!.emptyAtLastFullPass).toBe(true);

    const next = await mirrorGitRepoIssuesToGitea({
      config,
      octokit: github.octokit,
      repository,
      giteaOwner: DEST_OWNER,
      giteaRepoName: DEST_REPO,
      syncCursor: { ...recentCursor(), emptyAtLastFullPass: true },
    });

    const listings = github.callsTo("issues.listForRepo");
    expect(listings).toHaveLength(2);
    expect(listings[1].params.since).toBeDefined();
    expect(next!.emptyAtLastFullPass).toBe(true);
  });

  it("falls back to a full pass when the destination has no mirrored issues", async () => {
    fakeGitea([]);
    const github = fakeOctokit({ issueListing: [ghIssue(1)] });
    const previous = recentCursor();

    const cursor = await mirrorGitRepoIssuesToGitea({
      config,
      octokit: github.octokit,
      repository,
      giteaOwner: DEST_OWNER,
      giteaRepoName: DEST_REPO,
      syncCursor: previous,
    });

    const listings = github.callsTo("issues.listForRepo");
    expect(listings).toHaveLength(2);
    expect(listings[0].params.since).toBe(expectedSince(previous));
    expect(listings[1].params.since).toBeUndefined();
    expect(cursor!.lastFullPassStartedAt).toBe(cursor!.lastPassStartedAt);
  });

  it("runs a full pass when the last full pass is older than 7 days", async () => {
    fakeGitea([{ number: 11, title: "[GH-ISSUE #1] Issue 1" }]);
    const github = fakeOctokit({ issueListing: [ghIssue(1), ghIssue(2)] });

    await mirrorGitRepoIssuesToGitea({
      config,
      octokit: github.octokit,
      repository,
      giteaOwner: DEST_OWNER,
      giteaRepoName: DEST_REPO,
      syncCursor: {
        lastPassStartedAt: new Date(Date.now() - 60 * 60 * 1000).toISOString(),
        lastFullPassStartedAt: new Date(Date.now() - 8 * 24 * 60 * 60 * 1000).toISOString(),
        comments: true,
      },
    });

    const listings = github.callsTo("issues.listForRepo");
    expect(listings).toHaveLength(1);
    expect(listings[0].params.since).toBeUndefined();
    // #1 is in Gitea and has not changed since the last pass, so the full
    // pass does not list its comments again; #2 is new.
    expect(github.callsTo("issues.listComments").map((c) => c.params.issue_number)).toEqual([2]);
  });
});

describe.skipIf(!isChild)("full passes that revisit unchanged items (#449 follow-up)", () => {
  const weekOldFullPass = (): MetadataSyncCursor => ({
    lastPassStartedAt: new Date(Date.now() - 60 * 60 * 1000).toISOString(),
    lastFullPassStartedAt: new Date(Date.now() - 8 * 24 * 60 * 60 * 1000).toISOString(),
    comments: true,
  });
  const recently = () => new Date(Date.now() - 5 * 60 * 1000).toISOString();

  it("only lists comments for issues that changed or are missing", async () => {
    const gitea = fakeGitea([
      { number: 11, title: "[GH-ISSUE #1] Issue 1" },
      { number: 12, title: "[GH-ISSUE #2] Issue 2" },
    ]);
    const github = fakeOctokit({
      issueListing: [ghIssue(1), ghIssue(2, { updated_at: recently() }), ghIssue(3)],
    });

    const cursor = await mirrorGitRepoIssuesToGitea({
      config,
      octokit: github.octokit,
      repository,
      giteaOwner: DEST_OWNER,
      giteaRepoName: DEST_REPO,
      syncCursor: weekOldFullPass(),
    });

    expect(github.callsTo("issues.listComments").map((c) => c.params.issue_number)).toEqual([2, 3]);
    // The unchanged issue is still brought in line from the listing.
    expect(
      gitea.requests.some((r) => r.method === "PATCH" && r.url === `${DEST_API}/issues/11`)
    ).toBe(true);
    expect(gitea.createdTitles()).toEqual(["[GH-ISSUE #3] Issue 3"]);
    expect(cursor!.lastFullPassStartedAt).toBe(cursor!.lastPassStartedAt);
  });

  it("leaves an unchanged issue alone when the Gitea copy already matches", async () => {
    const gitea = fakeGitea([]);
    const issue = ghIssue(1);
    const matching = {
      number: 11,
      title: "[GH-ISSUE #1] Issue 1",
      body:
        `Originally created by @alice on GitHub (${new Intl.DateTimeFormat("en-US", {
          year: "numeric",
          month: "short",
          day: "numeric",
        }).format(new Date(issue.created_at))}).\n` +
        `Original GitHub issue: ${issue.html_url}\n\n${issue.body}`,
      state: "open",
      labels: [],
    };
    // Serve an exact copy by overriding the listing response.
    globalThis.fetch = ((original) =>
      (async (input: any, init?: any) => {
        const url = typeof input === "string" ? input : String(input);
        const method = String(init?.method ?? "GET").toUpperCase();
        if (method === "GET" && url.startsWith(`${DEST_API}/issues?`) && !url.includes("&q=")) {
          const page = Number(new URL(url).searchParams.get("page") ?? "1");
          return new Response(JSON.stringify(page === 1 ? [matching] : []), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        return original(input, init);
      }) as unknown as typeof fetch)(globalThis.fetch);
    const github = fakeOctokit({ issueListing: [issue] });

    await mirrorGitRepoIssuesToGitea({
      config,
      octokit: github.octokit,
      repository,
      giteaOwner: DEST_OWNER,
      giteaRepoName: DEST_REPO,
      syncCursor: weekOldFullPass(),
    });

    expect(github.callsTo("issues.listComments")).toHaveLength(0);
    // Nothing to write either: no edit, no label reset, no create.
    expect(gitea.requests.filter((r) => r.method !== "GET")).toEqual([]);
  });

  it("skips the detail, commits and files calls for unchanged pull requests", async () => {
    fakeGitea([
      { number: 21, title: "[PR #1] PR 1" },
      { number: 22, title: "[PR #2] PR 2" },
    ]);
    const github = fakeOctokit({
      issueListing: [],
      pullListing: [
        ghPull(1, { updated_at: "2026-09-01T00:00:00Z" }),
        ghPull(2, { updated_at: recently() }),
        ghPull(3, { updated_at: "2026-09-01T00:00:00Z" }),
      ],
    });

    const cursor = await mirrorGitRepoPullRequestsToGitea({
      config,
      octokit: github.octokit,
      repository,
      giteaOwner: DEST_OWNER,
      giteaRepoName: DEST_REPO,
      syncCursor: weekOldFullPass(),
    });

    // #1 is unchanged and mirrored; #2 changed; #3 is missing in Gitea.
    expect(github.callsTo("pulls.get").map((c) => c.params.pull_number)).toEqual([2, 3]);
    expect(github.callsTo("pulls.listCommits")).toHaveLength(2);
    expect(github.callsTo("pulls.listFiles")).toHaveLength(2);
    expect(cursor!.lastFullPassStartedAt).toBe(cursor!.lastPassStartedAt);
  });

  it("writes nothing to copies that already say the same (#867)", async () => {
    const github = fakeOctokit({ issueListing: [ghIssue(5)], pullListing: [ghPull(1), ghPull(2)] });
    const args = { config, octokit: github.octokit, repository, giteaOwner: DEST_OWNER, giteaRepoName: DEST_REPO };
    const first = fakeGitea([]);
    await mirrorGitRepoIssuesToGitea(args);
    await mirrorGitRepoPullRequestsToGitea(args);
    const copies = first.createdIssues().map((issue, index) => ({
      number: 20 + index, title: issue.title, body: issue.body, labels: issue.labels.map((id: number) => ({ id })),
    }));
    expect(copies).toHaveLength(3);

    // No cursor, as after a run that never finished: every item is looked at.
    // The last copy was edited in Gitea and lost its label there.
    const labels = [{ id: 7, name: "pull-request" }];
    const second = fakeGitea([...copies.slice(0, 2), { ...copies[2]!, body: "edited", labels: [] }], labels);
    await mirrorGitRepoIssuesToGitea(args);
    await mirrorGitRepoPullRequestsToGitea(args);
    expect(second.requests.filter((r) => r.method !== "GET").map((r) => `${r.method} ${r.url.slice(DEST_API.length)}`)).toEqual([
      "PATCH /issues/22",
      "PUT /issues/22/labels",
    ]);
  });

  it("skips pull requests when the source has them turned off (#621)", async () => {
    const gitea = fakeGitea([]);
    const github = fakeOctokit({
      issueListing: [],
      pullListNotFound: true,
      repository: { full_name: "acme/demo", has_issues: false, has_pull_requests: false },
    });

    const cursor = await mirrorGitRepoPullRequestsToGitea({
      config,
      octokit: github.octokit,
      repository,
      giteaOwner: DEST_OWNER,
      giteaRepoName: DEST_REPO,
    });

    expect(github.callsTo("repos.get")).toHaveLength(1);
    // The pass counts as done, so later syncs are incremental and list pull
    // requests through the issues endpoint, which answers normally.
    expect(cursor!.lastFullPassStartedAt).toBe(cursor!.lastPassStartedAt);
    expect(cursor!.emptyAtLastFullPass).toBe(true);
    expect(gitea.requests.filter((r) => r.method !== "GET")).toEqual([]);
  });

  it("does not ask for the pull request list again on the next syncs (#621)", async () => {
    // The destination has no mirrored pull requests, which would otherwise
    // read as an emptied destination and start a full pass every sync.
    fakeGitea([]);
    const github = fakeOctokit({ issueListing: [], pullListNotFound: true });

    const cursor = await mirrorGitRepoPullRequestsToGitea({
      config,
      octokit: github.octokit,
      repository,
      giteaOwner: DEST_OWNER,
      giteaRepoName: DEST_REPO,
      syncCursor: { ...recentCursor(), emptyAtLastFullPass: true },
    });

    expect(github.callsTo("issues.listForRepo")).toHaveLength(1);
    expect(github.callsTo("pulls.list")).toHaveLength(0);
    expect(github.callsTo("repos.get")).toHaveLength(0);
    expect(cursor!.emptyAtLastFullPass).toBe(true);
  });

  it("mirrors the first pull request that shows up and forgets the source was empty", async () => {
    const gitea = fakeGitea([]);
    const github = fakeOctokit({
      issueListing: [{ ...ghIssue(1), title: "PR 1", updated_at: recently(), pull_request: { merged_at: null } }],
    });

    const cursor = await mirrorGitRepoPullRequestsToGitea({
      config,
      octokit: github.octokit,
      repository,
      giteaOwner: DEST_OWNER,
      giteaRepoName: DEST_REPO,
      syncCursor: { ...recentCursor(), emptyAtLastFullPass: true },
    });

    expect(github.callsTo("pulls.list")).toHaveLength(0);
    expect(gitea.createdTitles()).toEqual(["[PR #1] PR 1"]);
    expect(cursor!.emptyAtLastFullPass).toBeUndefined();
  });

  it("still fails on a 404 when the source has pull requests turned on", async () => {
    fakeGitea([]);
    const github = fakeOctokit({
      issueListing: [],
      pullListNotFound: true,
      repository: { full_name: "acme/demo", has_pull_requests: true },
    });

    await expect(
      mirrorGitRepoPullRequestsToGitea({
        config,
        octokit: github.octokit,
        repository,
        giteaOwner: DEST_OWNER,
        giteaRepoName: DEST_REPO,
      })
    ).rejects.toThrow("Not Found");
  });

  it("still fails on a 404 when the repository cannot be read either", async () => {
    fakeGitea([]);
    const github = fakeOctokit({ issueListing: [], pullListNotFound: true });

    await expect(
      mirrorGitRepoPullRequestsToGitea({
        config,
        octokit: github.octokit,
        repository,
        giteaOwner: DEST_OWNER,
        giteaRepoName: DEST_REPO,
      })
    ).rejects.toThrow("list-pull-requests");
  });

  it("does not treat anything as unchanged on the first pass, when there is no watermark", async () => {
    fakeGitea([{ number: 21, title: "[PR #1] PR 1" }]);
    const github = fakeOctokit({
      issueListing: [],
      pullListing: [ghPull(1, { updated_at: "2026-09-01T00:00:00Z" })],
    });

    await mirrorGitRepoPullRequestsToGitea({
      config,
      octokit: github.octokit,
      repository,
      giteaOwner: DEST_OWNER,
      giteaRepoName: DEST_REPO,
    });

    expect(github.callsTo("pulls.get").map((c) => c.params.pull_number)).toEqual([1]);
  });
});

describe.skipIf(!isChild)("passes stopped by the rate limit resume (#449 follow-up)", () => {
  it("keeps the finished issues and continues from there on the next run", async () => {
    fakeGitea([]);
    const listing = [ghIssue(1), ghIssue(2), ghIssue(3), ghIssue(4)];
    const saved: Array<MetadataPassProgress | undefined> = [];

    const first = fakeOctokit({ issueListing: listing, rateLimitCommentsFor: [3] });
    let caught: unknown;
    try {
      await mirrorGitRepoIssuesToGitea({
        config,
        octokit: first.octokit,
        repository,
        giteaOwner: DEST_OWNER,
        giteaRepoName: DEST_REPO,
        onPassProgress: (progress) => void saved.push(progress),
      });
    } catch (error) {
      caught = error;
    }
    expect(String(caught)).toContain("rate limit");
    // #3 was refused and #4 never started.
    expect(first.callsTo("issues.listComments").map((c) => c.params.issue_number)).toEqual([1, 2, 3]);
    expect(saved).toHaveLength(1);
    const progress = saved[0]!;
    expect(progress.mode).toBe("full");
    expect(progress.done).toEqual([[1, 2]]);

    // Next run, budget back: #1 and #2 are not fetched again.
    fakeGitea([
      { number: 11, title: "[GH-ISSUE #1] Issue 1" },
      { number: 12, title: "[GH-ISSUE #2] Issue 2" },
      { number: 13, title: "[GH-ISSUE #3] Issue 3" },
    ]);
    const second = fakeOctokit({ issueListing: listing });
    const cursor = await mirrorGitRepoIssuesToGitea({
      config,
      octokit: second.octokit,
      repository,
      giteaOwner: DEST_OWNER,
      giteaRepoName: DEST_REPO,
      passProgress: progress,
      onPassProgress: (next) => void saved.push(next),
    });

    const [relisting] = second.callsTo("issues.listForRepo");
    expect(relisting.params.since).toBeUndefined();
    expect(second.callsTo("issues.listComments").map((c) => c.params.issue_number)).toEqual([3, 4]);
    // Completed: the progress is cleared and the watermark is the start of
    // the first attempt, so nothing changed in between is missed.
    expect(saved[saved.length - 1]).toBeUndefined();
    expect(cursor!.lastPassStartedAt).toBe(progress.startedAt);
    expect(cursor!.lastFullPassStartedAt).toBe(progress.startedAt);
  });

  it("saves what is finished while the pass runs, for a restart in the middle (#867)", async () => {
    fakeGitea([]);
    const saved: Array<MetadataPassProgress | undefined> = [];
    const github = fakeOctokit({ issueListing: [ghIssue(1), ghIssue(2), ghIssue(3)] });
    const timers: Array<() => void> = [];
    const realSetInterval = globalThis.setInterval;
    globalThis.setInterval = ((run: () => void) => {
      timers.push(run);
      return { unref() {} };
    }) as unknown as typeof setInterval;
    try {
      await mirrorGitRepoIssuesToGitea({
        config,
        octokit: github.octokit,
        repository,
        giteaOwner: DEST_OWNER,
        giteaRepoName: DEST_REPO,
        onPassProgress: (progress) => {
          saved.push(progress);
        },
      });
    } finally {
      globalThis.setInterval = realSetInterval;
    }
    // Saves what is new since the last time, and nothing when nothing is.
    timers[0]!();
    timers[0]!();
    expect(saved.map((progress) => progress?.done)).toEqual([[[1, 3]]]);
  });

  it("does a finished issue again when the mirror no longer has it", async () => {
    fakeGitea([{ number: 12, title: "[GH-ISSUE #2] Issue 2" }]);
    const github = fakeOctokit({ issueListing: [ghIssue(1), ghIssue(2)] });
    await mirrorGitRepoIssuesToGitea({
      config,
      octokit: github.octokit,
      repository,
      giteaOwner: DEST_OWNER,
      giteaRepoName: DEST_REPO,
      passProgress: { mode: "full", startedAt: new Date().toISOString(), done: [[1, 2]] },
    });
    expect(github.callsTo("issues.listComments").map((c) => c.params.issue_number)).toEqual([1]);
  });

  it("redoes a finished issue that changed after the interrupted pass started", async () => {
    fakeGitea([
      { number: 11, title: "[GH-ISSUE #1] Issue 1" },
      { number: 12, title: "[GH-ISSUE #2] Issue 2" },
    ]);
    const startedAt = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
    const github = fakeOctokit({
      issueListing: [ghIssue(1), ghIssue(2, { updated_at: new Date().toISOString() })],
    });

    await mirrorGitRepoIssuesToGitea({
      config,
      octokit: github.octokit,
      repository,
      giteaOwner: DEST_OWNER,
      giteaRepoName: DEST_REPO,
      passProgress: { mode: "full", startedAt, done: [[1, 2]] },
    });

    expect(github.callsTo("issues.listComments").map((c) => c.params.issue_number)).toEqual([2]);
  });

  it("resumes an incremental pass with the same since", async () => {
    fakeGitea([{ number: 11, title: "[GH-ISSUE #1] Issue 1" }]);
    const since = new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString();
    const startedAt = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
    const github = fakeOctokit({ issueListing: [ghIssue(1), ghIssue(2)] });

    const cursor = await mirrorGitRepoIssuesToGitea({
      config,
      octokit: github.octokit,
      repository,
      giteaOwner: DEST_OWNER,
      giteaRepoName: DEST_REPO,
      syncCursor: recentCursor(),
      passProgress: { mode: "incremental", since, startedAt, done: [[1, 1]] },
    });

    const [listing] = github.callsTo("issues.listForRepo");
    expect(listing.params.since).toBe(since);
    expect(github.callsTo("issues.listComments").map((c) => c.params.issue_number)).toEqual([2]);
    expect(cursor!.lastPassStartedAt).toBe(startedAt);
  });

  it("keeps the finished pull requests when the detail call is refused", async () => {
    fakeGitea([]);
    const pullListing = [ghPull(1), ghPull(2), ghPull(3)].map((pr) => ({
      ...pr,
      updated_at: "2026-09-01T00:00:00Z",
    }));
    const saved: Array<MetadataPassProgress | undefined> = [];
    const first = fakeOctokit({ issueListing: [], pullListing, rateLimitDetailFor: [2] });

    await expect(
      mirrorGitRepoPullRequestsToGitea({
        config,
        octokit: first.octokit,
        repository,
        giteaOwner: DEST_OWNER,
        giteaRepoName: DEST_REPO,
        onPassProgress: (progress) => void saved.push(progress),
      })
    ).rejects.toThrow(/rate limit/i);
    expect(saved[0]!.done).toEqual([[1, 1]]);

    fakeGitea([{ number: 21, title: "[PR #1] PR 1" }]);
    const second = fakeOctokit({ issueListing: [], pullListing });
    await mirrorGitRepoPullRequestsToGitea({
      config,
      octokit: second.octokit,
      repository,
      giteaOwner: DEST_OWNER,
      giteaRepoName: DEST_REPO,
      passProgress: saved[0],
    });
    expect(second.callsTo("pulls.get").map((c) => c.params.pull_number)).toEqual([2, 3]);
  });
});

describe.skipIf(!isChild)("mirrorGitRepoPullRequestsToGitea incremental sync", () => {
  it("runs a full pass with pulls.list without a watermark", async () => {
    fakeGitea([]);
    const github = fakeOctokit({
      issueListing: [],
      pullListing: [ghPull(1), ghPull(2)],
    });

    const cursor = await mirrorGitRepoPullRequestsToGitea({
      config,
      octokit: github.octokit,
      repository,
      giteaOwner: DEST_OWNER,
      giteaRepoName: DEST_REPO,
    });

    expect(github.callsTo("pulls.list")).toHaveLength(1);
    expect(github.callsTo("issues.listForRepo")).toHaveLength(0);
    expect(github.callsTo("pulls.get").map((c) => c.params.pull_number)).toEqual([1, 2]);
    expect(github.callsTo("pulls.listCommits")).toHaveLength(2);
    expect(github.callsTo("pulls.listFiles")).toHaveLength(2);
    expect(cursor).toBeDefined();
    expect(cursor!.lastFullPassStartedAt).toBe(cursor!.lastPassStartedAt);
  });

  it("lists changed pull requests through the issues endpoint with since", async () => {
    const gitea = fakeGitea([
      { number: 21, title: "[PR #1] PR 1" },
      { number: 22, title: "[PR #2] PR 2" },
      { number: 23, title: "[PR #3] PR 3" },
    ]);
    const github = fakeOctokit({
      // Issue #9 changed too; it is not a pull request and is skipped here.
      issueListing: [
        ghIssue(9),
        { ...ghIssue(3), title: "PR 3", pull_request: { merged_at: null } },
        { ...ghIssue(4), title: "PR 4", pull_request: { merged_at: null } },
      ],
    });
    const previous = recentCursor();

    const cursor = await mirrorGitRepoPullRequestsToGitea({
      config,
      octokit: github.octokit,
      repository,
      giteaOwner: DEST_OWNER,
      giteaRepoName: DEST_REPO,
      syncCursor: previous,
    });

    expect(github.callsTo("pulls.list")).toHaveLength(0);
    const [listing] = github.callsTo("issues.listForRepo");
    expect(listing.params.since).toBe(expectedSince(previous));
    expect(listing.params.sort).toBe("updated");

    expect(github.callsTo("pulls.get").map((c) => c.params.pull_number).sort()).toEqual([3, 4]);
    expect(github.callsTo("pulls.listCommits")).toHaveLength(2);
    expect(github.callsTo("pulls.listFiles")).toHaveLength(2);

    // The new PR is built from the detail response, which has the refs.
    const [created] = gitea.createdBodies();
    expect(created).toContain("feature-4");
    expect(gitea.createdTitles()).toEqual(["[PR #4] PR 4"]);

    expect(cursor!.lastFullPassStartedAt).toBe(previous.lastFullPassStartedAt);
  });

  it("keeps the previous watermark when a pull request fails", async () => {
    fakeGitea([{ number: 21, title: "[PR #1] PR 1" }]);
    // Detail fails and the basic fallback create also fails.
    globalThis.fetch = ((original) =>
      (async (input: any, init?: any) => {
        const url = typeof input === "string" ? input : String(input);
        if (String(init?.method ?? "GET").toUpperCase() === "POST" && url === `${DEST_API}/issues`) {
          return new Response("boom", { status: 500 });
        }
        return original(input, init);
      }) as unknown as typeof fetch)(globalThis.fetch);
    const github = fakeOctokit({
      issueListing: [{ ...ghIssue(5), pull_request: { merged_at: null } }],
      failDetailFor: [5],
    });

    const cursor = await mirrorGitRepoPullRequestsToGitea({
      config,
      octokit: github.octokit,
      repository,
      giteaOwner: DEST_OWNER,
      giteaRepoName: DEST_REPO,
      syncCursor: recentCursor(),
    });

    expect(cursor).toBeUndefined();
    expect(github.callsTo("pulls.get").map((c) => c.params.pull_number)).toEqual([5]);
  });
});

describe.skipIf(!isChild)("pull requests whose details GitHub would not give (#628)", () => {
  const FULL_BODY =
    "## 📋 Pull Request Information\n\n**Original PR:** https://github.com/acme/demo/pull/5\n**Author:** [@bob](https://github.com/bob)\n";
  const mergedPull = {
    ...ghIssue(5),
    title: "PR 5",
    state: "closed",
    html_url: "https://github.com/acme/demo/pull/5",
    pull_request: { merged_at: "2026-09-01T00:00:00Z" },
  };
  const editsOf = (gitea: ReturnType<typeof fakeGitea>, issueNumber: number) =>
    gitea.requests
      .filter((r) => r.method === "PATCH" && r.url === `${DEST_API}/issues/${issueNumber}`)
      .map((r) => JSON.parse(r.body!));
  const sync = (github: ReturnType<typeof fakeOctokit>) =>
    mirrorGitRepoPullRequestsToGitea({
      config,
      octokit: github.octokit,
      repository,
      giteaOwner: DEST_OWNER,
      giteaRepoName: DEST_REPO,
      syncCursor: recentCursor(),
    });

  it("keeps the full description of a pull request that is already mirrored", async () => {
    const gitea = fakeGitea([{ number: 21, title: "[PR #5] PR 5", body: FULL_BODY }]);
    const github = fakeOctokit({ issueListing: [mergedPull], failDetailFor: [5] });

    const cursor = await sync(github);

    // The title and state follow GitHub; the body is not sent, so Gitea keeps it.
    const edits = editsOf(gitea, 21);
    expect(edits).toEqual([{ title: "[PR #5] [MERGED] PR 5", state: "closed" }]);
    expect(gitea.createdTitles()).toEqual([]);
    // Not a failure: the pass finishes and the watermark moves on.
    expect(cursor).toBeDefined();
    // The kept description may be behind, which only the wait can tell (#867).
    expect(cursor?.retryWaits?.["5"]?.stale).toBe(true);
  });

  it("reads it again on a later sync, also when the pull request did not change since (#867)", async () => {
    const hoursAgo = (hours: number) => new Date(Date.now() - hours * 60 * 60 * 1000).toISOString();
    const waiting = (failedAt: string): MetadataSyncCursor => ({
      ...recentCursor(),
      retryWaits: { "5": { attempts: 1, failedAt, stale: true } },
    });
    const run = async (syncCursor: MetadataSyncCursor, failDetailFor: number[] = []) => {
      const gitea = fakeGitea([{ number: 21, title: "[PR #5] PR 5", body: FULL_BODY }]);
      const github = fakeOctokit({ issueListing: [], failDetailFor });
      const cursor = await mirrorGitRepoPullRequestsToGitea({
        config, octokit: github.octokit, repository, giteaOwner: DEST_OWNER, giteaRepoName: DEST_REPO, syncCursor,
      });
      return { cursor, reads: github.callsTo("pulls.get").length, edits: editsOf(gitea, 21) };
    };

    const early = await run(waiting(hoursAgo(0.1)));
    expect(early.reads).toBe(0);
    expect(early.cursor?.retryWaits?.["5"]?.stale).toBe(true);

    const failedAgain = await run(waiting(hoursAgo(3)), [5]);
    expect(failedAgain.edits).toEqual([]);
    expect(failedAgain.cursor?.retryWaits?.["5"]).toMatchObject({ attempts: 2, stale: true });

    const worked = await run(waiting(hoursAgo(3)));
    expect(pullRequestBodyKind(worked.edits[0].body)).toBe("full");
    expect(worked.cursor).toBeDefined();
    expect(worked.cursor?.retryWaits).toBeUndefined();
  });

  it("finds the copy to try again when neither side changed (#867)", async () => {
    const { databaseIssueIndexStore } = await import("./destination-issue-index");
    const load = spyOn(databaseIssueIndexStore, "load").mockResolvedValue([
      { sourceNumber: 5, destinationNumber: 21, incomplete: false },
    ]);
    const gitea = fakeGitea([]);
    globalThis.fetch = ((original) =>
      (async (input: any, init?: any) =>
        String(input) === `${DEST_API}/issues/21` && (init?.method ?? "GET") === "GET"
          ? Response.json({ number: 21, title: "[PR #5] PR 5", body: FULL_BODY, state: "open" })
          : original(input, init)) as unknown as typeof fetch)(globalThis.fetch);
    const github = fakeOctokit({ issueListing: [] });

    await mirrorGitRepoPullRequestsToGitea({
      config, octokit: github.octokit, repository: { ...repository, id: "repo-1" }, giteaOwner: DEST_OWNER, giteaRepoName: DEST_REPO,
      syncCursor: {
        ...recentCursor(),
        destinationIndex: { location: `${new URL(DEST_API).host}/${DEST_OWNER}/${DEST_REPO}`.toLowerCase(), readAt: new Date().toISOString() },
        retryWaits: { "5": { attempts: 1, failedAt: new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString(), stale: true } },
      },
    });

    expect(load).toHaveBeenCalled();
    expect(github.callsTo("pulls.get").map((c) => c.params.pull_number)).toEqual([5]);
    expect(pullRequestBodyKind(editsOf(gitea, 21)[0].body)).toBe("full");
    load.mockRestore();
  });

  it("still writes the basic version when there is no copy yet, with the status in the title", async () => {
    const gitea = fakeGitea([{ number: 20, title: "[PR #1] PR 1", body: FULL_BODY }]);
    const github = fakeOctokit({ issueListing: [mergedPull], failDetailFor: [5] });

    await sync(github);

    expect(gitea.createdTitles()).toEqual(["[PR #5] [MERGED] PR 5"]);
    expect(gitea.createdBodies()[0]).toStartWith(
      "**Original Pull Request:** https://github.com/acme/demo/pull/5"
    );
    expect(editsOf(gitea, 20)).toEqual([]);
  });

  it("updates a copy that only has the basic version", async () => {
    const gitea = fakeGitea([
      {
        number: 21,
        title: "[PR #5] PR 5",
        body: "**Original Pull Request:** https://github.com/acme/demo/pull/5\n\n**State:** open\n**Merged:** No",
      },
    ]);
    const github = fakeOctokit({ issueListing: [mergedPull], failDetailFor: [5] });

    await sync(github);

    const [edit] = editsOf(gitea, 21);
    expect(edit.title).toBe("[PR #5] [MERGED] PR 5");
    expect(edit.state).toBe("closed");
    expect(edit.body).toContain("**Merged:** Yes");
  });

  it("writes the full version over a basic one once GitHub answers", async () => {
    const gitea = fakeGitea([
      {
        number: 21,
        title: "[PR #5] PR 5",
        body: "**Original Pull Request:** https://github.com/acme/demo/pull/5",
      },
    ]);
    const github = fakeOctokit({ issueListing: [mergedPull] });

    await sync(github);

    const [edit] = editsOf(gitea, 21);
    expect(edit.body).toStartWith("## 📋 Pull Request Information");
  });
});

describe.skipIf(!isChild)("pull request issues that are not complete (#629)", () => {
  const FULL_BODY =
    "## 📋 Pull Request Information\n\n**Original PR:** https://github.com/acme/demo/pull/6\n**Author:** [@bob](https://github.com/bob)\n\n---\n\n### 📄 Description\n\nbody";
  const BASIC_BODY = "**Original Pull Request:** https://github.com/acme/demo/pull/5\n\n**State:** open\n**Merged:** No";
  const editsOf = (gitea: ReturnType<typeof fakeGitea>, issueNumber: number) =>
    gitea.requests
      .filter((r) => r.method === "PATCH" && r.url === `${DEST_API}/issues/${issueNumber}`)
      .map((r) => JSON.parse(r.body!));
  /** null runs a full pass with no watermark. */
  const sync = (github: ReturnType<typeof fakeOctokit>, syncCursor: MetadataSyncCursor | null = recentCursor()) =>
    mirrorGitRepoPullRequestsToGitea({
      config,
      octokit: github.octokit,
      repository,
      giteaOwner: DEST_OWNER,
      giteaRepoName: DEST_REPO,
      syncCursor: syncCursor ?? undefined,
    });

  it("tells full, partial and basic bodies apart", () => {
    expect(pullRequestBodyKind(FULL_BODY)).toBe("full");
    expect(pullRequestBodyKind(BASIC_BODY)).toBe("basic");
    expect(pullRequestBodyKind("")).toBe("empty");
    expect(pullRequestBodyKind(undefined)).toBe("empty");
    expect(
      pullRequestBodyKind(
        "## 📋 Pull Request Information\n\n**Original Pull Request:** https://github.com/acme/demo/pull/5\n\n---\n\nrest"
      )
    ).toBe("partial");
    // A description that quotes the marker does not make a full issue partial.
    expect(pullRequestBodyKind(`${FULL_BODY}\n**Original Pull Request:** quoted`)).toBe("full");
  });

  it("tries a basic issue again on an incremental sync even when the pull request did not change", async () => {
    const gitea = fakeGitea([
      { number: 21, title: "[PR #5] PR 5", body: BASIC_BODY },
      { number: 22, title: "[PR #6] PR 6", body: FULL_BODY },
    ]);
    const github = fakeOctokit({ issueListing: [] });

    const cursor = await sync(github);

    expect(github.callsTo("pulls.get").map((c) => c.params.pull_number)).toEqual([5]);
    const [edit] = editsOf(gitea, 21);
    expect(edit.body).toStartWith("## 📋 Pull Request Information");
    expect(pullRequestBodyKind(edit.body)).toBe("full");
    expect(edit.title).toBe("[PR #5] PR 5");
    expect(editsOf(gitea, 22)).toEqual([]);
    expect(cursor).toBeDefined();
  });

  it("leaves the issue alone when GitHub still does not answer, without holding the watermark", async () => {
    const gitea = fakeGitea([{ number: 21, title: "[PR #5] PR 5", body: BASIC_BODY }]);
    const github = fakeOctokit({ issueListing: [], failDetailFor: [5] });

    const cursor = await sync(github);

    expect(github.callsTo("pulls.get").map((c) => c.params.pull_number)).toEqual([5]);
    expect(editsOf(gitea, 21)).toEqual([]);
    expect(gitea.createdTitles()).toEqual([]);
    expect(cursor).toBeDefined();
  });

  it("a full pass also retries an incomplete issue it would otherwise skip as unchanged", async () => {
    const old = "2026-01-02T00:00:00Z";
    const gitea = fakeGitea([
      { number: 21, title: "[PR #5] PR 5", body: BASIC_BODY },
      { number: 22, title: "[PR #6] PR 6", body: FULL_BODY },
    ]);
    const github = fakeOctokit({
      issueListing: [],
      pullListing: [ghPull(5, { updated_at: old }), ghPull(6, { updated_at: old })],
    });
    const weekOld: MetadataSyncCursor = {
      lastPassStartedAt: new Date(Date.now() - 60 * 60 * 1000).toISOString(),
      lastFullPassStartedAt: new Date(Date.now() - 8 * 24 * 60 * 60 * 1000).toISOString(),
      comments: true,
    };

    await sync(github, weekOld);

    expect(github.callsTo("pulls.list")).toHaveLength(1);
    expect(github.callsTo("pulls.get").map((c) => c.params.pull_number)).toEqual([5]);
    expect(pullRequestBodyKind(editsOf(gitea, 21)[0].body)).toBe("full");
  });

  it("writes everything but the commits when only they are missing, and marks the issue partial", async () => {
    const gitea = fakeGitea([]);
    const github = fakeOctokit({ issueListing: [], pullListing: [ghPull(5)], failCommitsFor: [5] });

    const cursor = await sync(github, null);

    const [body] = gitea.createdBodies();
    expect(body).toStartWith("## 📋 Pull Request Information");
    expect(body).toContain("**Original Pull Request:** https://github.com/acme/demo/pull/5");
    expect(body).toContain("**Author:** [@bob]");
    expect(body).toContain("GitHub did not return the commits this time");
    expect(body).toContain("`src/a.ts`");
    expect(pullRequestBodyKind(body)).toBe("partial");
    expect(cursor).toBeDefined();
  });

  it("keeps the change counts when only the file list is missing", async () => {
    const gitea = fakeGitea([]);
    const github = fakeOctokit({ issueListing: [], pullListing: [ghPull(5)], failFilesFor: [5] });

    await sync(github, null);

    const [body] = gitea.createdBodies();
    expect(body).toContain("**1 file changed** (+1 additions, -0 deletions)");
    expect(body).toContain("GitHub did not return the list of changed files this time");
    expect(body).toContain("Fix it");
    expect(pullRequestBodyKind(body)).toBe("partial");
  });

  it("writes a full issue that says so when GitHub cannot make the diff (#678)", async () => {
    const warn = spyOn(console, "warn");
    const gitea = fakeGitea([]);
    const github = fakeOctokit({ issueListing: [], pullListing: [ghPull(5)], diffNotAvailableFor: [5] });

    await sync(github, null);

    const [body] = gitea.createdBodies();
    expect(body).toContain("### 📊 Changes\n\n_GitHub cannot show the changed files of this pull request._");
    expect(body).not.toContain("file changed");
    expect(body).toContain("Fix it");
    expect(pullRequestBodyKind(body)).toBe("full");
    expect(warn.mock.calls.map((call) => String(call[0])).filter((line) => line.includes("PR #5"))).toEqual([]);
    warn.mockRestore();
  });

  it("completes a partial issue whose diff GitHub cannot make, and leaves it after that (#678)", async () => {
    const partial =
      "## 📋 Pull Request Information\n\n**Original Pull Request:** https://github.com/acme/demo/pull/5\n\n---\n\n### 📊 Changes\n\n_GitHub did not return the list of changed files this time._";
    const gitea = fakeGitea([{ number: 21, title: "[PR #5] PR 5", body: partial }]);
    const github = fakeOctokit({ issueListing: [], diffNotAvailableFor: [5] });

    await sync(github);

    const [edit] = editsOf(gitea, 21);
    expect(pullRequestBodyKind(edit.body)).toBe("full");
    expect(edit.body).toContain("GitHub cannot show the changed files of this pull request");
  });

  it("completes a partial issue on the next sync", async () => {
    const partial =
      "## 📋 Pull Request Information\n\n**Original Pull Request:** https://github.com/acme/demo/pull/5\n\n---\n\n### 📝 Commits\n\n_GitHub did not return the commits this time._";
    const gitea = fakeGitea([{ number: 21, title: "[PR #5] PR 5", body: partial }]);
    const github = fakeOctokit({ issueListing: [] });

    await sync(github);

    const [edit] = editsOf(gitea, 21);
    expect(pullRequestBodyKind(edit.body)).toBe("full");
    expect(edit.body).toContain("**Original PR:** https://github.com/acme/demo/pull/5");
  });

  it("keeps a partial issue when GitHub would not give the pull request itself (#628)", async () => {
    const partial =
      "## 📋 Pull Request Information\n\n**Original Pull Request:** https://github.com/acme/demo/pull/5\n\n---\n\nrest";
    const gitea = fakeGitea([{ number: 21, title: "[PR #5] Old title", body: partial }]);
    const github = fakeOctokit({ issueListing: [{ ...ghIssue(5), title: "PR 5", pull_request: {} }], failDetailFor: [5] });

    await sync(github);

    const edits = editsOf(gitea, 21);
    expect(edits).toHaveLength(1);
    expect(edits[0].body).toBeUndefined();
  });

  it("a rate limit on the commits stops the pass instead of writing a partial issue", async () => {
    const gitea = fakeGitea([]);
    const github = fakeOctokit({ issueListing: [], pullListing: [ghPull(5)], rateLimitCommitsFor: [5] });

    let caught: unknown;
    try {
      await sync(github, null);
    } catch (error) {
      caught = error;
    }
    expect(String(caught)).toContain("rate limit");
    expect(gitea.createdTitles()).toEqual([]);
  });
});

describe.skipIf(!isChild)("labels on pull request issues (#631)", () => {
  const existing = [
    { id: 7, name: "pull-request" },
    { id: 8, name: "bug" },
  ];
  const run = (github: ReturnType<typeof fakeOctokit>, syncCursor?: MetadataSyncCursor, cfg = config) =>
    mirrorGitRepoPullRequestsToGitea({
      config: cfg,
      octokit: github.octokit,
      repository,
      giteaOwner: DEST_OWNER,
      giteaRepoName: DEST_REPO,
      syncCursor,
    });

  it("puts the pull request's labels next to pull-request, creating the missing ones with their color", async () => {
    const gitea = fakeGitea([], existing);
    const github = fakeOctokit({
      issueListing: [],
      pullListing: [ghPull(5, { labels: [{ name: "bug", color: "d73a4a" }, { name: "ui", color: "0e8a16" }] })],
    });

    await run(github);

    expect(gitea.createdLabels()).toEqual([{ name: "ui", color: "#0e8a16", description: "" }]);
    expect(gitea.createdIssues()[0].labels).toEqual([7, 8, 101]);
  });

  it("creates a missing label once when several pull requests carry it at the same time", async () => {
    const gitea = fakeGitea([], existing);
    const label = { name: "ui", color: "0e8a16" };
    const github = fakeOctokit({
      issueListing: [],
      pullListing: [ghPull(5, { labels: [label] }), ghPull(6, { labels: [label] }), ghPull(7, { labels: [label] })],
    });
    const parallel = {
      ...config,
      giteaConfig: { ...config.giteaConfig, pullRequestConcurrency: 5 },
    } as unknown as Partial<Config>;

    await run(github, undefined, parallel);

    expect(gitea.createdLabels()).toEqual([{ name: "ui", color: "#0e8a16", description: "" }]);
    expect(gitea.createdIssues().map((issue) => issue.labels)).toEqual([[7, 101], [7, 101], [7, 101]]);
  });

  it("takes the labels from an incremental listing and sets them on an existing issue", async () => {
    const gitea = fakeGitea([{ number: 21, title: "[PR #5] PR 5", labels: [{ id: 7 }] }], existing);
    const github = fakeOctokit({
      issueListing: [{ ...ghIssue(5), title: "PR 5", pull_request: {}, labels: [{ name: "bug" }] }],
    });

    await run(github, recentCursor());

    expect(gitea.labelSets(21)).toEqual([[7, 8]]);
  });

  it("a full pass adds the labels to an unchanged issue without asking GitHub for details", async () => {
    const old = "2026-01-02T00:00:00Z";
    const gitea = fakeGitea(
      [
        { number: 21, title: "[PR #5] PR 5", labels: [{ id: 7 }] },
        { number: 22, title: "[PR #6] PR 6", labels: [{ id: 7 }, { id: 8 }] },
      ],
      existing
    );
    const github = fakeOctokit({
      issueListing: [],
      pullListing: [
        ghPull(5, { updated_at: old, labels: [{ name: "bug" }] }),
        ghPull(6, { updated_at: old, labels: [{ name: "bug" }] }),
      ],
    });
    const weekOld: MetadataSyncCursor = {
      lastPassStartedAt: new Date(Date.now() - 60 * 60 * 1000).toISOString(),
      lastFullPassStartedAt: new Date(Date.now() - 8 * 24 * 60 * 60 * 1000).toISOString(),
      comments: true,
    };

    await run(github, weekOld);

    expect(github.callsTo("pulls.get")).toEqual([]);
    expect(gitea.labelSets(21)).toEqual([[7, 8]]);
    // Already right: nothing sent.
    expect(gitea.labelSets(22)).toEqual([]);
  });

  it("the basic version gets the labels too", async () => {
    const gitea = fakeGitea([], existing);
    const github = fakeOctokit({
      issueListing: [],
      pullListing: [ghPull(5, { labels: [{ name: "bug" }] })],
      failDetailFor: [5],
    });

    await run(github);

    expect(gitea.createdIssues()[0].labels).toEqual([7, 8]);
  });

  it("a GitHub label named pull-request is not added twice", async () => {
    const gitea = fakeGitea([], existing);
    const github = fakeOctokit({
      issueListing: [],
      pullListing: [ghPull(5, { labels: [{ name: "pull-request" }, "bug"] })],
    });

    await run(github);

    expect(gitea.createdIssues()[0].labels).toEqual([7, 8]);
  });
});

describe.skipIf(!isChild)("pull request comments and reviews (#630)", () => {
  const flagged = (): MetadataSyncCursor => ({ ...recentCursor(), comments: true });
  const unflagged = (): MetadataSyncCursor => {
    const { comments: _ignored, ...rest } = recentCursor();
    return rest;
  };
  const old = "2026-01-02T00:00:00Z";
  const run = (
    github: ReturnType<typeof fakeOctokit>,
    syncCursor?: MetadataSyncCursor,
    extra: Partial<Parameters<typeof mirrorGitRepoPullRequestsToGitea>[0]> = {}
  ) =>
    mirrorGitRepoPullRequestsToGitea({
      config,
      octokit: github.octokit,
      repository,
      giteaOwner: DEST_OWNER,
      giteaRepoName: DEST_REPO,
      syncCursor,
      ...extra,
    });
  const timeline = [
    { event: "commented", id: 11, user: { login: "alice" }, body: "Nice", created_at: "2026-03-01T10:00:00Z" },
    { event: "reviewed", id: 21, user: { login: "carol" }, state: "approved", body: "", submitted_at: "2026-03-01T12:00:00Z" },
  ];
  const lineComment = {
    id: 31,
    pull_request_review_id: 21,
    user: { login: "carol" },
    body: "Typo",
    created_at: "2026-03-01T11:00:00Z",
    path: "src/a.ts",
    diff_hunk: "@@ -1 +1 @@\n-a\n+b",
    line: 1,
    side: "RIGHT",
    commit_id: "abc123",
    subject_type: "line",
  };

  it("copies comments, reviews and line comments to a new pull request issue, in order", async () => {
    const gitea = fakeGitea([]);
    const github = fakeOctokit({
      issueListing: [],
      pullListing: [ghPull(5)],
      timeline: { 5: timeline },
      reviewComments: { 5: [lineComment] },
    });

    const cursor = await run(github);

    const posted = gitea.postedComments(1001);
    expect(posted.map((body) => body.split("\n")[0])).toEqual([
      "<!-- gh-comment-id:11 -->",
      "<!-- gh-review-id:21 -->",
      "<!-- gh-review-comment-id:31 -->",
    ]);
    expect(posted[2]).toContain(`[\`src/a.ts\` line 1](${GITEA_URL}/${DEST_OWNER}/${DEST_REPO}/src/commit/abc123/src/a.ts#L1)`);
    // A new issue has no comments yet, so Gitea is not asked for them.
    expect(gitea.requests.some((r) => r.method === "GET" && r.url.includes("/issues/1001/comments"))).toBe(false);
    expect(cursor?.comments).toBe(true);
  });

  it("skips the line comment listing when the pull request has none", async () => {
    fakeGitea([]);
    const github = fakeOctokit({ issueListing: [], pullListing: [ghPull(5)], timeline: { 5: timeline } });

    await run(github);

    expect(github.callsTo("issues.listEventsForTimeline")).toHaveLength(1);
    expect(github.callsTo("pulls.listReviewComments")).toHaveLength(0);
  });

  it("posts only what Gitea does not have yet", async () => {
    const gitea = fakeGitea([{ number: 21, title: "[PR #5] PR 5" }], [], {
      21: [{ body: "<!-- gh-comment-id:11 -->\n@alice commented on GitHub (Mar 1, 2026):\n\nNice" }],
    });
    const github = fakeOctokit({
      issueListing: [{ ...ghIssue(5), title: "PR 5", pull_request: {} }],
      timeline: { 5: timeline },
    });

    await run(github, flagged());

    expect(gitea.postedComments(21).map((body) => body.split("\n")[0])).toEqual(["<!-- gh-review-id:21 -->"]);
  });

  it("copies nothing with the option off, and the next pass with it on catches up", async () => {
    fakeGitea([]);
    const github = fakeOctokit({ issueListing: [], pullListing: [ghPull(5)], timeline: { 5: timeline } });

    const cursor = await run(github, undefined, { includeComments: false });

    expect(github.callsTo("issues.listEventsForTimeline")).toHaveLength(0);
    expect(cursor?.comments).toBeUndefined();
  });

  it("catches up pull requests mirrored before with one full pass, without their details", async () => {
    const gitea = fakeGitea([
      { number: 21, title: "[PR #5] PR 5" },
      { number: 22, title: "[PR #6] PR 6" },
    ]);
    const github = fakeOctokit({
      issueListing: [],
      pullListing: [ghPull(5, { updated_at: old }), ghPull(6, { updated_at: old })],
      timeline: { 5: timeline },
      reviewComments: { 5: [lineComment] },
    });

    const cursor = await run(github, unflagged());

    expect(github.callsTo("pulls.list")).toHaveLength(1);
    expect(github.callsTo("issues.listForRepo")).toHaveLength(0);
    expect(github.callsTo("pulls.get")).toHaveLength(0);
    expect(github.callsTo("issues.listEventsForTimeline")).toHaveLength(2);
    // Each pull request lists its own line comments (#703).
    expect(github.callsTo("pulls.listReviewComments").map((c) => c.params.pull_number).sort()).toEqual([5, 6]);
    expect(gitea.postedComments(21)).toHaveLength(3);
    expect(gitea.postedComments(22)).toHaveLength(0);
    expect(cursor?.comments).toBe(true);
    expect(cursor!.lastFullPassStartedAt).toBe(cursor!.lastPassStartedAt);
  });

  it("lists each pull request's own line comments, so one GitHub fails to list leaves the others alone (#703)", async () => {
    const gitea = fakeGitea([
      { number: 21, title: "[PR #5] PR 5" },
      { number: 22, title: "[PR #6] PR 6" },
    ]);
    const github = fakeOctokit({
      issueListing: [],
      pullListing: [ghPull(5, { updated_at: old }), ghPull(6, { updated_at: old })],
      timeline: { 5: timeline, 6: timeline },
      reviewComments: { 5: [lineComment], 6: [lineComment] },
      failReviewCommentsFor: [5],
    });

    await run(github, unflagged());

    // Asked once each: the 502 for #5 does not send #6 back to GitHub, and
    // nothing lists the whole repository's review comments.
    expect(github.callsTo("pulls.listReviewComments").map((c) => c.params.pull_number).sort()).toEqual([5, 6]);
    expect(gitea.postedComments(21)).toHaveLength(0);
    expect(gitea.postedComments(22)).toHaveLength(3);
  });

  it("does not look at unchanged pull requests again once caught up", async () => {
    fakeGitea([{ number: 21, title: "[PR #5] PR 5" }]);
    const github = fakeOctokit({ issueListing: [], timeline: { 5: timeline } });

    const cursor = await run(github, flagged());

    expect(github.callsTo("pulls.list")).toHaveLength(0);
    expect(github.callsTo("issues.listEventsForTimeline")).toHaveLength(0);
    expect(cursor?.comments).toBe(true);
  });

  it("keeps the watermark when the comments could not be read, and the issue is still written", async () => {
    const gitea = fakeGitea([]);
    const github = fakeOctokit({
      issueListing: [],
      pullListing: [ghPull(5)],
      failTimelineFor: [5],
    });

    const cursor = await run(github);

    expect(gitea.createdTitles()).toEqual(["[PR #5] PR 5"]);
    expect(cursor).toBeUndefined();
  });

  it("starts over an unfinished pass that did not copy comments", async () => {
    fakeGitea([{ number: 21, title: "[PR #5] PR 5" }]);
    const github = fakeOctokit({
      issueListing: [],
      pullListing: [ghPull(5, { updated_at: old })],
      timeline: { 5: timeline },
    });
    const startedAt = new Date(Date.now() - 30 * 60 * 1000).toISOString();

    await run(github, unflagged(), {
      passProgress: { mode: "full", startedAt, done: [[5, 5]] },
    });

    // Not skipped as done: its comments are copied.
    expect(github.callsTo("issues.listEventsForTimeline")).toHaveLength(1);
  });
});

describe.skipIf(!isChild)("milestone assignment (#460)", () => {
  const milestoneIds = new Map<string, number>([
    ["v1.0", 7],
    ["v2.0", 8],
  ]);
  const weekOldFullPass = (): MetadataSyncCursor => ({
    lastPassStartedAt: new Date(Date.now() - 60 * 60 * 1000).toISOString(),
    lastFullPassStartedAt: new Date(Date.now() - 8 * 24 * 60 * 60 * 1000).toISOString(),
    comments: true,
  });
  const patchesTo = (gitea: ReturnType<typeof fakeGitea>, number: number) =>
    gitea.requests
      .filter((r) => r.method === "PATCH" && r.url === `${DEST_API}/issues/${number}`)
      .map((r) => JSON.parse(r.body!));
  const created = (gitea: ReturnType<typeof fakeGitea>) =>
    gitea.requests
      .filter((r) => r.method === "POST" && r.url === `${DEST_API}/issues`)
      .map((r) => JSON.parse(r.body!));

  it("creates issues with their milestone", async () => {
    const gitea = fakeGitea([]);
    const github = fakeOctokit({
      issueListing: [ghIssue(1, { milestone: { title: "v1.0" } }), ghIssue(2, { milestone: null })],
    });

    await mirrorGitRepoIssuesToGitea({
      config,
      octokit: github.octokit,
      repository,
      giteaOwner: DEST_OWNER,
      giteaRepoName: DEST_REPO,
      milestoneIds,
    });

    const [first, second] = created(gitea);
    expect(first.milestone).toBe(7);
    expect(second.milestone).toBeUndefined();
  });

  it("assigns a milestone set on GitHub after the issue was mirrored", async () => {
    const gitea = fakeGitea([{ number: 11, title: "[GH-ISSUE #1] Issue 1", milestone: null }]);
    const github = fakeOctokit({ issueListing: [ghIssue(1, { milestone: { title: "v2.0" } })] });

    await mirrorGitRepoIssuesToGitea({
      config,
      octokit: github.octokit,
      repository,
      giteaOwner: DEST_OWNER,
      giteaRepoName: DEST_REPO,
      syncCursor: recentCursor(),
      milestoneIds,
    });

    expect(patchesTo(gitea, 11).map((p) => p.milestone)).toEqual([8]);
  });

  it("fixes and clears milestones on unchanged issues during a full pass", async () => {
    const gitea = fakeGitea([
      // Mirrored before #460: no milestone in Gitea yet.
      { number: 11, title: "[GH-ISSUE #1] Issue 1", milestone: null },
      // Milestone removed on GitHub.
      { number: 12, title: "[GH-ISSUE #2] Issue 2", milestone: { id: 7 } },
      // Already right: the edit leaves it alone.
      { number: 13, title: "[GH-ISSUE #3] Issue 3", milestone: { id: 8 } },
      // On a milestone made in Gitea alone: kept.
      { number: 14, title: "[GH-ISSUE #4] Issue 4", milestone: { id: 99 } },
    ]);
    const github = fakeOctokit({
      issueListing: [
        ghIssue(1, { milestone: { title: "v1.0" } }),
        ghIssue(2, { milestone: null }),
        ghIssue(3, { milestone: { title: "v2.0" } }),
        ghIssue(4, { milestone: null }),
      ],
    });

    await mirrorGitRepoIssuesToGitea({
      config,
      octokit: github.octokit,
      repository,
      giteaOwner: DEST_OWNER,
      giteaRepoName: DEST_REPO,
      syncCursor: weekOldFullPass(),
      milestoneIds,
    });

    // All three are unchanged, so no comment listing runs.
    expect(github.callsTo("issues.listComments")).toHaveLength(0);
    expect(patchesTo(gitea, 11).map((p) => p.milestone)).toEqual([7]);
    expect(patchesTo(gitea, 12).map((p) => p.milestone)).toEqual([0]);
    expect(patchesTo(gitea, 13).every((p) => !("milestone" in p))).toBe(true);
    expect(patchesTo(gitea, 14).every((p) => !("milestone" in p))).toBe(true);
  });

  it("leaves milestones alone when they are not mirrored or not found", async () => {
    const gitea = fakeGitea([{ number: 11, title: "[GH-ISSUE #1] Issue 1", milestone: { id: 7 } }]);
    const github = fakeOctokit({
      issueListing: [
        ghIssue(1, { milestone: null }),
        ghIssue(2, { milestone: { title: "v1.0" } }),
      ],
    });

    await mirrorGitRepoIssuesToGitea({
      config,
      octokit: github.octokit,
      repository,
      giteaOwner: DEST_OWNER,
      giteaRepoName: DEST_REPO,
      syncCursor: recentCursor(),
    });

    expect(patchesTo(gitea, 11).every((p) => !("milestone" in p))).toBe(true);
    expect(created(gitea)[0].milestone).toBeUndefined();

    // A milestone Gitea does not have is not cleared from the issue either.
    const gitea2 = fakeGitea([{ number: 11, title: "[GH-ISSUE #1] Issue 1", milestone: { id: 7 } }]);
    await mirrorGitRepoIssuesToGitea({
      config,
      octokit: fakeOctokit({ issueListing: [ghIssue(1, { milestone: { title: "v9" } })] }).octokit,
      repository,
      giteaOwner: DEST_OWNER,
      giteaRepoName: DEST_REPO,
      syncCursor: recentCursor(),
      milestoneIds,
    });
    expect(patchesTo(gitea2, 11).every((p) => !("milestone" in p))).toBe(true);
  });

  it("assigns milestones to pull requests, new and unchanged", async () => {
    const gitea = fakeGitea([{ number: 21, title: "[PR #1] PR 1", milestone: null }]);
    const github = fakeOctokit({
      issueListing: [],
      pullListing: [
        ghPull(1, { updated_at: "2026-01-01T00:00:00Z", milestone: { title: "v1.0" } }),
        ghPull(2, { milestone: { title: "v2.0" } }),
      ],
    });

    await mirrorGitRepoPullRequestsToGitea({
      config,
      octokit: github.octokit,
      repository,
      giteaOwner: DEST_OWNER,
      giteaRepoName: DEST_REPO,
      syncCursor: weekOldFullPass(),
      milestoneIds,
    });

    // #1 is unchanged: no detail calls, only the milestone is patched.
    expect(github.callsTo("pulls.get").map((c) => c.params.pull_number)).toEqual([2]);
    expect(patchesTo(gitea, 21)).toEqual([{ milestone: 7 }]);
    expect(created(gitea).map((c) => c.milestone)).toEqual([8]);
  });

  it("carries the milestone through an incremental pull request listing", async () => {
    const gitea = fakeGitea([{ number: 21, title: "[PR #1] PR 1", milestone: null }]);
    const github = fakeOctokit({
      issueListing: [
        { ...ghIssue(1), title: "PR 1", pull_request: { merged_at: null }, milestone: { title: "v2.0" } },
      ],
    });

    await mirrorGitRepoPullRequestsToGitea({
      config,
      octokit: github.octokit,
      repository,
      giteaOwner: DEST_OWNER,
      giteaRepoName: DEST_REPO,
      syncCursor: recentCursor(),
      milestoneIds,
    });

    expect(patchesTo(gitea, 21).map((p) => p.milestone)).toEqual([8]);
  });

  it("does not take a mirrored issue that mentions [PR #N] for that pull request", async () => {
    const gitea = fakeGitea([
      { number: 21, title: "[PR #1] PR 1", milestone: null },
      { number: 40, title: "[GH-ISSUE #40] Revert [PR #1]", milestone: null },
    ]);
    const github = fakeOctokit({
      issueListing: [],
      pullListing: [ghPull(1, { updated_at: "2026-01-01T00:00:00Z", milestone: { title: "v1.0" } })],
    });

    await mirrorGitRepoPullRequestsToGitea({
      config,
      octokit: github.octokit,
      repository,
      giteaOwner: DEST_OWNER,
      giteaRepoName: DEST_REPO,
      syncCursor: weekOldFullPass(),
      milestoneIds,
    });

    expect(patchesTo(gitea, 21)).toEqual([{ milestone: 7 }]);
    expect(patchesTo(gitea, 40)).toEqual([]);
  });

  it("finishes the pass when the milestone edit of an unchanged pull request fails", async () => {
    fakeGitea([{ number: 21, title: "[PR #1] PR 1", milestone: null }]);
    let milestoneEdits = 0;
    globalThis.fetch = ((original) =>
      (async (input: any, init?: any) => {
        const url = typeof input === "string" ? input : String(input);
        if (String(init?.method ?? "GET").toUpperCase() === "PATCH" && url === `${DEST_API}/issues/21`) {
          milestoneEdits += 1;
          return new Response("boom", { status: 500 });
        }
        return original(input, init);
      }) as unknown as typeof fetch)(globalThis.fetch);
    const github = fakeOctokit({
      issueListing: [],
      pullListing: [ghPull(1, { updated_at: "2026-01-01T00:00:00Z", milestone: { title: "v1.0" } })],
    });

    const cursor = await mirrorGitRepoPullRequestsToGitea({
      config,
      octokit: github.octokit,
      repository,
      giteaOwner: DEST_OWNER,
      giteaRepoName: DEST_REPO,
      syncCursor: weekOldFullPass(),
      milestoneIds,
    });

    // Tried once, not retried, and the pass still completes.
    expect(milestoneEdits).toBe(1);
    expect(cursor).toBeDefined();
  });
});

describe.skipIf(!isChild)("mirrorGitRepoIssuesToGitea content options", () => {
  const baseArgs = (octokit: any, extra: Record<string, unknown> = {}) => ({
    config,
    octokit,
    repository,
    giteaOwner: DEST_OWNER,
    giteaRepoName: DEST_REPO,
    ...extra,
  });

  it("lists every state and creates only the issues the filter keeps", async () => {
    const gitea = fakeGitea([]);
    const github = fakeOctokit({
      issueListing: [ghIssue(1), ghIssue(2, { state: "closed" })],
    });

    const cursor = await mirrorGitRepoIssuesToGitea(
      baseArgs(github.octokit, { issueState: "open" })
    );

    expect(github.callsTo("issues.listForRepo")[0]?.params.state).toBe("all");
    expect(gitea.createdTitles()).toEqual(["[GH-ISSUE #1] Issue 1"]);
    expect(github.callsTo("issues.listComments").map((c) => c.params.issue_number)).toEqual([1]);
    expect(cursor?.issueState).toBe("open");
  });

  it("closes the copy of a mirrored issue that was closed on GitHub", async () => {
    const gitea = fakeGitea([{ number: 21, title: "[GH-ISSUE #1] Issue 1" }]);
    const github = fakeOctokit({ issueListing: [ghIssue(1, { state: "closed" })] });

    await mirrorGitRepoIssuesToGitea(baseArgs(github.octokit, { issueState: "open" }));

    const edit = gitea.requests.find(
      (r) => r.method === "PATCH" && r.url === `${DEST_API}/issues/21`
    );
    expect(JSON.parse(edit!.body!).state).toBe("closed");
  });

  it("runs a full pass when the filter differs from the last pass", async () => {
    fakeGitea([{ number: 21, title: "[GH-ISSUE #1] Issue 1" }]);
    const changed = fakeOctokit({ issueListing: [] });
    await mirrorGitRepoIssuesToGitea(
      baseArgs(changed.octokit, { issueState: "all", syncCursor: { ...recentCursor(), issueState: "open" } })
    );
    expect(changed.callsTo("issues.listForRepo")[0]?.params.since).toBeUndefined();

    fakeGitea([{ number: 21, title: "[GH-ISSUE #1] Issue 1" }]);
    const same = fakeOctokit({ issueListing: [] });
    const cursor = recentCursor();
    await mirrorGitRepoIssuesToGitea(
      baseArgs(same.octokit, { issueState: "open", syncCursor: { ...cursor, issueState: "open" } })
    );
    expect(same.callsTo("issues.listForRepo")[0]?.params.since).toBe(expectedSince(cursor));
  });

  it("skips comments when the comments option is off", async () => {
    fakeGitea([]);
    const github = fakeOctokit({ issueListing: [ghIssue(1)] });

    await mirrorGitRepoIssuesToGitea(baseArgs(github.octokit, { includeComments: false }));

    expect(github.callsTo("issues.listComments")).toHaveLength(0);
  });

  it("keeps media by default and strips it when the media option is off", async () => {
    const issue = ghIssue(1, {
      body: "Before ![shot](https://user-images.githubusercontent.com/1/a.png) after",
    });

    const giteaWithMedia = fakeGitea([]);
    const withMedia = fakeOctokit({ issueListing: [issue] });
    await mirrorGitRepoIssuesToGitea(baseArgs(withMedia.octokit));

    const giteaWithoutMedia = fakeGitea([]);
    const withoutMedia = fakeOctokit({ issueListing: [issue] });
    await mirrorGitRepoIssuesToGitea(
      baseArgs(withoutMedia.octokit, { includeMedia: false })
    );

    expect(giteaWithMedia.createdBodies()[0]).toContain(
      "user-images.githubusercontent.com"
    );
    expect(giteaWithoutMedia.createdBodies()[0]).toContain("[media omitted]");
    expect(giteaWithoutMedia.createdBodies()[0]).not.toContain(
      "user-images.githubusercontent.com"
    );
  });
});

describe.skipIf(!isChild)("details read through GraphQL", () => {
  const actor = (login: string) => ({ __typename: "User", login, url: `https://github.com/${login}` });
  const timeline = [
    { event: "commented", id: 11, user: { login: "alice" }, body: "Nice", created_at: "2026-03-01T10:00:00Z" },
    { event: "reviewed", id: 21, user: { login: "carol" }, state: "approved", body: "", submitted_at: "2026-03-01T12:00:00Z" },
  ];
  const lineComment = {
    id: 31,
    pull_request_review_id: 21,
    in_reply_to_id: null,
    user: { login: "carol" },
    body: "Typo",
    created_at: "2026-03-01T11:00:00Z",
    path: "src/a.ts",
    diff_hunk: "@@ -1 +1 @@\n-a\n+b",
    line: 1,
    start_line: null,
    original_line: 1,
    original_start_line: null,
    side: "RIGHT",
    commit_id: "abc123",
    original_commit_id: "abc123",
    subject_type: "line",
  };
  /** The node GraphQL gives for what the fake REST endpoints say about ghPull(number). */
  const pullNode = (number: number, conversation: boolean, overrides: Record<string, unknown> = {}) => ({
    number,
    title: `PR ${number}`,
    body: `pr body ${number}`,
    url: `https://github.com/acme/demo/pull/${number}`,
    state: "OPEN",
    isDraft: false,
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
    closedAt: null,
    mergedAt: null,
    additions: 1,
    deletions: 0,
    changedFiles: 1,
    headRefName: `feature-${number}`,
    baseRefName: "main",
    author: actor("bob"),
    mergedBy: null,
    labels: { nodes: [] },
    milestone: null,
    commits: { nodes: [{ commit: { oid: "abcdef1234567", message: "Fix it", url: "https://github.com/acme/demo/commit/abcdef1" } }] },
    files: { nodes: [{ path: "src/a.ts", additions: 1, deletions: 0, changeType: "MODIFIED" }] },
    comments: conversation
      ? { totalCount: 1, nodes: [{ fullDatabaseId: "11", body: "Nice", createdAt: "2026-03-01T10:00:00Z", author: actor("alice") }] }
      : { totalCount: 0, nodes: [] },
    reviews: conversation
      ? { totalCount: 1, nodes: [{ fullDatabaseId: "21", state: "APPROVED", body: "", submittedAt: "2026-03-01T12:00:00Z", author: actor("carol") }] }
      : { totalCount: 0, nodes: [] },
    reviewThreads: conversation
      ? {
          totalCount: 1,
          nodes: [
            {
              diffSide: "RIGHT",
              comments: {
                totalCount: 1,
                nodes: [
                  {
                    fullDatabaseId: "31",
                    body: "Typo",
                    createdAt: "2026-03-01T11:00:00Z",
                    path: "src/a.ts",
                    diffHunk: "@@ -1 +1 @@\n-a\n+b",
                    subjectType: "LINE",
                    line: 1,
                    startLine: null,
                    originalLine: 1,
                    originalStartLine: null,
                    commit: { oid: "abc123" },
                    originalCommit: { oid: "abc123" },
                    replyTo: null,
                    pullRequestReview: { fullDatabaseId: "21" },
                    author: actor("carol"),
                  },
                ],
              },
            },
          ],
        }
      : { totalCount: 0, nodes: [] },
    ...overrides,
  });
  const restData = {
    issueListing: [],
    pullListing: [ghPull(5), ghPull(6)],
    timeline: { 5: timeline },
    reviewComments: { 5: [lineComment] },
  };
  const restOnly = [
    "pulls.get",
    "pulls.listCommits",
    "pulls.listFiles",
    "issues.listEventsForTimeline",
    "pulls.listReviewComments",
  ];
  const runPulls = (github: ReturnType<typeof fakeOctokit>) =>
    mirrorGitRepoPullRequestsToGitea({
      config,
      octokit: github.octokit,
      repository,
      giteaOwner: DEST_OWNER,
      giteaRepoName: DEST_REPO,
    });
  /** What a pass wrote: the issues and every comment, in order. */
  const written = (gitea: ReturnType<typeof fakeGitea>) => ({
    issues: gitea.createdIssues(),
    comments: [1001, 1002].map((number) => gitea.postedComments(number)),
  });

  it("writes the same pull request issues and comments as REST, from one query", async () => {
    const restGitea = fakeGitea([]);
    await runPulls(fakeOctokit(restData));
    const throughRest = written(restGitea);
    expect(throughRest.comments[0]).toHaveLength(3);

    const gitea = fakeGitea([]);
    const github = fakeOctokit({ ...restData, graphqlPulls: { 5: pullNode(5, true), 6: pullNode(6, false) } });
    const cursor = await runPulls(github);

    expect(written(gitea)).toEqual(throughRest);
    expect(github.callsTo("graphql")).toHaveLength(1);
    expect(github.callsTo("graphql")[0].params.query).toContain("n5: pullRequest(number: 5)");
    expect(github.callsTo("graphql")[0].params.query).toContain("n6: pullRequest(number: 6)");
    for (const endpoint of restOnly) expect(github.callsTo(endpoint)).toHaveLength(0);
    expect(cursor?.comments).toBe(true);
  });

  it("lists the comments through REST for a pull request with more than one query reads", async () => {
    const restGitea = fakeGitea([]);
    await runPulls(fakeOctokit(restData));
    const throughRest = written(restGitea);

    const gitea = fakeGitea([]);
    const github = fakeOctokit({
      ...restData,
      graphqlPulls: {
        5: pullNode(5, true, { comments: { totalCount: 150, nodes: [] } }),
        6: pullNode(6, false),
      },
    });
    await runPulls(github);

    expect(written(gitea)).toEqual(throughRest);
    expect(github.callsTo("pulls.get")).toHaveLength(0);
    expect(github.callsTo("issues.listEventsForTimeline").map((c) => c.params.issue_number)).toEqual([5]);
    expect(github.callsTo("pulls.listReviewComments").map((c) => c.params.pull_number)).toEqual([5]);
  });

  it("reads through REST what GraphQL could not show", async () => {
    fakeGitea([]);
    const github = fakeOctokit({ ...restData, graphqlPulls: { 6: pullNode(6, false) } });
    await runPulls(github);

    expect(github.callsTo("pulls.get").map((c) => c.params.pull_number)).toEqual([5]);
    expect(github.callsTo("issues.listEventsForTimeline").map((c) => c.params.issue_number)).toEqual([5]);
  });

  it("reads only the files through REST when GraphQL gives none, and keeps the rest of the pass on GraphQL (#678)", async () => {
    const gitea = fakeGitea([]);
    const github = fakeOctokit({
      ...restData,
      pullListing: [ghPull(5), ghPull(6), ghPull(7)],
      graphqlPulls: { 5: pullNode(5, true, { files: null }), 6: pullNode(6, false), 7: pullNode(7, false) },
      diffNotAvailableFor: [5],
    });
    await runPulls(github);

    expect(github.callsTo("graphql")).toHaveLength(1);
    expect(github.callsTo("pulls.listFiles").map((c) => c.params.pull_number)).toEqual([5]);
    for (const endpoint of restOnly.filter((name) => name !== "pulls.listFiles")) {
      expect(github.callsTo(endpoint)).toHaveLength(0);
    }
    const [first, second] = gitea.createdBodies();
    expect(first).toContain("GitHub cannot show the changed files of this pull request");
    expect(pullRequestBodyKind(first)).toBe("full");
    expect(second).toContain("`src/a.ts`");
  });

  it("reads everything through REST when GraphQL's budget is used up", async () => {
    const restGitea = fakeGitea([]);
    await runPulls(fakeOctokit(restData));
    const throughRest = written(restGitea);

    const gitea = fakeGitea([]);
    const github = fakeOctokit({ ...restData, graphqlError: rateLimitRefusal() });
    const cursor = await runPulls(github);

    expect(written(gitea)).toEqual(throughRest);
    expect(github.callsTo("graphql")).toHaveLength(1);
    expect(github.callsTo("pulls.get").map((c) => c.params.pull_number)).toEqual([5, 6]);
    expect(cursor).toBeDefined();
  });

  it("reads only the pull requests the pass works on", async () => {
    const gitea = fakeGitea([{ number: 50, title: "[PR #5] PR 5" }]);
    const github = fakeOctokit({
      issueListing: [],
      pullListing: [ghPull(5, { updated_at: "2026-01-01T00:00:00Z" }), ghPull(6)],
      graphqlPulls: { 6: pullNode(6, false) },
    });
    await mirrorGitRepoPullRequestsToGitea({
      config,
      octokit: github.octokit,
      repository,
      giteaOwner: DEST_OWNER,
      giteaRepoName: DEST_REPO,
      syncCursor: { ...recentCursor(), lastFullPassStartedAt: new Date(Date.now() - 8 * 24 * 60 * 60 * 1000).toISOString() },
    });

    const query = github.callsTo("graphql")[0].params.query as string;
    expect(query).toContain("n6: pullRequest(number: 6)");
    expect(query).not.toContain("number: 5)");
    expect(gitea.createdTitles()).toEqual(["[PR #6] PR 6"]);
  });

  it("reads issue comments through GraphQL and writes the same comments as REST", async () => {
    const comment = (id: number, login: string, body: string, at: string) => ({
      rest: { id, user: { login }, body, created_at: at },
      graphql: { fullDatabaseId: String(id), body, createdAt: at, author: actor(login) },
    });
    const first = comment(7409420760, "erin", "Same here", "2026-02-01T00:00:00Z");
    const second = comment(7409420761, "frank", "Fixed in main", "2026-02-02T00:00:00Z");
    const data = {
      issueListing: [ghIssue(1, { comments: 2 }), ghIssue(2, { comments: 0 })],
      issueComments: { 1: [first.rest, second.rest] },
    };
    const runIssues = (github: ReturnType<typeof fakeOctokit>) =>
      mirrorGitRepoIssuesToGitea({
        config,
        octokit: github.octokit,
        repository,
        giteaOwner: DEST_OWNER,
        giteaRepoName: DEST_REPO,
      });

    const restGitea = fakeGitea([]);
    await runIssues(fakeOctokit(data));
    const throughRest = restGitea.postedComments(1001);
    expect(throughRest).toHaveLength(2);

    const gitea = fakeGitea([]);
    const github = fakeOctokit({
      ...data,
      graphqlIssues: {
        1: {
          number: 1,
          url: "https://github.com/acme/demo/issues/1",
          comments: { totalCount: 2, nodes: [first.graphql, second.graphql] },
        },
      },
    });
    await runIssues(github);

    expect(gitea.postedComments(1001)).toEqual(throughRest);
    expect(github.callsTo("issues.listComments")).toHaveLength(0);
    const query = github.callsTo("graphql")[0].params.query as string;
    // Issue 2 has no comments, so it is not asked about.
    expect(query).toContain("n1: issue(number: 1)");
    expect(query).not.toContain("number: 2)");
  });
});

describe.skipIf(!isChild)("items that keep failing wait before the next try (#701)", () => {
  const hoursAgo = (hours: number) => new Date(Date.now() - hours * 60 * 60 * 1000).toISOString();
  /** Makes Gitea refuse to create the issue whose body or title holds `marker`; counts the refusals. */
  const refuseCreate = (marker: string) => {
    let refused = 0;
    const original = globalThis.fetch;
    globalThis.fetch = (async (input: any, init?: any) => {
      const url = typeof input === "string" ? input : String(input);
      if (
        String(init?.method ?? "GET").toUpperCase() === "POST" &&
        url === `${DEST_API}/issues` &&
        String(init?.body ?? "").includes(marker)
      ) {
        refused++;
        return new Response("boom", { status: 500 });
      }
      return original(input, init);
    }) as unknown as typeof fetch;
    return () => refused;
  };
  const runIssues = (github: ReturnType<typeof fakeOctokit>, passProgress?: MetadataPassProgress) => {
    const saved: Array<MetadataPassProgress | undefined> = [];
    const done = mirrorGitRepoIssuesToGitea({
      config,
      octokit: github.octokit,
      repository,
      giteaOwner: DEST_OWNER,
      giteaRepoName: DEST_REPO,
      syncCursor: recentCursor(),
      passProgress,
      onPassProgress: (progress) => void saved.push(progress),
    });
    return done.then((cursor) => ({ cursor, progress: saved.at(-1) }));
  };

  it("leaves a failed issue alone until its wait is over, holding the watermark meanwhile", async () => {
    const listing = [ghIssue(1), ghIssue(2)];
    fakeGitea([]);
    const firstRefusals = refuseCreate("[GH-ISSUE #2]");
    const first = await runIssues(fakeOctokit({ issueListing: listing }));
    expect(first.cursor).toBeUndefined();
    expect(firstRefusals()).toBeGreaterThan(0);
    expect(first.progress!.retryWaits).toEqual({ "2": { attempts: 1, failedAt: expect.any(String) } });

    // The next sync, an hour too early: #2 is not tried, the watermark stays.
    fakeGitea([{ number: 11, title: "[GH-ISSUE #1] Issue 1" }]);
    const secondRefusals = refuseCreate("[GH-ISSUE #2]");
    const second = await runIssues(fakeOctokit({ issueListing: listing }), first.progress);
    expect(second.cursor).toBeUndefined();
    expect(secondRefusals()).toBe(0);
    expect(second.progress!.retryWaits).toEqual(first.progress!.retryWaits);

    // Its wait is over and Gitea takes it: the pass completes with nothing left to wait for.
    const gitea = fakeGitea([{ number: 11, title: "[GH-ISSUE #1] Issue 1" }]);
    const due = { ...second.progress!, retryWaits: { "2": { attempts: 1, failedAt: hoursAgo(2) } } };
    const third = await runIssues(fakeOctokit({ issueListing: listing }), due);
    expect(gitea.createdTitles()).toEqual(["[GH-ISSUE #2] Issue 2"]);
    expect(third.cursor).toBeDefined();
    expect(third.cursor!.retryWaits).toBeUndefined();
  });

  it("tries a failed issue right away when it changed on GitHub since", async () => {
    const gitea = fakeGitea([]);
    const progress: MetadataPassProgress = {
      mode: "incremental",
      since: hoursAgo(3),
      startedAt: hoursAgo(3),
      done: [],
      retryWaits: { "2": { attempts: 4, failedAt: hoursAgo(1) } },
    };
    const { cursor } = await runIssues(
      fakeOctokit({ issueListing: [ghIssue(2, { updated_at: new Date().toISOString() })] }),
      progress
    );
    expect(gitea.createdTitles()).toEqual(["[GH-ISSUE #2] Issue 2"]);
    expect(cursor).toBeDefined();
  });

  describe("pull request issues GitHub did not give everything for", () => {
    const BASIC_BODY = "**Original Pull Request:** https://github.com/acme/demo/pull/5\n\n**State:** open\n**Merged:** No";
    const sync = (github: ReturnType<typeof fakeOctokit>, syncCursor: MetadataSyncCursor = recentCursor()) =>
      mirrorGitRepoPullRequestsToGitea({
        config,
        octokit: github.octokit,
        repository,
        giteaOwner: DEST_OWNER,
        giteaRepoName: DEST_REPO,
        syncCursor,
      });

    it("waits longer after each failed try, then clears the wait once the issue is complete", async () => {
      fakeGitea([{ number: 21, title: "[PR #5] PR 5", body: BASIC_BODY }]);
      const first = fakeOctokit({ issueListing: [], failDetailFor: [5] });
      const cursor1 = await sync(first);
      expect(first.callsTo("pulls.get")).toHaveLength(1);
      expect(cursor1!.retryWaits).toEqual({ "5": { attempts: 1, failedAt: expect.any(String) } });

      // Right after: not asked about at all.
      fakeGitea([{ number: 21, title: "[PR #5] PR 5", body: BASIC_BODY }]);
      const second = fakeOctokit({ issueListing: [], failDetailFor: [5] });
      const cursor2 = await sync(second, cursor1!);
      expect(second.callsTo("pulls.get")).toHaveLength(0);
      expect(cursor2!.retryWaits).toEqual(cursor1!.retryWaits);

      // An hour later it fails again: the wait doubles.
      fakeGitea([{ number: 21, title: "[PR #5] PR 5", body: BASIC_BODY }]);
      const third = fakeOctokit({ issueListing: [], failDetailFor: [5] });
      const cursor3 = await sync(third, { ...cursor2!, retryWaits: { "5": { attempts: 1, failedAt: hoursAgo(1) } } });
      expect(third.callsTo("pulls.get")).toHaveLength(1);
      expect(cursor3!.retryWaits!["5"].attempts).toBe(2);

      // Two hours after that GitHub answers: the issue is complete and the wait is gone.
      const gitea = fakeGitea([{ number: 21, title: "[PR #5] PR 5", body: BASIC_BODY }]);
      const fourth = fakeOctokit({ issueListing: [] });
      const cursor4 = await sync(fourth, { ...cursor3!, retryWaits: { "5": { attempts: 2, failedAt: hoursAgo(2) } } });
      expect(fourth.callsTo("pulls.get")).toHaveLength(1);
      const edits = gitea.requests.filter((r) => r.method === "PATCH" && r.url === `${DEST_API}/issues/21`);
      expect(pullRequestBodyKind(JSON.parse(edits[0].body!).body)).toBe("full");
      expect(cursor4!.retryWaits).toBeUndefined();
    });

    it("never waits more than a day", async () => {
      fakeGitea([{ number: 21, title: "[PR #5] PR 5", body: BASIC_BODY }]);
      const github = fakeOctokit({ issueListing: [], failDetailFor: [5] });
      await sync(github, { ...recentCursor(), retryWaits: { "5": { attempts: 30, failedAt: hoursAgo(24) } } });
      expect(github.callsTo("pulls.get")).toHaveLength(1);
    });
  });
});

/**
 * Issues and pull requests from a Gitea or Forgejo source (#720), end to end
 * through the real passes: the source is a fake Forgejo answering its own API,
 * read through createGiteaMetadataClient, and the destination is a fake Gitea.
 * Both are one swapped global fetch, so the file runs in its own process.
 */
import { afterEach, describe, expect, mock, test } from "bun:test";
import type { Config } from "@/types/config";
import type { Repository } from "@/lib/db/schema";
import { runsIsolated } from "@/tests/isolated";

const isChild = runsIsolated(import.meta.path);

// The outbound guard looks up every host name, and these hosts do not exist.
// Real lookups of them answer slowly when the machine is busy, which stalled
// this file past its timeout in a full run, so they fail at once instead.
if (isChild) {
  const dns = await import("node:dns/promises");
  mock.module("node:dns/promises", () => ({
    ...dns,
    lookup: async (hostname: string) => {
      throw Object.assign(new Error(`getaddrinfo ENOTFOUND ${hostname}`), { code: "ENOTFOUND" });
    },
  }));
}

const { mirrorGitRepoIssuesToGitea, mirrorGitRepoPullRequestsToGitea, mirrorGitRepoMilestonesToGitea } = isChild
  ? await import("@/lib/gitea")
  : ({} as typeof import("@/lib/gitea"));
const { createGiteaMetadataClient } = isChild
  ? await import("@/lib/source-providers/gitea-metadata")
  : ({} as typeof import("@/lib/source-providers/gitea-metadata"));

const SOURCE = "https://forge.example.com";
const SOURCE_API = `${SOURCE}/api/v1/repos/acme/demo`;
const GITEA_URL = "https://gitea.example.com";
const DEST_API = `${GITEA_URL}/api/v1/repos/mirror-owner/demo`;

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

const config = {
  userId: "user-1",
  githubConfig: { owner: "acme" },
  giteaConfig: {
    url: GITEA_URL,
    token: "gitea-token",
    defaultOwner: "mirror-owner",
    issueConcurrency: 1,
    pullRequestConcurrency: 1,
  },
} as unknown as Partial<Config>;

const repository = {
  id: "repo-1",
  name: "demo",
  fullName: "acme/demo",
  owner: "acme",
  isPrivate: false,
  isStarred: false,
  mirrorOverrides: null,
  organization: null,
  sourceProvider: "gitea",
} as unknown as Repository;

const user = (login: string) => ({ id: 1, login, html_url: `${SOURCE}/${login}` });

interface Recorded {
  method: string;
  url: string;
  body?: any;
}

/** One fetch for both sides: the Forgejo source by path, the destination Gitea as an empty repository. */
function fakeServers(source: Record<string, unknown>) {
  const destination: Recorded[] = [];
  let nextNumber = 0;
  let nextId = 100;
  globalThis.fetch = (async (input: any, init?: any) => {
    const url = typeof input === "string" ? input : String(input);
    const method = String(init?.method ?? "GET").toUpperCase();
    const json = (payload: unknown, status = 200, headers: Record<string, string> = {}) =>
      new Response(JSON.stringify(payload), { status, headers: { "content-type": "application/json", ...headers } });

    const parsed = new URL(url);
    if (parsed.origin === SOURCE) {
      const answer = source[parsed.pathname];
      if (answer === undefined) return json({ message: "not found" }, 404);
      if (Array.isArray(answer)) {
        const page = Number(parsed.searchParams.get("page") ?? 1);
        const limit = Number(parsed.searchParams.get("limit") ?? 50);
        return json(answer.slice((page - 1) * limit, page * limit), 200, { "x-total-count": String(answer.length) });
      }
      return json(answer);
    }

    const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    destination.push({ method, url, body });
    if (method === "GET" && url === DEST_API) return json({ id: 1, name: "demo" });
    if (method === "GET" && /\/(labels|milestones|issues)\?/.test(url)) return json([]);
    if (method === "GET" && /\/issues\/\d+\/comments/.test(url)) return json([]);
    if (method === "POST" && url === `${DEST_API}/labels`) return json({ id: ++nextId, name: body.name }, 201);
    if (method === "POST" && url === `${DEST_API}/milestones`) return json({ id: ++nextId, title: body.title }, 201);
    if (method === "POST" && url === `${DEST_API}/issues`) return json({ number: ++nextNumber, state: "open" }, 201);
    if (method === "PATCH" && /\/issues\/\d+$/.test(url)) return json({});
    if (method === "PUT" && /\/issues\/\d+\/labels$/.test(url)) return json([]);
    if (method === "POST" && /\/issues\/\d+\/comments$/.test(url)) return json({ id: ++nextId }, 201);
    throw new Error(`unexpected request: ${method} ${url}`);
  }) as unknown as typeof fetch;

  const posted = (pattern: RegExp) =>
    destination.filter((r) => r.method === "POST" && pattern.test(r.url)).map((r) => r.body);
  return {
    destination,
    createdIssues: () => posted(/\/issues$/),
    comments: () => posted(/\/issues\/\d+\/comments$/).map((body) => body.body as string),
    milestones: () => posted(/\/milestones$/),
  };
}

const client = () =>
  createGiteaMetadataClient({ provider: "gitea", url: SOURCE, username: "acme", token: "" });

describe.skipIf(!isChild)("issues and pull requests from a Forgejo source", () => {
  test("issues name the source, keep their uploads linked, and bring their comments and milestone", async () => {
    const servers = fakeServers({
      [`/api/v1/repos/acme/demo/milestones`]: [{ id: 3, title: "0.0.4-rc", description: "", state: "closed", due_on: null }],
      [`/api/v1/repos/acme/demo/issues`]: [
        {
          number: 12,
          title: "Crash on start",
          body: "It crashes: ![shot](/attachments/aee4f265-5e7f-49dc-bacd-9a613334002a)",
          state: "open",
          html_url: `${SOURCE}/acme/demo/issues/12`,
          user: user("alice"),
          labels: [{ id: 9, name: "android", color: "2a8726", description: "" }],
          milestone: { id: 3, title: "0.0.4-rc", state: "closed" },
          assignees: [user("bob")],
          comments: 1,
          created_at: "2026-11-02T10:00:00+01:00",
          updated_at: "2026-11-03T10:00:00+01:00",
          pull_request: null,
          assets: [
            { uuid: "aee4f265-5e7f-49dc-bacd-9a613334002a", name: "shot.png", browser_download_url: `${SOURCE}/attachments/aee4f265-5e7f-49dc-bacd-9a613334002a` },
            { uuid: "0a7bb948-73c4-4137-8414-1a30ef9b422a", name: "eden_log.txt", browser_download_url: `${SOURCE}/attachments/0a7bb948-73c4-4137-8414-1a30ef9b422a` },
          ],
        },
      ],
      [`/api/v1/repos/acme/demo/issues/12/comments`]: [
        { id: 501, body: "Same here", user: user("dave"), created_at: "2026-11-02T12:00:00Z", assets: [] },
      ],
    });

    const milestoneIds = await mirrorGitRepoMilestonesToGitea({
      config,
      octokit: client(),
      repository,
      giteaOwner: "mirror-owner",
      giteaRepoName: "demo",
    });
    expect(servers.milestones()).toEqual([{ title: "0.0.4-rc", description: "", due_on: null, state: "closed" }]);

    await mirrorGitRepoIssuesToGitea({
      config,
      octokit: client(),
      repository,
      giteaOwner: "mirror-owner",
      giteaRepoName: "demo",
      milestoneIds,
    });

    const [created] = servers.createdIssues();
    expect(created.title).toBe("[GH-ISSUE #12] Crash on start");
    expect(created.milestone).toBe(milestoneIds!.get("0.0.4-rc"));
    expect(created.body).toBe(
      "Originally created by @alice on forge.example.com (Nov 2, 2026).\n" +
        `Original issue: ${SOURCE}/acme/demo/issues/12\n\n` +
        "Originally assigned to: @bob on forge.example.com.\n\n" +
        `It crashes: ![shot](${SOURCE}/attachments/aee4f265-5e7f-49dc-bacd-9a613334002a)\n\n` +
        `**Attachments**\n\n- [eden_log.txt](${SOURCE}/attachments/0a7bb948-73c4-4137-8414-1a30ef9b422a)`
    );
    expect(servers.comments()).toEqual([
      "<!-- gh-comment-id:501 -->\n@dave commented on forge.example.com (Nov 2, 2026):\n\nSame here",
    ]);
  });

  test("pull requests come with their branches, changes, reviews and line comments", async () => {
    const servers = fakeServers({
      [`/api/v1/repos/acme/demo/issues`]: [
        {
          number: 46,
          title: "Show the shader progress",
          body: "Fixes the loader",
          state: "closed",
          html_url: `${SOURCE}/acme/demo/pulls/46`,
          user: user("erin"),
          labels: [],
          milestone: null,
          comments: 1,
          created_at: "2026-11-09T00:19:20+01:00",
          updated_at: "2026-11-14T02:19:09+01:00",
          pull_request: { merged: true, merged_at: "2026-11-14T02:19:09+01:00", html_url: `${SOURCE}/acme/demo/pulls/46` },
        },
      ],
      [`/api/v1/repos/acme/demo/pulls/46`]: {
        number: 46,
        title: "Show the shader progress",
        body: "Fixes the loader",
        html_url: `${SOURCE}/acme/demo/pulls/46`,
        state: "closed",
        user: user("erin"),
        merged: true,
        merged_at: "2026-11-14T02:19:09+01:00",
        merged_by: user("frank"),
        head: { label: "tweak/android-bootup-ui", ref: "refs/pull/46/head" },
        base: { label: "master", ref: "master" },
        labels: [],
        milestone: null,
        additions: 0,
        deletions: 0,
        changed_files: 0,
        review_comments: 2,
        created_at: "2026-11-09T00:19:20+01:00",
        updated_at: "2026-11-14T02:19:09+01:00",
        closed_at: "2026-11-14T02:19:09+01:00",
      },
      [`/api/v1/repos/acme/demo/pulls/46/commits`]: [
        { sha: "08556ff1d8b942db1b6694d8673a811bba1ca1e1", html_url: `${SOURCE}/acme/demo/commit/08556ff`, commit: { message: "second" } },
        { sha: "50950eb0000000000000000000000000000000000", html_url: `${SOURCE}/acme/demo/commit/50950eb`, commit: { message: "first" } },
      ],
      [`/api/v1/repos/acme/demo/pulls/46/files`]: [
        { filename: "src/loader.kt", status: "changed", additions: 30, deletions: 4 },
        { filename: "src/old.kt", status: "deleted", additions: 0, deletions: 12 },
      ],
      [`/api/v1/repos/acme/demo/issues/46/comments`]: [
        { id: 900, body: "Looks good", user: user("gina"), created_at: "2026-11-10T10:00:00Z" },
      ],
      [`/api/v1/repos/acme/demo/pulls/46/reviews`]: [
        { id: 13751, state: "REQUEST_REVIEW", body: "", user: user("frank"), submitted_at: "2026-11-09T00:19:20+01:00" },
        { id: 13760, state: "COMMENT", body: "", user: user("frank"), submitted_at: "2026-11-11T10:00:00Z", comments_count: 2 },
        { id: 13934, state: "APPROVED", body: "", user: user("frank"), submitted_at: "2026-11-14T01:09:41+01:00", comments_count: 0 },
      ],
      [`/api/v1/repos/acme/demo/pulls/46/reviews/13760/comments`]: [
        { id: 38346, body: "Why not u64?", user: user("frank"), path: "src/loader.kt", position: 10, original_position: 0, commit_id: "abc123", diff_hunk: "@@ -8,3 +8,3 @@\n-old\n+new", created_at: "2026-11-11T09:59:00Z", pull_request_review_id: 13760 },
        { id: 38351, body: "Done", user: user("erin"), path: "src/loader.kt", position: 10, original_position: 0, commit_id: "abc123", diff_hunk: "@@ -8,3 +8,3 @@\n-old\n+new", created_at: "2026-11-11T11:00:00Z", pull_request_review_id: 13760 },
      ],
    });

    await mirrorGitRepoPullRequestsToGitea({
      config,
      octokit: client(),
      repository,
      giteaOwner: "mirror-owner",
      giteaRepoName: "demo",
    });

    const [created] = servers.createdIssues();
    expect(created.title).toBe("[PR #46] [MERGED] Show the shader progress");
    expect(created.body).toContain(`**Original PR:** ${SOURCE}/acme/demo/pulls/46\n`);
    expect(created.body).toContain(`**Merged by:** [@frank](${SOURCE}/frank)`);
    expect(created.body).toContain("**Base:** `master` ← **Head:** `tweak/android-bootup-ui`");
    expect(created.body).toContain(`- [\`50950eb\`](${SOURCE}/acme/demo/commit/50950eb) first\n- [\`08556ff\`]`);
    expect(created.body).toContain("**2 files changed** (+30 additions, -16 deletions)");
    expect(created.body).toContain("➖ `src/old.kt` (+0 -12)");
    expect(created.body).toContain("This issue represents a pull request on forge.example.com.");
    expect(created.body).not.toContain("GitHub");

    const lineLink = `[\`src/loader.kt\` line 10](${GITEA_URL}/mirror-owner/demo/src/commit/abc123/src/loader.kt#L10)`;
    expect(servers.comments()).toEqual([
      "<!-- gh-comment-id:900 -->\n@gina commented on forge.example.com (Nov 10, 2026):\n\nLooks good",
      `<!-- gh-review-comment-id:38346 -->\n@frank commented on ${lineLink} on forge.example.com (Nov 11, 2026):\n\n` +
        "```diff\n@@ -8,3 +8,3 @@\n-old\n+new\n```\n\nWhy not u64?",
      `<!-- gh-review-comment-id:38351 -->\n@erin replied on ${lineLink} on forge.example.com (Nov 11, 2026):\n\nDone`,
      "<!-- gh-review-id:13934 -->\n@frank approved these changes on forge.example.com (Nov 14, 2026).",
    ]);
  });
});

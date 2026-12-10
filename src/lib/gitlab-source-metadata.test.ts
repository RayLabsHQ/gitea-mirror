/**
 * Issues and merge requests from a GitLab source (#726), end to end through
 * the real passes: the source is a fake GitLab answering its v4 API, read
 * through createGitLabMetadataClient, and the destination is a fake Gitea.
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

const {
  mirrorGitRepoIssuesToGitea,
  mirrorGitRepoPullRequestsToGitea,
  mirrorGitRepoMilestonesToGitea,
  metadataReadersFor,
  noteSourceWithoutIssues,
} = isChild ? await import("@/lib/gitea") : ({} as typeof import("@/lib/gitea"));

const SOURCE = "https://gitlab.example.com";
const PROJECT_URL = `${SOURCE}/group/sub/demo`;
const PROJECT_API = "/api/v4/projects/4321";
const GITEA_URL = "https://gitea.example.com";
const DEST_API = `${GITEA_URL}/api/v1/repos/mirror-owner/demo`;

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

const config = {
  userId: "user-1",
  githubConfig: { owner: "group" },
  giteaConfig: {
    url: GITEA_URL,
    token: "gitea-token",
    defaultOwner: "mirror-owner",
    issueConcurrency: 1,
    pullRequestConcurrency: 1,
  },
} as unknown as Partial<Config>;

// A project in a subgroup: the owner is the top level group, so only the id
// (or the full path) finds it on GitLab.
const repository = {
  id: "repo-1",
  name: "demo",
  fullName: "group/sub/demo",
  owner: "group",
  url: PROJECT_URL,
  isPrivate: false,
  isStarred: false,
  mirrorOverrides: null,
  organization: "group",
  sourceProvider: "gitlab",
  sourceRepoId: "4321",
} as unknown as Repository;

const user = (username: string) => ({ id: 1, username, web_url: `${SOURCE}/${username}` });

interface Recorded {
  method: string;
  url: string;
  body?: any;
}

/** One fetch for both sides: the GitLab source by path, the destination Gitea as an empty repository. */
function fakeServers(source: Record<string, unknown>) {
  const destination: Recorded[] = [];
  const sourceRequests: URL[] = [];
  let nextNumber = 0;
  let nextId = 100;
  globalThis.fetch = (async (input: any, init?: any) => {
    const url = typeof input === "string" ? input : String(input);
    const method = String(init?.method ?? "GET").toUpperCase();
    const json = (payload: unknown, status = 200, headers: Record<string, string> = {}) =>
      new Response(JSON.stringify(payload), { status, headers: { "content-type": "application/json", ...headers } });

    const parsed = new URL(url);
    if (parsed.origin === SOURCE) {
      sourceRequests.push(parsed);
      expect(init?.headers?.["PRIVATE-TOKEN"]).toBe("gl-token");
      const answer = source[parsed.pathname];
      if (answer === undefined) return json({ message: "404 Not Found" }, 404);
      if (Array.isArray(answer)) {
        const page = Number(parsed.searchParams.get("page") ?? 1);
        const perPage = Number(parsed.searchParams.get("per_page") ?? 20);
        const more = page * perPage < answer.length;
        return json(answer.slice((page - 1) * perPage, page * perPage), 200, {
          "x-total": String(answer.length),
          "x-next-page": more ? String(page + 1) : "",
        });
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
    sourceRequests,
    createdIssues: () => posted(/\/issues$/),
    comments: () => posted(/\/issues\/\d+\/comments$/).map((body) => body.body as string),
    milestones: () => posted(/\/milestones$/),
  };
}

const client = () =>
  metadataReadersFor({ provider: "gitlab", url: SOURCE, username: "alice", token: "gl-token" }, null, repository)
    .metadataClient!;

describe.skipIf(!isChild)("issues and merge requests from a GitLab source", () => {
  test("issues name the source, keep their uploads linked, and bring their comments and milestone", async () => {
    const servers = fakeServers({
      [`${PROJECT_API}/milestones`]: [
        { id: 31, iid: 1, title: "v1.0", description: "First release", state: "active", due_date: "2026-12-31" },
      ],
      [`${PROJECT_API}/issues`]: [
        {
          iid: 7,
          title: "Upload fails",
          description: "It stops halfway: ![log](/uploads/0123456789abcdef0123456789abcdef/send.log)",
          state: "opened",
          web_url: `${PROJECT_URL}/-/issues/7`,
          author: user("alice"),
          labels: [{ name: "bug", color: "#d9534f", description: null }],
          milestone: { id: 31, iid: 1, title: "v1.0", state: "active" },
          assignees: [user("bob")],
          user_notes_count: 3,
          confidential: false,
          created_at: "2026-11-02T10:00:00.000+01:00",
          updated_at: "2026-11-03T10:00:00.000+01:00",
          closed_at: null,
        },
        {
          iid: 8,
          title: "Security hole",
          description: "Members only",
          state: "opened",
          web_url: `${PROJECT_URL}/-/issues/8`,
          author: user("carol"),
          labels: [],
          confidential: true,
          user_notes_count: 0,
          created_at: "2026-11-04T10:00:00Z",
          updated_at: "2026-11-04T10:00:00Z",
        },
      ],
      [`${PROJECT_API}/issues/7/notes`]: [
        { id: 500, body: "changed the description", system: true, author: user("alice"), created_at: "2026-11-02T11:00:00Z" },
        { id: 501, body: "Same here", system: false, author: user("dave"), created_at: "2026-11-02T12:00:00Z" },
        { id: 502, body: "Looking at the logs", system: false, internal: true, author: user("bob"), created_at: "2026-11-02T13:00:00Z" },
      ],
    });

    const milestoneIds = await mirrorGitRepoMilestonesToGitea({
      config,
      octokit: client(),
      repository,
      giteaOwner: "mirror-owner",
      giteaRepoName: "demo",
    });
    expect(servers.milestones()).toEqual([
      { title: "v1.0", description: "First release", due_on: "2026-12-31T00:00:00Z", state: "open" },
    ]);

    await mirrorGitRepoIssuesToGitea({
      config,
      octokit: client(),
      repository,
      giteaOwner: "mirror-owner",
      giteaRepoName: "demo",
      milestoneIds,
    });

    const created = servers.createdIssues();
    expect(created.map((issue) => issue.title)).toEqual(["[GH-ISSUE #7] Upload fails"]);
    expect(created[0].milestone).toBe(milestoneIds!.get("v1.0"));
    expect(created[0].body).toBe(
      "Originally created by @alice on gitlab.example.com (Nov 2, 2026).\n" +
        `Original issue: ${PROJECT_URL}/-/issues/7\n\n` +
        "Originally assigned to: @bob on gitlab.example.com.\n\n" +
        `It stops halfway: ![log](${PROJECT_URL}/uploads/0123456789abcdef0123456789abcdef/send.log)`
    );
    expect(servers.comments()).toEqual([
      "<!-- gh-comment-id:501 -->\n@dave commented on gitlab.example.com (Nov 2, 2026):\n\nSame here",
    ]);
    // The project is read by its id, which nested groups and renames do not change.
    expect(servers.sourceRequests.every((url) => url.pathname.startsWith(`${PROJECT_API}/`))).toBe(true);
  });

  test("merge requests come with their branches, changes, approvals and line comments, numbered apart from issues", async () => {
    const mergeRequest = {
      iid: 7,
      title: "Resume uploads",
      description: "Closes #7",
      state: "merged",
      web_url: `${PROJECT_URL}/-/merge_requests/7`,
      author: user("erin"),
      labels: [],
      milestone: null,
      draft: false,
      source_branch: "feature/resume",
      target_branch: "master",
      merged_at: "2026-11-14T02:19:09.000+01:00",
      closed_at: null,
      user_notes_count: 4,
      created_at: "2026-11-09T00:19:20.000+01:00",
      updated_at: "2026-11-14T02:19:09.000+01:00",
    };
    const onLine3 = {
      head_sha: "abc123",
      old_path: "src/upload.js",
      new_path: "src/upload.js",
      position_type: "text",
      old_line: null,
      new_line: 3,
    };
    const servers = fakeServers({
      [`${PROJECT_API}/merge_requests`]: [mergeRequest],
      [`${PROJECT_API}/merge_requests/7`]: { ...mergeRequest, merge_user: user("frank"), changes_count: "2" },
      [`${PROJECT_API}/merge_requests/7/commits`]: [
        { id: "08556ff1d8b942db1b6694d8673a811bba1ca1e1", message: "Keep the offset\n\nSo a retry resumes.", web_url: `${PROJECT_URL}/-/commit/08556ff` },
        { id: "50950eb0000000000000000000000000000000000", message: "Add resume", web_url: `${PROJECT_URL}/-/commit/50950eb` },
      ],
      [`${PROJECT_API}/merge_requests/7/diffs`]: [
        { old_path: "src/upload.js", new_path: "src/upload.js", diff: "@@ -1,2 +1,3 @@\n-start()\n+start(offset)\n+resume()\n keep()\n" },
        { old_path: "src/old.js", new_path: "src/old.js", deleted_file: true, diff: "@@ -1,2 +0,0 @@\n-a\n-b\n" },
      ],
      [`${PROJECT_API}/merge_requests/7/discussions`]: [
        { id: "d1", individual_note: true, notes: [{ id: 900, body: "Looks good", author: user("gina"), created_at: "2026-11-10T10:00:00Z", system: false }] },
        { id: "d2", individual_note: true, notes: [{ id: 901, body: "added 1 commit", author: user("erin"), created_at: "2026-11-10T11:00:00Z", system: true }] },
        {
          id: "d3",
          individual_note: false,
          notes: [
            { id: 38346, type: "DiffNote", body: "Why not a stream?", author: user("frank"), created_at: "2026-11-11T09:59:00Z", system: false, position: onLine3 },
            { id: 38351, type: "DiffNote", body: "Done", author: user("erin"), created_at: "2026-11-11T11:00:00Z", system: false, position: onLine3 },
          ],
        },
        { id: "d4", individual_note: true, notes: [{ id: 902, body: "Ship it after the audit", author: user("bob"), created_at: "2026-11-12T10:00:00Z", system: false, internal: true }] },
        { id: "d5", individual_note: true, notes: [{ id: 903, body: "approved this merge request", author: user("frank"), created_at: "2026-11-14T01:09:41.000+01:00", system: true }] },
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
    expect(created.title).toBe("[PR #7] [MERGED] Resume uploads");
    expect(created.body).toContain(`**Original PR:** ${PROJECT_URL}/-/merge_requests/7\n`);
    expect(created.body).toContain(`**Merged by:** [@frank](${SOURCE}/frank)`);
    expect(created.body).toContain("**Base:** `master` ← **Head:** `feature/resume`");
    expect(created.body).toContain(`- [\`50950eb\`](${PROJECT_URL}/-/commit/50950eb) Add resume\n- [\`08556ff\`]`);
    expect(created.body).toContain("**2 files changed** (+2 additions, -3 deletions)");
    expect(created.body).toContain("➖ `src/old.js` (+0 -2)");
    expect(created.body).toContain("This issue represents a pull request on gitlab.example.com.");
    expect(created.body).not.toContain("GitHub");

    const lineLink = `[\`src/upload.js\` line 3](${GITEA_URL}/mirror-owner/demo/src/commit/abc123/src/upload.js#L3)`;
    expect(servers.comments()).toEqual([
      "<!-- gh-comment-id:900 -->\n@gina commented on gitlab.example.com (Nov 10, 2026):\n\nLooks good",
      `<!-- gh-review-comment-id:38346 -->\n@frank commented on ${lineLink} on gitlab.example.com (Nov 11, 2026):\n\nWhy not a stream?`,
      `<!-- gh-review-comment-id:38351 -->\n@erin replied on ${lineLink} on gitlab.example.com (Nov 11, 2026):\n\nDone`,
      "<!-- gh-review-id:903 -->\n@frank approved these changes on gitlab.example.com (Nov 14, 2026).",
    ]);
    // The conversation and the line comments come from one read of the discussions.
    expect(servers.sourceRequests.filter((url) => url.pathname.endsWith("/discussions"))).toHaveLength(1);
  });
});

describe.skipIf(!isChild)("sources that cannot give issues", () => {
  test("say so once at info while the app runs, then at debug, and only when issues are on", () => {
    const lines: Array<[string, string]> = [];
    const original = { log: console.log, debug: console.debug };
    console.log = (line: string) => lines.push(["info", line]);
    console.debug = (line: string) => lines.push(["debug", line]);
    try {
      const on = { giteaConfig: { mirrorMetadata: true, mirrorIssues: true } } as unknown as Partial<Config>;
      const off = { giteaConfig: { mirrorMetadata: true, mirrorIssues: false, mirrorPullRequests: false } } as unknown as Partial<Config>;
      const gitee = { id: "gitee-1", fullName: "acme/tool", sourceProvider: "gitee", mirrorOverrides: null } as unknown as Repository;
      noteSourceWithoutIssues(on, gitee);
      noteSourceWithoutIssues(on, gitee);
      noteSourceWithoutIssues(off, { ...gitee, id: "gitee-2" });
      noteSourceWithoutIssues(on, { ...gitee, id: "gitlab-1", sourceProvider: "gitlab" });
      noteSourceWithoutIssues(off, { ...gitee, id: "git-1", sourceProvider: "git", mirrorOverrides: { mirrorPullRequests: true } } as any);
      const line = (kind: string) =>
        `[Metadata] Issues and pull requests are not copied from ${kind} sources, only from GitHub, Gitea, Forgejo and GitLab, so this mirror gets the code alone`;
      expect(lines).toEqual([
        ["info", line("Gitee")],
        ["debug", line("Gitee")],
        ["info", line("Git URL")],
      ]);
    } finally {
      console.log = original.log;
      console.debug = original.debug;
    }
  });
});

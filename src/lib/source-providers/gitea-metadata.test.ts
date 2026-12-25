/**
 * The Gitea and Forgejo metadata client (#720): the Octokit calls the issue,
 * pull request, label and milestone passes make, answered from a Gitea or
 * Forgejo API in GitHub's shapes. The responses below follow what a Forgejo
 * 11 instance returns (newest first, `limit` paging, x-total-count).
 *
 * The global fetch is swapped; the file runs in its own process so no other
 * file's module mocks reach the HTTP helpers.
 */
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { runsIsolated } from "@/tests/isolated";

const isChild = runsIsolated(import.meta.path);

const { createGiteaMetadataClient, metadataSourceName, sourceText } = isChild
  ? await import("./gitea-metadata")
  : ({} as typeof import("./gitea-metadata"));
const { isDiffNotAvailable } = isChild ? await import("@/lib/gitea") : ({} as typeof import("@/lib/gitea"));
const { SourceApiError } = isChild ? await import("./http") : ({} as typeof import("./http"));

const SOURCE = "https://forge.example.com";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

interface Listing {
  items: unknown[];
  /** Answer every item on every page, as an issue's comments do. */
  ignoresPaging?: boolean;
  /** Leave out x-total-count. */
  noTotal?: boolean;
}

/** A Forgejo answering the listed paths; anything else is a 404. */
function fakeForgejo(routes: Record<string, Listing | unknown>) {
  const requests: URL[] = [];
  globalThis.fetch = (async (input: any, init?: any) => {
    const url = new URL(typeof input === "string" ? input : String(input));
    // The page size the server allows (#784); unknown here, so 50.
    if (url.pathname.endsWith("/settings/api")) return new Response("not found", { status: 404 });
    requests.push(url);
    expect(init?.headers?.Authorization ?? init?.headers?.authorization).toBe("token source-token");
    const route = routes[url.pathname];
    if (route === undefined) return new Response(JSON.stringify({ message: "not found" }), { status: 404 });
    if (typeof route === "function") return (route as (url: URL) => Response)(url);
    if (route && typeof route === "object" && "items" in (route as Listing)) {
      const listing = route as Listing;
      const limit = Number(url.searchParams.get("limit") ?? 50);
      const page = Number(url.searchParams.get("page") ?? 1);
      const items = listing.ignoresPaging ? listing.items : listing.items.slice((page - 1) * limit, page * limit);
      return new Response(JSON.stringify(items), {
        headers: {
          "content-type": "application/json",
          ...(listing.noTotal ? {} : { "x-total-count": String(listing.items.length) }),
        },
      });
    }
    return new Response(JSON.stringify(route), { headers: { "content-type": "application/json" } });
  }) as unknown as typeof fetch;
  return requests;
}

const client = () =>
  createGiteaMetadataClient({ provider: "gitea", url: SOURCE, username: "acme", token: "source-token" });

const user = (login: string) => ({ id: 1, login, html_url: `${SOURCE}/${login}` });

function issue(number: number, extra: Record<string, unknown> = {}) {
  return {
    id: 1000 + number,
    number,
    title: `Issue ${number}`,
    body: `body ${number}`,
    state: "open",
    html_url: `${SOURCE}/acme/demo/issues/${number}`,
    user: user("alice"),
    original_author: "",
    labels: [],
    milestone: null,
    assignees: null,
    comments: 0,
    created_at: `2026-11-0${number}T10:00:00+01:00`,
    updated_at: `2026-11-1${number}T10:00:00+01:00`,
    closed_at: null,
    pull_request: null,
    assets: [],
    ...extra,
  };
}

describe.skipIf(!isChild)("Gitea and Forgejo metadata client", () => {
  test("names the instance it reads, and GitHub for any other client", () => {
    expect(metadataSourceName(client())).toBe("forge.example.com");
    expect(metadataSourceName({ rest: {} })).toBe("GitHub");
    expect(metadataSourceName(null)).toBe("GitHub");
  });

  test("lists issues and pull requests in GitHub's shape and order, from every page", async () => {
    const listed = Array.from({ length: 7 }, (_, i) => issue(7 - i)); // newest first
    listed[0] = issue(7, {
      state: "closed",
      labels: [{ id: 3, name: "bug", color: "#ee0701", description: "Broken" }],
      milestone: { id: 41, title: "v1", state: "open", description: "", due_on: null },
      assignees: [user("bob")],
      comments: 2,
      closed_at: "2026-11-20T10:00:00+01:00",
    });
    listed[1] = issue(6, {
      pull_request: { merged: true, merged_at: "2026-11-15T12:00:00+01:00", draft: false, html_url: `${SOURCE}/acme/demo/pulls/6` },
    });
    listed[2] = issue(5, { original_author: "carol", user: user("ghost") });
    const requests = fakeForgejo({ "/api/v1/repos/acme/demo/issues": { items: listed } });

    const octokit = client();
    // Small pages would hide a paging bug: the fake serves 50 at a time.
    const all = await octokit.paginate(
      octokit.rest.issues.listForRepo,
      { owner: "acme", repo: "demo", state: "all", per_page: 100, sort: "created", direction: "asc" },
      (res) => res.data
    );

    expect(all.map((entry: any) => entry.number)).toEqual([1, 2, 3, 4, 5, 6, 7]);
    const seven = all[6] as any;
    expect(seven).toMatchObject({
      state: "closed",
      labels: [{ name: "bug", color: "ee0701", description: "Broken" }],
      milestone: { number: 41, title: "v1", state: "open" },
      assignees: [{ login: "bob" }],
      comments: 2,
      created_at: "2026-11-07T09:00:00Z",
      closed_at: "2026-11-20T09:00:00Z",
    });
    expect(seven.pull_request).toBeUndefined();
    expect((all[5] as any).pull_request).toEqual({
      html_url: `${SOURCE}/acme/demo/pulls/6`,
      merged_at: "2026-11-15T11:00:00Z",
    });
    // Migrated issues keep who wrote them.
    expect((all[4] as any).user.login).toBe("carol");
    expect(requests[0].searchParams.get("state")).toBe("all");
    expect(requests[0].searchParams.get("limit")).toBe("50");
  });

  test("reads every page of a long list and stops at the total", async () => {
    const listed = Array.from({ length: 120 }, (_, i) => issue((i % 9) + 1, { number: 120 - i }));
    const requests = fakeForgejo({ "/api/v1/repos/acme/demo/issues": { items: listed } });
    const octokit = client();
    const all = await octokit.paginate(octokit.rest.issues.listForRepo, { owner: "acme", repo: "demo", state: "all" });
    expect(all).toHaveLength(120);
    expect(requests.map((url) => url.searchParams.get("page"))).toEqual(["1", "2", "3"]);
  });

  test("asks for what changed since a time, oldest change first", async () => {
    const requests = fakeForgejo({
      "/api/v1/repos/acme/demo/issues": { items: [issue(2), issue(1)] },
    });
    const octokit = client();
    const changed = await octokit.paginate(octokit.rest.issues.listForRepo, {
      owner: "acme",
      repo: "demo",
      state: "all",
      sort: "updated",
      direction: "asc",
      since: "2026-11-01T00:00:00Z",
    });
    expect(changed.map((entry: any) => entry.number)).toEqual([1, 2]);
    expect(requests[0].searchParams.get("since")).toBe("2026-11-01T00:00:00Z");
  });

  test("an issue's comments are read once, though the endpoint ignores paging", async () => {
    const comments = Array.from({ length: 60 }, (_, i) => ({
      id: 500 + i,
      body: `comment ${i}`,
      user: user("dave"),
      created_at: `2026-11-01T10:${String(i).padStart(2, "0")}:00Z`,
      assets: [],
    }));
    const requests = fakeForgejo({
      "/api/v1/repos/acme/demo/issues/3/comments": { items: comments, ignoresPaging: true, noTotal: true },
    });
    const octokit = client();
    const listed = await octokit.paginate(octokit.rest.issues.listComments, {
      owner: "acme",
      repo: "demo",
      issue_number: 3,
    });
    expect(listed).toHaveLength(60);
    expect(requests).toHaveLength(2);
  });

  test("makes upload links full links and lists the files no text links", () => {
    const text = sourceText(
      'Crash: <video src="/attachments/aee4f265-5e7f-49dc-bacd-9a613334002a" title="x"></video> ' +
        "and [log](/attachments/5b4e6db3-ffa1-457d-8ee8-25a6ce642f18), not /docs/attachments/readme",
      SOURCE,
      [
        { uuid: "5b4e6db3-ffa1-457d-8ee8-25a6ce642f18", name: "log.txt", browser_download_url: `${SOURCE}/attachments/5b4e6db3-ffa1-457d-8ee8-25a6ce642f18` },
        { uuid: "0a7bb948-73c4-4137-8414-1a30ef9b422a", name: "dump [1].bin", browser_download_url: `${SOURCE}/attachments/0a7bb948-73c4-4137-8414-1a30ef9b422a` },
      ]
    );
    expect(text).toBe(
      `Crash: <video src="${SOURCE}/attachments/aee4f265-5e7f-49dc-bacd-9a613334002a" title="x"></video> ` +
        `and [log](${SOURCE}/attachments/5b4e6db3-ffa1-457d-8ee8-25a6ce642f18), not /docs/attachments/readme\n\n` +
        `**Attachments**\n\n- [dump \\[1\\].bin](${SOURCE}/attachments/0a7bb948-73c4-4137-8414-1a30ef9b422a)`
    );
    expect(sourceText(null, SOURCE, [])).toBeNull();
    expect(sourceText("", SOURCE, [])).toBe("");
  });

  test("lists pull requests through the issues endpoint, without branches", async () => {
    const requests = fakeForgejo({
      "/api/v1/repos/acme/demo/issues": {
        items: [
          issue(2, { pull_request: { merged: false, merged_at: null, draft: true, html_url: `${SOURCE}/acme/demo/pulls/2` } }),
          issue(1, { state: "closed", pull_request: { merged: true, merged_at: "2026-11-03T00:00:00Z", html_url: `${SOURCE}/acme/demo/pulls/1` } }),
        ],
      },
    });
    const octokit = client();
    const pulls = await octokit.paginate(
      octokit.rest.pulls.list,
      { owner: "acme", repo: "demo", state: "all", sort: "created", direction: "asc" },
      (res) => res.data
    );
    expect(requests[0].searchParams.get("type")).toBe("pulls");
    expect(pulls.map((pr: any) => [pr.number, pr.merged_at, pr.draft, pr.html_url])).toEqual([
      [1, "2026-11-03T00:00:00Z", false, `${SOURCE}/acme/demo/pulls/1`],
      [2, null, true, `${SOURCE}/acme/demo/pulls/2`],
    ]);
    expect((pulls[0] as any).head).toBeUndefined();
  });

  test("reads a pull request with the name of a deleted branch", async () => {
    fakeForgejo({
      "/api/v1/repos/acme/demo/pulls/4680": {
        number: 4680,
        title: "Show the shader progress",
        body: "See ![](/attachments/aee4f265-5e7f-49dc-bacd-9a613334002a)",
        html_url: `${SOURCE}/acme/demo/pulls/4680`,
        state: "closed",
        draft: false,
        user: user("erin"),
        merged: true,
        merged_at: "2026-11-14T02:19:09+01:00",
        merged_by: user("frank"),
        head: { label: "tweak/android-bootup-ui", ref: "refs/pull/4680/head" },
        base: { label: "master", ref: "master" },
        labels: [],
        milestone: null,
        additions: 0,
        deletions: 0,
        changed_files: 0,
        review_comments: 2,
        comments: 20,
        created_at: "2026-11-09T00:19:20+01:00",
        updated_at: "2026-11-14T02:19:09+01:00",
        closed_at: "2026-11-14T02:19:09+01:00",
      },
    });
    const { data } = await client().rest.pulls.get({ owner: "acme", repo: "demo", pull_number: 4680 });
    expect(data).toMatchObject({
      number: 4680,
      merged: true,
      merged_at: "2026-11-14T01:19:09Z",
      merged_by: { login: "frank" },
      head: { ref: "tweak/android-bootup-ui" },
      base: { ref: "master" },
      review_comments: 2,
      body: `See ![](${SOURCE}/attachments/aee4f265-5e7f-49dc-bacd-9a613334002a)`,
    });
  });

  test("lists the oldest commits first, as GitHub does", async () => {
    const commits = Array.from({ length: 13 }, (_, i) => ({
      sha: `${String(13 - i).padStart(2, "0")}${"a".repeat(38)}`,
      html_url: `${SOURCE}/acme/demo/commit/${13 - i}`,
      commit: { message: `commit ${13 - i}\n\nbody` },
    })); // newest first
    const requests = fakeForgejo({ "/api/v1/repos/acme/demo/pulls/9/commits": { items: commits } });
    const { data } = await client().rest.pulls.listCommits({ owner: "acme", repo: "demo", pull_number: 9, per_page: 10 });
    expect(data.map((commit: any) => commit.commit.message.split("\n")[0])).toEqual(
      Array.from({ length: 10 }, (_, i) => `commit ${i + 1}`)
    );
    expect(requests.every((url) => url.searchParams.get("files") === "false")).toBe(true);

    const many = Array.from({ length: 34 }, (_, i) => ({
      sha: String(34 - i),
      html_url: `${SOURCE}/acme/demo/commit/${34 - i}`,
      commit: { message: `commit ${34 - i}` },
    }));
    fakeForgejo({ "/api/v1/repos/acme/demo/pulls/10/commits": { items: many } });
    const oldest = await client().rest.pulls.listCommits({ owner: "acme", repo: "demo", pull_number: 10, per_page: 10 });
    expect(oldest.data.map((commit: any) => commit.sha)).toEqual(Array.from({ length: 10 }, (_, i) => String(i + 1)));

    fakeForgejo({ "/api/v1/repos/acme/demo/pulls/8/commits": { items: commits.slice(-3) } });
    const few = await client().rest.pulls.listCommits({ owner: "acme", repo: "demo", pull_number: 8, per_page: 10 });
    expect(few.data.map((commit: any) => commit.html_url.split("/").pop())).toEqual(["1", "2", "3"]);
  });

  test("lists up to the asked number of changed files, with GitHub's statuses", async () => {
    const files = Array.from({ length: 120 }, (_, i) => ({
      filename: `src/file${i}.ts`,
      status: i === 0 ? "added" : i === 1 ? "deleted" : i === 2 ? "renamed" : "changed",
      additions: 2,
      deletions: 1,
    }));
    const requests = fakeForgejo({ "/api/v1/repos/acme/demo/pulls/9/files": { items: files } });
    const { data } = await client().rest.pulls.listFiles({ owner: "acme", repo: "demo", pull_number: 9, per_page: 100 });
    expect(data).toHaveLength(100);
    expect(data.slice(0, 4).map((file: any) => file.status)).toEqual(["added", "removed", "renamed", "modified"]);
    expect(requests.map((url) => url.searchParams.get("limit"))).toEqual(["50", "50"]);

    const part = await client().rest.pulls.listFiles({ owner: "acme", repo: "demo", pull_number: 9, per_page: 75 });
    expect(part.data.map((file: any) => file.filename)).toEqual(files.slice(0, 75).map((file) => file.filename));
  });

  describe("when Forgejo fails to list a pull request's files or commits (#727)", () => {
    /** What Forgejo answers when the request panics, as it does once the head repository is deleted. */
    const crash = () =>
      new Response("<!DOCTYPE html><html><head><title>Internal server error - Forge</title></head></html>", {
        status: 500,
        headers: { "content-type": "text/html; charset=utf-8" },
      });
    const DIFF = [
      "diff --git a/src/new.ts b/src/new.ts",
      "new file mode 100644",
      "--- /dev/null",
      "+++ b/src/new.ts",
      "@@ -0,0 +1,2 @@",
      "+one",
      "+two",
      "diff --git a/README.md b/README.md",
      "--- a/README.md",
      "+++ b/README.md",
      "@@ -1,2 +1,2 @@",
      "-old",
      "+new",
      " kept",
      "",
    ].join("\n");

    function quietLogs() {
      const warn = spyOn(console, "warn").mockImplementation(() => {});
      const debug = spyOn(console, "debug").mockImplementation(() => {});
      return {
        warn,
        restore: () => {
          warn.mockRestore();
          debug.mockRestore();
        },
      };
    }

    test("reads the changed files from the pull request's diff, without a warning", async () => {
      const requests = fakeForgejo({
        "/api/v1/repos/acme/demo/pulls/9/files": crash,
        "/api/v1/repos/acme/demo/pulls/9.diff": () => new Response(DIFF, { headers: { "content-type": "text/plain" } }),
      });
      const logs = quietLogs();
      try {
        const { data } = await client().rest.pulls.listFiles({ owner: "acme", repo: "demo", pull_number: 9, per_page: 100 });
        expect(data as unknown).toEqual([
          { filename: "src/new.ts", status: "added", additions: 2, deletions: 0, changes: 2 },
          { filename: "README.md", status: "modified", additions: 1, deletions: 1, changes: 2 },
        ]);
        expect(logs.warn).not.toHaveBeenCalled();
      } finally {
        logs.restore();
      }
      expect(requests.map((url) => url.pathname)).toEqual([
        "/api/v1/repos/acme/demo/pulls/9/files",
        "/api/v1/repos/acme/demo/pulls/9.diff",
      ]);
    });

    test("a diff too large to read is a final answer, as GitHub's diff that is not available", async () => {
      fakeForgejo({
        "/api/v1/repos/acme/demo/pulls/9/files": crash,
        "/api/v1/repos/acme/demo/pulls/9.diff": () =>
          new Response("diff --git a/x b/x\n", { headers: { "content-length": String(65 * 1024 * 1024) } }),
      });
      const logs = quietLogs();
      try {
        const failure = await client()
          .rest.pulls.listFiles({ owner: "acme", repo: "demo", pull_number: 9, per_page: 100 })
          .catch((error: unknown) => error);
        expect(isDiffNotAvailable(failure)).toBe(true);
      } finally {
        logs.restore();
      }
    });

    test("a diff that fails too leaves the files error, to try again next sync", async () => {
      fakeForgejo({ "/api/v1/repos/acme/demo/pulls/9/files": crash, "/api/v1/repos/acme/demo/pulls/9.diff": crash });
      const logs = quietLogs();
      try {
        const failure = await client()
          .rest.pulls.listFiles({ owner: "acme", repo: "demo", pull_number: 9, per_page: 100 })
          .catch((error: unknown) => error);
        expect(failure).toBeInstanceOf(SourceApiError);
        expect((failure as InstanceType<typeof SourceApiError>).url).toContain("/pulls/9/files");
        expect(isDiffNotAvailable(failure)).toBe(false);
      } finally {
        logs.restore();
      }
    });

    test("other failures are not worked around", async () => {
      const requests = fakeForgejo({}); // 404 for the files
      const failure = await client()
        .rest.pulls.listFiles({ owner: "acme", repo: "demo", pull_number: 9, per_page: 100 })
        .catch((error: unknown) => error);
      expect((failure as InstanceType<typeof SourceApiError>).status).toBe(404);
      expect(requests).toHaveLength(1);
    });

    test("reads the commits from a comparison of the merge base and head, oldest first", async () => {
      const commit = (n: number) => ({ sha: `sha${n}`, html_url: `${SOURCE}/acme/demo/commit/sha${n}`, commit: { message: `commit ${n}` } });
      const requests = fakeForgejo({
        "/api/v1/repos/acme/demo/pulls/11/commits": crash,
        "/api/v1/repos/acme/demo/pulls/11": { number: 11, merge_base: "base0", head: { ref: "refs/pull/11/head", sha: "sha3" } },
        "/api/v1/repos/acme/demo/compare/base0...sha3": { total_commits: 3, commits: [commit(3), commit(2), commit(1)] },
      });
      const logs = quietLogs();
      try {
        const { data } = await client().rest.pulls.listCommits({ owner: "acme", repo: "demo", pull_number: 11, per_page: 2 });
        expect(data.map((c: any) => c.sha)).toEqual(["sha1", "sha2"]);
        expect(logs.warn).not.toHaveBeenCalled();
      } finally {
        logs.restore();
      }
      const compare = requests.find((url) => url.pathname.includes("/compare/"));
      expect(compare?.searchParams.get("files")).toBe("false");
    });

    test("without a merge base the commits error stays", async () => {
      fakeForgejo({
        "/api/v1/repos/acme/demo/pulls/11/commits": crash,
        "/api/v1/repos/acme/demo/pulls/11": { number: 11, head: { ref: "refs/pull/11/head", sha: "sha3" } },
      });
      const logs = quietLogs();
      try {
        const failure = await client()
          .rest.pulls.listCommits({ owner: "acme", repo: "demo", pull_number: 11, per_page: 2 })
          .catch((error: unknown) => error);
        expect((failure as InstanceType<typeof SourceApiError>).url).toContain("/pulls/11/commits");
      } finally {
        logs.restore();
      }
    });
  });

  test("a pull request's conversation is its comments and reviews, without review requests", async () => {
    fakeForgejo({
      "/api/v1/repos/acme/demo/issues/7/comments": {
        items: [
          { id: 900, body: "first", user: user("alice"), created_at: "2026-11-01T10:00:00Z" },
          { id: 905, body: "later", user: user("bob"), created_at: "2026-11-03T10:00:00Z" },
        ],
      },
      "/api/v1/repos/acme/demo/pulls/7/reviews": {
        items: [
          { id: 13751, state: "REQUEST_REVIEW", body: "", user: user("carol"), submitted_at: "2026-11-01T09:00:00Z" },
          { id: 13918, state: "APPROVED", dismissed: true, body: "", user: user("dave"), submitted_at: "2026-11-02T10:00:00Z", comments_count: 0 },
          { id: 13934, state: "REQUEST_CHANGES", body: "Fix it", user: user("erin"), submitted_at: "2026-11-04T10:00:00Z", comments_count: 0 },
          { id: 13940, state: "COMMENT", body: "", user: user("frank"), submitted_at: "2026-11-05T10:00:00Z", comments_count: 0 },
        ],
      },
    });
    const octokit = client();
    const timeline = await octokit.paginate(octokit.rest.issues.listEventsForTimeline, {
      owner: "acme",
      repo: "demo",
      issue_number: 7,
    });
    expect(timeline.map((event: any) => [event.event, event.id, event.state ?? null])).toEqual([
      ["commented", 900, null],
      ["reviewed", 13918, "dismissed"],
      ["commented", 905, null],
      ["reviewed", 13934, "changes_requested"],
      ["reviewed", 13940, "commented"],
    ]);
  });

  test("line comments are read per review, and a later comment on the same line replies to the first", async () => {
    const requests = fakeForgejo({
      "/api/v1/repos/acme/demo/pulls/7/reviews": {
        items: [
          { id: 1, state: "REQUEST_CHANGES", body: "", user: user("erin"), submitted_at: "2026-11-01T22:10:00Z", comments_count: 3 },
          { id: 2, state: "APPROVED", body: "", user: user("frank"), submitted_at: "2026-11-02T10:00:00Z", comments_count: 0 },
        ],
      },
      "/api/v1/repos/acme/demo/pulls/7/reviews/1/comments": [
        { id: 38346, body: "Why this?", user: user("erin"), path: "src/main.cpp", position: 1929, original_position: 0, commit_id: "abc123", original_commit_id: "", diff_hunk: "@@ -1 +1 @@\n-a\n+b", created_at: "2026-11-01T22:14:02+01:00", pull_request_review_id: 1 },
        { id: 38358, body: "Fair", user: user("gina"), path: "src/main.cpp", position: 1929, original_position: 0, commit_id: "abc123", original_commit_id: "", diff_hunk: "@@ -1 +1 @@\n-a\n+b", created_at: "2026-11-01T22:53:24+01:00", pull_request_review_id: 1 },
        { id: 38360, body: "Old line", user: user("erin"), path: "src/old.cpp", position: 0, original_position: 12, commit_id: "abc123", original_commit_id: "", diff_hunk: "@@", created_at: "2026-11-01T22:15:00+01:00", pull_request_review_id: 1 },
      ],
    });
    const octokit = client();
    // The conversation call reads the reviews; the line comments reuse them.
    await octokit.paginate(octokit.rest.issues.listEventsForTimeline, { owner: "acme", repo: "demo", issue_number: 7 }).catch(() => []);
    const comments = await octokit.paginate(octokit.rest.pulls.listReviewComments, {
      owner: "acme",
      repo: "demo",
      pull_number: 7,
    });
    expect(comments.map((c: any) => [c.id, c.in_reply_to_id, c.line, c.side, c.pull_request_review_id])).toEqual([
      [38346, null, 1929, "RIGHT", 1],
      [38360, null, 12, "LEFT", 1],
      [38358, 38346, 1929, "RIGHT", 1],
    ]);
    expect(requests.filter((url) => url.pathname.endsWith("/reviews")).length).toBe(1);
    expect(requests.some((url) => url.pathname.endsWith("/reviews/2/comments"))).toBe(false);
  });

  test("labels and milestones in GitHub's shape", async () => {
    fakeForgejo({
      "/api/v1/repos/acme/demo/labels": { items: [{ id: 9, name: "android", color: "2a8726", description: "Android" }] },
      "/api/v1/repos/acme/demo/milestones": {
        items: [{ id: 1, title: "0.0.4-rc", description: "", state: "closed", due_on: null, closed_at: "2025-10-10T02:44:15+02:00" }],
      },
    });
    const octokit = client();
    const labels: unknown[] = await octokit.paginate(octokit.rest.issues.listLabelsForRepo, { owner: "acme", repo: "demo" });
    expect(labels).toEqual([
      { name: "android", color: "2a8726", description: "Android" },
    ]);
    const milestones = await octokit.paginate(octokit.rest.issues.listMilestones, { owner: "acme", repo: "demo", state: "all" });
    expect(milestones).toMatchObject([{ number: 1, title: "0.0.4-rc", state: "closed", due_on: null, closed_at: "2025-10-10T00:44:15Z" }]);
  });

  test("a refused request fails with its status, as Octokit's errors do", async () => {
    fakeForgejo({});
    await expect(client().rest.pulls.get({ owner: "acme", repo: "demo", pull_number: 1 })).rejects.toMatchObject({
      status: 404,
    });
  });

  test("a token without read:issue fails with a message saying so", async () => {
    // What Forgejo answers, word for word, for a token made with read:repository only.
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({ message: "token does not have at least one of required scope(s): [read:issue]", url: `${SOURCE}/api/swagger` }),
        { status: 403, headers: { "content-type": "application/json" } }
      )) as unknown as typeof fetch;
    const warn = console.warn;
    console.warn = () => {};
    try {
      const octokit = client();
      await expect(octokit.paginate(octokit.rest.issues.listMilestones, { owner: "acme", repo: "demo", state: "all" })).rejects.toMatchObject({
        status: 403,
        message:
          "The token saved for forge.example.com does not have the read:issue scope, which forge.example.com requires " +
          "to read issues, labels and milestones, even for public repositories. Add read:issue to a new token on forge.example.com and save it on the source.",
      });
    } finally {
      console.warn = warn;
    }
  });
});

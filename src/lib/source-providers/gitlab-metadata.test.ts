/**
 * The GitLab metadata client (#726): the Octokit calls the issue, pull
 * request, label and milestone passes make, answered from GitLab's v4 API in
 * GitHub's shapes. Responses follow what gitlab.com returns (per_page and
 * page, x-next-page and x-total, newest first commits).
 *
 * The global fetch is swapped; the file runs in its own process so no other
 * file's module mocks reach the HTTP helpers.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { runsIsolated } from "@/tests/isolated";

const isChild = runsIsolated(import.meta.path);

const { createGitLabMetadataClient, countDiffLines, gitLabSourceText } = isChild
  ? await import("./gitlab-metadata")
  : ({} as typeof import("./gitlab-metadata"));
const { metadataSourceName } = isChild
  ? await import("./metadata-client")
  : ({} as typeof import("./metadata-client"));

const SOURCE = "https://gitlab.example.com";
const PROJECT_URL = `${SOURCE}/group/demo`;
const API = "/api/v4/projects/group%2Fdemo";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

type Route = unknown[] | Record<string, unknown> | { status: number; body: unknown };

/** A GitLab answering the listed paths; anything else is a 404. */
function fakeGitLab(routes: Record<string, Route>, token = "gl-token") {
  const requests: URL[] = [];
  globalThis.fetch = (async (input: any, init?: any) => {
    const url = new URL(typeof input === "string" ? input : String(input));
    requests.push(url);
    expect(init?.headers?.["PRIVATE-TOKEN"]).toBe(token || undefined);
    const json = (payload: unknown, status = 200, headers: Record<string, string> = {}) =>
      new Response(JSON.stringify(payload), { status, headers: { "content-type": "application/json", ...headers } });
    // The path as sent, so an encoded project path stays encoded.
    const path = url.href.slice(url.origin.length).split("?")[0];
    const route = routes[path];
    if (route === undefined) return json({ message: "404 Not Found" }, 404);
    if (!Array.isArray(route) && typeof (route as { status?: unknown }).status === "number") {
      const { status, body } = route as { status: number; body: unknown };
      return json(body, status);
    }
    if (Array.isArray(route)) {
      const page = Number(url.searchParams.get("page") ?? 1);
      const perPage = Number(url.searchParams.get("per_page") ?? 20);
      const more = page * perPage < route.length;
      return json(route.slice((page - 1) * perPage, page * perPage), 200, {
        "x-total": String(route.length),
        "x-next-page": more ? String(page + 1) : "",
      });
    }
    return json(route);
  }) as unknown as typeof fetch;
  return requests;
}

// Loosely typed: the passes call paginate with GitHub's full parameters, and
// these tests send only what the GitLab client reads.
const client = (token = "gl-token"): any =>
  createGitLabMetadataClient(
    { provider: "gitlab", url: SOURCE, username: "alice", token },
    { project: "group/demo", projectUrl: PROJECT_URL }
  );

const user = (username: string) => ({ username, web_url: `${SOURCE}/${username}` });

function issue(iid: number, extra: Record<string, unknown> = {}) {
  return {
    iid,
    title: `Issue ${iid}`,
    description: `body ${iid}`,
    state: "opened",
    web_url: `${PROJECT_URL}/-/issues/${iid}`,
    author: user("alice"),
    labels: [],
    milestone: null,
    assignees: [],
    user_notes_count: 0,
    created_at: `2026-11-0${Math.min(iid, 9)}T10:00:00.000Z`,
    updated_at: `2026-11-0${Math.min(iid, 9)}T12:00:00.000Z`,
    closed_at: null,
    ...extra,
  };
}

function mergeRequest(iid: number, state: string, extra: Record<string, unknown> = {}) {
  return {
    ...issue(iid),
    web_url: `${PROJECT_URL}/-/merge_requests/${iid}`,
    state,
    source_branch: `topic-${iid}`,
    target_branch: "main",
    merged_at: state === "merged" ? "2026-11-20T10:00:00.000Z" : null,
    closed_at: state === "closed" ? "2026-11-21T10:00:00.000Z" : null,
    ...extra,
  };
}

describe.skipIf(!isChild)("GitLab metadata client", () => {
  test("names the source by its host", () => {
    expect(metadataSourceName(client())).toBe("gitlab.example.com");
  });

  test("lists issues page by page in the order asked, with GitLab's filters, and leaves confidential ones out", async () => {
    const issues = Array.from({ length: 150 }, (_, index) => issue(index + 1));
    issues[3] = issue(4, { confidential: true });
    const requests = fakeGitLab({ [`${API}/issues`]: issues });

    const listed = await client().paginate(client().rest.issues.listForRepo, {
      owner: "ignored",
      repo: "ignored",
      state: "all",
      per_page: 100,
      sort: "created",
      direction: "asc",
    });

    expect(listed).toHaveLength(149);
    expect(listed.map((entry: any) => entry.number).slice(0, 4)).toEqual([1, 2, 3, 5]);
    expect(requests).toHaveLength(2);
    const query = Object.fromEntries(requests[0].searchParams);
    expect(query).toEqual({
      scope: "all",
      with_labels_details: "true",
      order_by: "created_at",
      sort: "asc",
      per_page: "100",
      page: "1",
    });
    // No merge requests are read for a full listing.
    expect(requests.some((url) => url.pathname.endsWith("/merge_requests"))).toBe(false);
  });

  test("maps an issue's labels, milestone, assignees and state", async () => {
    fakeGitLab({
      [`${API}/issues`]: [
        issue(3, {
          state: "closed",
          closed_at: "2026-11-05T10:00:00.000+01:00",
          labels: [{ name: "bug", color: "#D9534F", description: "Broken" }, "plain"],
          milestone: { id: 31, title: "v1", state: "active", due_date: "2026-12-31" },
          assignees: [user("bob")],
          author: null,
          user_notes_count: 2,
        }),
      ],
    });
    const [mapped] = await client().paginate(client().rest.issues.listForRepo, { state: "all" });
    expect(mapped).toEqual({
      number: 3,
      title: "Issue 3",
      body: "body 3",
      state: "closed",
      html_url: `${PROJECT_URL}/-/issues/3`,
      user: { login: "ghost", html_url: `${SOURCE}/ghost` },
      labels: [
        { name: "bug", color: "D9534F", description: "Broken" },
        { name: "plain", color: "", description: null },
      ],
      milestone: {
        number: 31,
        title: "v1",
        description: null,
        state: "open",
        due_on: "2026-12-31T00:00:00Z",
        closed_at: null,
        created_at: null,
        updated_at: null,
      },
      assignees: [{ login: "bob" }],
      comments: 2,
      created_at: "2026-11-03T10:00:00Z",
      updated_at: "2026-11-03T12:00:00Z",
      closed_at: "2026-11-05T09:00:00Z",
    } as any);
  });

  test("a listing of changes adds the merge requests changed since then, as GitHub's issue listing has pull requests", async () => {
    const requests = fakeGitLab({
      [`${API}/issues`]: [issue(2)],
      [`${API}/merge_requests`]: [mergeRequest(2, "merged")],
    });
    const listed = await client().paginate(client().rest.issues.listForRepo, {
      state: "all",
      sort: "updated",
      direction: "asc",
      since: "2026-11-01T00:00:00Z",
    });
    expect(listed.map((entry: any) => [entry.number, Boolean(entry.pull_request)])).toEqual([
      [2, false],
      [2, true],
    ]);
    expect((listed[1] as any).pull_request).toEqual({
      html_url: `${PROJECT_URL}/-/merge_requests/2`,
      merged_at: "2026-11-20T10:00:00Z",
    });
    for (const url of requests) {
      expect(url.searchParams.get("updated_after")).toBe("2026-11-01T00:00:00Z");
      expect(url.searchParams.get("order_by")).toBe("updated_at");
    }
  });

  test("maps merge request states, branches and drafts the way GitHub reports pull requests", async () => {
    fakeGitLab({
      [`${API}/merge_requests`]: [
        mergeRequest(1, "opened", { work_in_progress: true }),
        mergeRequest(2, "locked"),
        mergeRequest(3, "closed"),
        mergeRequest(4, "merged"),
      ],
    });
    const listed = await client().paginate(client().rest.pulls.list, { state: "all", sort: "created", direction: "asc" });
    expect(listed.map((pr: any) => [pr.number, pr.state, pr.merged_at, pr.closed_at, pr.draft, pr.head.ref, pr.base.ref])).toEqual([
      [1, "open", null, null, true, "topic-1", "main"],
      [2, "open", null, null, false, "topic-2", "main"],
      [3, "closed", null, "2026-11-21T10:00:00Z", false, "topic-3", "main"],
      [4, "closed", "2026-11-20T10:00:00Z", "2026-11-20T10:00:00Z", false, "topic-4", "main"],
    ]);
  });

  test("a merge request's detail has who merged it and how many files changed", async () => {
    fakeGitLab({
      [`${API}/merge_requests/4`]: mergeRequest(4, "merged", { merge_user: user("frank"), changes_count: "1000+" }),
    });
    const { data } = await client().rest.pulls.get({ owner: "x", repo: "y", pull_number: 4 });
    expect(data).toMatchObject({
      number: 4,
      merged: true,
      merged_by: { login: "frank", html_url: `${SOURCE}/frank` },
      additions: 0,
      deletions: 0,
      changed_files: 1000,
    });
    expect("review_comments" in data).toBe(false);
  });

  test("commits come oldest first, the oldest ones, as GitHub lists them", async () => {
    // Newest first on GitLab: c25 down to c1.
    const commits = Array.from({ length: 25 }, (_, index) => ({ id: `c${25 - index}`, message: `commit ${25 - index}` }));
    fakeGitLab({ [`${API}/merge_requests/9/commits`]: commits });
    const { data } = await client().rest.pulls.listCommits({ owner: "x", repo: "y", pull_number: 9, per_page: 10 });
    expect(data.map((commit: any) => commit.sha)).toEqual(["c1", "c2", "c3", "c4", "c5", "c6", "c7", "c8", "c9", "c10"]);
    expect(data[0]).toEqual({ sha: "c1", html_url: `${PROJECT_URL}/-/commit/c1`, commit: { message: "commit 1" } });
  });

  test("changed files are counted from their diffs, and read from /changes on GitLab before 15.7", async () => {
    const changes = [
      { old_path: "a.txt", new_path: "a.txt", new_file: true, diff: "@@ -0,0 +1,2 @@\n+one\n+two\n" },
      { old_path: "b.txt", new_path: "b.txt", deleted_file: true, diff: "@@ -1 +0,0 @@\n-gone\n" },
      { old_path: "old/c.txt", new_path: "new/c.txt", renamed_file: true, diff: "@@ -1 +1 @@\n-x\n+y\n\\ No newline at end of file\n" },
      { old_path: "d.txt", new_path: "d.txt", diff: "" },
    ];
    fakeGitLab({ [`${API}/merge_requests/5/changes`]: { changes } });
    const { data } = await client().rest.pulls.listFiles({ owner: "x", repo: "y", pull_number: 5, per_page: 100 });
    expect(data).toEqual([
      { filename: "a.txt", status: "added", additions: 2, deletions: 0, changes: 2 },
      { filename: "b.txt", status: "removed", additions: 0, deletions: 1, changes: 1 },
      { filename: "new/c.txt", previous_filename: "old/c.txt", status: "renamed", additions: 1, deletions: 1, changes: 2 },
      { filename: "d.txt", status: "modified", additions: 0, deletions: 0, changes: 0 },
    ] as any);
  });

  test("line comments say which side and lines they are on, and whole files stay file comments", async () => {
    const note = (id: number, position: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
      id,
      type: "DiffNote",
      body: `note ${id}`,
      author: user("frank"),
      created_at: `2026-11-1${id % 10}T10:00:00Z`,
      system: false,
      position: { head_sha: "sha1", old_path: "src/a.js", new_path: "src/a.js", position_type: "text", ...position },
      ...extra,
    });
    const requests = fakeGitLab({
      [`${API}/merge_requests/6/discussions`]: [
        { id: "removed", notes: [note(1, { old_line: 4, new_line: null })] },
        {
          id: "range",
          notes: [note(2, { old_line: null, new_line: 12, line_range: { start: { new_line: 9 }, end: { new_line: 12 } } })],
        },
        { id: "file", notes: [note(3, { position_type: "file", old_line: null, new_line: null })] },
        {
          id: "internal reply",
          notes: [note(4, { new_line: 2 }), note(5, { new_line: 2 }, { internal: true }), note(6, { new_line: 2 })],
        },
      ],
    });
    const comments = await client().paginate(client().rest.pulls.listReviewComments, { pull_number: 6 });
    expect(
      comments.map((c: any) => [c.id, c.side, c.line, c.start_line, c.subject_type, c.in_reply_to_id, c.commit_id])
    ).toEqual([
      [1, "LEFT", 4, null, "line", null, "sha1"],
      [2, "RIGHT", 12, 9, "line", null, "sha1"],
      [3, "RIGHT", null, null, "file", null, "sha1"],
      [4, "RIGHT", 2, null, "line", null, "sha1"],
      [6, "RIGHT", 2, null, "line", 4, "sha1"],
    ]);
    // The timeline call after reads the same discussions without asking again.
    const timeline = await client().paginate(client().rest.issues.listEventsForTimeline, { issue_number: 6 });
    expect(timeline).toEqual([]);
    expect(requests.filter((url) => url.pathname.endsWith("/discussions"))).toHaveLength(2);
  });

  test("the same client reads a merge request's discussions once for both calls", async () => {
    const requests = fakeGitLab({ [`${API}/merge_requests/8/discussions`]: [] });
    const shared = client();
    await shared.paginate(shared.rest.issues.listEventsForTimeline, { issue_number: 8 });
    await shared.paginate(shared.rest.pulls.listReviewComments, { pull_number: 8 });
    expect(requests).toHaveLength(1);
  });

  test("an issue's comments leave out system and internal notes", async () => {
    fakeGitLab({
      [`${API}/issues/3/notes`]: [
        { id: 2, body: "second", author: user("bob"), created_at: "2026-11-03T12:00:00Z", system: false },
        { id: 1, body: "first", author: user("dave"), created_at: "2026-11-03T11:00:00Z", system: false },
        { id: 3, body: "added ~bug label", author: user("bob"), created_at: "2026-11-03T13:00:00Z", system: true },
        { id: 4, body: "members only", author: user("bob"), created_at: "2026-11-03T14:00:00Z", system: false, internal: true },
        { id: 5, body: "old style", author: user("bob"), created_at: "2026-11-03T15:00:00Z", system: false, confidential: true },
      ],
    });
    const comments = await client().paginate(client().rest.issues.listComments, { issue_number: 3 });
    expect(comments.map((comment: any) => [comment.id, comment.body, comment.html_url])).toEqual([
      [1, "first", `${PROJECT_URL}/-/issues/3#note_1`],
      [2, "second", `${PROJECT_URL}/-/issues/3#note_2`],
    ]);
  });

  test("labels come with group labels and milestones with group milestones, in the state asked", async () => {
    const requests = fakeGitLab({
      [`${API}/labels`]: [{ name: "group-wide", color: "#123456", description: null }],
      [`${API}/milestones`]: [{ id: 1, title: "v2", state: "closed", due_date: null }],
    });
    expect(await client().paginate(client().rest.issues.listLabelsForRepo, {})).toEqual([
      { name: "group-wide", color: "123456", description: null },
    ]);
    for (const [state, expected] of [["all", null], ["open", "active"], ["closed", "closed"]] as const) {
      await client().paginate(client().rest.issues.listMilestones, { state });
      const url = requests.at(-1)!;
      expect(url.searchParams.get("state")).toBe(expected);
      expect(url.searchParams.get("include_parent_milestones")).toBe("true");
    }
  });

  test("issues or merge requests turned off on GitLab are nothing to copy", async () => {
    fakeGitLab({
      [`${API}/issues`]: { status: 403, body: { message: "403 Forbidden" } },
      [`${API}/merge_requests`]: { status: 403, body: { message: "403 Forbidden" } },
      [API]: { issues_access_level: "disabled", merge_requests_access_level: "enabled" },
    });
    expect(await client().paginate(client().rest.issues.listForRepo, { state: "all" })).toEqual([]);
    await expect(client().paginate(client().rest.pulls.list, { state: "all" })).rejects.toMatchObject({ status: 403 });
  });

  test("a token without read_api fails with a message saying so", async () => {
    fakeGitLab({
      [`${API}/issues`]: {
        status: 403,
        body: { error: "insufficient_scope", error_description: "The request requires higher privileges than provided by the access token.", scope: "api read_api" },
      },
      [API]: { issues_access_level: "enabled" },
    });
    await expect(client().paginate(client().rest.issues.listForRepo, { state: "all" })).rejects.toThrow(
      "The token saved for gitlab.example.com does not have the read_api scope, which gitlab.example.com requires to read issues, merge requests, labels and milestones. Create a token with read_api on gitlab.example.com and save it on the source."
    );
  });

  test("without a token, what GitLab shows only to a token comes back empty, with one warning", async () => {
    const refused = { status: 401, body: { message: "401 Unauthorized" } };
    const routes = {
      [`${API}/issues`]: [issue(1, { user_notes_count: 2 })],
      [`${API}/issues/1/notes`]: refused,
      [`${API}/merge_requests/2/discussions`]: refused,
      [`${API}/labels`]: refused,
      [`${API}/milestones`]: refused,
    };
    const requests = fakeGitLab(routes, "");
    const warnings: string[] = [];
    const realWarn = console.warn;
    console.warn = (...args: unknown[]) => void warnings.push(args.join(" "));
    try {
      const gitlab = client("");
      expect(await gitlab.paginate(gitlab.rest.issues.listForRepo, { state: "all" })).toHaveLength(1);
      expect(await gitlab.paginate(gitlab.rest.issues.listComments, { issue_number: 1 })).toEqual([]);
      expect(await gitlab.paginate(gitlab.rest.issues.listEventsForTimeline, { issue_number: 2 })).toEqual([]);
      expect(await gitlab.paginate(gitlab.rest.pulls.listReviewComments, { pull_number: 2 })).toEqual([]);
      expect(await gitlab.paginate(gitlab.rest.issues.listLabelsForRepo, {})).toEqual([]);
      expect(await gitlab.paginate(gitlab.rest.issues.listMilestones, { state: "all" })).toEqual([]);
    } finally {
      console.warn = realWarn;
    }
    // Asked once: each refusal counts against gitlab.com's limit for requests
    // without a token, which the rest of the sync needs (#735).
    expect(requests.map((url) => url.pathname.replace(/^.*\/projects\/[^/]+/, ""))).toEqual(["/issues", "/issues/1/notes"]);
    expect(warnings).toEqual([
      "[Metadata] gitlab.example.com shows comments, labels and milestones only to a token, even on public projects, so issues and merge requests are copied without them. Save a token with read_api on the source to copy them too.",
    ]);

    // A token GitLab refuses is a problem to report, not a gap to step over.
    fakeGitLab(routes, "gl-token");
    await expect(client().paginate(client().rest.issues.listLabelsForRepo, {})).rejects.toMatchObject({ status: 401 });
  });
});

describe.skipIf(!isChild)("GitLab texts", () => {
  test("upload links become full links to the project, and other links stay", () => {
    expect(
      gitLabSourceText(
        "![a](/uploads/0123456789abcdef0123456789abcdef/a.png) and [b](/uploads/fedcba9876543210fedcba9876543210/b%20c.zip), " +
          "not /group/demo/uploads or https://elsewhere.example/uploads/0123456789abcdef0123456789abcdef/x.png",
        PROJECT_URL
      )
    ).toBe(
      `![a](${PROJECT_URL}/uploads/0123456789abcdef0123456789abcdef/a.png) and [b](${PROJECT_URL}/uploads/fedcba9876543210fedcba9876543210/b%20c.zip), ` +
        "not /group/demo/uploads or https://elsewhere.example/uploads/0123456789abcdef0123456789abcdef/x.png"
    );
    expect(gitLabSourceText(null, PROJECT_URL)).toBeNull();
  });

  test("diff lines are counted from GitLab's hunks", () => {
    expect(countDiffLines("@@ -1,3 +1,3 @@\n-a\n+b\n+c\n context\n\\ No newline at end of file\n")).toEqual({ additions: 2, deletions: 1 });
    expect(countDiffLines(null)).toEqual({ additions: 0, deletions: 0 });
  });
});

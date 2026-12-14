import { describe, expect, it } from "bun:test";
import type { Config } from "@/types/config";
import { markDiscussionSynced, renderDiscussionIssue, type SourceDiscussion } from "./discussions";
import { parseRepositoryMetadataState, serializeRepositoryMetadataState } from "./metadata-state";
import {
  pointLinksAtMirror,
  relinkDiscussionAnswer,
  relinkMirror,
  relinkReviewComment,
  type RelinkResult,
} from "./mirror-links";
import { buildPullRequestCommentEntries, type ReviewComment } from "./pull-request-comments";

const lineComment = (extra: Partial<ReviewComment> = {}): ReviewComment => ({
  id: 300,
  pull_request_review_id: 200,
  in_reply_to_id: null,
  user: { login: "carol" },
  body: "Why this?",
  created_at: "2026-03-01T12:00:00Z",
  path: "src/a b.ts",
  diff_hunk: "@@ -1,2 +1,2 @@\n-a\n+b",
  line: 2,
  start_line: null,
  original_line: 2,
  original_start_line: null,
  side: "RIGHT",
  commit_id: "abc1234",
  original_commit_id: "abc0000",
  subject_type: "line",
  ...extra,
});

const bodyFor = (giteaUrl: string, owner: string, repo: string, comment = lineComment()) =>
  buildPullRequestCommentEntries({ timeline: [], reviewComments: [comment], mirror: { giteaUrl, owner, repo } })[0]
    .body;

const discussion = (extra: Partial<SourceDiscussion> = {}): SourceDiscussion => ({
  id: "D_1",
  number: 7,
  title: "How?",
  body: "Question",
  url: "https://github.com/acme/demo/discussions/7",
  createdAt: "2026-03-01T12:00:00Z",
  updatedAt: "2026-03-03T12:00:00Z",
  author: { login: "alice" },
  answer: { databaseId: 3, author: { login: "bob" }, createdAt: "2026-03-02T12:00:00Z" },
  ...extra,
} as SourceDiscussion);

const answeredBody = (url: string, extra: Partial<SourceDiscussion> = {}) =>
  markDiscussionSynced(renderDiscussionIssue(discussion(extra), url).body, "2026-03-03T12:00:00Z");

describe("relinkReviewComment (#700)", () => {
  it("gives a line comment written for the old place the link one written here gets", () => {
    const old = bodyFor("https://git.example.com", "old-org", "fork");
    expect(old).toContain("https://git.example.com/old-org/fork/src/commit/abc1234/src/a%20b.ts#L2");
    expect(relinkReviewComment(old, { owner: "acme", repo: "demo" })).toBe(
      bodyFor("https://git.example.com", "acme", "demo")
    );
  });

  it("keeps the address Gitea is under, also on a sub-path", () => {
    const old = bodyFor("https://example.com/gitea/", "old-org", "fork");
    expect(relinkReviewComment(old, { owner: "acme", repo: "demo" })).toBe(
      bodyFor("https://example.com/gitea", "acme", "demo")
    );
  });

  it("leaves a comment alone when its link already names the mirror, case aside", () => {
    expect(relinkReviewComment(bodyFor("https://git.example.com", "acme", "demo"), { owner: "acme", repo: "demo" })).toBeNull();
    expect(relinkReviewComment(bodyFor("https://git.example.com", "Acme", "Demo"), { owner: "acme", repo: "demo" })).toBeNull();
  });

  it("changes only the line naming where, not links in the comment's own text", () => {
    const text = "See https://git.example.com/other/thing/src/commit/abcdef12/x.ts and [here](https://git.example.com/other/thing/src/commit/abcdef12/y.ts)";
    const old = bodyFor("https://git.example.com", "old-org", "fork", lineComment({ body: text }));
    const fixed = relinkReviewComment(old, { owner: "acme", repo: "demo" })!;
    expect(fixed.endsWith(text)).toBe(true);
    expect(fixed.split("\n")[1]).toContain("https://git.example.com/acme/demo/src/commit/abc1234/");
  });

  it("finds the owner and name before the commit, even when the file path looks like one", () => {
    const old = bodyFor("https://git.example.com", "old-org", "fork", lineComment({ path: "a/b/src/commit/abcdef12/c.ts" }));
    expect(relinkReviewComment(old, { owner: "acme", repo: "demo" })).toBe(
      bodyFor("https://git.example.com", "acme", "demo", lineComment({ path: "a/b/src/commit/abcdef12/c.ts" }))
    );
  });

  it("leaves comments without a file link and other comments alone", () => {
    const left = bodyFor("https://git.example.com", "old-org", "fork", lineComment({ side: "LEFT" }));
    expect(left).not.toContain("](");
    expect(relinkReviewComment(left, { owner: "acme", repo: "demo" })).toBeNull();
    expect(
      relinkReviewComment("<!-- gh-comment-id:1 -->\n[x](https://git.example.com/old/fork/src/commit/abc1234/a.ts)", {
        owner: "acme",
        repo: "demo",
      })
    ).toBeNull();
    expect(relinkReviewComment(null, { owner: "acme", repo: "demo" })).toBeNull();
  });
});

describe("relinkDiscussionAnswer (#700)", () => {
  it("points the answer link here, keeping the rest of the issue", () => {
    const old = answeredBody("https://gitea.example.com/old-org/fork/issues/12#issuecomment-99");
    expect(relinkDiscussionAnswer(old, { owner: "acme", repo: "demo" })).toBe(
      answeredBody("https://gitea.example.com/acme/demo/issues/12#issuecomment-99")
    );
  });

  it("leaves an issue alone when its answer link names the mirror, or it has none", () => {
    expect(
      relinkDiscussionAnswer(answeredBody("https://gitea.example.com/acme/demo/issues/12#issuecomment-99"), {
        owner: "acme",
        repo: "demo",
      })
    ).toBeNull();
    const unanswered = markDiscussionSynced(renderDiscussionIssue(discussion({ answer: null })).body, "x");
    expect(relinkDiscussionAnswer(unanswered, { owner: "acme", repo: "demo" })).toBeNull();
  });

  it("does not touch a line in the discussion's own text that looks like an answer", () => {
    const quoted =
      "Answer: [the comment](https://gitea.example.com/old-org/fork/issues/1#issuecomment-2) by @x <!-- gh-discussion-answer:2 -->";
    const body = answeredBody("https://gitea.example.com/acme/demo/issues/12#issuecomment-99", { body: quoted });
    expect(relinkDiscussionAnswer(body, { owner: "acme", repo: "demo" })).toBeNull();
  });
});

const config = {
  userId: "user-1",
  giteaConfig: { url: "https://git.example.com/", token: "gitea-token" },
} as unknown as Partial<Config>;

function fakeGitea({
  comments = [],
  issues = [],
  pageFails,
  patchFails = [],
  withTotal = true,
}: {
  comments?: Array<{ id: number; body: string }>;
  issues?: Array<{ number: number; body: string }>;
  pageFails?: string;
  patchFails?: string[];
  withTotal?: boolean;
}) {
  const gets: string[] = [];
  const patches: Array<{ url: string; body: string }> = [];
  const page = <T>(all: T[], url: string) => {
    const params = new URL(url).searchParams;
    const limit = Number(params.get("limit"));
    const n = Number(params.get("page"));
    return {
      data: all.slice((n - 1) * limit, n * limit),
      headers: new Headers(withTotal ? { "x-total-count": String(all.length) } : {}),
      status: 200,
      statusText: "OK",
    };
  };
  const requests = {
    get: (async (url: string) => {
      // The page size the server allows (#784); unknown here, so 50.
      if (url.endsWith("/settings/api")) throw new Error("404");
      gets.push(url);
      if (pageFails && url.includes(pageFails)) throw new Error("502");
      if (url.includes("/issues/comments?")) return page(comments, url);
      if (url.includes("/issues?")) return page(issues, url);
      throw new Error(`unexpected GET ${url}`);
    }) as any,
    patch: (async (url: string, body: { body: string }) => {
      if (patchFails.some((part) => url.endsWith(part))) throw new Error("403");
      patches.push({ url, body: body.body });
      return { data: {}, headers: new Headers(), status: 200, statusText: "OK" };
    }) as any,
  };
  return { requests, gets, patches };
}

const stale = (id: number) => ({ id, body: bodyFor("https://git.example.com", "old-org", "fork", lineComment({ id })) });
const current = (id: number) => ({ id, body: bodyFor("https://git.example.com", "acme", "demo", lineComment({ id })) });
const mirror = { owner: "acme", repo: "demo" };

describe("relinkMirror (#700)", () => {
  it("lists every comment and discussion issue, and edits only the stale ones", async () => {
    const comments = [
      ...Array.from({ length: 60 }, (_, i) => current(i + 1)),
      stale(101),
      { id: 102, body: "<!-- gh-comment-id:5 -->\nplain" },
      stale(103),
    ];
    const issues = [
      { number: 4, body: answeredBody("https://git.example.com/old-org/fork/issues/4#issuecomment-7") },
      { number: 5, body: answeredBody("https://git.example.com/acme/demo/issues/5#issuecomment-8") },
    ];
    const gitea = fakeGitea({ comments, issues });

    const result = await relinkMirror({ config, mirror, requests: gitea.requests });

    expect(result).toEqual({ edited: 3, complete: true });
    expect(gitea.gets.filter((url) => url.includes("/issues/comments?"))).toHaveLength(2);
    expect(gitea.gets[0]).toStartWith("https://git.example.com/api/v1/repos/acme/demo/issues/comments?limit=50&page=1");
    expect(gitea.gets.find((url) => url.includes("/issues?"))).toContain("&state=all&type=issues&labels=discussion");
    expect(gitea.patches.map((p) => p.url.replace("https://git.example.com/api/v1/repos/acme/demo", ""))).toEqual([
      "/issues/comments/101",
      "/issues/comments/103",
      "/issues/4",
    ]);
    expect(gitea.patches[0].body).toBe(current(101).body);
    expect(gitea.patches[2].body).toBe(answeredBody("https://git.example.com/acme/demo/issues/4#issuecomment-7"));
  });

  it("ends on a short page when the server sends no total", async () => {
    const gitea = fakeGitea({ comments: [stale(1)], withTotal: false });
    expect(await relinkMirror({ config, mirror, requests: gitea.requests })).toEqual({ edited: 1, complete: true });
    expect(gitea.gets.filter((url) => url.includes("/issues/comments?"))).toHaveLength(1);
  });

  it("is incomplete when a page cannot be read, and still edits what it found", async () => {
    const comments = [...Array.from({ length: 50 }, (_, i) => stale(i + 1)), stale(51)];
    const gitea = fakeGitea({ comments, pageFails: "comments?limit=50&page=2" });
    expect(await relinkMirror({ config, mirror, requests: gitea.requests })).toEqual({ edited: 50, complete: false });
  });

  it("is incomplete when an edit fails", async () => {
    const gitea = fakeGitea({ comments: [stale(1), stale(2)], patchFails: ["/issues/comments/1"] });
    expect(await relinkMirror({ config, mirror, requests: gitea.requests })).toEqual({ edited: 1, complete: false });
  });
});

describe("pointLinksAtMirror (#700)", () => {
  const stateWith = (metadata: Record<string, unknown> = {}) =>
    parseRepositoryMetadataState(JSON.stringify(metadata));
  const recorder = (result: RelinkResult | Error = { edited: 0, complete: true }) => {
    const calls: Array<{ owner: string; repo: string }> = [];
    const relink = (async ({ mirror }: { mirror: { owner: string; repo: string } }) => {
      calls.push(mirror);
      if (result instanceof Error) throw result;
      return result;
    }) as typeof relinkMirror;
    return { calls, relink };
  };

  it("does nothing while the links were written for where the mirror is", async () => {
    const state = stateWith({ linksLocation: "Acme/Demo", syncCursors: { pullRequests: { lastPassStartedAt: "2026-12-01T00:00:00.000Z", lastFullPassStartedAt: "2026-12-01T00:00:00.000Z", comments: true } } });
    const { calls, relink } = recorder();
    expect(await pointLinksAtMirror({ config, mirror, state, copiesLinks: true, relink })).toBe(false);
    expect(calls).toHaveLength(0);
  });

  it("only records the place while no links can exist yet", async () => {
    const state = stateWith();
    const { calls, relink } = recorder();
    expect(await pointLinksAtMirror({ config, mirror, state, copiesLinks: false, relink })).toBe(true);
    expect(calls).toHaveLength(0);
    expect(state.linksLocation).toBe("acme/demo");
  });

  it("checks the links of a mirror that moved, then records the new place", async () => {
    const state = stateWith({ linksLocation: "old-org/fork" });
    const { calls, relink } = recorder({ edited: 4, complete: true });
    expect(await pointLinksAtMirror({ config, mirror, state, copiesLinks: true, relink })).toBe(true);
    expect(calls).toEqual([mirror]);
    expect(state.linksLocation).toBe("acme/demo");
    // The new place survives a save and a load.
    expect(parseRepositoryMetadataState(serializeRepositoryMetadataState(state)).linksLocation).toBe("acme/demo");
  });

  it("checks once a mirror whose comments or discussions were copied before the place was recorded", async () => {
    for (const metadata of [
      { syncCursors: { pullRequests: { lastPassStartedAt: "2026-12-01T00:00:00.000Z", lastFullPassStartedAt: "2026-12-01T00:00:00.000Z", comments: true } } },
      { passProgress: { pullRequests: { mode: "full", startedAt: "2026-12-01T00:00:00.000Z", done: [], comments: true } } },
      { components: { discussions: true } },
    ]) {
      const state = stateWith(metadata);
      const { calls, relink } = recorder();
      expect(await pointLinksAtMirror({ config, mirror, state, copiesLinks: false, relink })).toBe(true);
      expect(calls).toHaveLength(1);
      expect(state.linksLocation).toBe("acme/demo");
    }
  });

  it("keeps the old place when the check is incomplete or fails, so the next sync tries again", async () => {
    for (const result of [{ edited: 2, complete: false }, new Error("Gitea is down")]) {
      const state = stateWith({ linksLocation: "old-org/fork" });
      const { relink } = recorder(result);
      expect(await pointLinksAtMirror({ config, mirror, state, copiesLinks: true, relink })).toBe(false);
      expect(state.linksLocation).toBe("old-org/fork");
    }
  });
});

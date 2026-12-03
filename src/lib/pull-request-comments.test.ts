import { describe, expect, it } from "bun:test";
import {
  buildPullRequestCommentEntries,
  mirroredCommentKeys,
  reviewCommentPullNumber,
  type ReviewComment,
  type TimelineEvent,
} from "./pull-request-comments";

const mirror = { giteaUrl: "https://git.example.com/", owner: "Baz", repo: "foo" };

const HUNK = [
  "@@ -1,8 +1,9 @@",
  " line 1",
  " line 2",
  " line 3",
  " line 4",
  "-line 5",
  "+line five",
  " line 6",
  "+line 7",
].join("\n");

function lineComment(extra: Partial<ReviewComment> = {}): ReviewComment {
  return {
    id: 300,
    pull_request_review_id: 200,
    in_reply_to_id: null,
    user: { login: "carol" },
    body: "Why this?",
    created_at: "2026-03-01T12:00:00Z",
    path: "src/a b.ts",
    diff_hunk: HUNK,
    line: 7,
    start_line: null,
    original_line: 7,
    original_start_line: null,
    side: "RIGHT",
    commit_id: "abc123",
    original_commit_id: "abc000",
    subject_type: "line",
    ...extra,
  };
}

const build = (timeline: TimelineEvent[], reviewComments: ReviewComment[] = []) =>
  buildPullRequestCommentEntries({ timeline, reviewComments, mirror });

describe("buildPullRequestCommentEntries (#630)", () => {
  it("writes a conversation comment like a mirrored issue comment", () => {
    const [entry] = build([
      { event: "commented", id: 11, user: { login: "alice" }, body: "Looks good", created_at: "2026-03-01T12:00:00Z" },
    ]);
    expect(entry).toEqual({
      key: "comment:11",
      body: "<!-- gh-comment-id:11 -->\n@alice commented on GitHub (Mar 1, 2026):\n\nLooks good",
    });
  });

  it("shows verdicts and reviews with text, and leaves out empty and pending ones", () => {
    const entries = build([
      { event: "reviewed", id: 1, user: { login: "a" }, state: "approved", body: "", submitted_at: "2026-03-01T12:00:00Z" },
      { event: "reviewed", id: 2, user: { login: "b" }, state: "changes_requested", body: "Fix the test", submitted_at: "2026-03-01T12:01:00Z" },
      { event: "reviewed", id: 3, user: { login: "c" }, state: "commented", body: "", submitted_at: "2026-03-01T12:02:00Z" },
      { event: "reviewed", id: 4, user: { login: "d" }, state: "pending", body: "draft", submitted_at: null },
      { event: "reviewed", id: 5, user: { login: "e" }, state: "dismissed", body: "", submitted_at: "2026-03-01T12:03:00Z" },
      { event: "labeled", id: 6 },
    ]);
    expect(entries.map((e) => e.key)).toEqual(["review:1", "review:2", "review:5"]);
    expect(entries[0].body).toBe("<!-- gh-review-id:1 -->\n@a approved these changes on GitHub (Mar 1, 2026).");
    expect(entries[1].body).toBe(
      "<!-- gh-review-id:2 -->\n@b requested changes on GitHub (Mar 1, 2026):\n\nFix the test"
    );
    expect(entries[2].body).toContain("@e reviewed (review dismissed) on GitHub");
  });

  it("links a line comment to the line in the mirror and keeps the last lines of the diff", () => {
    const [entry] = build([], [lineComment()]);
    expect(entry.key).toBe("review-comment:300");
    expect(entry.body).toBe(
      [
        "<!-- gh-review-comment-id:300 -->",
        "@carol commented on [`src/a b.ts` line 7](https://git.example.com/Baz/foo/src/commit/abc123/src/a%20b.ts#L7) on GitHub (Mar 1, 2026):",
        "",
        "```diff",
        " line 3",
        " line 4",
        "-line 5",
        "+line five",
        " line 6",
        "+line 7",
        "```",
        "",
        "Why this?",
      ].join("\n")
    );
  });

  it("links a range, and keeps enough diff to show it", () => {
    const [entry] = build([], [lineComment({ start_line: 1, line: 8 })]);
    expect(entry.body).toContain("[`src/a b.ts` lines 1 to 8](https://git.example.com/Baz/foo/src/commit/abc123/src/a%20b.ts#L1-L8)");
    // Eight lines of range keep eight lines of diff, more than the usual six.
    expect(entry.body).toContain("```diff\n line 1\n line 2\n line 3");
  });

  it("does not link a removed line, which is not in the commit", () => {
    const [entry] = build([], [lineComment({ side: "LEFT", line: 5 })]);
    expect(entry.body).toContain("commented on `src/a b.ts` removed line 5 on GitHub");
    expect(entry.body).not.toContain("](");
  });

  it("points an outdated comment at the commit it was made on", () => {
    const [entry] = build([], [lineComment({ line: null, original_line: 4 })]);
    expect(entry.body).toContain(
      "[`src/a b.ts` line 4](https://git.example.com/Baz/foo/src/commit/abc000/src/a%20b.ts#L4) in an earlier version"
    );
  });

  it("links the file for a comment on the whole file, without a diff", () => {
    const [entry] = build([], [lineComment({ subject_type: "file", line: null, original_line: null })]);
    expect(entry.body).toContain("[`src/a b.ts`](https://git.example.com/Baz/foo/src/commit/abc123/src/a%20b.ts)");
    expect(entry.body).not.toContain("```");
  });

  it("uses a longer fence when the diff holds backticks", () => {
    const [entry] = build([], [lineComment({ diff_hunk: "@@ -1 +1 @@\n+```js" })]);
    expect(entry.body).toContain("````diff\n@@ -1 +1 @@\n+```js\n````");
  });

  it("puts a review's line comments after it, and a reply where it was sent", () => {
    const entries = build(
      [
        { event: "commented", id: 10, user: { login: "x" }, body: "first", created_at: "2026-03-01T10:00:00Z" },
        { event: "reviewed", id: 200, user: { login: "carol" }, state: "changes_requested", body: "See notes", submitted_at: "2026-03-01T12:00:00Z" },
        { event: "commented", id: 12, user: { login: "x" }, body: "between", created_at: "2026-03-01T13:00:00Z" },
        // The reply's own review: empty, so not shown, but it places the reply.
        { event: "reviewed", id: 201, user: { login: "dave" }, state: "commented", body: "", submitted_at: "2026-03-01T14:00:00Z" },
      ],
      [
        lineComment({ id: 301, created_at: "2026-03-01T11:50:00Z" }),
        lineComment({ id: 300, created_at: "2026-03-01T11:40:00Z" }),
        lineComment({ id: 302, pull_request_review_id: 201, in_reply_to_id: 300, user: { login: "dave" }, body: "Because", created_at: "2026-03-01T14:00:00Z" }),
      ]
    );
    expect(entries.map((e) => e.key)).toEqual([
      "comment:10",
      "review:200",
      "review-comment:300",
      "review-comment:301",
      "comment:12",
      "review-comment:302",
    ]);
    const reply = entries[5].body;
    expect(reply).toContain("@dave replied on [`src/a b.ts` line 7]");
    expect(reply).not.toContain("```");
  });

  it("says so when GitHub has no text", () => {
    const [entry] = build([{ event: "commented", id: 1, body: "", created_at: "2026-03-01T12:00:00Z" }]);
    expect(entry.body).toBe("<!-- gh-comment-id:1 -->\n@unknown commented on GitHub (Mar 1, 2026):\n\nNo text");
  });
});

describe("mirroredCommentKeys", () => {
  it("reads the three markers", () => {
    const keys = mirroredCommentKeys([
      { body: "<!-- gh-comment-id:1 -->\n@a commented" },
      { body: "<!-- gh-review-id:2 -->\n@b approved" },
      { body: "<!-- gh-review-comment-id:3 -->\n@c commented" },
      { body: "written in Gitea" },
      { body: null },
    ]);
    expect([...keys].sort()).toEqual(["comment:1", "review-comment:3", "review:2"]);
  });

  it("only reads the marker that opens a comment, not one quoted in its text", () => {
    const keys = mirroredCommentKeys([
      { body: "<!-- gh-comment-id:1 -->\n@a commented on GitHub:\n\nsee <!-- gh-review-id:99 --> and <!-- gh-comment-id:98 -->" },
      { body: "Written in Gitea: <!-- gh-review-comment-id:97 -->" },
    ]);
    expect([...keys]).toEqual(["comment:1"]);
  });
});

describe("reviewCommentPullNumber", () => {
  it("takes the number from the pull request link", () => {
    expect(reviewCommentPullNumber({ id: 1, pull_request_url: "https://api.github.com/repos/a/b/pulls/42" })).toBe(42);
    expect(reviewCommentPullNumber({ id: 1 })).toBeNull();
  });
});

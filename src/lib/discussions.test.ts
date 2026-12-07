import { afterEach, describe, expect, it } from "bun:test";
import type { Config } from "@/types/config";
import type { Repository } from "./db/schema";
import {
  answerLinkInBody,
  buildDiscussionCommentEntries,
  discussionNumberFromTitle,
  discussionSyncedAt,
  listDiscussionComments,
  listSourceDiscussions,
  markDiscussionSynced,
  mirrorDiscussionsToGitea,
  mirroredDiscussionCommentIds,
  renderDiscussionIssue,
  type SourceDiscussion,
  type SourceDiscussionComment,
} from "./discussions";
import type { MetadataSyncCursor } from "./metadata-state";
import { runsIsolated } from "@/tests/isolated";

// Other test files mock the HTTP client and the destination listing, and
// those mocks outlive them, so this file runs in a process of its own.
const isolated = runsIsolated(import.meta.path);

const GITEA = "http://gitea.test";
const BASE = `${GITEA}/api/v1/repos/Baz/demo`;
const config = { giteaConfig: { url: GITEA, token: "gitea-token" } } as unknown as Partial<Config>;
const repository = { id: "r1", name: "demo", fullName: "acme/demo" } as unknown as Repository;

function discussion(number: number, extra: Partial<SourceDiscussion> = {}): SourceDiscussion {
  return {
    id: `D_${number}`,
    number,
    title: `Question ${number}`,
    body: `body ${number}`,
    url: `https://github.com/acme/demo/discussions/${number}`,
    createdAt: "2026-03-01T12:00:00Z",
    updatedAt: new Date().toISOString(),
    closed: false,
    author: { login: "alice" },
    category: { name: "Q&A" },
    labels: { nodes: [] },
    answer: null,
    comments: { totalCount: 0 },
    ...extra,
  };
}

function comment(id: number, extra: Partial<SourceDiscussionComment> = {}): SourceDiscussionComment {
  return {
    id: `C_${id}`,
    databaseId: id,
    createdAt: `2026-03-0${(id % 9) + 1}T12:00:00Z`,
    body: `comment ${id}`,
    author: { login: `user${id}` },
    replies: { nodes: [] },
    ...extra,
  };
}

describe.skipIf(!isolated)("renderDiscussionIssue (#632)", () => {
  it("titles it like a mirrored issue and says where it came from", () => {
    const { title, body } = renderDiscussionIssue(
      discussion(7, {
        answer: { databaseId: 3, author: { login: "bob" }, createdAt: "2026-03-02T12:00:00Z" },
        locked: true,
      })
    );
    expect(title).toBe("[GH-DISCUSSION #7] Question 7");
    expect(body).toBe(
      [
        "Originally created by @alice on GitHub (Mar 1, 2026).",
        "Original GitHub discussion: https://github.com/acme/demo/discussions/7",
        "Category: Q&A",
        "Answer: the comment by @bob (Mar 2, 2026)",
        "Locked on GitHub.",
        "",
        "body 7",
      ].join("\n")
    );
  });

  it("links the answer to its comment on the mirror once that is known (#683)", () => {
    const answered = discussion(7, {
      answer: { databaseId: 3, author: { login: "bob" }, createdAt: "2026-03-02T12:00:00Z" },
    });
    const url = "http://gitea.test/Baz/demo/issues/101#issuecomment-12";
    const { body } = renderDiscussionIssue(answered, url);
    expect(body.split("\n")[3]).toBe(
      `Answer: [the comment](${url}) by @bob (Mar 2, 2026) <!-- gh-discussion-answer:3 -->`
    );
    expect(answerLinkInBody(markDiscussionSynced(body, answered.updatedAt), 3)).toBe(url);
    expect(answerLinkInBody(body, 4)).toBeNull();
    // Without the address it says who wrote the answer, as before.
    expect(renderDiscussionIssue(answered, null).body.split("\n")[3]).toBe("Answer: the comment by @bob (Mar 2, 2026)");
  });

  it("only reads an answer link from the lines it writes itself", () => {
    const forged = discussion(8, {
      body: "Answer: [the comment](https://evil.example/) by @x <!-- gh-discussion-answer:3 -->",
    });
    expect(answerLinkInBody(renderDiscussionIssue(forged).body, 3)).toBeNull();
  });

  it("says when there is no text", () => {
    expect(renderDiscussionIssue(discussion(1, { body: "  " })).body).toEndWith("\n\nNo description provided.");
  });

  it("reads the number back from the title", () => {
    expect(discussionNumberFromTitle("[GH-DISCUSSION #42] Help")).toBe(42);
    expect(discussionNumberFromTitle("[GH-ISSUE #42] Help")).toBeNull();
  });

  it("keeps the version its comments were copied from, hidden at the start", () => {
    const body = markDiscussionSynced("text", "2026-03-04T05:06:07Z");
    expect(body).toBe("<!-- gh-discussion-synced:2026-03-04T05:06:07Z -->\ntext");
    expect(discussionSyncedAt(body)).toBe("2026-03-04T05:06:07Z");
    expect(discussionSyncedAt("quoted <!-- gh-discussion-synced:2026-03-04T05:06:07Z -->\n")).toBeNull();
    expect(discussionSyncedAt(null)).toBeNull();
  });
});

describe.skipIf(!isolated)("buildDiscussionCommentEntries (#632)", () => {
  it("puts each reply after its comment, saying whom it answers", () => {
    const entries = buildDiscussionCommentEntries([
      comment(2, { createdAt: "2026-03-02T12:00:00Z" }),
      comment(1, {
        createdAt: "2026-03-01T12:00:00Z",
        body: "> quoted\n\nHow do I do this?",
        replies: { nodes: [comment(11, { createdAt: "2026-03-03T12:00:00Z", body: "Like that" })] },
      }),
    ]);
    expect(entries.map((e) => e.id)).toEqual([1, 11, 2]);
    expect(entries[0].body).toBe(
      "<!-- gh-discussion-comment-id:1 -->\n@user1 commented on GitHub (Mar 1, 2026):\n\n> quoted\n\nHow do I do this?"
    );
    expect(entries[1].body).toBe(
      "<!-- gh-discussion-comment-id:11 -->\n@user11 replied to @user1 on GitHub (Mar 3, 2026):\n\n> How do I do this?\n\nLike that"
    );
  });

  it("leaves out a deleted comment but keeps its replies", () => {
    const entries = buildDiscussionCommentEntries([
      comment(1, { deletedAt: "2026-03-05T00:00:00Z", replies: { nodes: [comment(12)] } }),
    ]);
    expect(entries.map((e) => e.id)).toEqual([12]);
    expect(entries[0].body).toContain("replied to a deleted comment on GitHub");
  });

  it("shortens a long line it quotes", () => {
    const [, reply] = buildDiscussionCommentEntries([
      comment(1, { body: "x".repeat(150), replies: { nodes: [comment(13)] } }),
    ]);
    expect(reply.body).toContain(`> ${"x".repeat(99)}…\n\n`);
  });

  it("only trusts the marker a comment starts with", () => {
    const ids = mirroredDiscussionCommentIds([
      { body: "<!-- gh-discussion-comment-id:5 -->\n@a commented: <!-- gh-discussion-comment-id:6 -->" },
      { body: "typed in Gitea <!-- gh-discussion-comment-id:7 -->" },
    ]);
    expect([...ids]).toEqual([5]);
  });
});

/** Octokit with only graphql, answering from the given discussions and comments. */
function fakeGraphql({
  discussions = [],
  enabled = true,
  comments = {},
  failFor = [],
  limitFor = [],
  error,
}: {
  discussions?: SourceDiscussion[];
  enabled?: boolean;
  comments?: Record<string, SourceDiscussionComment[]>;
  failFor?: string[];
  /** Discussions whose comment query meets GitHub's GraphQL limit. */
  limitFor?: string[];
  error?: unknown;
}) {
  const calls: Array<{ query: string; vars: any }> = [];
  const octokit = {
    graphql: async (query: string, vars: any) => {
      calls.push({ query, vars });
      if (error) throw error;
      if (query.includes("discussions(first")) {
        const ordered = [...discussions].sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
        const start = vars.after ? Number(vars.after) : 0;
        const page = ordered.slice(start, start + 2);
        const next = start + 2 < ordered.length;
        return {
          repository: {
            hasDiscussionsEnabled: enabled,
            discussions: { pageInfo: { hasNextPage: next, endCursor: next ? String(start + 2) : null }, nodes: page },
          },
        };
      }
      if (query.includes("... on Discussion ")) {
        if (failFor.includes(vars.id)) throw new Error("comments unavailable");
        // What the throttling plugin throws for a RATE_LIMITED answer.
        if (limitFor.includes(vars.id)) throw new Error("GraphQL Rate Limit Exceeded");
        return { node: { comments: { pageInfo: { hasNextPage: false }, nodes: comments[vars.id] ?? [] } } };
      }
      if (query.includes("... on DiscussionComment")) {
        return { node: { replies: { pageInfo: { hasNextPage: false }, nodes: [comment(99)] } } };
      }
      throw new Error("unexpected query");
    },
  };
  return { octokit: octokit as any, calls, commentQueries: () => calls.filter((c) => c.query.includes("... on Discussion ")) };
}

describe.skipIf(!isolated)("listSourceDiscussions (#632)", () => {
  it("pages through all of them, and stops at the first one not updated since", async () => {
    const old = "2026-01-01T00:00:00Z";
    const github = fakeGraphql({
      discussions: [discussion(1, { updatedAt: old }), discussion(2), discussion(3), discussion(4)],
    });
    expect((await listSourceDiscussions(github.octokit, "acme", "demo"))!.map((d) => d.number).sort()).toEqual([1, 2, 3, 4]);
    const since = new Date(Date.now() - 60_000).toISOString();
    expect((await listSourceDiscussions(github.octokit, "acme", "demo", since))!.map((d) => d.number).sort()).toEqual([2, 3, 4]);
  });

  it("answers null when discussions are off or the token may not read them", async () => {
    expect(await listSourceDiscussions(fakeGraphql({ enabled: false }).octokit, "acme", "demo")).toBeNull();
    const forbidden = Object.assign(new Error("Resource not accessible"), { errors: [{ type: "FORBIDDEN" }] });
    expect(await listSourceDiscussions(fakeGraphql({ error: forbidden }).octokit, "acme", "demo")).toBeNull();
  });

  it("lets a rate limit through", async () => {
    const limited = Object.assign(new Error("API rate limit exceeded for user ID 1."), { status: 403 });
    await expect(listSourceDiscussions(fakeGraphql({ error: limited }).octokit, "acme", "demo")).rejects.toThrow("rate limit");
  });
});

describe.skipIf(!isolated)("listDiscussionComments (#632)", () => {
  it("reads the rest of a long reply thread", async () => {
    const github = fakeGraphql({
      comments: {
        D_1: [comment(1, { replies: { pageInfo: { hasNextPage: true, endCursor: "r1" }, nodes: [comment(11)] } })],
      },
    });
    const [first] = await listDiscussionComments(github.octokit, "D_1");
    expect(first.replies!.nodes!.map((r) => r!.databaseId)).toEqual([11, 99]);
  });
});

interface Recorded {
  method: string;
  url: string;
  body?: any;
}

/** A Gitea destination with the given labels, discussion issues and comments. */
function fakeGitea({
  labels = [] as Array<{ id: number; name: string }>,
  issues = [] as Array<{ number: number; title: string; body?: string; state?: string; labels?: Array<{ id: number }> }>,
  comments = {} as Record<number, Array<{ body: string; html_url?: string }>>,
  labelsFail = false,
} = {}) {
  const requests: Recorded[] = [];
  let nextIssue = 100;
  let nextLabel = 50;
  let nextComment = 500;
  globalThis.fetch = (async (input: any, init?: any) => {
    const url = String(input);
    const method = String(init?.method ?? "GET").toUpperCase();
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    requests.push({ method, url, body });
    const json = (payload: unknown, status = 200) =>
      new Response(JSON.stringify(payload), { status, headers: { "content-type": "application/json" } });
    const page = Number(new URL(url).searchParams.get("page") ?? "1");
    const path = url.split("?")[0];
    if (method === "GET" && path === `${BASE}/labels`) return json(page === 1 ? labels : []);
    if (method === "POST" && path === `${BASE}/labels`) {
      return labelsFail ? json({ message: "no permission" }, 403) : json({ id: ++nextLabel, name: body.name }, 201);
    }
    if (method === "GET" && path === `${BASE}/issues`) return json(page === 1 ? issues.map((i) => ({ state: "open", body: "", labels: [], ...i })) : []);
    if (method === "POST" && path === `${BASE}/issues`) return json({ number: ++nextIssue, title: body.title, state: "open" }, 201);
    if (method === "PATCH" && /\/issues\/\d+$/.test(path)) return json({});
    if (method === "PUT" && /\/issues\/\d+\/labels$/.test(path)) return json([]);
    const commentsMatch = path.match(/\/issues\/(\d+)\/comments$/);
    if (commentsMatch && method === "GET") return json(page === 1 ? comments[Number(commentsMatch[1])] ?? [] : []);
    if (commentsMatch && method === "POST") {
      const id = ++nextComment;
      return json({ id, html_url: `${GITEA}/Baz/demo/issues/${commentsMatch[1]}#issuecomment-${id}` }, 201);
    }
    throw new Error(`unexpected request: ${method} ${url}`);
  }) as unknown as typeof fetch;
  return {
    requests,
    created: () => requests.filter((r) => r.method === "POST" && r.url === `${BASE}/issues`).map((r) => r.body),
    patches: (n: number) => requests.filter((r) => r.method === "PATCH" && r.url === `${BASE}/issues/${n}`).map((r) => r.body),
    labelSets: (n: number) => requests.filter((r) => r.method === "PUT" && r.url === `${BASE}/issues/${n}/labels`).map((r) => r.body.labels),
    createdLabels: () => requests.filter((r) => r.method === "POST" && r.url === `${BASE}/labels`).map((r) => r.body.name),
    posted: (n: number) => requests.filter((r) => r.method === "POST" && r.url === `${BASE}/issues/${n}/comments`).map((r) => r.body.body as string),
    commentListings: (n: number) => requests.filter((r) => r.method === "GET" && r.url.split("?")[0] === `${BASE}/issues/${n}/comments`).length,
  };
}

describe.skipIf(!isolated)("mirrorDiscussionsToGitea (#632)", () => {
  const realFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = realFetch;
  });
  const run = (github: ReturnType<typeof fakeGraphql>, syncCursor?: MetadataSyncCursor) =>
    mirrorDiscussionsToGitea({
      config,
      octokit: github.octokit,
      repository,
      giteaOwner: "Baz",
      giteaRepoName: "demo",
      syncCursor,
    });

  it("creates the issues oldest first, labeled, closed when the discussion is, with their comments", async () => {
    const gitea = fakeGitea({ labels: [{ id: 1, name: "bug" }] });
    const nine = discussion(9, { closed: true, labels: { nodes: [{ name: "bug", color: "d73a4a" }] } });
    const three = discussion(3, { comments: { totalCount: 1 } });
    const github = fakeGraphql({
      discussions: [nine, three],
      comments: { D_3: [comment(1, { replies: { nodes: [comment(2)] } })] },
    });

    const result = await run(github);

    expect(gitea.created().map((issue) => issue.title)).toEqual([
      "[GH-DISCUSSION #3] Question 3",
      "[GH-DISCUSSION #9] Question 9",
    ]);
    expect(gitea.createdLabels()).toEqual(["discussion", "category: Q&A"]);
    expect(gitea.created()[1].labels).toEqual([51, 52, 1]);
    // #9 has no comments, so its issue says so from the start. Gitea may
    // ignore `closed` on create, so it is closed afterwards.
    expect(gitea.created()[1].body).toBe(markDiscussionSynced(renderDiscussionIssue(nine).body, nine.updatedAt));
    expect(gitea.patches(102)).toEqual([{ state: "closed" }]);
    // #3 says so once its comments are in.
    expect(gitea.created()[0].body).toBe(renderDiscussionIssue(three).body);
    expect(gitea.patches(101)).toEqual([{ body: markDiscussionSynced(renderDiscussionIssue(three).body, three.updatedAt) }]);
    expect(gitea.posted(101).map((body) => body.split("\n")[0])).toEqual([
      "<!-- gh-discussion-comment-id:1 -->",
      "<!-- gh-discussion-comment-id:2 -->",
    ]);
    // A new issue has no comments to compare with, and #9 has none to read.
    expect(gitea.requests.some((r) => r.method === "GET" && r.url.includes("/comments"))).toBe(false);
    expect(github.commentQueries().map((c) => c.vars.id)).toEqual(["D_3"]);
    expect(result).toMatchObject({ listed: 2, created: 2, updated: 0, comments: 2 });
    expect(result.cursor).toBeDefined();
  });

  it("updates what changed and posts only the missing comments", async () => {
    const lastPass = new Date(Date.now() - 60 * 60 * 1000).toISOString();
    const cursor: MetadataSyncCursor = {
      lastPassStartedAt: lastPass,
      lastFullPassStartedAt: new Date(Date.now() - 8 * 24 * 60 * 60 * 1000).toISOString(),
    };
    const unchanged = discussion(4, { updatedAt: "2026-01-01T00:00:00Z", comments: { totalCount: 3 } });
    const changed = discussion(5, { title: "Renamed", closed: true, comments: { totalCount: 2 } });
    const gitea = fakeGitea({
      labels: [
        { id: 1, name: "discussion" },
        { id: 2, name: "category: Q&A" },
      ],
      issues: [
        {
          number: 20,
          title: "[GH-DISCUSSION #4] Question 4",
          body: markDiscussionSynced(renderDiscussionIssue(unchanged).body, unchanged.updatedAt),
          labels: [{ id: 1 }, { id: 2 }],
        },
        { number: 21, title: "[GH-DISCUSSION #5] Question 5", body: "old", labels: [{ id: 1 }] },
      ],
      comments: { 21: [{ body: "<!-- gh-discussion-comment-id:1 -->\n@user1 commented" }] },
    });
    const github = fakeGraphql({
      discussions: [unchanged, changed],
      comments: { D_5: [comment(1), comment(2)] },
    });

    const result = await run(github, cursor);

    expect(gitea.created()).toEqual([]);
    expect(gitea.patches(20)).toEqual([]);
    expect(gitea.labelSets(20)).toEqual([]);
    expect(gitea.patches(21)).toEqual([
      {
        title: "[GH-DISCUSSION #5] Renamed",
        body: markDiscussionSynced(renderDiscussionIssue(changed).body, changed.updatedAt),
        state: "closed",
      },
    ]);
    expect(gitea.labelSets(21)).toEqual([[1, 2]]);
    // The weekly full pass lists #4, but its issue has the comments of this
    // version already, so they are not read.
    expect(github.commentQueries().map((c) => c.vars.id)).toEqual(["D_5"]);
    expect(gitea.posted(21).map((body) => body.split("\n")[0])).toEqual(["<!-- gh-discussion-comment-id:2 -->"]);
    expect(result).toMatchObject({ created: 0, updated: 1, comments: 1 });
  });

  describe("answer links (#683)", () => {
    const answer = { databaseId: 2, author: { login: "user2" }, createdAt: "2026-03-03T12:00:00Z" };
    const known = [
      { id: 1, name: "discussion" },
      { id: 2, name: "category: Q&A" },
    ];

    it("links a new discussion's answer to the comment it just copied", async () => {
      const gitea = fakeGitea();
      const answered = discussion(3, { answer, comments: { totalCount: 2 } });
      await run(fakeGraphql({ discussions: [answered], comments: { D_3: [comment(1), comment(2)] } }));

      // The comment does not exist yet when the issue is made.
      expect(gitea.created()[0].body).toBe(renderDiscussionIssue(answered).body);
      const url = `${GITEA}/Baz/demo/issues/101#issuecomment-502`;
      expect(gitea.patches(101)).toEqual([
        { body: markDiscussionSynced(renderDiscussionIssue(answered, url).body, answered.updatedAt) },
      ]);
      expect(gitea.patches(101)[0].body).toContain(`Answer: [the comment](${url}) by @user2`);
      expect(gitea.commentListings(101)).toBe(0);
    });

    it("adds the link to an issue written before, listing its comments once", async () => {
      const answered = discussion(4, { updatedAt: "2026-01-01T00:00:00Z", answer, comments: { totalCount: 2 } });
      const url = `${GITEA}/Baz/demo/issues/20#issuecomment-7`;
      const gitea = fakeGitea({
        labels: known,
        issues: [
          {
            number: 20,
            title: "[GH-DISCUSSION #4] Question 4",
            body: markDiscussionSynced(renderDiscussionIssue(answered).body, answered.updatedAt),
            labels: [{ id: 1 }, { id: 2 }],
          },
        ],
        comments: {
          20: [
            { body: "<!-- gh-discussion-comment-id:1 -->\n@user1 commented", html_url: `${GITEA}/Baz/demo/issues/20#issuecomment-6` },
            { body: "<!-- gh-discussion-comment-id:2 -->\n@user2 commented", html_url: url },
          ],
        },
      });
      const github = fakeGraphql({ discussions: [answered] });

      await run(github);

      expect(github.commentQueries()).toEqual([]);
      expect(gitea.commentListings(20)).toBe(1);
      expect(gitea.patches(20)).toEqual([
        { body: markDiscussionSynced(renderDiscussionIssue(answered, url).body, answered.updatedAt) },
      ]);
    });

    it("keeps the link it has without listing anything", async () => {
      const answered = discussion(4, { updatedAt: "2026-01-01T00:00:00Z", answer, comments: { totalCount: 2 } });
      const url = `${GITEA}/Baz/demo/issues/20#issuecomment-7`;
      const gitea = fakeGitea({
        labels: known,
        issues: [
          {
            number: 20,
            title: "[GH-DISCUSSION #4] Question 4",
            body: markDiscussionSynced(renderDiscussionIssue(answered, url).body, answered.updatedAt),
            labels: [{ id: 1 }, { id: 2 }],
          },
        ],
      });

      await run(fakeGraphql({ discussions: [answered] }));

      expect(gitea.commentListings(20)).toBe(0);
      expect(gitea.patches(20)).toEqual([]);
    });

    it("moves the link when another comment becomes the answer", async () => {
      const before = discussion(4, { updatedAt: "2026-01-01T00:00:00Z", answer, comments: { totalCount: 2 } });
      const after = { ...before, answer: { ...answer, databaseId: 1, author: { login: "user1" } } };
      const gitea = fakeGitea({
        labels: known,
        issues: [
          {
            number: 20,
            title: "[GH-DISCUSSION #4] Question 4",
            body: markDiscussionSynced(
              renderDiscussionIssue(before, `${GITEA}/Baz/demo/issues/20#issuecomment-7`).body,
              before.updatedAt
            ),
            labels: [{ id: 1 }, { id: 2 }],
          },
        ],
        comments: {
          20: [{ body: "<!-- gh-discussion-comment-id:1 -->\n@user1 commented", html_url: `${GITEA}/Baz/demo/issues/20#issuecomment-6` }],
        },
      });

      await run(fakeGraphql({ discussions: [after] }));

      expect(gitea.patches(20)[0]?.body).toContain("#issuecomment-6) by @user1");
      expect(gitea.patches(20)).toEqual([
        {
          body: markDiscussionSynced(
            renderDiscussionIssue(after, `${GITEA}/Baz/demo/issues/20#issuecomment-6`).body,
            after.updatedAt
          ),
        },
      ]);
    });

    it("says who wrote the answer when its comment is not on the mirror", async () => {
      const answered = discussion(4, { updatedAt: "2026-01-01T00:00:00Z", answer, comments: { totalCount: 2 } });
      const gitea = fakeGitea({
        labels: known,
        issues: [
          {
            number: 20,
            title: "[GH-DISCUSSION #4] Question 4",
            body: markDiscussionSynced(renderDiscussionIssue(answered).body, answered.updatedAt),
            labels: [{ id: 1 }, { id: 2 }],
          },
        ],
      });

      await run(fakeGraphql({ discussions: [answered] }));

      expect(gitea.commentListings(20)).toBe(1);
      expect(gitea.patches(20)).toEqual([]);
    });
  });

  it("goes on after a discussion fails, and keeps the cursor", async () => {
    const gitea = fakeGitea();
    const github = fakeGraphql({
      discussions: [discussion(1, { comments: { totalCount: 1 } }), discussion(2)],
      failFor: ["D_1"],
    });

    const result = await run(github);

    expect(gitea.created()).toHaveLength(2);
    // #1 is not marked as having its comments, so the next sync reads them.
    expect(gitea.patches(101)).toEqual([]);
    expect(result.cursor).toBeUndefined();
  });

  it("stops at GitHub's GraphQL limit without failing, and the next sync goes on from there", async () => {
    const all = [1, 2, 3].map((n) => discussion(n, { comments: { totalCount: 1 } }));
    const comments = { D_1: [comment(1)], D_2: [comment(2)], D_3: [comment(3)] };
    const gitea = fakeGitea();

    const first = await run(fakeGraphql({ discussions: all, comments, limitFor: ["D_2"] }));

    expect(gitea.created().map((issue) => issue.title)).toEqual([
      "[GH-DISCUSSION #1] Question 1",
      "[GH-DISCUSSION #2] Question 2",
    ]);
    expect(gitea.patches(101)).toEqual([{ body: markDiscussionSynced(renderDiscussionIssue(all[0]).body, all[0].updatedAt) }]);
    expect(gitea.patches(102)).toEqual([]);
    expect(first.cursor).toBeUndefined();

    const later = fakeGitea({
      labels: [
        { id: 1, name: "discussion" },
        { id: 2, name: "category: Q&A" },
      ],
      issues: [
        { number: 101, title: "[GH-DISCUSSION #1] Question 1", body: gitea.patches(101)[0].body, labels: [{ id: 1 }, { id: 2 }] },
        { number: 102, title: "[GH-DISCUSSION #2] Question 2", body: gitea.created()[1].body, labels: [{ id: 1 }, { id: 2 }] },
      ],
    });
    const github = fakeGraphql({ discussions: all, comments });

    const second = await run(github);

    expect(github.commentQueries().map((c) => c.vars.id)).toEqual(["D_2", "D_3"]);
    expect(later.created().map((issue) => issue.title)).toEqual(["[GH-DISCUSSION #3] Question 3"]);
    expect(later.posted(102)).toHaveLength(1);
    expect(second.cursor).toBeDefined();
  });

  it("creates nothing when the discussion label cannot be made, since the issues could not be found again", async () => {
    const gitea = fakeGitea({ labelsFail: true });
    await expect(run(fakeGraphql({ discussions: [discussion(1)] }))).rejects.toThrow('Could not create the "discussion" label');
    expect(gitea.created()).toEqual([]);
  });

  it("skips a tokenless source before sending anything, since GitHub gives it no GraphQL budget", async () => {
    const { createPublicGitHubClient } = await import("./github");
    const gitea = fakeGitea();
    const result = await mirrorDiscussionsToGitea({
      config,
      octokit: createPublicGitHubClient() as any,
      repository,
      giteaOwner: "Baz",
      giteaRepoName: "demo",
    });
    expect(gitea.requests).toEqual([]);
    expect(result).toEqual({ listed: 0, created: 0, updated: 0, comments: 0 });
  });

  it("does not touch Gitea when the repository has discussions off", async () => {
    const gitea = fakeGitea();
    const result = await run(fakeGraphql({ enabled: false }));
    expect(gitea.requests).toEqual([]);
    expect(result.cursor).toBeDefined();
  });
});

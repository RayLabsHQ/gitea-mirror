import { afterEach, describe, expect, spyOn, test } from "bun:test";
import {
  createBatchLoader,
  createIssueCommentsLoader,
  createPullRequestDetailsLoader,
  toIssueComments,
  toPullRequestDetails,
} from "./github-graphql-details";

const actor = (login: string, typename = "User") => ({
  __typename: typename,
  login,
  url: typename === "Bot" ? `https://github.com/apps/${login}` : `https://github.com/${login}`,
});

const connection = <T>(nodes: T[], totalCount = nodes.length) => ({ totalCount, nodes });

function pullNode(overrides: Record<string, unknown> = {}) {
  return {
    number: 7,
    title: "Add a thing",
    body: "Adds it.",
    url: "https://github.com/acme/demo/pull/7",
    state: "MERGED",
    isDraft: false,
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-03T00:00:00Z",
    closedAt: "2026-01-03T00:00:00Z",
    mergedAt: "2026-01-03T00:00:00Z",
    additions: 12,
    deletions: 3,
    changedFiles: 2,
    headRefName: "feature",
    baseRefName: "main",
    author: actor("bob"),
    mergedBy: actor("alice"),
    labels: connection([{ name: "bug", color: "d73a4a", description: "Broken" }]),
    milestone: { number: 2, title: "v1" },
    commits: connection([{ commit: { oid: "abc1234def", message: "Add it\n\nLonger text", url: "https://github.com/acme/demo/commit/abc1234def" } }]),
    files: connection([
      { path: "src/a.ts", additions: 10, deletions: 1, changeType: "MODIFIED" },
      { path: "src/old.ts", additions: 0, deletions: 2, changeType: "DELETED" },
      { path: "src/new.ts", additions: 2, deletions: 0, changeType: "RENAMED" },
    ]),
    comments: connection([
      { fullDatabaseId: "4798670061", body: "Looks fine", createdAt: "2026-01-02T00:00:00Z", author: actor("carol") },
    ]),
    reviews: connection([
      { fullDatabaseId: "5517779200", state: "CHANGES_REQUESTED", body: "One thing", submittedAt: "2026-01-02T01:00:00Z", author: actor("dave") },
      { fullDatabaseId: "5517779300", state: "PENDING", body: "", submittedAt: null, author: actor("me") },
    ]),
    reviewThreads: connection([
      {
        diffSide: "LEFT",
        comments: connection([
          {
            fullDatabaseId: "4798669692",
            body: "Why remove this?",
            createdAt: "2026-01-02T01:00:00Z",
            path: "src/a.ts",
            diffHunk: "@@ -1,2 +1,1 @@\n-a\n-b\n+c",
            subjectType: "LINE",
            line: 2,
            startLine: 1,
            originalLine: 2,
            originalStartLine: 1,
            commit: { oid: "abc1234def" },
            originalCommit: { oid: "0001112223" },
            replyTo: null,
            pullRequestReview: { fullDatabaseId: "5517779200" },
            author: actor("dave"),
          },
          {
            fullDatabaseId: "4798670100",
            body: "It was unused",
            createdAt: "2026-01-02T02:00:00Z",
            path: "src/a.ts",
            diffHunk: "@@ -1,2 +1,1 @@\n-a\n-b\n+c",
            subjectType: "LINE",
            line: 2,
            startLine: 1,
            originalLine: 2,
            originalStartLine: 1,
            commit: { oid: "abc1234def" },
            originalCommit: { oid: "0001112223" },
            replyTo: { fullDatabaseId: "4798669692" },
            pullRequestReview: { fullDatabaseId: "5517779400" },
            author: actor("bob"),
          },
        ]),
      },
    ]),
    ...overrides,
  };
}

describe("toPullRequestDetails", () => {
  test("gives the pull request, its commits and its files in REST's shapes", () => {
    const { detail, commits, files } = toPullRequestDetails(pullNode());
    expect(detail).toMatchObject({
      number: 7,
      title: "Add a thing",
      body: "Adds it.",
      html_url: "https://github.com/acme/demo/pull/7",
      state: "closed",
      merged: true,
      merged_at: "2026-01-03T00:00:00Z",
      created_at: "2026-01-01T00:00:00Z",
      user: { login: "bob", html_url: "https://github.com/bob" },
      merged_by: { login: "alice", html_url: "https://github.com/alice" },
      head: { ref: "feature" },
      base: { ref: "main" },
      labels: [{ name: "bug", color: "d73a4a", description: "Broken" }],
      milestone: { number: 2, title: "v1" },
      additions: 12,
      deletions: 3,
      changed_files: 2,
      review_comments: 2,
    });
    expect(commits).toEqual([
      { sha: "abc1234def", html_url: "https://github.com/acme/demo/commit/abc1234def", commit: { message: "Add it\n\nLonger text" } },
    ]);
    expect(files?.map((file) => file.status)).toEqual(["modified", "removed", "renamed"]);
    expect(files?.[0]).toEqual({ filename: "src/a.ts", status: "modified", additions: 10, deletions: 1 });
  });

  test("gives no files when GitHub lists none, so REST reads them (#678)", () => {
    expect(toPullRequestDetails(pullNode({ files: null })).files).toBeNull();
    expect(toPullRequestDetails(pullNode({ files: connection([]) })).files).toEqual([]);
  });

  test("an open pull request is open and has no merger", () => {
    const { detail } = toPullRequestDetails(pullNode({ state: "OPEN", mergedAt: null, closedAt: null, mergedBy: null }));
    expect(detail.state).toBe("open");
    expect(detail.merged).toBe(false);
    expect(detail.merged_by).toBeNull();
  });

  test("names bots like REST does and deleted accounts ghost, on the pull request's own host", () => {
    const { detail } = toPullRequestDetails(
      pullNode({
        url: "https://ghe.example.com/acme/demo/pull/7",
        author: actor("dependabot", "Bot"),
        mergedBy: null,
      })
    );
    expect(detail.user).toEqual({ login: "dependabot[bot]", html_url: "https://github.com/apps/dependabot" });
    expect(detail.merged_by).toEqual({ login: "ghost", html_url: "https://ghe.example.com/ghost" });
    const copilot = toPullRequestDetails(pullNode({ author: actor("copilot-swe-agent", "Bot") }));
    expect(copilot.detail.user).toEqual({ login: "Copilot", html_url: "https://github.com/apps/copilot-swe-agent" });
  });

  test("leaves out the line comments of a review the token's user has not submitted", () => {
    const node = pullNode();
    const [thread] = node.reviewThreads.nodes;
    thread.comments.nodes[1] = { ...thread.comments.nodes[1], state: "PENDING" } as any;
    const { conversation } = toPullRequestDetails(node);
    expect(conversation!.reviewComments.map((comment) => comment.id)).toEqual([4798669692]);
  });

  test("turns comments and reviews into timeline events and line comments into review comments", () => {
    const { conversation } = toPullRequestDetails(pullNode());
    expect(conversation).not.toBeNull();
    expect(conversation!.timeline as unknown[]).toEqual([
      {
        event: "commented",
        id: 4798670061,
        user: { login: "carol", html_url: "https://github.com/carol" },
        body: "Looks fine",
        created_at: "2026-01-02T00:00:00Z",
      },
      {
        event: "reviewed",
        id: 5517779200,
        user: { login: "dave", html_url: "https://github.com/dave" },
        body: "One thing",
        submitted_at: "2026-01-02T01:00:00Z",
        state: "changes_requested",
      },
    ]);
    expect(conversation!.reviewComments as unknown[]).toEqual([
      {
        id: 4798669692,
        pull_request_review_id: 5517779200,
        in_reply_to_id: null,
        user: { login: "dave", html_url: "https://github.com/dave" },
        body: "Why remove this?",
        created_at: "2026-01-02T01:00:00Z",
        path: "src/a.ts",
        diff_hunk: "@@ -1,2 +1,1 @@\n-a\n-b\n+c",
        line: 2,
        start_line: 1,
        original_line: 2,
        original_start_line: 1,
        side: "LEFT",
        commit_id: "abc1234def",
        original_commit_id: "0001112223",
        subject_type: "line",
      },
      expect.objectContaining({ id: 4798670100, in_reply_to_id: 4798669692, pull_request_review_id: 5517779400 }),
    ]);
  });

  test.each([
    ["comments", { comments: connection([], 101) }],
    ["reviews", { reviews: connection([], 31) }],
    ["review threads", { reviewThreads: connection([], 31) }],
    [
      "comments in a thread",
      { reviewThreads: connection([{ diffSide: "RIGHT", comments: connection([], 21) }]) },
    ],
  ])("leaves the conversation to REST when it has more %s than one query reads", (_what, overrides) => {
    const details = toPullRequestDetails(pullNode(overrides));
    expect(details.conversation).toBeNull();
    expect(details.detail.review_comments).toBeUndefined();
    // The description still comes from GraphQL.
    expect(details.detail.title).toBe("Add a thing");
  });
});

describe("toIssueComments", () => {
  const issueNode = (comments: unknown[], totalCount = comments.length) => ({
    number: 3,
    url: "https://github.com/acme/demo/issues/3",
    comments: connection(comments, totalCount),
  });

  test("gives the comments in REST's shape", () => {
    expect(
      toIssueComments(
        issueNode([
          { fullDatabaseId: "7409420760", body: "Same here", createdAt: "2026-01-05T00:00:00Z", author: actor("erin") },
          { fullDatabaseId: "7409420761", body: "Gone", createdAt: "2026-01-06T00:00:00Z", author: null },
        ])
      )
    ).toEqual([
      { id: 7409420760, body: "Same here", created_at: "2026-01-05T00:00:00Z", user: { login: "erin", html_url: "https://github.com/erin" } },
      { id: 7409420761, body: "Gone", created_at: "2026-01-06T00:00:00Z", user: { login: "ghost", html_url: "https://github.com/ghost" } },
    ]);
  });

  test("leaves an issue with more comments than one query reads to REST", () => {
    expect(toIssueComments(issueNode([], 101))).toBeNull();
  });
});

describe("createBatchLoader", () => {
  const spies: Array<{ mockRestore: () => void }> = [];
  afterEach(() => {
    while (spies.length) spies.pop()!.mockRestore();
  });
  const quiet = () => {
    const log = spyOn(console, "log").mockImplementation(() => {});
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    spyOn(console, "debug").mockImplementation(() => {});
    spies.push(log, warn, console.debug as any);
    return { log, warn };
  };
  const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => from + i);
  const echo = (numbers: number[]) => ({ items: new Map(numbers.map((n) => [n, `item ${n}`])), cost: 1, remaining: 4000 });

  test("reads the items in batches, in the order the pass asks for them, a batch ahead", async () => {
    quiet();
    const batches: number[][] = [];
    const loader = createBatchLoader({
      order: range(1, 12),
      batchSize: 5,
      what: "items",
      fetchBatch: async (numbers) => {
        batches.push(numbers);
        return echo(numbers);
      },
    });
    expect(await loader.take(1)).toBe("item 1");
    expect(batches).toEqual([[1, 2, 3, 4, 5]]);
    await loader.take(2);
    await loader.take(3);
    // Half of the batch is taken: the next one is on its way.
    expect(batches).toEqual([[1, 2, 3, 4, 5], [6, 7, 8, 9, 10]]);
    for (const n of range(4, 12)) expect(await loader.take(n)).toBe(`item ${n}`);
    expect(batches).toEqual([[1, 2, 3, 4, 5], [6, 7, 8, 9, 10], [11, 12]]);
  });

  test("keeps batches whole when the pass asks for items a little out of order", async () => {
    quiet();
    const batches: number[][] = [];
    const loader = createBatchLoader({
      order: range(1, 12),
      batchSize: 5,
      what: "items",
      fetchBatch: async (numbers) => {
        batches.push(numbers);
        return echo(numbers);
      },
    });
    // Several items are written at once, so 4 can be asked for before 3.
    for (const n of [1, 2, 4, 3, 5, 7, 6, 8, 9, 11, 10, 12]) expect(await loader.take(n)).toBe(`item ${n}`);
    expect(batches).toEqual([[1, 2, 3, 4, 5], [6, 7, 8, 9, 10], [11, 12]]);
  });

  test("reads an item the pass did not plan for with the next planned ones, and again after a retry", async () => {
    quiet();
    const batches: number[][] = [];
    const loader = createBatchLoader({
      order: [1, 2],
      batchSize: 5,
      what: "items",
      fetchBatch: async (numbers) => {
        batches.push(numbers);
        return echo(numbers);
      },
    });
    expect(await loader.take(99)).toBe("item 99");
    await loader.take(1);
    expect(await loader.take(1)).toBe("item 1");
    expect(batches).toEqual([[99, 1, 2], [1]]);
  });

  test("splits a batch that times out and keeps the later batches smaller", async () => {
    quiet();
    const batches: number[][] = [];
    const loader = createBatchLoader({
      order: range(1, 30),
      batchSize: 20,
      what: "items",
      fetchBatch: async (numbers) => {
        batches.push(numbers);
        if (numbers.length > 10) throw Object.assign(new Error("Bad Gateway"), { status: 502 });
        return echo(numbers);
      },
    });
    expect(await loader.take(1)).toBe("item 1");
    expect(batches.slice(0, 3)).toEqual([range(1, 20), range(1, 10), range(11, 20)]);
    for (const n of range(2, 30)) expect(await loader.take(n)).toBe(`item ${n}`);
    expect(batches.slice(3)).toEqual([range(21, 30)]);
  });

  test("gives the items of a query that still times out at the smallest size to REST, and goes on", async () => {
    quiet();
    const loader = createBatchLoader({
      order: range(1, 10),
      batchSize: 5,
      what: "items",
      fetchBatch: async (numbers) => {
        if (numbers.includes(1)) throw new Error("Something went wrong while executing your query. This may be the result of a timeout");
        return echo(numbers);
      },
    });
    expect(await loader.take(1)).toBeUndefined();
    expect(await loader.take(6)).toBe("item 6");
  });

  test("stops before a query the budget left would not cover", async () => {
    const { log } = quiet();
    const batches: number[][] = [];
    const loader = createBatchLoader({
      order: range(1, 4),
      batchSize: 2,
      what: "pull requests",
      fetchBatch: async (numbers) => {
        batches.push(numbers);
        return { ...echo(numbers), cost: 9, remaining: 5 };
      },
    });
    expect(await loader.take(1)).toBe("item 1");
    expect(await loader.take(2)).toBe("item 2");
    expect(await loader.take(3)).toBeUndefined();
    expect(await loader.take(4)).toBeUndefined();
    expect(batches).toEqual([[1, 2]]);
    expect(log.mock.calls.flat().join("\n")).toContain(
      "GitHub's GraphQL budget is used up; reading pull requests through REST until "
    );
  });

  test("stops at a rate limit refusal and sends nothing more", async () => {
    const { log } = quiet();
    let queries = 0;
    const loader = createBatchLoader({
      order: range(1, 6),
      batchSize: 2,
      what: "issue comments",
      fetchBatch: async () => {
        queries++;
        throw Object.assign(new Error("API rate limit exceeded for user ID 1."), { status: 403 });
      },
    });
    for (const n of range(1, 6)) expect(await loader.take(n)).toBeUndefined();
    expect(queries).toBe(1);
    expect(log).toHaveBeenCalledTimes(1);
  });

  /** A clock the test moves. */
  const clock = () => {
    let now = Date.parse("2026-12-26T00:00:00Z");
    spies.push(spyOn(Date, "now").mockImplementation(() => now));
    return { minutes: (n: number) => void (now += n * 60_000), iso: (n: number) => new Date(now + n * 60_000).toISOString() };
  };

  test("goes back to GraphQL a minute after a query failed, later each time it fails again (#867)", async () => {
    const { log, warn } = quiet();
    const time = clock();
    const batches: number[][] = [];
    let down = true;
    const loader = createBatchLoader({
      order: range(1, 20),
      batchSize: 4,
      what: "pull requests",
      fetchBatch: async (numbers) => {
        batches.push(numbers);
        if (down) throw new Error("getaddrinfo ENOTFOUND api.github.com");
        return echo(numbers);
      },
    });
    expect(await loader.take(1)).toBeUndefined();
    for (const n of range(2, 5)) expect(await loader.take(n)).toBeUndefined();
    expect(batches).toEqual([[1, 2, 3, 4]]);

    time.minutes(1);
    expect(await loader.take(6)).toBeUndefined();
    time.minutes(1.5);
    expect(await loader.take(7)).toBeUndefined();
    expect(batches).toEqual([[1, 2, 3, 4], [6, 7, 8, 9]]);

    down = false;
    time.minutes(0.5);
    for (const n of range(8, 9)) await loader.take(n);
    for (const n of range(10, 20)) expect(await loader.take(n)).toBe(`item ${n}`);
    // Each number is asked for once, also those REST read in between.
    expect(batches.flat()).toEqual([...new Set(batches.flat())]);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(log.mock.calls.flat()).toEqual(["[GraphQL] Reading pull requests through GraphQL again"]);
  });

  test("goes back to GraphQL when the budget is full again (#867)", async () => {
    quiet();
    const time = clock();
    const resetAt = time.iso(30);
    let remaining = 5;
    const batches: number[][] = [];
    const loader = createBatchLoader({
      order: range(1, 10),
      batchSize: 2,
      what: "pull requests",
      fetchBatch: async (numbers) => {
        batches.push(numbers);
        return { ...echo(numbers), cost: 9, remaining, resetAt };
      },
    });
    expect(await loader.take(1)).toBe("item 1");
    await loader.take(2);
    expect(await loader.take(3)).toBeUndefined();
    time.minutes(29);
    await loader.take(4);
    expect(await loader.take(5)).toBeUndefined();
    expect(batches).toEqual([[1, 2]]);
    time.minutes(2);
    remaining = 4900;
    expect(await loader.take(6)).toBe("item 6");
  });

  test("does not go by the budget that was left before it was full again", async () => {
    quiet();
    const time = clock();
    const resetAt = time.iso(1);
    const loader = createBatchLoader({
      order: range(1, 4),
      batchSize: 2,
      what: "pull requests",
      fetchBatch: async (numbers) => ({ ...echo(numbers), cost: 9, remaining: 5, resetAt }),
    });
    await loader.take(1);
    time.minutes(2);
    await loader.take(2);
    expect(await loader.take(3)).toBe("item 3");
  });

  test("waits as long as GitHub's refusal says", async () => {
    quiet();
    const time = clock();
    const reset = Date.parse(time.iso(40)) / 1000;
    let refused = true;
    const loader = createBatchLoader({
      order: range(1, 10),
      batchSize: 2,
      what: "pull requests",
      fetchBatch: async (numbers) => {
        if (refused) {
          throw Object.assign(new Error("GraphQL Rate Limit Exceeded"), {
            response: { status: 200, headers: { "x-ratelimit-reset": String(reset) } },
          });
        }
        return echo(numbers);
      },
    });
    expect(await loader.take(1)).toBeUndefined();
    refused = false;
    time.minutes(39);
    expect(await loader.take(3)).toBeUndefined();
    time.minutes(2);
    expect(await loader.take(4)).toBe("item 4");
  });

  test("reads everything through REST after any other error, said once", async () => {
    const { warn } = quiet();
    let queries = 0;
    const loader = createBatchLoader({
      order: range(1, 6),
      batchSize: 2,
      what: "pull requests",
      fetchBatch: async () => {
        queries++;
        throw new Error("Field 'fullDatabaseId' doesn't exist on type 'IssueComment'");
      },
    });
    for (const n of range(1, 6)) expect(await loader.take(n)).toBeUndefined();
    expect(queries).toBe(1);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][0])).toContain("Could not read pull requests through GraphQL");
  });
});

describe("the loaders", () => {
  test("are not made for a client without a token or without GraphQL", async () => {
    const anonymous = { graphql: async () => ({}), auth: async () => ({ type: "unauthenticated" }) };
    expect(await createPullRequestDetailsLoader({ octokit: anonymous as any, owner: "acme", repo: "demo", order: [1] })).toBeUndefined();
    expect(await createIssueCommentsLoader({ octokit: {} as any, owner: "acme", repo: "demo", order: [1] })).toBeUndefined();
    const signedIn = { graphql: async () => ({}), auth: async () => ({ type: "token" }) };
    expect(await createIssueCommentsLoader({ octokit: signedIn as any, owner: "acme", repo: "demo", order: [] })).toBeUndefined();
    expect(await createIssueCommentsLoader({ octokit: signedIn as any, owner: "acme", repo: "demo", order: [1] })).toBeDefined();
  });

  test("leave a pull request in a shape they cannot read to REST and keep the rest of the batch (#678)", async () => {
    const debug = spyOn(console, "debug").mockImplementation(() => {});
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    const octokit = {
      graphql: async () => ({
        rateLimit: { cost: 2, remaining: 4990 },
        repository: { n7: pullNode({ comments: null }), n8: pullNode({ number: 8 }) },
      }),
    };
    const loader = await createPullRequestDetailsLoader({ octokit: octokit as any, owner: "acme", repo: "demo", order: [7, 8, 9] });
    expect(await loader!.take(7)).toBeUndefined();
    expect((await loader!.take(8))?.detail.number).toBe(8);
    expect(warn).not.toHaveBeenCalled();
    expect(debug.mock.calls.map((call) => String(call[0]))).toContainEqual(
      expect.stringContaining("Could not read pull request #7")
    );
    debug.mockRestore();
    warn.mockRestore();
  });

  test("ask for each number under its own alias and keep the rest when GitHub cannot show one", async () => {
    spyOn(console, "debug").mockImplementation(() => {});
    const queries: Array<{ query: string; variables: any }> = [];
    const octokit = {
      graphql: async (query: string, variables: any) => {
        queries.push({ query, variables });
        throw Object.assign(new Error("Could not resolve to a PullRequest with the number of 8."), {
          data: { rateLimit: { cost: 2, remaining: 4990 }, repository: { n7: pullNode(), n8: null } },
          errors: [{ type: "NOT_FOUND", path: ["repository", "n8"] }],
        });
      },
    };
    const loader = await createPullRequestDetailsLoader({ octokit: octokit as any, owner: "acme", repo: "demo", order: [7, 8] });
    expect((await loader!.take(7))?.detail.number).toBe(7);
    expect(await loader!.take(8)).toBeUndefined();
    expect(queries).toHaveLength(1);
    expect(queries[0].variables).toEqual({ owner: "acme", name: "demo" });
    expect(queries[0].query).toContain("n7: pullRequest(number: 7) { ...Fields }");
    expect(queries[0].query).toContain("n8: pullRequest(number: 8) { ...Fields }");
    expect(queries[0].query).toContain("fragment Fields on PullRequest");
    (console.debug as any).mockRestore();
  });
});

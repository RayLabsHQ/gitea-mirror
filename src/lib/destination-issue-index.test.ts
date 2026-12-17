import { afterAll, beforeEach, describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { runsIsolated } from "@/tests/isolated";

// Other files mock the HTTP client, and those mocks leak into later files, so
// this one runs in its own process to talk to a real (fake) Gitea.
const isChild = runsIsolated(import.meta.path);

const { readDestinationIssues, issueIndexStore } = isChild
  ? await import("./destination-issue-index")
  : ({} as Partial<typeof import("./destination-issue-index")>);

interface FakeIssue {
  number: number;
  title: string;
  body?: string;
  updated: number;
}

const LONG_AGO = Date.parse("2020-01-01T00:00:00Z");

describe.skipIf(!isChild)("readDestinationIssues", () => {
  // Gitea: issues newest first, pages capped at 50 like MAX_RESPONSE_ITEMS,
  // `since` on the update time, X-Total-Count for the filtered list.
  let issues: FakeIssue[] = [];
  let requests: string[] = [];
  let failPage: number | null = null;
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(request) {
      const url = new URL(request.url);
      requests.push(`${url.pathname}${url.search}`);
      const match = url.pathname.match(/^\/api\/v1\/repos\/acme\/demo\/issues(?:\/(\d+))?$/);
      if (!match) return new Response("not found", { status: 404 });
      const json = (issue: FakeIssue) => ({
        number: issue.number,
        title: issue.title,
        body: issue.body ?? "",
        updated_at: new Date(issue.updated).toISOString(),
      });
      if (match[1]) {
        const issue = issues.find((candidate) => candidate.number === Number(match[1]));
        return issue ? Response.json(json(issue)) : Response.json({ message: "not found" }, { status: 404 });
      }
      const since = url.searchParams.get("since");
      const list = issues
        .filter((issue) => !since || issue.updated >= Date.parse(since))
        .sort((a, b) => b.number - a.number);
      const limit = Math.min(Number(url.searchParams.get("limit") ?? 30), 50);
      const page = Number(url.searchParams.get("page") ?? 1);
      if (page === failPage) return new Response("boom", { status: 500 });
      return Response.json(list.slice((page - 1) * limit, page * limit).map(json), {
        headers: { "X-Total-Count": String(list.length) },
      });
    },
  });
  afterAll(() => server.stop(true));
  const baseUrl = `http://127.0.0.1:${server.port}`;

  const sqlite = new Database(":memory:");
  const folder = join(process.cwd(), "drizzle");
  const journal = JSON.parse(readFileSync(join(folder, "meta", "_journal.json"), "utf8")) as { entries: { tag: string }[] };
  for (const entry of journal.entries) {
    for (const statement of readFileSync(join(folder, `${entry.tag}.sql`), "utf8").split("--> statement-breakpoint")) {
      if (statement.trim()) sqlite.run(statement);
    }
  }
  sqlite.run("PRAGMA foreign_keys = OFF");
  // The parent process collects this describe too, without the module.
  const store = isChild ? issueIndexStore!(drizzle({ client: sqlite })) : (undefined as never);
  const rows = () =>
    sqlite
      .query("SELECT source_number AS n, destination_number AS d, incomplete AS i FROM destination_issue_numbers ORDER BY n")
      .all() as Array<{ n: number; d: number; i: number }>;

  const options = (overrides: Record<string, unknown> = {}) => ({
    baseUrl,
    token: "t",
    owner: "acme",
    repo: "demo",
    repositoryId: "repo-1",
    kind: "pull_request" as const,
    sourceNumberOf: (issue: any) => {
      const match = String(issue?.title ?? "").match(/^\[PR #(\d+)\]/);
      return match ? Number(match[1]) : null;
    },
    isIncomplete: (issue: any) => String(issue?.body ?? "").includes("BASIC"),
    mode: "incremental" as const,
    wanted: [] as number[],
    expectMapped: true,
    label: "[Test]",
    store,
    ...overrides,
  });

  // 120 mirrored pull requests (#1000 to #1119 in Gitea for PRs 1 to 120),
  // #2 incomplete, plus an issue that is not a pull request copy.
  const seed = () => {
    issues = Array.from({ length: 120 }, (_, i) => ({
      number: 1000 + i,
      title: `[PR #${i + 1}] change ${i + 1}`,
      body: i + 1 === 2 ? "BASIC" : "full",
      updated: LONG_AGO,
    }));
    issues.push({ number: 5000, title: "a question", updated: LONG_AGO });
  };
  const listings = () => requests.filter((path) => /\/issues\?/.test(path) && !path.endsWith('limit=1&page=1'));

  beforeEach(() => {
    sqlite.run("DELETE FROM destination_issue_numbers");
    failPage = null;
    seed();
    requests = [];
  });

  const firstRead = async () => {
    const result = await readDestinationIssues!(options({ previous: undefined }));
    requests = [];
    return result;
  };

  it("reads everything the first time, and stores the map and where it was read", async () => {
    const result = await readDestinationIssues!(options({ previous: undefined }));
    expect(result.full).toBe(true);
    expect(result.mappedCount).toBe(120);
    expect(result.bySourceNumber.get(7)?.number).toBe(1006);
    expect(result.unmarked.map((issue) => issue.number)).toEqual([5000]);
    expect(result.state?.location).toBe(`127.0.0.1:${server.port}/acme/demo`);
    expect(Number.isFinite(Date.parse(result.state!.readAt))).toBe(true);
    // Asked for 100 a page; the server's cap of 50 makes it 3 pages.
    expect(listings()).toHaveLength(3);
    expect(listings()[0]).toContain("limit=50");
    expect(rows()).toHaveLength(120);
    expect(rows().find((row) => row.n === 2)?.i).toBe(1);
  });

  it("then reads only what changed, and looks up the rest by number", async () => {
    const { state } = await firstRead();
    // PR 2's copy was made full since; PR 50 changed on the source only.
    issues.find((issue) => issue.number === 1001)!.body = "full";
    issues.find((issue) => issue.number === 1001)!.updated = Date.now();

    const result = await readDestinationIssues!(options({ previous: state, wanted: [2, 50, 121] }));
    expect(result.full).toBe(false);
    expect(result.bySourceNumber.get(2)?.number).toBe(1001);
    expect(result.bySourceNumber.get(50)?.number).toBe(1049);
    expect(result.bySourceNumber.has(121)).toBe(false);
    expect(result.mappedCount).toBe(120);
    expect(listings()).toHaveLength(1);
    expect(listings()[0]).toContain("since=");
    expect(requests).toContain("/api/v1/repos/acme/demo/issues/1049");
    expect(rows().find((row) => row.n === 2)?.i).toBe(0);
  });

  it("finds a copy made since the last read, so it is not made twice", async () => {
    const { state } = await firstRead();
    issues.push({ number: 1200, title: "[PR #121] new", updated: Date.now() });
    const result = await readDestinationIssues!(options({ previous: state, wanted: [121] }));
    expect(result.full).toBe(false);
    expect(result.bySourceNumber.get(121)?.number).toBe(1200);
    expect(rows().find((row) => row.n === 121)?.d).toBe(1200);
  });

  it("reads everything when a mapped copy is gone", async () => {
    const { state } = await firstRead();
    issues = issues.filter((issue) => issue.number !== 1049);
    const result = await readDestinationIssues!(options({ previous: state, wanted: [50] }));
    expect(result.full).toBe(true);
    expect(result.bySourceNumber.has(50)).toBe(false);
    expect(rows().some((row) => row.n === 50)).toBe(false);
  });

  it("reads everything when a mapped copy holds another item", async () => {
    const { state } = await firstRead();
    issues.find((issue) => issue.number === 1049)!.title = "[PR #999] edited by hand";
    const result = await readDestinationIssues!(options({ previous: state, wanted: [50] }));
    expect(result.full).toBe(true);
    expect(result.bySourceNumber.has(50)).toBe(false);
    expect(result.bySourceNumber.get(999)?.number).toBe(1049);
  });

  it("reads everything when the mirror holds fewer issues than the map, as after it was recreated", async () => {
    const { state } = await firstRead();
    issues = [];
    const result = await readDestinationIssues!(options({ previous: state }));
    expect(result.full).toBe(true);
    expect(result.mappedCount).toBe(0);
    expect(rows()).toHaveLength(0);
  });

  it("reads everything when the mirror moved, or on a full pass", async () => {
    const { state } = await firstRead();
    let result = await readDestinationIssues!(options({ previous: { ...state!, location: "elsewhere/acme/demo" } }));
    expect(result.full).toBe(true);
    result = await readDestinationIssues!(options({ previous: state, mode: "full" }));
    expect(result.full).toBe(true);
  });

  it("reads everything when the map is empty but should not be", async () => {
    const { state } = await firstRead();
    sqlite.run("DELETE FROM destination_issue_numbers");
    const result = await readDestinationIssues!(options({ previous: state }));
    expect(result.full).toBe(true);
    expect(rows()).toHaveLength(120);
  });

  it("looks up the incomplete copies too, so they are tried again", async () => {
    const { state } = await firstRead();
    const result = await readDestinationIssues!(options({ previous: state, loadIncomplete: true }));
    expect(result.full).toBe(false);
    expect([...result.bySourceNumber.keys()]).toEqual([2]);
    expect(requests).toContain("/api/v1/repos/acme/demo/issues/1001");
  });

  it("reads everything when the lookups would take more requests than that", async () => {
    const { state } = await firstRead();
    const result = await readDestinationIssues!(
      options({ previous: state, wanted: Array.from({ length: 10 }, (_, i) => i + 1) })
    );
    expect(result.full).toBe(true);
  });

  it("stops when a page fails, rather than taking what it missed for new", async () => {
    failPage = 2;
    await expect(readDestinationIssues!(options({ previous: undefined }))).rejects.toThrow(/Could not read the issues/);
  });

  it("does not trust a map it could not save", async () => {
    const failing = {
      ...store,
      replace: async () => {
        throw new Error("disk full");
      },
    };
    const result = await readDestinationIssues!(options({ previous: undefined, store: failing }));
    expect(result.full).toBe(true);
    expect(result.state).toBeUndefined();
  });
});

describe.skipIf(!isChild)("removeOrphanedIssueNumbers", () => {
  it("deletes the rows of repositories that are gone, and keeps the rest", async () => {
    const { removeOrphanedIssueNumbers } = await import("./destination-issue-index");
    const sqlite = new Database(":memory:");
    const folder = join(process.cwd(), "drizzle");
    const journal = JSON.parse(readFileSync(join(folder, "meta", "_journal.json"), "utf8")) as { entries: { tag: string }[] };
    for (const entry of journal.entries) {
      for (const statement of readFileSync(join(folder, `${entry.tag}.sql`), "utf8").split("--> statement-breakpoint")) {
        if (statement.trim()) sqlite.run(statement);
      }
    }
    sqlite.run("PRAGMA foreign_keys = OFF");
    sqlite.run("INSERT INTO users (id, email, username, name) VALUES ('u1', 'u1@example.com', 'u1', 'U')");
    sqlite.run("INSERT INTO configs (id, user_id, name, is_active, github_config, gitea_config, schedule_config, cleanup_config) VALUES ('c1', 'u1', 'Default', 1, '{}', '{}', '{}', '{}')");
    sqlite.run(
      "INSERT INTO repositories (id, user_id, config_id, name, full_name, normalized_full_name, url, clone_url, owner, default_branch) " +
        "VALUES ('kept', 'u1', 'c1', 'demo', 'acme/demo', 'acme/demo', 'https://example.com/acme/demo', 'https://example.com/acme/demo.git', 'acme', 'main')"
    );
    sqlite.run("INSERT INTO destination_issue_numbers (repository_id, kind, source_number, destination_number) VALUES ('kept', 'issue', 1, 1), ('gone', 'issue', 1, 1), ('gone', 'pull_request', 2, 2)");
    expect(removeOrphanedIssueNumbers!(drizzle({ client: sqlite }))).toBe(2);
    expect(sqlite.query("SELECT repository_id AS id FROM destination_issue_numbers").all()).toEqual([{ id: "kept" }]);
  });
});

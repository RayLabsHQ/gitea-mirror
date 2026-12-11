import { describe, expect, mock, test } from "bun:test";
import { readGitHubSignals, SIGNAL_BATCH_SIZE } from "./change-signals";

const all = { issues: true, pullRequests: true, discussions: true, releases: true };
const none = { issues: false, pullRequests: false, discussions: false, releases: false };

function repos(count: number) {
  return Array.from({ length: count }, (_, i) => ({ key: `id-${i}`, owner: "octo", name: `repo-${i}` }));
}

function node(overrides: Record<string, unknown> = {}) {
  return {
    pushedAt: "2026-12-10T10:00:00Z",
    issues: { nodes: [{ updatedAt: "2026-12-10T11:00:00Z" }] },
    pullRequests: { nodes: [] },
    discussions: { nodes: [{ updatedAt: "2026-12-09T00:00:00Z" }] },
    releases: {
      nodes: [{ tagName: "v1", updatedAt: "2026-12-01T00:00:00Z", isDraft: false, isPrerelease: false, releaseAssets: { totalCount: 2 } }],
    },
    ...overrides,
  };
}

describe("readGitHubSignals", () => {
  test("one query per 50 repositories, with only the fields asked for", async () => {
    const graphql = mock(async (query: string) => {
      const data: Record<string, unknown> = { rateLimit: { cost: 2, remaining: 4998 } };
      for (const match of query.matchAll(/(r\d+): repository/g)) data[match[1]] = node();
      return data;
    });
    const result = await readGitHubSignals({ graphql }, repos(SIGNAL_BATCH_SIZE + 3), none);
    expect(graphql).toHaveBeenCalledTimes(2);
    expect(result.size).toBe(SIGNAL_BATCH_SIZE + 3);
    const query = graphql.mock.calls[0][0];
    expect(query).toContain('r0: repository(owner: "octo", name: "repo-0")');
    expect(query).not.toContain("issues(");
    expect(query).not.toContain("releases(");
    expect(result.get("id-0")).toEqual({ pushedAt: Date.parse("2026-12-10T10:00:00Z") });
  });

  test("reads the newest update of each kind; none at all reads as 0", async () => {
    const graphql = mock(async () => ({ r0: node() }));
    const signals = (await readGitHubSignals({ graphql }, repos(1), all)).get("id-0")!;
    expect(signals.issuesAt).toBe(Date.parse("2026-12-10T11:00:00Z"));
    expect(signals.pullRequestsAt).toBe(0);
    expect(signals.discussionsAt).toBe(Date.parse("2026-12-09T00:00:00Z"));
    expect(signals.releases).toBeString();
  });

  test("the releases fingerprint changes with a new asset, an edit or a draft published", async () => {
    const read = async (release: Record<string, unknown>) => {
      const graphql = mock(async () => ({ r0: node({ releases: { nodes: [release] } }) }));
      return (await readGitHubSignals({ graphql }, repos(1), all)).get("id-0")!.releases;
    };
    const base = { tagName: "v1", updatedAt: "2026-12-01T00:00:00Z", isDraft: false, isPrerelease: false, releaseAssets: { totalCount: 2 } };
    const original = await read(base);
    expect(await read({ ...base })).toBe(original);
    expect(await read({ ...base, releaseAssets: { totalCount: 3 } })).not.toBe(original);
    expect(await read({ ...base, updatedAt: "2026-12-02T00:00:00Z" })).not.toBe(original);
    expect(await read({ ...base, isDraft: true })).not.toBe(original);
  });

  test("a repository GitHub cannot show is left out, the others are kept", async () => {
    const error = Object.assign(new Error("Could not resolve to a Repository with the name 'octo/repo-1'."), {
      data: { r0: node(), r1: null },
    });
    const graphql = mock(async () => { throw error; });
    const result = await readGitHubSignals({ graphql }, repos(2), all);
    expect([...result.keys()]).toEqual(["id-0"]);
  });

  test("a failed query skips its batch only", async () => {
    let call = 0;
    const graphql = mock(async (query: string) => {
      call++;
      if (call === 1) throw new Error("Something went wrong");
      const data: Record<string, unknown> = {};
      for (const match of query.matchAll(/(r\d+): repository/g)) data[match[1]] = node();
      return data;
    });
    const result = await readGitHubSignals({ graphql }, repos(SIGNAL_BATCH_SIZE + 1), none);
    expect(graphql).toHaveBeenCalledTimes(2);
    expect([...result.keys()]).toEqual([`id-${SIGNAL_BATCH_SIZE}`]);
  });

  test("a rate limit stops reading: the rest would fail the same way", async () => {
    const limited = Object.assign(new Error("API rate limit exceeded"), { status: 403, response: { headers: { "x-ratelimit-remaining": "0" } } });
    const graphql = mock(async () => { throw limited; });
    const result = await readGitHubSignals({ graphql }, repos(SIGNAL_BATCH_SIZE * 3), none);
    expect(graphql).toHaveBeenCalledTimes(1);
    expect(result.size).toBe(0);
  });
});

/**
 * Tests for the branch listing of force-push detection against a destination
 * that gives fewer branches on a page than asked for (MAX_RESPONSE_ITEMS).
 */
import { afterEach, describe, expect, test } from "bun:test";
import { runsIsolated } from "@/tests/isolated";

const isChild = runsIsolated(import.meta.path);

const { detectForcePush, fetchGiteaBranches } = isChild
  ? await import("./force-push-detection")
  : ({} as typeof import("./force-push-detection"));

const realFetch = globalThis.fetch;
let pages = 0;

const names = Array.from({ length: 60 }, (_, i) => `branch-${i + 1}`);

function serve(count: number, pageCap: number, totalHeader = true) {
  pages = 0;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    pages += 1;
    const params = new URL(String(input)).searchParams;
    const page = Number(params.get("page"));
    const size = Math.min(Number(params.get("limit")), pageCap);
    const items = names
      .slice(0, count)
      .slice((page - 1) * size, page * size)
      .map((name) => ({ name, commit: { id: `sha-${name}` } }));
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (totalHeader) headers["x-total-count"] = String(count);
    return new Response(JSON.stringify(items), { status: 200, headers });
  }) as typeof fetch;
}

const destination = { giteaUrl: "https://gitea.example.com", giteaToken: "token" };

describe.skipIf(!isChild)("branches of a destination with a lower page limit", () => {
  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  test.each([
    [60, 20, 3],
    [60, 50, 2],
    [50, 50, 1],
    [20, 20, 1],
  ])("lists all %d branches at %d per page in %d requests", async (count, pageCap, requests) => {
    serve(count, pageCap);
    const branches = await fetchGiteaBranches({ ...destination, owner: "acme", repo: "tool" });
    expect(branches.map((branch) => branch.name)).toEqual(names.slice(0, count));
    expect(pages).toBe(requests);
  });

  test("ends on a short page when the server gives no total", async () => {
    serve(60, 50, false);
    expect(await fetchGiteaBranches({ ...destination, owner: "acme", repo: "tool" })).toHaveLength(60);
    expect(pages).toBe(2);
  });

  test("detects a rewritten branch past the first page", async () => {
    serve(60, 20);
    const result = await detectForcePush({
      ...destination,
      giteaOwner: "acme",
      giteaRepo: "tool",
      octokit: {} as any,
      githubOwner: "acme",
      githubRepo: "tool",
      _deps: {
        fetchGitHubBranches: async () =>
          names.map((name) => ({ name, sha: name === "branch-45" ? "rewritten" : `sha-${name}` })),
        checkAncestry: async () => false,
      },
    });
    expect(result.affectedBranches.map((branch) => branch.name)).toEqual(["branch-45"]);
  });
});

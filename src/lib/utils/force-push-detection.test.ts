import { describe, expect, it, mock } from "bun:test";
import {
  detectForcePush,
  fetchGitHubBranches,
  checkAncestry,
  type BranchInfo,
} from "./force-push-detection";

// ---- Helpers ----

function makeOctokit(overrides: Record<string, any> = {}) {
  return {
    repos: {
      listBranches: mock(() => Promise.resolve({ data: [] })),
      compareCommits: mock(() =>
        Promise.resolve({ data: { status: "ahead" } }),
      ),
      ...overrides.repos,
    },
    paginate: mock(async (_method: any, params: any) => {
      // Default: return whatever the test wired into _githubBranches
      return overrides._githubBranches ?? [];
    }),
    ...overrides,
  } as any;
}

// ---- fetchGitHubBranches ----

describe("fetchGitHubBranches", () => {
  it("maps Octokit paginated response to BranchInfo[]", async () => {
    const octokit = makeOctokit({
      _githubBranches: [
        { name: "main", commit: { sha: "aaa" } },
        { name: "dev", commit: { sha: "bbb" } },
      ],
    });

    const result = await fetchGitHubBranches({
      octokit,
      owner: "user",
      repo: "repo",
    });

    expect(result).toEqual([
      { name: "main", sha: "aaa" },
      { name: "dev", sha: "bbb" },
    ]);
  });
});

// ---- checkAncestry ----

describe("checkAncestry", () => {
  it("returns true for fast-forward (ahead)", async () => {
    const octokit = makeOctokit({
      repos: {
        compareCommits: mock(() =>
          Promise.resolve({ data: { status: "ahead" } }),
        ),
      },
    });

    const result = await checkAncestry({
      octokit,
      owner: "user",
      repo: "repo",
      baseSha: "old",
      headSha: "new",
    });

    expect(result).toBe(true);
  });

  it("returns true for identical", async () => {
    const octokit = makeOctokit({
      repos: {
        compareCommits: mock(() =>
          Promise.resolve({ data: { status: "identical" } }),
        ),
      },
    });

    const result = await checkAncestry({
      octokit,
      owner: "user",
      repo: "repo",
      baseSha: "same",
      headSha: "same",
    });

    expect(result).toBe(true);
  });

  it("returns false for diverged", async () => {
    const octokit = makeOctokit({
      repos: {
        compareCommits: mock(() =>
          Promise.resolve({ data: { status: "diverged" } }),
        ),
      },
    });

    const result = await checkAncestry({
      octokit,
      owner: "user",
      repo: "repo",
      baseSha: "old",
      headSha: "new",
    });

    expect(result).toBe(false);
  });

  it("returns false when API returns 404 (old SHA gone)", async () => {
    const error404 = Object.assign(new Error("Not Found"), { status: 404 });
    const octokit = makeOctokit({
      repos: {
        compareCommits: mock(() => Promise.reject(error404)),
      },
    });

    const result = await checkAncestry({
      octokit,
      owner: "user",
      repo: "repo",
      baseSha: "gone",
      headSha: "new",
    });

    expect(result).toBe(false);
  });

  it("throws on transient errors (fail-open for caller)", async () => {
    const error500 = Object.assign(new Error("Internal Server Error"), { status: 500 });
    const octokit = makeOctokit({
      repos: {
        compareCommits: mock(() => Promise.reject(error500)),
      },
    });

    expect(
      checkAncestry({
        octokit,
        owner: "user",
        repo: "repo",
        baseSha: "old",
        headSha: "new",
      }),
    ).rejects.toThrow("Internal Server Error");
  });
});

// ---- detectForcePush ----
// Uses _deps injection to avoid fragile global fetch mocking.

describe("detectForcePush", () => {
  const baseArgs = {
    giteaUrl: "https://gitea.example.com",
    giteaToken: "tok",
    giteaOwner: "org",
    giteaRepo: "repo",
    githubOwner: "user",
    githubRepo: "repo",
  };

  function makeDeps(overrides: {
    giteaBranches?: BranchInfo[] | Error;
    githubBranches?: BranchInfo[] | Error;
    ancestryResult?: boolean;
    /** GitHub's default branch; unset, the lookup fails. */
    githubDefault?: string | Error;
    giteaDefault?: string | null | Error;
    ancestry?: (base: string, head: string) => boolean | Promise<boolean>;
  } = {}) {
    const githubSha = (name: string) => {
      if (overrides.githubBranches instanceof Error) throw overrides.githubBranches;
      return overrides.githubBranches?.find((b) => b.name === name)?.sha ?? null;
    };
    return {
      fetchGitHubDefaultBranch: mock(async () => {
        if (overrides.githubDefault === undefined) throw new Error("default branch unknown");
        if (overrides.githubDefault instanceof Error) throw overrides.githubDefault;
        return overrides.githubDefault;
      }) as any,
      fetchGiteaDefaultBranch: mock(async () => {
        if (overrides.giteaDefault instanceof Error) throw overrides.giteaDefault;
        return overrides.giteaDefault ?? null;
      }) as any,
      fetchGitHubBranch: mock(async ({ branch }: { branch: string }) => githubSha(branch)) as any,
      fetchGiteaBranches: mock(async () => {
        if (overrides.giteaBranches instanceof Error) throw overrides.giteaBranches;
        return overrides.giteaBranches ?? [];
      }) as any,
      fetchGitHubBranches: mock(async () => {
        if (overrides.githubBranches instanceof Error) throw overrides.githubBranches;
        return overrides.githubBranches ?? [];
      }) as any,
      checkAncestry: mock(async ({ baseSha, headSha }: { baseSha: string; headSha: string }) =>
        overrides.ancestry ? overrides.ancestry(baseSha, headSha) : (overrides.ancestryResult ?? true)
      ) as any,
    };
  }

  const dummyOctokit = {} as any;

  it("skips when Gitea has no branches (first mirror)", async () => {
    const deps = makeDeps({ giteaBranches: [] });
    const result = await detectForcePush({ ...baseArgs, octokit: dummyOctokit, _deps: deps });

    expect(result.detected).toBe(false);
    expect(result.skipped).toBe(true);
    expect(result.skipReason).toContain("No Gitea branches");
  });

  it("returns no detection when all SHAs match", async () => {
    const deps = makeDeps({
      giteaBranches: [
        { name: "main", sha: "aaa" },
        { name: "dev", sha: "bbb" },
      ],
      githubBranches: [
        { name: "main", sha: "aaa" },
        { name: "dev", sha: "bbb" },
      ],
    });

    const result = await detectForcePush({ ...baseArgs, octokit: dummyOctokit, _deps: deps });

    expect(result.detected).toBe(false);
    expect(result.skipped).toBe(false);
    expect(result.affectedBranches).toHaveLength(0);
  });

  it("detects deleted branch", async () => {
    const deps = makeDeps({
      giteaBranches: [
        { name: "main", sha: "aaa" },
        { name: "old-branch", sha: "ccc" },
      ],
      githubBranches: [{ name: "main", sha: "aaa" }],
    });

    const result = await detectForcePush({ ...baseArgs, octokit: dummyOctokit, _deps: deps });

    expect(result.detected).toBe(true);
    expect(result.affectedBranches).toHaveLength(1);
    expect(result.affectedBranches[0]).toEqual({
      name: "old-branch",
      reason: "deleted",
      giteaSha: "ccc",
      githubSha: null,
    });
  });

  it("returns no detection for fast-forward", async () => {
    const deps = makeDeps({
      giteaBranches: [{ name: "main", sha: "old-sha" }],
      githubBranches: [{ name: "main", sha: "new-sha" }],
      ancestryResult: true, // fast-forward
    });

    const result = await detectForcePush({ ...baseArgs, octokit: dummyOctokit, _deps: deps });

    expect(result.detected).toBe(false);
    expect(result.affectedBranches).toHaveLength(0);
  });

  it("detects diverged branch", async () => {
    const deps = makeDeps({
      giteaBranches: [{ name: "main", sha: "old-sha" }],
      githubBranches: [{ name: "main", sha: "rewritten-sha" }],
      ancestryResult: false, // diverged
    });

    const result = await detectForcePush({ ...baseArgs, octokit: dummyOctokit, _deps: deps });

    expect(result.detected).toBe(true);
    expect(result.affectedBranches).toHaveLength(1);
    expect(result.affectedBranches[0]).toEqual({
      name: "main",
      reason: "diverged",
      giteaSha: "old-sha",
      githubSha: "rewritten-sha",
    });
  });

  it("detects force-push when ancestry check fails (old SHA gone)", async () => {
    const deps = makeDeps({
      giteaBranches: [{ name: "main", sha: "old-sha" }],
      githubBranches: [{ name: "main", sha: "new-sha" }],
      ancestryResult: false, // checkAncestry returns false on error
    });

    const result = await detectForcePush({ ...baseArgs, octokit: dummyOctokit, _deps: deps });

    expect(result.detected).toBe(true);
    expect(result.affectedBranches).toHaveLength(1);
    expect(result.affectedBranches[0].reason).toBe("diverged");
  });

  it("skips when Gitea API returns 404", async () => {
    const { HttpError } = await import("@/lib/http-client");
    const deps = makeDeps({
      giteaBranches: new HttpError("not found", 404, "Not Found"),
    });

    const result = await detectForcePush({ ...baseArgs, octokit: dummyOctokit, _deps: deps });

    expect(result.detected).toBe(false);
    expect(result.skipped).toBe(true);
    expect(result.skipReason).toContain("not found");
  });

  it("skips when Gitea API returns server error", async () => {
    const deps = makeDeps({
      giteaBranches: new Error("HTTP 500: internal error"),
    });

    const result = await detectForcePush({ ...baseArgs, octokit: dummyOctokit, _deps: deps });

    expect(result.detected).toBe(false);
    expect(result.skipped).toBe(true);
    expect(result.skipReason).toContain("Failed to fetch Gitea branches");
  });

  it("skips when GitHub API fails", async () => {
    const deps = makeDeps({
      giteaBranches: [{ name: "main", sha: "aaa" }],
      githubBranches: new Error("rate limited"),
    });

    const result = await detectForcePush({ ...baseArgs, octokit: dummyOctokit, _deps: deps });

    expect(result.detected).toBe(false);
    expect(result.skipped).toBe(true);
    expect(result.skipReason).toContain("Failed to fetch GitHub branches");
  });

  // --- acknowledgedDeletions: suppress already-handled deleted branches ---
  //
  // Production reproduction (Simple-WP-Helpdesk, May 2026): a branch
  // deleted on GitHub remained in the Gitea mirror because gitea-mirror
  // is one-way. Every 4h sync re-detected it as "deleted" and inserted
  // a fresh "Snapshot created" job row — 7 zombies accumulated in 24h.
  // Fix: caller threads in the list of (branch, giteaSha) pairs already
  // backed up; detector suppresses matching entries.

  it("suppresses a deleted branch when acknowledged at the same giteaSha", async () => {
    const deps = makeDeps({
      giteaBranches: [
        { name: "main", sha: "aaa" },
        { name: "fix/abandoned", sha: "bbb" },
      ],
      githubBranches: [{ name: "main", sha: "aaa" }],
    });

    const result = await detectForcePush({
      ...baseArgs,
      octokit: dummyOctokit,
      acknowledgedDeletions: [{ branch: "fix/abandoned", giteaSha: "bbb" }],
      _deps: deps,
    });

    expect(result.detected).toBe(false);
    expect(result.affectedBranches).toHaveLength(0);
  });

  it("re-flags a previously-acknowledged branch if its giteaSha changed", async () => {
    // Edge case: a deleted branch was restored (Gitea picked up the
    // new history), then re-deleted. Same name but different giteaSha
    // means the acknowledged entry doesn't match — back up the new
    // state.
    const deps = makeDeps({
      giteaBranches: [
        { name: "main", sha: "aaa" },
        { name: "fix/abandoned", sha: "ccc" },
      ],
      githubBranches: [{ name: "main", sha: "aaa" }],
    });

    const result = await detectForcePush({
      ...baseArgs,
      octokit: dummyOctokit,
      acknowledgedDeletions: [{ branch: "fix/abandoned", giteaSha: "bbb" }], // stale SHA
      _deps: deps,
    });

    expect(result.detected).toBe(true);
    expect(result.affectedBranches).toHaveLength(1);
    expect(result.affectedBranches[0]).toMatchObject({
      name: "fix/abandoned",
      reason: "deleted",
      giteaSha: "ccc",
    });
  });

  it("suppresses only the acknowledged deletion when multiple deletions exist", async () => {
    const deps = makeDeps({
      giteaBranches: [
        { name: "main", sha: "aaa" },
        { name: "fix/old", sha: "bbb" },
        { name: "fix/new", sha: "ccc" },
      ],
      githubBranches: [{ name: "main", sha: "aaa" }],
    });

    const result = await detectForcePush({
      ...baseArgs,
      octokit: dummyOctokit,
      acknowledgedDeletions: [{ branch: "fix/old", giteaSha: "bbb" }],
      _deps: deps,
    });

    expect(result.detected).toBe(true);
    expect(result.affectedBranches).toHaveLength(1);
    expect(result.affectedBranches[0]?.name).toBe("fix/new");
  });

  it("treats undefined acknowledgedDeletions as empty (back-compat with callers that don't pass it)", async () => {
    const deps = makeDeps({
      giteaBranches: [
        { name: "main", sha: "aaa" },
        { name: "fix/abandoned", sha: "bbb" },
      ],
      githubBranches: [{ name: "main", sha: "aaa" }],
    });

    const result = await detectForcePush({
      ...baseArgs,
      octokit: dummyOctokit,
      // acknowledgedDeletions omitted
      _deps: deps,
    });

    expect(result.detected).toBe(true);
    expect(result.affectedBranches[0]?.reason).toBe("deleted");
  });

  it("does not suppress diverged branches via the acknowledgedDeletions list", async () => {
    // The suppression list is specifically for `reason: "deleted"`.
    // A divergence at the same name + matching old giteaSha (an
    // impossible-in-practice combination, but be explicit about the
    // boundary) must still report.
    const deps = makeDeps({
      giteaBranches: [{ name: "main", sha: "aaa" }],
      githubBranches: [{ name: "main", sha: "rewritten" }],
      ancestryResult: false,
    });

    const result = await detectForcePush({
      ...baseArgs,
      octokit: dummyOctokit,
      acknowledgedDeletions: [{ branch: "main", giteaSha: "aaa" }],
      _deps: deps,
    });

    expect(result.detected).toBe(true);
    expect(result.affectedBranches[0]?.reason).toBe("diverged");
  });
});

// --- metadata-state round-trip for the new acknowledgedDeletions field ---

describe("detectForcePush: deleted branches already merged (#657)", () => {
  const baseArgs = {
    giteaUrl: "https://gitea.example.com",
    giteaToken: "tok",
    giteaOwner: "org",
    giteaRepo: "repo",
    githubOwner: "user",
    githubRepo: "repo",
    octokit: {} as any,
  };
  const deps = (over: Record<string, unknown> = {}) => ({
    fetchGiteaBranches: mock(async () => [
      { name: "main", sha: "m1" },
      { name: "feature-merged", sha: "f1" },
      { name: "feature-squashed", sha: "s1" },
    ]) as any,
    fetchGitHubBranches: mock(async () => [{ name: "main", sha: "m2" }]) as any,
    fetchGitHubDefaultBranch: mock(async () => "main") as any,
    // main moved from m1 to m2 by fast-forward; f1 is in main, s1 is not.
    checkAncestry: mock(async ({ baseSha }: { baseSha: string }) => baseSha === "m1" || baseSha === "f1") as any,
    ...over,
  });

  it("does not count a deleted branch whose last commit is on the default branch", async () => {
    const d = deps();
    const result = await detectForcePush({ ...baseArgs, _deps: d });

    expect(result.detected).toBe(true);
    expect(result.affectedBranches.map((b) => b.name)).toEqual(["feature-squashed"]);
    expect(result.mergedDeletions).toEqual([{ branch: "feature-merged", giteaSha: "f1" }]);
    expect(d.checkAncestry).toHaveBeenCalledWith(expect.objectContaining({ baseSha: "f1", headSha: "m2" }));
  });

  it("nothing is detected when every deletion was merged", async () => {
    const d = deps({
      fetchGiteaBranches: mock(async () => [{ name: "main", sha: "m2" }, { name: "feature-merged", sha: "f1" }]) as any,
    });
    const result = await detectForcePush({ ...baseArgs, _deps: d });

    expect(result.detected).toBe(false);
    expect(result.affectedBranches).toEqual([]);
    expect(result.mergedDeletions).toEqual([{ branch: "feature-merged", giteaSha: "f1" }]);
  });

  it("counts every deletion when the default branch cannot be found", async () => {
    const d = deps({ fetchGitHubDefaultBranch: mock(async () => { throw new Error("rate limited"); }) as any });
    const result = await detectForcePush({ ...baseArgs, _deps: d });

    expect(result.affectedBranches.map((b) => b.name).sort()).toEqual(["feature-merged", "feature-squashed"]);
    expect(result.mergedDeletions).toEqual([]);
  });

  it("counts a deletion whose merge check fails", async () => {
    const d = deps({
      checkAncestry: mock(async ({ baseSha }: { baseSha: string }) => {
        if (baseSha === "f1") throw new Error("502");
        return baseSha === "m1";
      }) as any,
    });
    const result = await detectForcePush({ ...baseArgs, _deps: d });

    expect(result.affectedBranches.map((b) => b.name).sort()).toEqual(["feature-merged", "feature-squashed"]);
  });

  it("asks for the default branch only when something was deleted", async () => {
    const d = deps({ fetchGiteaBranches: mock(async () => [{ name: "main", sha: "m2" }]) as any });
    await detectForcePush({ ...baseArgs, _deps: d });
    expect(d.fetchGitHubDefaultBranch).not.toHaveBeenCalled();
  });
});

describe("detectForcePush: default branch only (#657)", () => {
  const baseArgs = {
    giteaUrl: "https://gitea.example.com",
    giteaToken: "tok",
    giteaOwner: "org",
    giteaRepo: "repo",
    githubOwner: "user",
    githubRepo: "repo",
    octokit: {} as any,
    branches: "default" as const,
  };
  const github: Record<string, string> = { main: "m2", wip: "w2" };
  const deps = (over: Record<string, unknown> = {}) => ({
    fetchGiteaBranches: mock(async () => [
      { name: "main", sha: "m1" },
      { name: "wip", sha: "w1" },
      { name: "gone", sha: "g1" },
    ]) as any,
    fetchGitHubBranches: mock(async () => {
      throw new Error("must not list every branch");
    }) as any,
    fetchGitHubDefaultBranch: mock(async () => "main") as any,
    fetchGiteaDefaultBranch: mock(async () => "main") as any,
    fetchGitHubBranch: mock(async ({ branch }: { branch: string }) => github[branch] ?? null) as any,
    // wip and main were both force-pushed.
    checkAncestry: mock(async () => false) as any,
    ...over,
  });

  it("only the default branch counts; other rewrites and deletions are ignored", async () => {
    const d = deps();
    const result = await detectForcePush({ ...baseArgs, _deps: d });

    expect(result.detected).toBe(true);
    expect(result.affectedBranches).toEqual([{ name: "main", reason: "diverged", giteaSha: "m1", githubSha: "m2" }]);
    expect(d.fetchGitHubBranches).not.toHaveBeenCalled();
    expect(d.fetchGitHubBranch.mock.calls.map((call: any[]) => call[0].branch)).toEqual(["main"]);
  });

  it("a fast-forward of the default branch is nothing, whatever happened elsewhere", async () => {
    const d = deps({ checkAncestry: mock(async ({ baseSha }: { baseSha: string }) => baseSha === "m1") as any });
    const result = await detectForcePush({ ...baseArgs, _deps: d });

    expect(result.detected).toBe(false);
    expect(result.affectedBranches).toEqual([]);
  });

  it("keeps watching the mirror's old default branch after GitHub's default moved", async () => {
    // GitHub's default is now trunk; master, the mirror's default, was deleted.
    const branches: Record<string, string> = { trunk: "t1" };
    const d = deps({
      fetchGiteaBranches: mock(async () => [{ name: "master", sha: "x1" }, { name: "trunk", sha: "t1" }]) as any,
      fetchGitHubDefaultBranch: mock(async () => "trunk") as any,
      fetchGiteaDefaultBranch: mock(async () => "master") as any,
      fetchGitHubBranch: mock(async ({ branch }: { branch: string }) => branches[branch] ?? null) as any,
    });

    const lost = await detectForcePush({ ...baseArgs, _deps: d });
    expect(lost.affectedBranches).toEqual([{ name: "master", reason: "deleted", giteaSha: "x1", githubSha: null }]);

    // master's last commit is on trunk: nothing lost.
    d.checkAncestry = mock(async () => true) as any;
    const merged = await detectForcePush({ ...baseArgs, _deps: d });
    expect(merged.detected).toBe(false);
    expect(merged.mergedDeletions).toEqual([{ branch: "master", giteaSha: "x1" }]);
  });

  it("still watches GitHub's default branch when Gitea cannot say its own", async () => {
    const d = deps({ fetchGiteaDefaultBranch: mock(async () => { throw new Error("500"); }) as any });
    const result = await detectForcePush({ ...baseArgs, _deps: d });
    expect(result.affectedBranches.map((b) => b.name)).toEqual(["main"]);
  });

  it("skips detection when GitHub cannot say the default branch", async () => {
    const d = deps({ fetchGitHubDefaultBranch: mock(async () => { throw new Error("rate limited"); }) as any });
    const result = await detectForcePush({ ...baseArgs, _deps: d });

    expect(result.skipped).toBe(true);
    expect(result.detected).toBe(false);
  });
});

describe("metadata-state acknowledgedDeletions persistence", () => {
  it("parse → mutate → serialize → parse round-trips entries cleanly", async () => {
    const {
      parseRepositoryMetadataState,
      serializeRepositoryMetadataState,
      createDefaultMetadataState,
    } = await import("../metadata-state");

    const state = createDefaultMetadataState();
    state.acknowledgedDeletions.push(
      { branch: "fix/abandoned", giteaSha: "bbb" },
      { branch: "fix/other", giteaSha: "ccc" },
    );

    const reparsed = parseRepositoryMetadataState(
      serializeRepositoryMetadataState(state),
    );

    expect(reparsed.acknowledgedDeletions).toEqual([
      { branch: "fix/abandoned", giteaSha: "bbb" },
      { branch: "fix/other", giteaSha: "ccc" },
    ]);
  });

  it("defaults acknowledgedDeletions to [] for legacy metadata blobs", async () => {
    const { parseRepositoryMetadataState } = await import("../metadata-state");

    // Metadata that predates this field — no acknowledgedDeletions key
    const legacy = JSON.stringify({
      components: {
        releases: true,
        issues: false,
        pullRequests: false,
        labels: false,
        milestones: false,
      },
      lastSyncedAt: "2026-05-01T00:00:00Z",
    });

    expect(parseRepositoryMetadataState(legacy).acknowledgedDeletions).toEqual([]);
  });

  it("drops malformed acknowledged entries without throwing", async () => {
    const { parseRepositoryMetadataState } = await import("../metadata-state");

    const malformed = JSON.stringify({
      components: {},
      acknowledgedDeletions: [
        { branch: "good", giteaSha: "abc" },
        { branch: 42, giteaSha: "abc" }, // bad type
        null,
        { branch: "missing-sha" },
      ],
    });

    expect(parseRepositoryMetadataState(malformed).acknowledgedDeletions).toEqual([
      { branch: "good", giteaSha: "abc" },
    ]);
  });
});

import { describe, test, expect, mock, beforeEach, afterEach } from "bun:test";
import { repoStatusEnum } from "@/types/Repository";
import {
  clearAllRateLimits,
  markRateLimited,
  rateLimitGateKey,
} from "@/lib/rate-limit-gate";
import { moveInQueue, queuedRepositories } from "@/lib/repository-queue";
import type { Repository } from "./db/schema";

// ---------------------------------------------------------------------------
// Isolated behavioral suite for public-only sources (WP4).
//
// The scheduler reads and writes the db through drizzle and talks to every
// enabled source through the source provider; exercising the real module
// needs process-wide module mocks, which (like
// gitea-org-mirror-destination.test.ts) would poison other test files. So
// this file re-runs itself in an isolated child process where the mocks are
// safely contained.
// ---------------------------------------------------------------------------
const CHILD_FLAG = "SCHEDULER_PUBLIC_SOURCE_ISOLATED";
const isChild = !!process.env[CHILD_FLAG];

if (!isChild) {
  test("public-only scheduled sync — isolated child suite", () => {
    const res = Bun.spawnSync({
      cmd: [process.execPath, "test", import.meta.path],
      env: { ...process.env, [CHILD_FLAG]: "1" },
      stdout: "pipe",
      stderr: "pipe",
    });
    if (res.exitCode !== 0) {
      console.error(res.stdout.toString());
      console.error(res.stderr.toString());
    }
    expect(res.exitCode).toBe(0);
  }, 60_000);
}

describe("Scheduler Service - Ignored Repository Handling", () => {
  test("should skip repositories with 'ignored' status", async () => {
    // Create a repository with ignored status
    const ignoredRepo: Partial<Repository> = {
      id: "ignored-repo-id",
      name: "ignored-repo",
      fullName: "user/ignored-repo",
      status: repoStatusEnum.parse("ignored"),
      userId: "user-id",
    };

    // Mock the scheduler logic that checks repository status
    const shouldMirrorRepository = (repo: Partial<Repository>): boolean => {
      // Skip ignored repositories
      if (repo.status === "ignored") {
        return false;
      }
      
      // Skip recently mirrored repositories
      if (repo.status === "synced" || repo.status === "mirrored") {
        const lastUpdated = repo.updatedAt;
        if (lastUpdated && Date.now() - lastUpdated.getTime() < 3600000) {
          return false; // Skip if mirrored within last hour
        }
      }
      
      return true;
    };

    // Test that ignored repository is skipped
    expect(shouldMirrorRepository(ignoredRepo)).toBe(false);
    
    // Test that non-ignored repository is not skipped
    const activeRepo: Partial<Repository> = {
      ...ignoredRepo,
      status: repoStatusEnum.parse("imported"),
    };
    expect(shouldMirrorRepository(activeRepo)).toBe(true);
    
    // Test that recently synced repository is skipped
    const recentlySyncedRepo: Partial<Repository> = {
      ...ignoredRepo,
      status: repoStatusEnum.parse("synced"),
      updatedAt: new Date(),
    };
    expect(shouldMirrorRepository(recentlySyncedRepo)).toBe(false);
    
    // Test that old synced repository is not skipped
    const oldSyncedRepo: Partial<Repository> = {
      ...ignoredRepo,
      status: repoStatusEnum.parse("synced"),
      updatedAt: new Date(Date.now() - 7200000), // 2 hours ago
    };
    expect(shouldMirrorRepository(oldSyncedRepo)).toBe(true);
  });

  test("auto-mirror filter respects autoMirror and autoMirrorStarred independently", () => {
    // Mirrors the inline filter at scheduler-service.ts L228-233 / L609-614:
    // a repo is "starred from another owner" iff isStarred && owner !== githubOwner.
    // Such repos are gated by autoMirrorStarred; everything else is gated by autoMirror.
    const githubOwner = "Alice".toLowerCase();
    const filterRepos = (
      repos: Array<{ name: string; isStarred: boolean; owner: string }>,
      autoMirror: boolean,
      autoMirrorStarred: boolean,
    ) =>
      repos.filter(repo => {
        const isStarredFromOther = repo.isStarred && repo.owner.toLowerCase() !== githubOwner;
        return isStarredFromOther ? autoMirrorStarred : autoMirror;
      });

    // "ALICE" tests case-insensitive owner match — GitHub usernames are case-insensitive,
    // so a self-starred repo stored with different casing must still count as owned.
    const repos = [
      { name: "owned-repo", isStarred: false, owner: "alice" },
      { name: "self-starred", isStarred: true, owner: "ALICE" },
      { name: "starred-from-bob", isStarred: true, owner: "bob" },
    ];

    // Both off: nothing mirrors
    expect(filterRepos(repos, false, false).map(r => r.name)).toEqual([]);

    // Only autoMirror: owned + self-starred, not third-party stars
    expect(filterRepos(repos, true, false).map(r => r.name)).toEqual([
      "owned-repo",
      "self-starred",
    ]);

    // Only autoMirrorStarred: just third-party stars (the bug fix — used to be empty)
    expect(filterRepos(repos, false, true).map(r => r.name)).toEqual([
      "starred-from-bob",
    ]);

    // Both on: everything
    expect(filterRepos(repos, true, true).map(r => r.name)).toEqual([
      "owned-repo",
      "self-starred",
      "starred-from-bob",
    ]);
  });

  test("auto-start gate: enabled=true → should start, enabled=false → should not start even with mirrorInterval", () => {
    // Mirror the gate logic from checkAutoStartConfiguration / performInitialAutoStart.
    // The enabled flag is the single authoritative signal; a configured
    // mirrorInterval is a timing detail and must not bypass a disabled toggle.
    const shouldAutoStart = (scheduleConfig?: { enabled?: boolean }) =>
      scheduleConfig?.enabled === true;

    expect(shouldAutoStart({ enabled: true })).toBe(true);
    expect(shouldAutoStart({ enabled: false })).toBe(false);
    expect(shouldAutoStart({})).toBe(false);
    expect(shouldAutoStart(undefined)).toBe(false);

    // Simulating: user disabled scheduling but has a mirrorInterval configured.
    // The old code checked `scheduleEnabled || hasMirrorInterval`; the fix
    // ensures only the enabled flag is checked.
    const configWithIntervalButDisabled = {
      scheduleConfig: { enabled: false },
      giteaConfig: { mirrorInterval: "8h" },
    };
    expect(shouldAutoStart(configWithIntervalButDisabled.scheduleConfig)).toBe(false);
  });

  test("should validate all repository status enum values", () => {
    const validStatuses = [
      "imported",
      "mirroring",
      "mirrored",
      "syncing",
      "synced",
      "failed",
      "skipped",
      "ignored",
      "deleting",
      "deleted"
    ];

    validStatuses.forEach(status => {
      expect(() => repoStatusEnum.parse(status)).not.toThrow();
    });

    // Test invalid status
    expect(() => repoStatusEnum.parse("invalid-status")).toThrow();
  });
});

// ---------------------------------------------------------------------------
// Child-process mocks and behavioral tests (see the banner at the top).
// ---------------------------------------------------------------------------

const repositoriesTable = { __table: "repositories" } as any;
const organizationsTable = { __table: "organizations" } as any;
const configsTable = { __table: "configs" } as any;

let configRows: any[] = [];
let orgRows: any[] = [];
let repoRows: any[] = [];
// Rows the unprojected repository selects return: the auto-mirror and sync
// pools. Empty for the discovery scenarios, filled by the rate limit ones.
let poolRows: any[] = [];
let orgUpdates: Array<Record<string, any>> = [];
let configUpdates: Array<Record<string, any>> = [];
let repoUpdates: Array<Record<string, any>> = [];
// Mirrors the run asked to have made private, and how often it checked the
// repositories it does not sync (GHSA-xwcj-2r6m-pxrh).
let lockedMirrors: string[] = [];
let unsyncedMirrorChecks = 0;
let repoInsertAttempts = 0;

const publicOnlySource = {
  id: "source-public",
  userId: "user-1",
  name: "GitHub (public orgs)",
  provider: "github",
  url: "https://github.com",
  username: "",
  token: "",
  enabled: true,
  createdAt: new Date(0),
  updatedAt: new Date(0),
};

// A token source: personal and starred discovery run for it. Only the tests
// that exercise those paths add it to sourceRows.
const personalSource = {
  id: "source-personal",
  userId: "user-1",
  name: "GitHub (token)",
  provider: "github",
  url: "https://github.com",
  username: "majmcccloud",
  token: "encrypted-token",
  enabled: true,
  createdAt: new Date(0),
  updatedAt: new Date(0),
};

// What listSources returns; reset to the public-only source before each test.
let sourceRows: any[] = [publicOnlySource];

// Personal and starred listings, empty by default so the public-only
// scenarios never see them (those tests assert listRepositories is not called).
let personalRepoListings: any[] = [];
let starredRepoListings: any[] = [];
// Like the real providers, the listing reports everything it returned before
// the selection rules, which is how the scheduler notices repositories that
// turned private.
const mockListRepositories = mock(async (_config?: any, options?: any) => {
  await options?.onListed?.(personalRepoListings, { complete: true });
  return personalRepoListings;
});
const mockListStarredRepositories = mock(async () => starredRepoListings);
const mockIsRepositoryStarred = mock(async (_owner: string, _name: string) => false);
const orgRepoListings = new Map<string, any[]>();
const mockListOrganizationRepositories = mock(async (name: string) =>
  orgRepoListings.get(name) ?? []
);
const mockMirrorRepositoryToDestination = mock(async () => {});
const mockSyncRepositoryOnDestination = mock(async () => {});
const planEverything = async ({ rows }: { rows: any[] }) => ({
  toSync: rows.map((repo) => ({ repo, plan: { steps: new Set(["code", "other"]) }, full: true })),
  skipped: [] as any[],
});
const mockPlanChangedRepositories = mock(planEverything);
const mockCreateSourceProviderFromSource = mock((source?: any) => ({
  connection: { token: source?.token ?? "" },
  isRepositoryStarred: mockIsRepositoryStarred,
  listRepositories: mockListRepositories,
  listStarredRepositories: mockListStarredRepositories,
  listOrganizationRepositories: mockListOrganizationRepositories,
}));
// The "New repository discovered" notification is fire-and-forget; the child
// suite only asserts that discovery hands the imported repositories over.
const mockTriggerNewRepositoriesNotification = mock(async (_params: Record<string, unknown>) => {});

// A where() result that can also be awaited after .limit(n), as the boot
// auto-start's "already mirrored?" check does.
function withLimit(rows: any[]) {
  return Object.assign(Promise.resolve(rows), {
    limit: (n: number) => Promise.resolve(rows.slice(0, n)),
  });
}

if (isChild) {
  mock.module("@/lib/db", () => {
    const mockDb = {
      // Projection selects (existing-key lookups, stuck-status recovery)
      // see the in-memory rows; full selects feed the mirror/sync pools,
      // which stay empty in these scenarios.
      select: (fields?: any) => ({
        from: (table: any) => ({
          where: (_cond: any) => {
            if (table === configsTable) return withLimit(configRows);
            if (table === organizationsTable) return withLimit(orgRows);
            if (table === repositoriesTable) {
              return withLimit(fields ? repoRows : poolRows);
            }
            return withLimit([]);
          },
        }),
      }),
      insert: (table: any) => ({
        values: (rows: any) => ({
          // Simulates the uniq (userId, sourceId, normalizedFullName) index
          // behind onConflictDoNothing: conflicting rows are dropped.
          onConflictDoNothing: () => {
            if (table === repositoriesTable) {
              repoInsertAttempts++;
              const keys = new Set(
                repoRows.map((r) => `${r.userId}|${r.sourceId}|${r.normalizedFullName}`)
              );
              for (const row of Array.isArray(rows) ? rows : [rows]) {
                const key = `${row.userId}|${row.sourceId}|${row.normalizedFullName}`;
                if (!keys.has(key)) {
                  repoRows.push(row);
                  keys.add(key);
                }
              }
            }
            return Promise.resolve();
          },
        }),
      }),
      update: (table: any) => ({
        set: (data: any) => ({
          where: (_cond: any) => {
            if (table === organizationsTable) orgUpdates.push(data);
            if (table === configsTable) configUpdates.push(data);
            if (table === repositoriesTable) repoUpdates.push(data);
            return Promise.resolve();
          },
        }),
      }),
    };
    return {
      db: mockDb,
      configs: configsTable,
      repositories: repositoriesTable,
      organizations: organizationsTable,
      users: {},
      events: {},
      mirrorJobs: {},
      sessions: {},
      accounts: {},
      ssoProviders: {},
    };
  });

  mock.module("@/lib/sources", () => ({
    listSources: mock(async (userId: string) =>
      sourceRows.filter((source) => source.userId === userId)
    ),
    ensureSourcesFromConfig: mock(async () => {}),
    decryptSourceToken: (token: string | null | undefined) => token ?? "",
    findSourceForRepository: () => null,
    findSourceForOrganization: (
      org: { sourceId?: string | null },
      list: any[]
    ) => (org.sourceId ? list.find((source) => source.id === org.sourceId) ?? null : null),
    resolveGitHubApiBaseUrl: (url: string | null | undefined) => {
      const trimmed = url?.trim().replace(/\/+$/, "") ?? "";
      if (!trimmed || trimmed === "https://github.com") return undefined;
      return `${trimmed}/api/v3`;
    },
  }));

  mock.module("@/lib/source-providers", () => ({
    createSourceProviderFromSource: mockCreateSourceProviderFromSource,
    resolveSourceProviderKind: () => "github",
  }));

  // The destination side has its own tests (mirror-privacy.test.ts).
  mock.module("@/lib/mirror-privacy", () => ({
    lockMirrorOfPrivateSource: mock(async ({ repository }: any) => {
      lockedMirrors.push(repository.mirroredLocation);
      return "made-private";
    }),
    recheckMirrorsOfPrivateSources: mock(async () => {
      unsyncedMirrorChecks++;
    }),
  }));

  // Planning has its own tests (scheduled-change-detection.test.ts). By
  // default everything syncs in full, as before #740.
  mock.module("@/lib/scheduled-change-detection", () => ({
    planChangedRepositories: mockPlanChangedRepositories,
  }));

  mock.module("@/lib/mirror-dispatch", () => ({
    mirrorRepositoryToDestination: mockMirrorRepositoryToDestination,
    syncRepositoryOnDestination: mockSyncRepositoryOnDestination,
  }));

  mock.module("@/lib/notification-service", () => ({
    triggerNewRepositoriesNotification: mockTriggerNewRepositoriesNotification,
    triggerJobNotification: mock(async () => {}),
    sendNotification: mock(async () => {}),
    testNotification: mock(async () => ({ success: true })),
  }));
}

const { schedulerLoop, startSchedulerService, stopSchedulerService } = isChild
  ? await import("@/lib/scheduler-service")
  : { schedulerLoop: undefined as any, startSchedulerService: undefined as any, stopSchedulerService: undefined as any };
// Which sources were listed lately is kept in memory; each test starts clean.
const { forgetVisibilityChecks } = isChild
  ? await import("@/lib/source-visibility")
  : { forgetVisibilityChecks: () => {} };

function makeSchedulerConfig(): any {
  return {
    id: "config-1",
    userId: "user-1",
    isActive: true,
    githubConfig: { token: "" },
    giteaConfig: { url: "https://gitea.test", token: "gitea-token" },
    scheduleConfig: { enabled: true, interval: "1h" },
  };
}

function makeOrgRow(overrides: Record<string, any> = {}): any {
  return {
    id: "org-pinned",
    userId: "user-1",
    configId: "config-1",
    name: "pinned-org",
    normalizedName: "pinned-org",
    avatarUrl: "",
    membershipRole: "member",
    isIncluded: true,
    sourceId: "source-public",
    mirrorOverrides: { skipForks: true },
    status: "imported",
    repositoryCount: 1,
    createdAt: new Date(0),
    updatedAt: new Date(0),
    ...overrides,
  };
}

function makeGitRepo(name: string, overrides: Record<string, any> = {}): any {
  return {
    name,
    fullName: `pinned-org/${name}`,
    url: `https://github.com/pinned-org/${name}`,
    cloneUrl: `https://github.com/pinned-org/${name}.git`,
    owner: "pinned-org",
    organization: "pinned-org",
    isPrivate: false,
    isForked: false,
    hasIssues: true,
    isStarred: false,
    isArchived: false,
    size: 0,
    hasLFS: false,
    hasSubmodules: false,
    defaultBranch: "main",
    visibility: "public",
    status: "imported",
    isDisabled: false,
    importedAt: new Date(0),
    createdAt: new Date(0),
    updatedAt: new Date(0),
    ...overrides,
  };
}

describe.skipIf(!isChild)("Scheduler public-only sources (WP4)", () => {
  let originalConsoleLog: typeof console.log;
  let originalConsoleDebug: typeof console.debug;
  let originalConsoleError: typeof console.error;
  let consoleLines: string[];

  beforeEach(() => {
    originalConsoleLog = console.log;
    originalConsoleDebug = console.debug;
    originalConsoleError = console.error;
    consoleLines = [];
    console.log = mock((...args: unknown[]) => {
      consoleLines.push(args.map((arg) => (typeof arg === "string" ? arg : String(arg))).join(" "));
    }) as any;
    // Discovery details are logged at debug (#603).
    console.debug = mock((...args: unknown[]) => {
      consoleLines.push(args.map((arg) => (typeof arg === "string" ? arg : String(arg))).join(" "));
    }) as any;
    console.error = mock((...args: unknown[]) => {
      consoleLines.push(args.map((arg) => (typeof arg === "string" ? arg : String(arg))).join(" "));
    }) as any;

    configRows = [makeSchedulerConfig()];
    orgRows = [
      makeOrgRow(),
      makeOrgRow({
        id: "org-unpinned",
        name: "unpinned-org",
        normalizedName: "unpinned-org",
        sourceId: null,
        mirrorOverrides: null,
      }),
    ];
    repoRows = [];
    poolRows = [];
    orgUpdates = [];
    configUpdates = [];
    repoUpdates = [];
    lockedMirrors = [];
    unsyncedMirrorChecks = 0;
    repoInsertAttempts = 0;
    clearAllRateLimits();
    orgRepoListings.clear();
    sourceRows = [publicOnlySource];
    personalRepoListings = [];
    starredRepoListings = [];
    mockListRepositories.mockClear();
    mockListStarredRepositories.mockClear();
    mockListOrganizationRepositories.mockClear();
    mockCreateSourceProviderFromSource.mockClear();
    mockTriggerNewRepositoriesNotification.mockClear();
  });

  afterEach(() => {
    console.log = originalConsoleLog;
    console.debug = originalConsoleDebug;
    console.error = originalConsoleError;
  });

  test("a destination-only config runs the scheduled sync instead of skipping it", async () => {
    orgRepoListings.set("pinned-org", [makeGitRepo("existing")]);

    await schedulerLoop();

    expect(consoleLines.some((line) => line.includes("[Scheduler] Running scheduled sync for user user-1"))).toBe(true);
    expect(consoleLines.some((line) => line.includes("Skipping sync for user user-1"))).toBe(false);
    expect(mockListOrganizationRepositories).toHaveBeenCalledWith("pinned-org");
  });

  test("personal discovery is skipped for public-only sources while pinned organizations are re-discovered", async () => {
    orgRepoListings.set("pinned-org", [makeGitRepo("existing")]);

    await schedulerLoop();

    expect(mockListRepositories).not.toHaveBeenCalled();
    expect(mockListStarredRepositories).not.toHaveBeenCalled();
    expect(consoleLines.some((line) => line.includes("public-only source: skipping personal discovery"))).toBe(true);
    expect(mockListOrganizationRepositories).toHaveBeenCalledTimes(1);
    expect(mockListOrganizationRepositories).toHaveBeenCalledWith("pinned-org");
    expect(mockListOrganizationRepositories).not.toHaveBeenCalledWith("unpinned-org");
  });

  test("re-discovery imports newly published org repos once and never duplicates them", async () => {
    repoRows.push({
      userId: "user-1",
      sourceId: "source-public",
      name: "existing",
      fullName: "pinned-org/existing",
      normalizedFullName: "pinned-org/existing",
      organization: "pinned-org",
      status: "imported",
    });
    orgRepoListings.set("pinned-org", [
      makeGitRepo("existing"),
      makeGitRepo("newly-published"),
      makeGitRepo("some-fork", { isForked: true }),
    ]);

    await schedulerLoop();

    const orgRepoNames = repoRows
      .filter((row) => row.normalizedFullName?.startsWith("pinned-org/"))
      .map((row) => row.name);
    expect(orgRepoNames).toEqual(["existing", "newly-published"]);
    expect(orgUpdates.some((data) => data.repositoryCount === 3)).toBe(true);

    // The "New repository discovered" notification covers only the repositories
    // this pass actually imported, grouped per organization.
    expect(mockTriggerNewRepositoriesNotification).toHaveBeenCalledTimes(1);
    expect(mockTriggerNewRepositoriesNotification.mock.calls[0][0]).toMatchObject({
      userId: "user-1",
      kind: "organization",
      groupLabel: "pinned-org",
      repositoryNames: ["pinned-org/newly-published"],
    });

    const attemptsAfterFirstRun = repoInsertAttempts;
    expect(attemptsAfterFirstRun).toBeGreaterThan(0);

    await schedulerLoop();

    const orgRepoNamesAfterSecondRun = repoRows
      .filter((row) => row.normalizedFullName?.startsWith("pinned-org/"))
      .map((row) => row.name);
    expect(orgRepoNamesAfterSecondRun).toEqual(["existing", "newly-published"]);
    // Nothing new on the second run, so discovery does not even attempt an
    // insert: already-tracked repositories are filtered out by identity
    // before the write, not dropped by the unique index afterwards.
    expect(repoInsertAttempts).toBe(attemptsAfterFirstRun);
  });

  test("re-discovery does not add a second row for a repository the user already tracks under another source on the same host", async () => {
    // Imported earlier through a personal token source on github.com, so it
    // has a different sourceId than the pinned public-only source.
    repoRows.push({
      userId: "user-1",
      sourceId: "source-personal",
      name: "shared",
      fullName: "pinned-org/shared",
      normalizedFullName: "pinned-org/shared",
      organization: "pinned-org",
      sourceProvider: "github",
      sourceUrl: "https://github.com",
      status: "mirrored",
    });
    orgRepoListings.set("pinned-org", [makeGitRepo("shared"), makeGitRepo("fresh")]);

    await schedulerLoop();

    const sharedRows = repoRows.filter((row) => row.normalizedFullName === "pinned-org/shared");
    expect(sharedRows).toHaveLength(1);
    expect(sharedRows[0].sourceId).toBe("source-personal");
    expect(repoRows.some((row) => row.normalizedFullName === "pinned-org/fresh")).toBe(true);
    expect(consoleLines.some((line) => line.includes("already tracked") && line.includes("pinned-org"))).toBe(true);
  });

  test("auto-imported repositories notify once per owner and once for all stars", async () => {
    // The personal auto-import path groups by owner: the user's own
    // repositories carry no organization and fall back to the owner name.
    // Starred repositories are the exception - their owners are arbitrary, so
    // every star shares a single notification instead of one per owner.
    sourceRows = [personalSource];
    orgRows = [];
    configRows = [
      { ...makeSchedulerConfig(), githubConfig: { token: "encrypted-token", includeStarred: true } },
    ];
    personalRepoListings = [
      makeGitRepo("own-alpha", { owner: "majmcccloud", organization: null, fullName: "majmcccloud/own-alpha" }),
      makeGitRepo("own-beta", { owner: "majmcccloud", organization: null, fullName: "majmcccloud/own-beta" }),
    ];
    starredRepoListings = [
      makeGitRepo("starred-gamma", {
        owner: "other-org",
        organization: "other-org",
        fullName: "other-org/starred-gamma",
        isStarred: true,
      }),
      makeGitRepo("starred-delta", {
        owner: "another-user",
        organization: null,
        fullName: "another-user/starred-delta",
        isStarred: true,
      }),
    ];

    await schedulerLoop();

    expect(mockListRepositories).toHaveBeenCalledTimes(1);
    expect(mockListStarredRepositories).toHaveBeenCalledTimes(1);
    expect(repoRows.some((row) => row.normalizedFullName === "majmcccloud/own-beta")).toBe(true);

    const calls = mockTriggerNewRepositoriesNotification.mock.calls.map(([args]) => args);
    expect(calls).toHaveLength(2);
    expect(calls).toContainEqual(
      expect.objectContaining({
        userId: "user-1",
        kind: "own",
        groupLabel: "majmcccloud",
        repositoryNames: ["majmcccloud/own-alpha", "majmcccloud/own-beta"],
      })
    );
    expect(calls).toContainEqual(
      expect.objectContaining({
        userId: "user-1",
        kind: "starred",
        repositoryNames: ["other-org/starred-gamma", "another-user/starred-delta"],
      })
    );
  });

  describe("own repositories that were unstarred (#845)", () => {
    const own = (overrides: Record<string, any> = {}) =>
      makeGitRepo("app", { owner: "me", organization: null, fullName: "me/app", ...overrides });
    const starFlagUpdates = () => repoUpdates.filter((data) => "isStarred" in data);

    beforeEach(() => {
      sourceRows = [personalSource];
      orgRows = [];
      configRows = [
        { ...makeSchedulerConfig(), githubConfig: { token: "encrypted-token", includeStarred: true } },
      ];
      repoRows = [
        {
          id: "repo-app",
          userId: "user-1",
          sourceId: "source-personal",
          fullName: "me/app",
          normalizedFullName: "me/app",
          sourceProvider: "github",
          sourceUrl: "https://github.com",
          isStarred: true,
          status: "ignored",
        },
      ];
      personalRepoListings = [own()];
      mockIsRepositoryStarred.mockClear();
      mockIsRepositoryStarred.mockImplementation(async () => false);
      mockListStarredRepositories.mockImplementation(async () => starredRepoListings);
    });

    test("the star flag is cleared once the source confirms the star is gone", async () => {
      await schedulerLoop();

      expect(mockIsRepositoryStarred).toHaveBeenCalledWith("me", "app");
      expect(starFlagUpdates()).toEqual([expect.objectContaining({ isStarred: false })]);
      expect(repoInsertAttempts).toBe(0);
    });

    test("a repository still in the star listing keeps its flag, whatever its size", async () => {
      configRows[0].githubConfig.starredMaxSizeMb = 1;
      starredRepoListings = [own({ isStarred: true, size: 500_000 })];

      await schedulerLoop();

      expect(mockIsRepositoryStarred).not.toHaveBeenCalled();
      expect(starFlagUpdates()).toEqual([]);
    });

    test("a star the listing left out but the source still reports keeps the flag", async () => {
      mockIsRepositoryStarred.mockImplementation(async () => true);

      await schedulerLoop();

      expect(starFlagUpdates()).toEqual([]);
    });

    test("a failed star listing changes nothing", async () => {
      mockListStarredRepositories.mockImplementation(async () => {
        throw new Error("listing failed");
      });

      await schedulerLoop();

      expect(starFlagUpdates()).toEqual([]);
    });

    test("a failed star check changes nothing", async () => {
      mockIsRepositoryStarred.mockImplementation(async () => {
        throw new Error("check failed");
      });

      await schedulerLoop();

      expect(starFlagUpdates()).toEqual([]);
    });

    test("a row that came in through another source keeps its flag", async () => {
      repoRows[0].sourceId = "source-other";

      await schedulerLoop();

      expect(starFlagUpdates()).toEqual([]);
    });

    test("with starred repositories turned off nothing is checked", async () => {
      configRows[0].githubConfig.includeStarred = false;

      await schedulerLoop();

      expect(mockIsRepositoryStarred).not.toHaveBeenCalled();
      expect(starFlagUpdates()).toEqual([]);
    });

    test("a GitHub App source, which has no stars to list, changes nothing", async () => {
      sourceRows = [
        { ...personalSource, token: `github-app:v1:${JSON.stringify({ appId: "1", installationId: "2", privateKey: "not-a-key" })}` },
      ];

      await schedulerLoop();

      expect(starFlagUpdates()).toEqual([]);
    });
  });

  describe("repositories that turned private (GHSA-xwcj-2r6m-pxrh)", () => {
    const trackedApp = (overrides: Record<string, any> = {}) => ({
      id: "repo-app",
      userId: "user-1",
      configId: "config-1",
      sourceId: "source-personal",
      name: "app",
      fullName: "me/app",
      normalizedFullName: "me/app",
      sourceProvider: "github",
      sourceUrl: "https://github.com",
      isPrivate: false,
      visibility: "public",
      status: "ignored",
      mirroredLocation: "me/app",
      ...overrides,
    });
    const appOnTheSource = (visibility: "public" | "private") =>
      makeGitRepo("app", {
        owner: "me",
        organization: null,
        fullName: "me/app",
        isPrivate: visibility === "private",
        visibility,
      });

    beforeEach(() => {
      forgetVisibilityChecks();
      sourceRows = [personalSource];
      orgRows = [];
      repoRows = [trackedApp()];
    });

    test("the import's own listing notices one, and its mirror is made private in the same run", async () => {
      configRows = [{ ...makeSchedulerConfig(), githubConfig: { token: "encrypted-token" } }];
      personalRepoListings = [appOnTheSource("private")];

      await schedulerLoop();

      // One listing served both the import and the check.
      expect(mockListRepositories).toHaveBeenCalledTimes(1);
      expect(repoUpdates).toContainEqual(expect.objectContaining({ isPrivate: true, visibility: "private" }));
      // The repository is ignored, so no sync would have done this.
      expect(lockedMirrors).toEqual(["me/app"]);
      expect(unsyncedMirrorChecks).toBe(1);
      expect(repoInsertAttempts).toBe(0);
    });

    test("with auto import off the source is still listed for this, and nothing is imported", async () => {
      configRows = [
        {
          ...makeSchedulerConfig(),
          githubConfig: { token: "encrypted-token" },
          scheduleConfig: { enabled: true, interval: "1h", autoImport: false },
        },
      ];
      personalRepoListings = [appOnTheSource("private"), makeGitRepo("new-repo", { owner: "me", organization: null, fullName: "me/new-repo" })];

      await schedulerLoop();

      expect(mockListRepositories).toHaveBeenCalledTimes(1);
      const [, options] = mockListRepositories.mock.calls[0] as any[];
      // Every repository the account can reach, whatever the selection rules say.
      expect(options.includeCollaboratorReposOverride).toBe(true);
      expect(options.includeAllOrgsOverride).toBe(true);
      expect(lockedMirrors).toEqual(["me/app"]);
      expect(repoInsertAttempts).toBe(0);
      expect(repoRows.some((row) => row.normalizedFullName === "me/new-repo")).toBe(false);
    });

    test("a starred repository is noticed from the starred listing", async () => {
      configRows = [{ ...makeSchedulerConfig(), githubConfig: { token: "encrypted-token", includeStarred: true } }];
      repoRows = [
        trackedApp({
          id: "repo-starred",
          name: "tool",
          fullName: "someone/tool",
          normalizedFullName: "someone/tool",
          status: "synced",
          mirroredLocation: "starred/tool",
        }),
      ];
      // The main listing does not return it; the starred one does.
      personalRepoListings = [];
      starredRepoListings = [
        makeGitRepo("tool", {
          owner: "someone",
          organization: null,
          fullName: "someone/tool",
          isStarred: true,
          isPrivate: true,
          visibility: "private",
        }),
      ];

      await schedulerLoop();

      expect(mockListStarredRepositories).toHaveBeenCalledTimes(1);
      expect(lockedMirrors).toEqual(["starred/tool"]);
    });

    test("a starred repository above the size limit is still checked (#637)", async () => {
      configRows = [
        { ...makeSchedulerConfig(), githubConfig: { token: "encrypted-token", includeStarred: true, starredMaxSizeMb: 1 } },
      ];
      repoRows = [
        trackedApp({
          id: "repo-starred",
          name: "tool",
          fullName: "someone/tool",
          normalizedFullName: "someone/tool",
          status: "synced",
          mirroredLocation: "starred/tool",
        }),
      ];
      personalRepoListings = [];
      starredRepoListings = [
        makeGitRepo("tool", {
          owner: "someone",
          organization: null,
          fullName: "someone/tool",
          isStarred: true,
          isPrivate: true,
          visibility: "private",
          size: 50 * 1024,
        }),
      ];

      await schedulerLoop();

      // Too large to import, but its mirror exists and must not stay public.
      expect(lockedMirrors).toEqual(["starred/tool"]);
    });

    test("a repository that is still public is left alone", async () => {
      configRows = [{ ...makeSchedulerConfig(), githubConfig: { token: "encrypted-token" } }];
      personalRepoListings = [appOnTheSource("public")];

      await schedulerLoop();

      expect(repoUpdates.some((data) => "isPrivate" in data)).toBe(false);
      expect(lockedMirrors).toEqual([]);
    });
  });

  test("starred repositories above the size limit are not imported, a starred repo of your own still is (#637)", async () => {
    sourceRows = [personalSource];
    orgRows = [];
    configRows = [
      {
        ...makeSchedulerConfig(),
        githubConfig: { token: "encrypted-token", includeStarred: true, starredMaxSizeMb: 100 },
      },
    ];
    const ownHuge = makeGitRepo("own-huge", {
      owner: "majmcccloud",
      organization: null,
      fullName: "majmcccloud/own-huge",
      size: 500 * 1024,
    });
    personalRepoListings = [ownHuge];
    starredRepoListings = [
      { ...ownHuge, isStarred: true },
      makeGitRepo("small-star", {
        owner: "other-org",
        fullName: "other-org/small-star",
        isStarred: true,
        size: 97_656, // KB of 1024 bytes, just under 100 MB
      }),
      makeGitRepo("huge-star", {
        owner: "other-org",
        fullName: "other-org/huge-star",
        isStarred: true,
        size: 97_657,
      }),
    ];

    await schedulerLoop();

    const imported = new Map(repoRows.map((row) => [row.normalizedFullName, row]));
    expect(imported.has("other-org/small-star")).toBe(true);
    expect(imported.has("other-org/huge-star")).toBe(false);
    expect(imported.get("majmcccloud/own-huge")?.isStarred).toBe(false);
  });
});
// ---------------------------------------------------------------------------
// Rate limit gate (issue #437).
//
// A scheduled run used to sit inside Octokit until the GitHub limit reset,
// which held the scheduler lock for the whole run: every later tick logged
// "Scheduler is already running, skipping this cycle" and nothing synced until
// the container was restarted. The throttle handler now records the reset on
// the gate and fails the request, and the run below has to notice that and
// stop by itself.
// ---------------------------------------------------------------------------
function makeSyncRow(name: string, overrides: Record<string, any> = {}): any {
  return {
    id: `repo-${name}`,
    userId: "user-1",
    sourceId: "source-public",
    name,
    fullName: `pinned-org/${name}`,
    normalizedFullName: `pinned-org/${name}`,
    owner: "pinned-org",
    organization: "pinned-org",
    sourceProvider: "github",
    sourceUrl: "https://github.com",
    status: "mirrored",
    isStarred: false,
    isForked: false,
    isPrivate: false,
    visibility: "public",
    mirroredLocation: `gitea-org/${name}`,
    lastMirrored: null,
    errorMessage: null,
    forkedFrom: null,
    createdAt: new Date(0),
    updatedAt: new Date(0),
    ...overrides,
  };
}

describe.skipIf(!isChild)("Scheduler rate limit gate (#437)", () => {
  let consoleLines: string[];

  beforeEach(() => {
    consoleLines = [];
    const capture = mock((...args: unknown[]) => {
      consoleLines.push(args.map((arg) => (typeof arg === "string" ? arg : String(arg))).join(" "));
    }) as any;
    console.log = capture;
    console.warn = capture;
    console.error = capture;

    configRows = [makeSchedulerConfig()];
    orgRows = [];
    repoRows = [];
    poolRows = [];
    orgUpdates = [];
    configUpdates = [];
    repoInsertAttempts = 0;
    orgRepoListings.clear();
    sourceRows = [publicOnlySource];
    personalRepoListings = [];
    starredRepoListings = [];
    mockListOrganizationRepositories.mockClear();
    mockMirrorRepositoryToDestination.mockClear();
    mockSyncRepositoryOnDestination.mockClear();
    clearAllRateLimits();
  });

  test("a run that starts rate limited is skipped and comes back just after the reset", async () => {
    const resetAt = new Date(Date.now() + 45 * 60 * 1000);
    markRateLimited(rateLimitGateKey("user-1"), resetAt);
    poolRows = [makeSyncRow("alpha"), makeSyncRow("beta")];

    await schedulerLoop();

    expect(mockSyncRepositoryOnDestination).not.toHaveBeenCalled();
    expect(
      consoleLines.some(
        (line) => line.includes("rate limited until") && line.includes("skipping this run")
      )
    ).toBe(true);

    const nextRun = configUpdates.at(-1)?.scheduleConfig?.nextRun as Date;
    expect(nextRun).toBeInstanceOf(Date);
    expect(nextRun.getTime()).toBe(resetAt.getTime() + 60_000);
  });

  test("a rate limit hit mid-run stops the sync loop and leaves the rest for the next run", async () => {
    const resetAt = new Date(Date.now() + 45 * 60 * 1000);
    orgRows = [makeOrgRow()];
    orgRepoListings.set("pinned-org", [makeGitRepo("existing")]);
    poolRows = [makeSyncRow("alpha"), makeSyncRow("beta"), makeSyncRow("gamma")];

    // Stands in for the throttle handler: discovery runs into the limit and
    // records the reset instead of sleeping through it.
    mockListOrganizationRepositories.mockImplementationOnce(async () => {
      markRateLimited(rateLimitGateKey("user-1"), resetAt);
      throw Object.assign(new Error("API rate limit exceeded for user ID 1."), { status: 403 });
    });

    await schedulerLoop();

    // The run reached the sync phase and then stopped without syncing anything.
    expect(consoleLines.some((line) => line.includes("Syncing 3 repositories for user user-1"))).toBe(true);
    expect(mockSyncRepositoryOnDestination).not.toHaveBeenCalled();
    expect(
      consoleLines.some(
        (line) =>
          line.includes("rate limited until") &&
          line.includes("leaving 3 repositories to sync on the next run")
      )
    ).toBe(true);

    // The lock is released, so the next tick is free to run.
    expect(consoleLines.some((line) => line.includes("already running"))).toBe(false);

    const nextRun = configUpdates.at(-1)?.scheduleConfig?.nextRun as Date;
    expect(nextRun.getTime()).toBe(resetAt.getTime() + 60_000);
  });

  test("the gate only logs once per run", async () => {
    markRateLimited(rateLimitGateKey("user-1"), new Date(Date.now() + 45 * 60 * 1000));
    poolRows = [makeSyncRow("alpha")];

    await schedulerLoop();

    const gateLines = consoleLines.filter((line) => line.includes("rate limited until"));
    expect(gateLines).toHaveLength(1);
  });

  test("a run that is not rate limited syncs every repository as before", async () => {
    poolRows = [makeSyncRow("alpha"), makeSyncRow("beta")];

    await schedulerLoop();

    expect(mockSyncRepositoryOnDestination).toHaveBeenCalledTimes(2);
    expect(consoleLines.some((line) => line.includes("rate limited until"))).toBe(false);
    expect(consoleLines.some((line) => line.includes("Completed scheduled sync for user user-1"))).toBe(true);
  });
});

describe.skipIf(!isChild)("Scheduler and repositories another run owns (#744)", () => {
  let consoleLines: string[];

  beforeEach(() => {
    consoleLines = [];
    const capture = mock((...args: unknown[]) => {
      consoleLines.push(args.map((arg) => (typeof arg === "string" ? arg : String(arg))).join(" "));
    }) as any;
    console.log = capture;
    console.warn = capture;
    console.error = capture;

    configRows = [makeSchedulerConfig()];
    orgRows = [];
    repoRows = [];
    poolRows = [];
    configUpdates = [];
    sourceRows = [publicOnlySource];
    personalRepoListings = [];
    starredRepoListings = [];
    mockSyncRepositoryOnDestination.mockClear();
    clearAllRateLimits();
  });

  test("auto-mirror takes each batch in the current queue order", async () => {
    configRows = [{ ...makeSchedulerConfig(), scheduleConfig: { enabled: true, interval: "1h", batchSize: 2, autoMirror: true } }];
    poolRows = ["a", "b", "c", "d"].map(name => makeSyncRow(name, { status: "imported" }));
    mockMirrorRepositoryToDestination.mockClear();
    mockMirrorRepositoryToDestination.mockImplementationOnce(async () => {
      moveInQueue("user-1", ["repo-d"], "first");
    });
    await schedulerLoop();
    const started = (mockMirrorRepositoryToDestination.mock.calls as any[][]).map(([args]) => args.repository.name);
    expect(started).toEqual(["a", "b", "d", "c"]);
    expect(queuedRepositories("user-1")).toEqual([]);
  });

  for (const concurrent of [false, true]) {
    test(`scheduled sync takes the current queue order with concurrent=${concurrent}`, async () => {
      configRows = [{ ...makeSchedulerConfig(), scheduleConfig: { enabled: true, interval: "1h", batchSize: 2, concurrent } }];
      poolRows = ["a", "b", "c", "d"].map(name => makeSyncRow(name));
      mockSyncRepositoryOnDestination.mockImplementationOnce(async () => {
        moveInQueue("user-1", ["repo-d"], "first");
      });
      await schedulerLoop();
      const started = (mockSyncRepositoryOnDestination.mock.calls as any[][]).map(([args]) => args.repository.name);
      expect(started).toEqual(concurrent ? ["a", "b", "d", "c"] : ["a", "d", "b", "c"]);
      expect(queuedRepositories("user-1")).toEqual([]);
    });
  }

  test("a sync skipped because another run owns the repository is not logged as synced", async () => {
    poolRows = [makeSyncRow("alpha"), makeSyncRow("beta")];
    (mockSyncRepositoryOnDestination as any).mockImplementation(async ({ repository }: any) =>
      repository.name === "alpha" ? { skipped: true, reason: "already-in-progress" } : undefined
    );
    try {
      await schedulerLoop();
    } finally {
      (mockSyncRepositoryOnDestination as any).mockImplementation(async () => {});
    }

    expect(mockSyncRepositoryOnDestination).toHaveBeenCalledTimes(2);
    const synced = consoleLines.filter((line) => line.includes("Successfully synced repository"));
    expect(synced).toEqual(["[Scheduler] Successfully synced repository pinned-org/beta"]);
  });
});

describe.skipIf(!isChild)("Scheduler change detection (#740)", () => {
  let consoleLines: string[];

  beforeEach(() => {
    consoleLines = [];
    const capture = mock((...args: unknown[]) => {
      consoleLines.push(args.map((arg) => (typeof arg === "string" ? arg : String(arg))).join(" "));
    }) as any;
    console.log = capture;
    console.warn = capture;
    console.error = capture;

    configRows = [makeSchedulerConfig()];
    orgRows = [];
    repoRows = [];
    poolRows = [];
    repoUpdates = [];
    configUpdates = [];
    sourceRows = [publicOnlySource];
    personalRepoListings = [];
    starredRepoListings = [];
    mockSyncRepositoryOnDestination.mockClear();
    mockPlanChangedRepositories.mockClear();
    mockPlanChangedRepositories.mockImplementation(planEverything);
    clearAllRateLimits();
  });

  test("only the repositories that changed are synced, each with its plan", async () => {
    poolRows = [makeSyncRow("alpha"), makeSyncRow("beta"), makeSyncRow("gamma")];
    const issuesOnly = { steps: new Set(["issues"]) };
    mockPlanChangedRepositories.mockImplementation(async ({ rows }: { rows: any[] }) => ({
      toSync: [{ repo: rows[1], plan: issuesOnly, full: false }],
      skipped: [rows[0], rows[2]],
    }));

    await schedulerLoop();

    expect(mockPlanChangedRepositories).toHaveBeenCalledTimes(1);
    // The schedule's gap sets how often full syncs come due: "1h" here.
    expect((mockPlanChangedRepositories.mock.calls[0] as any[])[0].scheduleGapMs).toBe(60 * 60 * 1000);
    expect(mockSyncRepositoryOnDestination).toHaveBeenCalledTimes(1);
    const args = (mockSyncRepositoryOnDestination.mock.calls[0] as any[])[0];
    expect(args.repository.name).toBe("beta");
    expect(args.plan).toBe(issuesOnly);
    // The other two say when they were checked (#875).
    expect(repoUpdates.filter((update) => update.lastChecked)).toEqual([{ lastChecked: expect.any(Date) }]);
    expect(
      consoleLines.some((line) =>
        line.includes("2 of 3 repositories did not change since their last sync; syncing 1 (0 in full, 1 in part)")
      )
    ).toBe(true);
  });

  test("a run where nothing changed syncs nothing and still completes", async () => {
    poolRows = [makeSyncRow("alpha")];
    mockPlanChangedRepositories.mockImplementation(async ({ rows }: { rows: any[] }) => ({ toSync: [], skipped: rows }));

    await schedulerLoop();

    expect(mockSyncRepositoryOnDestination).not.toHaveBeenCalled();
    expect(consoleLines.some((line) => line.includes("Syncing"))).toBe(false);
    expect(consoleLines.some((line) => line.includes("Completed scheduled sync for user user-1"))).toBe(true);
  });

  test("when planning fails, everything syncs in full", async () => {
    poolRows = [makeSyncRow("alpha"), makeSyncRow("beta")];
    mockPlanChangedRepositories.mockImplementation(async () => {
      throw new Error("database is locked");
    });

    await schedulerLoop();

    expect(mockSyncRepositoryOnDestination).toHaveBeenCalledTimes(2);
    for (const call of mockSyncRepositoryOnDestination.mock.calls as any[][]) expect(call[0].plan).toBeUndefined();
    expect(
      consoleLines.some((line) => line.includes("Could not check which repositories changed, so all of them are synced: database is locked"))
    ).toBe(true);
  });

  test("turned off, every repository syncs in full without planning", async () => {
    configRows = [{ ...makeSchedulerConfig(), scheduleConfig: { enabled: true, interval: "1h", syncOnlyChanged: false } }];
    poolRows = [makeSyncRow("alpha"), makeSyncRow("beta")];

    await schedulerLoop();

    expect(mockPlanChangedRepositories).not.toHaveBeenCalled();
    expect(mockSyncRepositoryOnDestination).toHaveBeenCalledTimes(2);
  });

  test("a schedule more often than hourly runs hourly, with one warning", async () => {
    configRows = [{ ...makeSchedulerConfig(), scheduleConfig: { enabled: true, interval: "15m" } }];
    const before = Date.now();

    await schedulerLoop();

    const nextRun = configUpdates.find((update) => update.scheduleConfig?.nextRun)?.scheduleConfig.nextRun as Date;
    expect(nextRun.getTime() - before).toBeGreaterThanOrEqual(60 * 60 * 1000 - 1000);
    expect(
      consoleLines.filter((line) => line.includes('Scheduled syncs run at most once an hour, so the schedule "15m" runs hourly'))
    ).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// Boot auto-start and AUTO_IMPORT_REPOS (issue #532).
//
// With scheduling on, the first run after boot imported every repository
// from the sources whatever the auto import switch said, so
// AUTO_IMPORT_REPOS=false only held for the scheduled runs after it.
// Auto-start runs once per process, so this is a single test.
// ---------------------------------------------------------------------------
describe.skipIf(!isChild)("Scheduler boot auto-start (#532)", () => {
  test("the startup run imports only for users with auto import on", async () => {
    const lines: string[] = [];
    const originalLog = console.log;
    const originalError = console.error;
    const capture = (...args: unknown[]) => {
      lines.push(args.map((arg) => (typeof arg === "string" ? arg : String(arg))).join(" "));
    };
    console.log = mock(capture) as any;
    console.error = mock(capture) as any;

    try {
      sourceRows = [personalSource, { ...personalSource, id: "source-user-2", userId: "user-2" }];
      orgRows = [];
      repoRows = [];
      poolRows = [];
      configUpdates = [];
      clearAllRateLimits();
      personalRepoListings = [
        makeGitRepo("own-alpha", { owner: "majmcccloud", organization: null, fullName: "majmcccloud/own-alpha" }),
      ];
      starredRepoListings = [];
      configRows = [
        {
          ...makeSchedulerConfig(),
          githubConfig: { token: "encrypted-token" },
          scheduleConfig: { enabled: true, interval: "1h", autoImport: false },
        },
        {
          ...makeSchedulerConfig(),
          id: "config-2",
          userId: "user-2",
          githubConfig: { token: "encrypted-token" },
        },
      ];
      mockCreateSourceProviderFromSource.mockClear();

      await startSchedulerService();
      stopSchedulerService();

      expect(lines.some((line) => line.includes("Auto-starting for user user-1"))).toBe(true);
      expect(lines.some((line) => line.includes("Skipping import - auto import is off for user user-1"))).toBe(true);
      expect(lines.some((line) => line.includes("Step 1: Importing repositories from the configured sources for user user-2"))).toBe(true);

      const listedUsers = mockCreateSourceProviderFromSource.mock.calls.map(([source]: any[]) => source.userId);
      expect(listedUsers).toContain("user-2");
      expect(listedUsers).not.toContain("user-1");
    } finally {
      console.log = originalLog;
      console.error = originalError;
    }
  });
});

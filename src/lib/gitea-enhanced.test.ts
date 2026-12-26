import { describe, test, expect, mock, beforeEach, afterEach, spyOn } from "bun:test";
import { createMockResponse, mockFetch } from "@/tests/mock-fetch";
import { getRepositorySource } from "@/lib/source-providers/kinds";
import { encodeGitHubAppCredentials } from "@/lib/github-app-credentials";
import { clearDestinationVersionCache } from "@/lib/gitea-mirror-credentials";

// Mock the helpers module before importing gitea-enhanced
const mockCreateMirrorJob = mock(() => Promise.resolve("mock-job-id"));
mock.module("@/lib/helpers", () => ({
  createMirrorJob: mockCreateMirrorJob
}));

type GiteaModule = typeof import("./gitea");
const mockMirrorGitHubReleasesToGitea = mock((_params: Parameters<GiteaModule["mirrorGitHubReleasesToGitea"]>[0]) => Promise.resolve());
const mockMirrorGiteaSourceReleasesToGitea = mock((_params: Parameters<GiteaModule["mirrorGiteaSourceReleasesToGitea"]>[0]) => Promise.resolve());
const mockMirrorGitRepoIssuesToGitea = mock(() => Promise.resolve(undefined));
const mockMirrorGitRepoPullRequestsToGitea = mock(() => Promise.resolve(undefined));
const mockMirrorGitRepoLabelsToGitea = mock(() => Promise.resolve());
const mockMilestoneIds = new Map<string, number>([["v1.0", 7]]);
const mockMirrorGitRepoMilestonesToGitea = mock(() => Promise.resolve(mockMilestoneIds));
const mockSyncRepositoryMetadataToGitea = mock((_params: Parameters<GiteaModule["syncRepositoryMetadataToGitea"]>[0]) => Promise.resolve({ sourceNotFound: false }));
const mockGetGiteaRepoOwnerAsync = mock(() => Promise.resolve("starred"));
const mockCreatePreSyncBundleBackup = mock(() =>
  Promise.resolve<{ bundlePath: string | null }>({ bundlePath: "/tmp/mock.bundle" })
);
let mockShouldCreatePreSyncBackup = false;
let mockShouldBlockSyncOnBackupFailure = true;

// Mock the database module. Every db.update(...).set(payload) is captured in
// dbUpdateSetCalls so tests can assert on what got written (e.g. archived
// repos keeping status "archived" after a Manual Sync).
const dbUpdateSetCalls: any[] = [];
// Rows the sync's atomic status claim gets back (#417): one row means this run
// claimed the repository, an empty array means another mirror or sync owns it.
let mockClaimRows: Array<{ id: string }> = [{ id: "repo-1" }];
const mockDb = {
  // The sync reads a repository's stored visibility; these rows say public.
  select: mock(() => ({
    from: () => ({
      where: () => Object.assign(Promise.resolve([]), { limit: () => Promise.resolve([]) }),
    }),
  })),
  insert: mock((table: any) => ({
    values: mock((data: any) => Promise.resolve({ insertedId: "mock-id" }))
  })),
  update: mock(() => ({
    set: mock((data: any) => {
      dbUpdateSetCalls.push(data);
      return {
        where: mock(() => {
          const result: any = Promise.resolve();
          result.returning = mock(() => Promise.resolve(mockClaimRows));
          return result;
        })
      };
    })
  }))
};

mock.module("@/lib/db", () => ({
  db: mockDb,
  users: {},
  configs: {},
  organizations: {},
  mirrorJobs: {},
  repositories: {},
  events: {},
  accounts: {},
  sessions: {},
}));

// Mock config encryption
mock.module("@/lib/utils/config-encryption", () => ({
  decryptConfigTokens: (config: any) => config,
  encryptConfigTokens: (config: any) => config,
  getDecryptedGitHubToken: (config: any) => config.githubConfig?.token || "",
  getDecryptedGiteaToken: (config: any) => config.giteaConfig?.token || ""
}));

// The sync path resolves the GitHub client from the repository's own source
// row. One GitHub source mirrors the pre-multi-source fixtures (same token,
// same account), with the real provider+host matching semantics.
const sourceRows = [
  {
    id: "source-1",
    userId: "user123",
    name: "GitHub (testuser)",
    provider: "github",
    url: "https://github.com",
    username: "testuser",
    token: "github-token" as string | null,
    enabled: true,
    createdAt: new Date(0),
    updatedAt: new Date(0),
  },
];

mock.module("@/lib/sources", () => ({
  listSources: mock(async (userId: string) =>
    sourceRows.filter((source) => source.userId === userId)
  ),
  findSourceForRepository: (repo: any, list: any[]) => {
    if (repo.sourceId) {
      const byId = list.find((source) => source.id === repo.sourceId);
      if (byId) return byId;
    }
    const source = getRepositorySource(repo);
    return (
      list.find(
        (candidate: any) => candidate.provider === source.provider && candidate.url === source.url
      ) ?? null
    );
  },
  decryptSourceToken: (token: string | null | undefined) => token ?? "",
  sourceAccessToken: async (source: { token?: string | null }) => source.token?.startsWith("github-app:v1:") ? "ghs_fresh" : source.token ?? "",
  isGitHubAppSource: (source: { provider?: string; token?: string | null }) =>
    source.provider === "github" && !!source.token?.startsWith("github-app:v1:"),
  resolveGitHubApiBaseUrl: (url: string | null | undefined) => {
    const trimmed = url?.trim().replace(/\/+$/, "") ?? "";
    if (!trimmed || trimmed === "https://github.com") return undefined;
    return `${trimmed}/api/v3`;
  },
}));

// Mock http-client
class MockHttpError extends Error {
  constructor(message: string, public status: number, public statusText: string, public response?: string) {
    super(message);
    this.name = 'HttpError';
  }
}

// Track call counts for org tests
let orgCheckCount = 0;
let orgTestContext = "";
let getOrgCalled = false;
let createOrgCalled = false;

// The destination version, for the GitHub App credential refresh check.
let giteaVersion = "1.27.0";

const mockHttpGet = mock(async (url: string, headers?: any) => {
  // Return different responses based on URL patterns
  if (url.endsWith("/api/v1/version")) {
    return { data: { version: giteaVersion }, status: 200, statusText: "OK", headers: new Headers() };
  }
  
  // Handle user authentication endpoint
  if (url.includes("/api/v1/user")) {
    return {
      data: {
        id: 1,
        login: "testuser",
        username: "testuser",
        email: "test@example.com",
        is_admin: false,
        full_name: "Test User"
      },
      status: 200,
      statusText: "OK",
      headers: new Headers()
    };
  }
  
  if (url.includes("/api/v1/repos/starred/test-repo")) {
    return { 
      data: { 
        id: 123, 
        name: "test-repo", 
        mirror: true, 
        owner: { login: "starred" },
        mirror_interval: "8h",
        clone_url: "https://github.com/user/test-repo.git",
        private: false
      },
      status: 200,
      statusText: "OK",
      headers: new Headers()
    };
  }
  if (url.includes("/api/v1/repos/starred/regular-repo")) {
    return { 
      data: { 
        id: 124, 
        name: "regular-repo", 
        mirror: false, 
        owner: { login: "starred" } 
      },
      status: 200,
      statusText: "OK",
      headers: new Headers()
    };
  }
  if (url.includes("/api/v1/repos/starred/non-mirror-repo")) {
    return { 
      data: { 
        id: 456, 
        name: "non-mirror-repo", 
        mirror: false, 
        owner: { login: "starred" },
        private: false
      },
      status: 200,
      statusText: "OK",
      headers: new Headers()
    };
  }
  if (url.includes("/api/v1/repos/starred/mirror-repo")) {
    return { 
      data: { 
        id: 789, 
        name: "mirror-repo", 
        mirror: true, 
        owner: { login: "starred" },
        mirror_interval: "8h",
        private: false
      },
      status: 200,
      statusText: "OK",
      headers: new Headers()
    };
  }
  if (url.includes("/api/v1/repos/starred/private-mirror-repo")) {
    return {
      data: {
        id: 791,
        name: "private-mirror-repo",
        mirror: true,
        owner: { login: "starred" },
        mirror_interval: "8h",
        private: true,
      },
      status: 200,
      statusText: "OK",
      headers: new Headers()
    };
  }
  if (url.includes("/api/v1/repos/starred/metadata-repo")) {
    return {
      data: {
        id: 790,
        name: "metadata-repo",
        mirror: true,
        owner: { login: "starred" },
        mirror_interval: "8h",
        private: false,
      },
      status: 200,
      statusText: "OK",
      headers: new Headers(),
    };
  }
  if (url.includes("/api/v1/repos/starred/already-synced-repo")) {
    return {
      data: {
        id: 791,
        name: "already-synced-repo",
        mirror: true,
        owner: { login: "starred" },
        mirror_interval: "8h",
        private: false,
      },
      status: 200,
      statusText: "OK",
      headers: new Headers(),
    };
  }
  // After a move, the recorded location of swap-repo holds a writable mirror
  // of a different source, and the strategy's location holds its own mirror.
  if (url.includes("/api/v1/repos/oldorg/swap-repo")) {
    return {
      data: {
        id: 795,
        name: "swap-repo",
        mirror: true,
        owner: { login: "oldorg" },
        mirror_interval: "8h",
        original_url: "https://github.com/someone-else/swap-repo.git",
        private: false,
        permissions: { admin: false, push: true, pull: true },
      },
      status: 200,
      statusText: "OK",
      headers: new Headers(),
    };
  }
  if (url.includes("/api/v1/repos/starred/swap-repo")) {
    return {
      data: {
        id: 796,
        name: "swap-repo",
        mirror: true,
        owner: { login: "starred" },
        mirror_interval: "8h",
        original_url: "https://github.com/user/swap-repo.git",
        private: false,
        permissions: { admin: false, push: true, pull: true },
      },
      status: 200,
      statusText: "OK",
      headers: new Headers(),
    };
  }
  // A mirror that was created while the server answered at another address.
  if (url.includes("/api/v1/repos/starred/moved-host-repo")) {
    return {
      data: {
        id: 794,
        name: "moved-host-repo",
        mirror: true,
        owner: { login: "starred" },
        mirror_interval: "8h",
        original_url: "https://github.com/user/moved-host-repo.git",
        private: false,
        permissions: { admin: false, push: true, pull: true },
      },
      status: 200,
      statusText: "OK",
      headers: new Headers(),
    };
  }
  // Only reachable at the "archived-{name}" candidate — the base name
  // ("starred/broken-repo") deliberately falls through to the generic 404
  // below, simulating a repo that archiveGiteaRepo already renamed in Gitea.
  // original_url matches the test repository's GitHub source, so the
  // fallback candidate's source-identity guard accepts it.
  if (url.includes("/api/v1/repos/starred/archived-broken-repo")) {
    return {
      data: {
        id: 792,
        name: "archived-broken-repo",
        mirror: true,
        owner: { login: "starred" },
        mirror_interval: "0h",
        original_url: "https://github.com/user/broken-repo.git",
        private: false,
      },
      status: 200,
      statusText: "OK",
      headers: new Headers(),
    };
  }
  // Collision scenario: this archived mirror belongs to a DIFFERENT GitHub
  // source (otheruser/collide-repo) that happens to share the base name with
  // the test repository (user/collide-repo). The base name
  // ("starred/collide-repo") falls through to the generic 404 below, so the
  // archived-{name} fallback candidate is the only match — and its
  // original_url must cause the source-identity guard to reject it.
  if (url.includes("/api/v1/repos/starred/archived-collide-repo")) {
    return {
      data: {
        id: 793,
        name: "archived-collide-repo",
        mirror: true,
        owner: { login: "starred" },
        mirror_interval: "0h",
        original_url: "https://github.com/otheruser/collide-repo.git",
        private: false,
      },
      status: 200,
      statusText: "OK",
      headers: new Headers(),
    };
  }
  // Simulates Forgejo silently following a 301 redirect for a renamed repo:
  // a GET for the STALE (pre-rename) path returns 200 with the repo's
  // CURRENT identity in the response body (name differs from what was
  // requested), exactly as Bun's fetch behaves after following Forgejo's
  // redirect for a repo renamed from "renamed-repo" to
  // "archived-renamed-repo". See #331 follow-up / canonical-identity
  // adoption in syncGiteaRepoEnhanced.
  if (url.includes("/api/v1/repos/starred/renamed-repo")) {
    return {
      data: {
        id: 891,
        name: "archived-renamed-repo",
        mirror: true,
        owner: { login: "starred" },
        private: false,
      },
      status: 200,
      statusText: "OK",
      headers: new Headers(),
    };
  }
  // Gitea's keyword search, used when a mirror is at neither the recorded nor
  // the expected location (#400). The real API wraps hits in { ok, data }.
  // Two hits share the name; only the second mirrors user/moved-repo.
  if (url.includes("/api/v1/repos/search?")) {
    const keyword = new URL(url).searchParams.get("q");
    const hits =
      keyword === "moved-repo"
        ? [
            {
              id: 901,
              name: "moved-repo",
              mirror: true,
              owner: { login: "someone-else" },
              original_url: "https://github.com/other/moved-repo.git",
              private: false,
            },
            {
              id: 902,
              name: "moved-repo",
              mirror: true,
              owner: { login: "neworg" },
              original_url: "https://github.com/user/moved-repo.git",
              private: false,
            },
          ]
        : [];
    return { data: { ok: true, data: hits }, status: 200, statusText: "OK", headers: new Headers() };
  }
  if (url.includes("/api/v1/repos/")) {
    throw new MockHttpError("Not Found", 404, "Not Found");
  }

  // Handle org GET requests based on test context
  if (url.includes("/api/v1/orgs/starred")) {
    orgCheckCount++;
    if (orgTestContext === "duplicate-retry" && orgCheckCount > 2) {
      // After retries, org exists
      return {
        data: { id: 999, username: "starred" },
        status: 200,
        statusText: "OK",
        headers: new Headers()
      };
    }
    // Otherwise, org doesn't exist
    throw new MockHttpError("Not Found", 404, "Not Found");
  }
  
  if (url.includes("/api/v1/orgs/neworg")) {
    getOrgCalled = true;
    // Org doesn't exist
    throw new MockHttpError("Not Found", 404, "Not Found");
  }
  
  return { data: {}, status: 200, statusText: "OK", headers: new Headers() };
});

const mockHttpPost = mock(async (url: string, body?: any, headers?: any) => {
  if (url.includes("/api/v1/orgs") && body?.username === "starred") {
    // Simulate duplicate org error
    throw new MockHttpError(
      'insert organization: pq: duplicate key value violates unique constraint "UQE_user_lower_name"',
      400,
      "Bad Request",
      JSON.stringify({ message: 'insert organization: pq: duplicate key value violates unique constraint "UQE_user_lower_name"', url: "https://gitea.example.com/api/swagger" })
    );
  }
  if (url.includes("/api/v1/orgs") && body?.username === "neworg") {
    createOrgCalled = true;
    return {
      data: { id: 777, username: "neworg" },
      status: 201,
      statusText: "Created",
      headers: new Headers()
    };
  }
  if (url.includes("/mirror-sync")) {
    return {
      data: { success: true },
      status: 200,
      statusText: "OK",
      headers: new Headers()
    };
  }
  // Repository transfer (issue #400): "pending-repo" needs acceptance, so the
  // owner stays and repo_transfer is set; anything else moves at once.
  if (url.includes("/transfer")) {
    const pending = url.includes("/pending-repo/");
    return {
      data: {
        id: 950,
        name: url.split("/").slice(-2)[0],
        mirror: true,
        owner: { login: pending ? "mirrors" : body?.new_owner },
        ...(pending ? { repo_transfer: { recipient: { login: body?.new_owner } } } : {}),
      },
      status: pending ? 201 : 202,
      statusText: pending ? "Created" : "Accepted",
      headers: new Headers()
    };
  }
  return { data: {}, status: 200, statusText: "OK", headers: new Headers() };
});

const mockHttpDelete = mock(async (url: string, headers?: any) => {
  if (url.includes("/api/v1/repos/starred/test-repo")) {
    return { data: {}, status: 204, statusText: "No Content", headers: new Headers() };
  }
  return { data: {}, status: 200, statusText: "OK", headers: new Headers() };
});

// Observable so tests can assert that the mirror-interval PATCH is (not)
// issued — e.g. archived repos must never have Gitea's periodic pulling
// re-enabled by a Manual Sync.
const mockHttpPatch = mock(async (url: string, body?: any, headers?: any) => {
  return { data: {}, status: 200, statusText: "OK", headers: new Headers() };
});

mock.module("@/lib/http-client", () => ({
  httpGet: mockHttpGet,
  httpPost: mockHttpPost,
  httpDelete: mockHttpDelete,
  httpPatch: mockHttpPatch,
  HttpError: MockHttpError
}));

mock.module("@/lib/repo-backup", () => ({
  createPreSyncBundleBackup: mockCreatePreSyncBundleBackup,
  shouldCreatePreSyncBackup: () => mockShouldCreatePreSyncBackup,
  shouldBlockSyncOnBackupFailure: () => mockShouldBlockSyncOnBackupFailure,
}));

// Now import the modules we're testing
import {
  getGiteaRepoInfo,
  getOrCreateGiteaOrgEnhanced,
  sameMirrorInterval,
  syncGiteaRepoEnhanced as realSyncGiteaRepoEnhanced,
  transferGiteaRepo,
} from "./gitea-enhanced";
import { noteVisibilityConfirmed } from "./source-visibility";
import type { Config, Repository } from "./db/schema";
import { repoStatusEnum } from "@/types/Repository";
import { waitForGiteaImport as realWaitForGiteaImport } from "./gitea-import-wait";

// Get HttpError from the mocked module
const { HttpError } = await import("@/lib/http-client");

// As in a scheduled run, a listing named the repository a moment ago, so the
// sync of a public mirror does not ask the source about it and these tests
// stay off the network. The tests about a source that turned private pass
// their own answer.
const syncGiteaRepoEnhanced: typeof realSyncGiteaRepoEnhanced = (args, deps) => {
  if (args.repository.id) noteVisibilityConfirmed(args.repository.id);
  return realSyncGiteaRepoEnhanced(args, deps);
};

describe("Enhanced Gitea Operations", () => {
  let originalFetch: typeof global.fetch;

  beforeEach(() => {
    originalFetch = global.fetch;
    // Clear mocks
    mockCreateMirrorJob.mockClear();
    mockDb.insert.mockClear();
    mockDb.update.mockClear();
    mockMirrorGitHubReleasesToGitea.mockClear();
    mockMirrorGiteaSourceReleasesToGitea.mockClear();
    mockMirrorGitRepoIssuesToGitea.mockClear();
    mockMirrorGitRepoPullRequestsToGitea.mockClear();
    mockMirrorGitRepoLabelsToGitea.mockClear();
    mockMirrorGitRepoMilestonesToGitea.mockClear();
    mockSyncRepositoryMetadataToGitea.mockClear();
    mockGetGiteaRepoOwnerAsync.mockClear();
    mockGetGiteaRepoOwnerAsync.mockImplementation(() => Promise.resolve("starred"));
    mockHttpGet.mockClear();
    mockHttpPost.mockClear();
    mockHttpDelete.mockClear();
    mockHttpPatch.mockClear();
    dbUpdateSetCalls.length = 0;
    mockClaimRows = [{ id: "repo-1" }];
    mockCreatePreSyncBundleBackup.mockClear();
    mockCreatePreSyncBundleBackup.mockImplementation(() =>
      Promise.resolve({ bundlePath: "/tmp/mock.bundle" })
    );
    mockShouldCreatePreSyncBackup = false;
    mockShouldBlockSyncOnBackupFailure = true;
    // Reset tracking variables
    orgCheckCount = 0;
    orgTestContext = "";
    getOrgCalled = false;
    createOrgCalled = false;
  });

  afterEach(() => {
    global.fetch = originalFetch;
  });

  describe("getGiteaRepoInfo", () => {
    test("should return repo info for existing mirror repository", async () => {
      global.fetch = mockFetch(() => 
        createMockResponse({
          id: 123,
          name: "test-repo",
          owner: "starred",
          mirror: true,
          mirror_interval: "8h",
          clone_url: "https://github.com/user/test-repo.git",
          private: false,
        })
      );

      const config = {
        giteaConfig: {
          url: "https://gitea.example.com",
          token: "encrypted-token",
          defaultOwner: "testuser",
          mirrorReleases: true,
        },
      } as unknown as Partial<Config>;

      const repoInfo = await getGiteaRepoInfo({
        config,
        owner: "starred",
        repoName: "test-repo",
      });

      expect(repoInfo).toBeTruthy();
      expect(repoInfo?.mirror).toBe(true);
      expect(repoInfo?.name).toBe("test-repo");
    });

    test("should return repo info for existing non-mirror repository", async () => {
      global.fetch = mockFetch(() => 
        createMockResponse({
          id: 124,
          name: "regular-repo",
          owner: "starred",
          mirror: false,
          private: false,
        })
      );

      const config = {
        giteaConfig: {
          url: "https://gitea.example.com",
          token: "encrypted-token",
          defaultOwner: "testuser",
          mirrorReleases: true,
        },
      } as unknown as Partial<Config>;

      const repoInfo = await getGiteaRepoInfo({
        config,
        owner: "starred",
        repoName: "regular-repo",
      });

      expect(repoInfo).toBeTruthy();
      expect(repoInfo?.mirror).toBe(false);
    });

    test("should return null for non-existent repository", async () => {
      global.fetch = mockFetch(() => 
        createMockResponse(
          "Not Found",
          { ok: false, status: 404, statusText: "Not Found" }
        )
      );

      const config = {
        giteaConfig: {
          url: "https://gitea.example.com",
          token: "encrypted-token",
          defaultOwner: "testuser",
          mirrorReleases: true,
        },
      } as unknown as Partial<Config>;

      const repoInfo = await getGiteaRepoInfo({
        config,
        owner: "starred",
        repoName: "non-existent",
      });

      expect(repoInfo).toBeNull();
    });
  });

  describe("getOrCreateGiteaOrgEnhanced", () => {
    test("should handle duplicate organization constraint error with retry", async () => {
      orgTestContext = "duplicate-retry";
      orgCheckCount = 0; // Reset the count
      
      const config = {
        userId: "user123",
        giteaConfig: {
          url: "https://gitea.example.com",
          token: "encrypted-token",
          defaultOwner: "testuser",
          visibility: "public",
        },
      } as unknown as Partial<Config>;

      const orgId = await getOrCreateGiteaOrgEnhanced({
        orgName: "starred",
        config,
        maxRetries: 3,
        retryDelay: 0, // No delay in tests
      });

      expect(orgId).toBe(999);
      expect(orgCheckCount).toBeGreaterThanOrEqual(3);
    });

    test("should create organization on first attempt", async () => {
      // Reset tracking variables
      getOrgCalled = false;
      createOrgCalled = false;

      const config = {
        userId: "user123",
        githubConfig: {
          username: "testuser",
          token: "github-token",
          privateRepositories: false,
          mirrorStarred: true,
        },
        giteaConfig: {
          url: "https://gitea.example.com",
          token: "encrypted-token",
          defaultOwner: "testuser",
          mirrorReleases: true,
        },
      } as unknown as Partial<Config>;

      const orgId = await getOrCreateGiteaOrgEnhanced({
        orgName: "neworg",
        config,
        retryDelay: 0, // No delay in tests
      });

      expect(orgId).toBe(777);
      expect(getOrgCalled).toBe(true);
      expect(createOrgCalled).toBe(true);
    });
  });

  describe("syncGiteaRepoEnhanced", () => {

    test("should fail gracefully when repository is not a mirror", async () => {
      const config = {
        userId: "user123",
        githubConfig: {
          username: "testuser",
          token: "github-token",
          privateRepositories: false,
          mirrorStarred: true,
        },
        giteaConfig: {
          url: "https://gitea.example.com",
          token: "encrypted-token",
          defaultOwner: "testuser",
          mirrorReleases: true,
        },
      } as unknown as Partial<Config>;

      const repository = {
        id: "repo123",
        name: "non-mirror-repo",
        fullName: "user/non-mirror-repo",
        owner: "user",
        cloneUrl: "https://github.com/user/non-mirror-repo.git",
        isPrivate: false,
        isStarred: true,
        status: repoStatusEnum.parse("mirrored"),
        visibility: "public",
        userId: "user123",
        createdAt: new Date(),
        updatedAt: new Date(),
      } as Repository;

      await expect(
        syncGiteaRepoEnhanced(
          { config, repository },
          {
            getGiteaRepoOwnerAsync: mockGetGiteaRepoOwnerAsync,
            mirrorGitHubReleasesToGitea: mockMirrorGitHubReleasesToGitea,
            mirrorGitRepoIssuesToGitea: mockMirrorGitRepoIssuesToGitea,
            mirrorGitRepoPullRequestsToGitea: mockMirrorGitRepoPullRequestsToGitea,
            mirrorGitRepoLabelsToGitea: mockMirrorGitRepoLabelsToGitea,
            mirrorGitRepoMilestonesToGitea: mockMirrorGitRepoMilestonesToGitea,
            syncRepositoryMetadataToGitea: mockSyncRepositoryMetadataToGitea,
          }
        )
      ).rejects.toThrow("Repository non-mirror-repo is not a mirror. Cannot sync.");

      expect(mockMirrorGitHubReleasesToGitea).not.toHaveBeenCalled();
    });

    describe("destination moved to a new address", () => {
      const config = {
        userId: "user123",
        githubConfig: {
          username: "testuser",
          token: "github-token",
          privateRepositories: false,
          mirrorStarred: true,
        },
        giteaConfig: {
          url: "https://gitea.example.com",
          token: "encrypted-token",
          defaultOwner: "testuser",
          mirrorReleases: false,
        },
      } as unknown as Partial<Config>;

      const movedRow = (name: string): Repository => ({
        id: "repo-moved",
        name,
        fullName: `user/${name}`,
        owner: "user",
        cloneUrl: `https://github.com/user/${name}.git`,
        isPrivate: false,
        isStarred: true,
        status: repoStatusEnum.parse("failed"),
        visibility: "public",
        userId: "user123",
        mirroredLocation: `starred/${name}`,
        destinationProvider: "gitea",
        destinationUrl: "https://gitea-old.example.com",
        createdAt: new Date(),
        updatedAt: new Date(),
      } as Repository);

      const deps = () => ({
        getGiteaRepoOwnerAsync: mockGetGiteaRepoOwnerAsync,
        mirrorGitHubReleasesToGitea: mockMirrorGitHubReleasesToGitea,
        mirrorGitRepoIssuesToGitea: mockMirrorGitRepoIssuesToGitea,
        mirrorGitRepoPullRequestsToGitea: mockMirrorGitRepoPullRequestsToGitea,
        mirrorGitRepoLabelsToGitea: mockMirrorGitRepoLabelsToGitea,
        mirrorGitRepoMilestonesToGitea: mockMirrorGitRepoMilestonesToGitea,
        syncRepositoryMetadataToGitea: mockSyncRepositoryMetadataToGitea,
      });

      test("repoints the row and syncs when the configured server holds its mirror", async () => {
        const repository = movedRow("moved-host-repo");
        const result = await syncGiteaRepoEnhanced({ config, repository }, deps());

        expect(result).toEqual({ success: true });
        expect(dbUpdateSetCalls[0]).toMatchObject({
          destinationProvider: "gitea",
          destinationUrl: "https://gitea.example.com",
        });
        const mirrorSyncCalls = mockHttpPost.mock.calls.filter((call) =>
          String(call[0]).includes("/mirror-sync")
        );
        expect(String(mirrorSyncCalls[0][0])).toContain("/api/v1/repos/starred/moved-host-repo/mirror-sync");
      });

      test("syncs the verified mirror, not a rejected one at the recorded location", async () => {
        const repository = { ...movedRow("swap-repo"), mirroredLocation: "oldorg/swap-repo" };
        const result = await syncGiteaRepoEnhanced({ config, repository }, deps());

        expect(result).toEqual({ success: true });
        expect(dbUpdateSetCalls[0]).toMatchObject({
          destinationUrl: "https://gitea.example.com",
          mirroredLocation: "starred/swap-repo",
        });
        const touched = [...mockHttpPost.mock.calls, ...mockHttpPatch.mock.calls].map((call) =>
          String(call[0])
        );
        expect(touched.some((url) => url.includes("/api/v1/repos/starred/swap-repo/mirror-sync"))).toBe(true);
        expect(touched.some((url) => url.includes("/repos/oldorg/swap-repo"))).toBe(false);
      });

      test("still refuses when the configured server cannot prove it holds the mirror", async () => {
        // starred/test-repo is a mirror, but Gitea reports no original_url for it.
        const repository = movedRow("test-repo");
        await expect(syncGiteaRepoEnhanced({ config, repository }, deps())).rejects.toThrow(
          "is mirrored to Gitea (https://gitea-old.example.com) but the configured destination is Gitea (https://gitea.example.com)"
        );
        expect(
          dbUpdateSetCalls.some((call) => call.destinationUrl === "https://gitea.example.com")
        ).toBe(false);
        expect(
          mockHttpPost.mock.calls.some((call) => String(call[0]).includes("/mirror-sync"))
        ).toBe(false);
      });
    });

    test("refuses to start when another run already owns the repository (#417)", async () => {
      // Cast: the fixture only sets the fields this path reads.
      const config = {
        userId: "user123",
        githubConfig: {
          username: "testuser",
          token: "github-token",
          privateRepositories: false,
          mirrorStarred: true,
        },
        giteaConfig: {
          url: "https://gitea.example.com",
          token: "encrypted-token",
          defaultOwner: "testuser",
          mirrorReleases: true,
        },
      } as unknown as Partial<Config>;

      const repository = {
        id: "repo456",
        name: "mirror-repo",
        fullName: "user/mirror-repo",
        owner: "user",
        cloneUrl: "https://github.com/user/mirror-repo.git",
        isPrivate: false,
        isStarred: true,
        // The row is already "syncing" from another run; the claim loses.
        status: repoStatusEnum.parse("syncing"),
        visibility: "public",
        userId: "user123",
        createdAt: new Date(),
        updatedAt: new Date(),
      } as unknown as Repository;

      // The conditional UPDATE matches no row: another mirror or sync owns it.
      mockClaimRows = [];

      const result = await syncGiteaRepoEnhanced(
        { config, repository },
        {
          getGiteaRepoOwnerAsync: mockGetGiteaRepoOwnerAsync,
          mirrorGitHubReleasesToGitea: mockMirrorGitHubReleasesToGitea,
          mirrorGitRepoIssuesToGitea: mockMirrorGitRepoIssuesToGitea,
          mirrorGitRepoPullRequestsToGitea: mockMirrorGitRepoPullRequestsToGitea,
          mirrorGitRepoLabelsToGitea: mockMirrorGitRepoLabelsToGitea,
          mirrorGitRepoMilestonesToGitea: mockMirrorGitRepoMilestonesToGitea,
          syncRepositoryMetadataToGitea: mockSyncRepositoryMetadataToGitea,
        }
      );

      expect(result).toEqual({ skipped: true, reason: "already-in-progress" });
      // Nothing ran: no release or metadata mirroring, and the row was not
      // marked failed (it belongs to the run that owns it).
      expect(mockMirrorGitHubReleasesToGitea).not.toHaveBeenCalled();
      expect(mockSyncRepositoryMetadataToGitea).not.toHaveBeenCalled();
      expect(dbUpdateSetCalls.some((call) => call.status === "failed")).toBe(false);
    });

    test("syncs when the caller already claimed the row (approve-sync)", async () => {
      // Cast: the fixture only sets the fields this path reads.
      const config = {
        userId: "user123",
        githubConfig: {
          username: "testuser",
          token: "github-token",
          privateRepositories: false,
          mirrorStarred: true,
        },
        giteaConfig: {
          url: "https://gitea.example.com",
          token: "encrypted-token",
          defaultOwner: "testuser",
          mirrorReleases: true,
        },
      } as unknown as Partial<Config>;

      const repository = {
        id: "repo456",
        name: "mirror-repo",
        fullName: "user/mirror-repo",
        owner: "user",
        cloneUrl: "https://github.com/user/mirror-repo.git",
        isPrivate: false,
        isStarred: true,
        // approve-sync has already moved the row to "syncing" itself.
        status: repoStatusEnum.parse("syncing"),
        visibility: "public",
        userId: "user123",
        createdAt: new Date(),
        updatedAt: new Date(),
      } as unknown as Repository;

      // Would refuse the claim, but alreadyClaimed skips it entirely.
      mockClaimRows = [];

      const result = await syncGiteaRepoEnhanced(
        { config, repository, alreadyClaimed: true },
        {
          getGiteaRepoOwnerAsync: mockGetGiteaRepoOwnerAsync,
          mirrorGitHubReleasesToGitea: mockMirrorGitHubReleasesToGitea,
          mirrorGitRepoIssuesToGitea: mockMirrorGitRepoIssuesToGitea,
          mirrorGitRepoPullRequestsToGitea: mockMirrorGitRepoPullRequestsToGitea,
          mirrorGitRepoLabelsToGitea: mockMirrorGitRepoLabelsToGitea,
          mirrorGitRepoMilestonesToGitea: mockMirrorGitRepoMilestonesToGitea,
          syncRepositoryMetadataToGitea: mockSyncRepositoryMetadataToGitea,
        }
      );

      expect(result).toEqual({ success: true });
      expect(mockMirrorGitHubReleasesToGitea).toHaveBeenCalledTimes(1);
    });

    test("should successfully sync a mirror repository", async () => {
      const config = {
        userId: "user123",
        githubConfig: {
          username: "testuser",
          token: "github-token",
          privateRepositories: false,
          mirrorStarred: true,
        },
        giteaConfig: {
          url: "https://gitea.example.com",
          token: "encrypted-token",
          defaultOwner: "testuser",
          mirrorReleases: true,
        },
      } as unknown as Partial<Config>;

      const repository = {
        id: "repo456",
        name: "mirror-repo",
        fullName: "user/mirror-repo",
        owner: "user",
        cloneUrl: "https://github.com/user/mirror-repo.git",
        isPrivate: false,
        isStarred: true,
        status: repoStatusEnum.parse("mirrored"),
        visibility: "public",
        userId: "user123",
        createdAt: new Date(),
        updatedAt: new Date(),
      } as Repository;

      const result = await syncGiteaRepoEnhanced(
        { config, repository },
        {
          getGiteaRepoOwnerAsync: mockGetGiteaRepoOwnerAsync,
          mirrorGitHubReleasesToGitea: mockMirrorGitHubReleasesToGitea,
          mirrorGitRepoIssuesToGitea: mockMirrorGitRepoIssuesToGitea,
          mirrorGitRepoPullRequestsToGitea: mockMirrorGitRepoPullRequestsToGitea,
          mirrorGitRepoLabelsToGitea: mockMirrorGitRepoLabelsToGitea,
          mirrorGitRepoMilestonesToGitea: mockMirrorGitRepoMilestonesToGitea,
          syncRepositoryMetadataToGitea: mockSyncRepositoryMetadataToGitea,
        }
      );

      expect(result).toEqual({ success: true });
      expect(mockGetGiteaRepoOwnerAsync).toHaveBeenCalled();
      expect(mockMirrorGitHubReleasesToGitea).toHaveBeenCalledTimes(1);
      const releaseCall = mockMirrorGitHubReleasesToGitea.mock.calls[0][0] as any;
      expect(releaseCall.giteaOwner).toBe("starred");
      expect(releaseCall.giteaRepoName).toBe("mirror-repo");
      expect(releaseCall.config.githubConfig?.token).toBe("github-token");
      expect(releaseCall.octokit).toBeDefined();
      // No override anywhere: the resolved default limit is handed through.
      expect(releaseCall.releaseLimit).toBe(10);
      expect(releaseCall.releaseType).toBe("all");

      // Description/topics are reconciled on every sync, against the resolved
      // target, with the Gitea repo info already fetched during target
      // resolution so unchanged values can skip the write.
      expect(mockSyncRepositoryMetadataToGitea).toHaveBeenCalledTimes(1);
      const metadataCall = mockSyncRepositoryMetadataToGitea.mock.calls[0][0] as any;
      expect(metadataCall.giteaOwner).toBe("starred");
      expect(metadataCall.giteaRepoName).toBe("mirror-repo");
      expect(metadataCall.giteaToken).toBe("encrypted-token");
      expect(metadataCall.octokit).toBeDefined();
      expect(metadataCall.current?.mirror).toBe(true);
    });

    test("a rate limit stop puts the repository back and records a warning, not a failure (#660)", async () => {
      const config: Partial<Config> = {
        userId: "user123",
        githubConfig: { username: "testuser", token: "github-token", privateRepositories: false, mirrorStarred: true },
        giteaConfig: { url: "https://gitea.example.com", token: "encrypted-token", defaultOwner: "testuser", mirrorReleases: true },
      } as unknown as Partial<Config>;
      const repository = {
        id: "repo456",
        name: "mirror-repo",
        fullName: "user/mirror-repo",
        owner: "user",
        cloneUrl: "https://github.com/user/mirror-repo.git",
        isPrivate: false,
        isStarred: true,
        status: repoStatusEnum.parse("synced"),
        visibility: "public",
        userId: "user123",
        createdAt: new Date(),
        updatedAt: new Date(),
      } as unknown as Repository;
      const refusal = Object.assign(
        new Error("GitHub API rate limit exceeded; requests are paused until 12:47"),
        { status: 403 }
      );
      mockMirrorGitHubReleasesToGitea.mockImplementationOnce(() => Promise.reject(refusal));
      const warn = spyOn(console, "warn").mockImplementation(() => {});
      const error = spyOn(console, "error").mockImplementation(() => {});

      try {
        await expect(
          syncGiteaRepoEnhanced(
            { config, repository },
            {
              getGiteaRepoOwnerAsync: mockGetGiteaRepoOwnerAsync,
              mirrorGitHubReleasesToGitea: mockMirrorGitHubReleasesToGitea,
              mirrorGitRepoIssuesToGitea: mockMirrorGitRepoIssuesToGitea,
              mirrorGitRepoPullRequestsToGitea: mockMirrorGitRepoPullRequestsToGitea,
              mirrorGitRepoLabelsToGitea: mockMirrorGitRepoLabelsToGitea,
              mirrorGitRepoMilestonesToGitea: mockMirrorGitRepoMilestonesToGitea,
              syncRepositoryMetadataToGitea: mockSyncRepositoryMetadataToGitea,
            }
          )
        ).rejects.toBe(refusal);

        // Claimed as "syncing", then put back where it was, error untouched.
        const statuses = dbUpdateSetCalls.map((call) => call.status).filter(Boolean);
        expect(statuses).toEqual(["syncing", "synced"]);
        expect(dbUpdateSetCalls.some((call) => "errorMessage" in call)).toBe(false);

        const activity = mockCreateMirrorJob.mock.calls.map(([job]: any[]) => job);
        expect(activity.some((job) => job.status === "failed")).toBe(false);
        expect(activity.at(-1)).toMatchObject({
          message: "Sync paused by the source rate limit: mirror-repo",
          status: "warning",
        });

        expect(error).not.toHaveBeenCalled();
        expect(warn.mock.calls.map(([line]) => String(line))).toContain(
          '[Sync] Sync of mirror-repo paused by the source rate limit, left as "synced": GitHub API rate limit exceeded; requests are paused until 12:47'
        );
      } finally {
        warn.mockRestore();
        error.mockRestore();
      }
    });

    test("passes the per-repository release limit and release type through to the release mirror", async () => {
      const config = {
        userId: "user123",
        githubConfig: {
          username: "testuser",
          token: "github-token",
          privateRepositories: false,
          mirrorStarred: true,
        },
        giteaConfig: {
          url: "https://gitea.example.com",
          token: "encrypted-token",
          defaultOwner: "testuser",
          mirrorReleases: true,
          releaseLimit: 25,
          releaseType: "all",
          releaseIncludeTags: ["v*"],
        },
      } as unknown as Partial<Config>;

      const repository = {
        id: "repo456",
        name: "mirror-repo",
        fullName: "user/mirror-repo",
        owner: "user",
        cloneUrl: "https://github.com/user/mirror-repo.git",
        isPrivate: false,
        isStarred: true,
        status: repoStatusEnum.parse("mirrored"),
        visibility: "public",
        userId: "user123",
        mirrorOverrides: {
          releaseLimit: 3,
          releaseType: "stable",
          releaseExcludeTags: ["*-rc.*"],
        },
        createdAt: new Date(),
        updatedAt: new Date(),
      } as Repository;

      await syncGiteaRepoEnhanced(
        { config, repository },
        {
          getGiteaRepoOwnerAsync: mockGetGiteaRepoOwnerAsync,
          mirrorGitHubReleasesToGitea: mockMirrorGitHubReleasesToGitea,
          mirrorGitRepoIssuesToGitea: mockMirrorGitRepoIssuesToGitea,
          mirrorGitRepoPullRequestsToGitea: mockMirrorGitRepoPullRequestsToGitea,
          mirrorGitRepoLabelsToGitea: mockMirrorGitRepoLabelsToGitea,
          mirrorGitRepoMilestonesToGitea: mockMirrorGitRepoMilestonesToGitea,
          syncRepositoryMetadataToGitea: mockSyncRepositoryMetadataToGitea,
        }
      );

      expect(mockMirrorGitHubReleasesToGitea).toHaveBeenCalledTimes(1);
      const releaseCall = mockMirrorGitHubReleasesToGitea.mock.calls[0][0] as any;
      expect(releaseCall.releaseLimit).toBe(3);
      // The repository tier wins over the global "all" default.
      expect(releaseCall.releaseType).toBe("stable");
      // The repository sets no include list, so the global one still applies,
      // alongside the repository's own exclude list.
      expect(releaseCall.releaseIncludeTags).toEqual(["v*"]);
      expect(releaseCall.releaseExcludeTags).toEqual(["*-rc.*"]);
    });

    test("prefers recorded mirroredLocation when owner resolution changes", async () => {
      mockGetGiteaRepoOwnerAsync.mockImplementation(() => Promise.resolve("ceph"));

      const config = {
        userId: "user123",
        githubConfig: {
          username: "testuser",
          token: "github-token",
          privateRepositories: false,
          mirrorStarred: true,
        },
        giteaConfig: {
          url: "https://gitea.example.com",
          token: "encrypted-token",
          defaultOwner: "testuser",
          mirrorReleases: true,
        },
      } as unknown as Partial<Config>;

      const repository = {
        id: "repo789",
        name: "test-repo",
        fullName: "ceph/test-repo",
        owner: "ceph",
        cloneUrl: "https://github.com/ceph/test-repo.git",
        isPrivate: false,
        isStarred: true,
        status: repoStatusEnum.parse("mirrored"),
        visibility: "public",
        userId: "user123",
        mirroredLocation: "starred/test-repo",
        createdAt: new Date(),
        updatedAt: new Date(),
      } as Repository;

      const result = await syncGiteaRepoEnhanced(
        { config, repository },
        {
          getGiteaRepoOwnerAsync: mockGetGiteaRepoOwnerAsync,
          mirrorGitHubReleasesToGitea: mockMirrorGitHubReleasesToGitea,
          mirrorGitRepoIssuesToGitea: mockMirrorGitRepoIssuesToGitea,
          mirrorGitRepoPullRequestsToGitea: mockMirrorGitRepoPullRequestsToGitea,
          mirrorGitRepoLabelsToGitea: mockMirrorGitRepoLabelsToGitea,
          mirrorGitRepoMilestonesToGitea: mockMirrorGitRepoMilestonesToGitea,
          syncRepositoryMetadataToGitea: mockSyncRepositoryMetadataToGitea,
        }
      );

      expect(result).toEqual({ success: true });

      const mirrorSyncCalls = mockHttpPost.mock.calls.filter((call) =>
        String(call[0]).includes("/mirror-sync")
      );
      expect(mirrorSyncCalls).toHaveLength(1);
      expect(String(mirrorSyncCalls[0][0])).toContain("/api/v1/repos/starred/test-repo/mirror-sync");
      expect(String(mirrorSyncCalls[0][0])).not.toContain("/api/v1/repos/ceph/test-repo/mirror-sync");
    });

    describe("security advisories (#561)", () => {
      const advisoryConfig = (mirrorSecurityAdvisories: boolean) => ({
        userId: "user123",
        githubConfig: { username: "testuser", token: "github-token", privateRepositories: false, mirrorStarred: true },
        giteaConfig: {
          url: "https://gitea.example.com", token: "encrypted-token", defaultOwner: "testuser",
          mirrorReleases: false, mirrorSecurityAdvisories,
        },
      }) as unknown as Partial<Config>;
      const advisoryRepository = (): Repository => ({
        id: "repo-advisories", name: "test-repo", fullName: "ceph/test-repo", owner: "ceph",
        cloneUrl: "https://github.com/ceph/test-repo.git", isPrivate: false, isStarred: true,
        status: repoStatusEnum.parse("mirrored"), visibility: "public", userId: "user123",
        mirroredLocation: "starred/test-repo", createdAt: new Date(), updatedAt: new Date(),
      } as Repository);
      const dependencies = (mirrorSecurityAdvisoriesToGitea: any) => ({
        getGiteaRepoOwnerAsync: mockGetGiteaRepoOwnerAsync,
        mirrorGitHubReleasesToGitea: mockMirrorGitHubReleasesToGitea,
        mirrorGitRepoIssuesToGitea: mockMirrorGitRepoIssuesToGitea,
        mirrorGitRepoPullRequestsToGitea: mockMirrorGitRepoPullRequestsToGitea,
        mirrorGitRepoLabelsToGitea: mockMirrorGitRepoLabelsToGitea,
        mirrorGitRepoMilestonesToGitea: mockMirrorGitRepoMilestonesToGitea,
        syncRepositoryMetadataToGitea: mockSyncRepositoryMetadataToGitea,
        mirrorSecurityAdvisoriesToGitea,
      });

      test("a sync mirrors them into the repository's destination when the switch is on", async () => {
        const mirrorAdvisories = mock(async () => ({ created: 1, updated: 0, closed: 0 }));

        const result = await syncGiteaRepoEnhanced(
          { config: advisoryConfig(true), repository: advisoryRepository() },
          dependencies(mirrorAdvisories)
        );

        expect(result).toEqual({ success: true });
        expect(mirrorAdvisories).toHaveBeenCalledTimes(1);
        expect((mirrorAdvisories.mock.calls[0] as any[])[0]).toMatchObject({
          giteaOwner: "starred",
          giteaRepoName: "test-repo",
        });
      });

      test("nothing is read with the switch off", async () => {
        const mirrorAdvisories = mock(async () => ({ created: 0, updated: 0, closed: 0 }));

        await syncGiteaRepoEnhanced(
          { config: advisoryConfig(false), repository: advisoryRepository() },
          dependencies(mirrorAdvisories)
        );

        expect(mirrorAdvisories).not.toHaveBeenCalled();
      });

      test("a failure is logged and the sync still succeeds", async () => {
        const mirrorAdvisories = mock(async () => {
          throw new Error("Gitea said no");
        });

        const result = await syncGiteaRepoEnhanced(
          { config: advisoryConfig(true), repository: advisoryRepository() },
          dependencies(mirrorAdvisories)
        );

        expect(result).toEqual({ success: true });
        expect(mirrorAdvisories).toHaveBeenCalledTimes(1);
      });
    });

    describe("discussions (#632)", () => {
      const discussionConfig = (mirrorDiscussions: boolean) => ({
        userId: "user123",
        githubConfig: { username: "testuser", token: "github-token", privateRepositories: false, mirrorStarred: true },
        giteaConfig: {
          url: "https://gitea.example.com", token: "encrypted-token", defaultOwner: "testuser",
          mirrorReleases: false, mirrorDiscussions,
        },
      }) as unknown as Partial<Config>;
      const cursor = { lastPassStartedAt: "2026-12-01T00:00:00.000Z", lastFullPassStartedAt: "2026-11-30T00:00:00.000Z" };
      const discussionRepository = (): Repository => ({
        id: "repo-discussions", name: "test-repo", fullName: "ceph/test-repo", owner: "ceph",
        cloneUrl: "https://github.com/ceph/test-repo.git", isPrivate: false, isStarred: true,
        status: repoStatusEnum.parse("mirrored"), visibility: "public", userId: "user123",
        mirroredLocation: "starred/test-repo", createdAt: new Date(), updatedAt: new Date(),
        metadata: JSON.stringify({ syncCursors: { discussions: cursor } }),
      } as unknown as Repository);
      const dependencies = (mirrorDiscussionsToGitea: any) => ({
        getGiteaRepoOwnerAsync: mockGetGiteaRepoOwnerAsync,
        mirrorGitHubReleasesToGitea: mockMirrorGitHubReleasesToGitea,
        mirrorGitRepoIssuesToGitea: mockMirrorGitRepoIssuesToGitea,
        mirrorGitRepoPullRequestsToGitea: mockMirrorGitRepoPullRequestsToGitea,
        mirrorGitRepoLabelsToGitea: mockMirrorGitRepoLabelsToGitea,
        mirrorGitRepoMilestonesToGitea: mockMirrorGitRepoMilestonesToGitea,
        syncRepositoryMetadataToGitea: mockSyncRepositoryMetadataToGitea,
        mirrorDiscussionsToGitea,
      });
      const storedMetadata = () =>
        dbUpdateSetCalls
          .map((call) => call?.metadata)
          .filter((value): value is string => typeof value === "string")
          .map((value) => JSON.parse(value))
          .pop();

      test("a sync mirrors them with the stored cursor and keeps the new one", async () => {
        const next = { lastPassStartedAt: "2026-12-03T00:00:00.000Z", lastFullPassStartedAt: "2026-11-30T00:00:00.000Z" };
        const mirrorDiscussions = mock(async () => ({ listed: 1, created: 1, updated: 0, comments: 0, cursor: next }));
        dbUpdateSetCalls.length = 0;

        const result = await syncGiteaRepoEnhanced(
          { config: discussionConfig(true), repository: discussionRepository() },
          dependencies(mirrorDiscussions)
        );

        expect(result).toEqual({ success: true });
        expect(mirrorDiscussions).toHaveBeenCalledTimes(1);
        expect((mirrorDiscussions.mock.calls[0] as any[])[0]).toMatchObject({
          giteaOwner: "starred",
          giteaRepoName: "test-repo",
          syncCursor: cursor,
        });
        expect(storedMetadata()).toMatchObject({ components: { discussions: true }, syncCursors: { discussions: next } });
      });

      test("nothing is read with the switch off", async () => {
        const mirrorDiscussions = mock(async () => ({ listed: 0, created: 0, updated: 0, comments: 0 }));

        await syncGiteaRepoEnhanced(
          { config: discussionConfig(false), repository: discussionRepository() },
          dependencies(mirrorDiscussions)
        );

        expect(mirrorDiscussions).not.toHaveBeenCalled();
      });

      test("a failure is logged and the sync still succeeds", async () => {
        const mirrorDiscussions = mock(async () => {
          throw new Error("Gitea said no");
        });

        const result = await syncGiteaRepoEnhanced(
          { config: discussionConfig(true), repository: discussionRepository() },
          dependencies(mirrorDiscussions)
        );

        expect(result).toEqual({ success: true });
        expect(mirrorDiscussions).toHaveBeenCalledTimes(1);
      });
    });

    describe("container images (#633)", () => {
      const imageConfig = (mirrorContainerImages: boolean) => ({
        userId: "user123",
        githubConfig: { username: "testuser", token: "github-token", privateRepositories: false, mirrorStarred: true },
        giteaConfig: {
          url: "https://gitea.example.com", token: "encrypted-token", defaultOwner: "testuser",
          mirrorReleases: false, mirrorContainerImages,
        },
      }) as unknown as Partial<Config>;
      const imageRepository = (): Repository => ({
        id: "repo-images", name: "test-repo", fullName: "ceph/test-repo", owner: "ceph",
        cloneUrl: "https://github.com/ceph/test-repo.git", isPrivate: false, isStarred: true,
        status: repoStatusEnum.parse("mirrored"), visibility: "public", userId: "user123",
        mirroredLocation: "starred/test-repo", createdAt: new Date(), updatedAt: new Date(),
      } as unknown as Repository);
      const dependencies = (mirrorContainerImagesToGitea: any) => ({
        getGiteaRepoOwnerAsync: mockGetGiteaRepoOwnerAsync,
        mirrorGitHubReleasesToGitea: mockMirrorGitHubReleasesToGitea,
        mirrorGitRepoIssuesToGitea: mockMirrorGitRepoIssuesToGitea,
        mirrorGitRepoPullRequestsToGitea: mockMirrorGitRepoPullRequestsToGitea,
        mirrorGitRepoLabelsToGitea: mockMirrorGitRepoLabelsToGitea,
        mirrorGitRepoMilestonesToGitea: mockMirrorGitRepoMilestonesToGitea,
        syncRepositoryMetadataToGitea: mockSyncRepositoryMetadataToGitea,
        mirrorContainerImagesToGitea,
      });

      test("a sync copies them into the mirror's owner", async () => {
        const copyImages = mock(async () => ({ packages: 1, copied: 2, upToDate: 0, failed: 0 }));

        const result = await syncGiteaRepoEnhanced(
          { config: imageConfig(true), repository: imageRepository() },
          dependencies(copyImages)
        );

        expect(result).toEqual({ success: true });
        expect(copyImages).toHaveBeenCalledTimes(1);
        expect((copyImages.mock.calls[0] as any[])[0]).toMatchObject({ giteaOwner: "starred", giteaRepoName: "test-repo" });
      });

      test("nothing is copied with the switch off", async () => {
        const copyImages = mock(async () => ({ packages: 0, copied: 0, upToDate: 0, failed: 0 }));

        await syncGiteaRepoEnhanced({ config: imageConfig(false), repository: imageRepository() }, dependencies(copyImages));

        expect(copyImages).not.toHaveBeenCalled();
      });

      test("a failure is logged and the sync still succeeds", async () => {
        const copyImages = mock(async () => {
          throw new Error("registry said no");
        });

        const result = await syncGiteaRepoEnhanced(
          { config: imageConfig(true), repository: imageRepository() },
          dependencies(copyImages)
        );

        expect(result).toEqual({ success: true });
        expect(copyImages).toHaveBeenCalledTimes(1);
      });
    });

    describe("a wiki the mirror does not have (#684)", () => {
      const wikiConfig = (wiki: boolean) => ({
        userId: "user123",
        githubConfig: { username: "testuser", token: "github-token", privateRepositories: false, mirrorStarred: true },
        giteaConfig: {
          url: "https://gitea.example.com", token: "encrypted-token", defaultOwner: "testuser",
          mirrorReleases: false, wiki,
        },
      }) as unknown as Partial<Config>;
      const wikiRepository = (metadata?: object): Repository => ({
        id: "repo-wiki", name: "test-repo", fullName: "ceph/test-repo", owner: "ceph",
        cloneUrl: "https://github.com/ceph/test-repo.git", isPrivate: false, isStarred: true,
        status: repoStatusEnum.parse("mirrored"), visibility: "public", userId: "user123",
        mirroredLocation: "starred/test-repo", createdAt: new Date(), updatedAt: new Date(),
        ...(metadata ? { metadata: JSON.stringify(metadata) } : {}),
      } as unknown as Repository);
      const dependencies = (sourceWikiMissingOnMirror: any) => ({
        getGiteaRepoOwnerAsync: mockGetGiteaRepoOwnerAsync,
        mirrorGitHubReleasesToGitea: mockMirrorGitHubReleasesToGitea,
        mirrorGitRepoIssuesToGitea: mockMirrorGitRepoIssuesToGitea,
        mirrorGitRepoPullRequestsToGitea: mockMirrorGitRepoPullRequestsToGitea,
        mirrorGitRepoLabelsToGitea: mockMirrorGitRepoLabelsToGitea,
        mirrorGitRepoMilestonesToGitea: mockMirrorGitRepoMilestonesToGitea,
        syncRepositoryMetadataToGitea: mockSyncRepositoryMetadataToGitea,
        sourceWikiMissingOnMirror,
      });
      const warningJobs = () =>
        (mockCreateMirrorJob.mock.calls as any[]).map((call) => call[0]).filter((job) => job.status === "warning");
      const savedMetadata = () => {
        const saved = dbUpdateSetCalls.filter((set) => "metadata" in set).pop()?.metadata;
        return typeof saved === "string" ? JSON.parse(saved) : saved;
      };

      test("warns, says so once in the activity log and remembers it", async () => {
        const warn = spyOn(console, "warn");
        const check = mock(async () => true);

        const result = await syncGiteaRepoEnhanced({ config: wikiConfig(true), repository: wikiRepository() }, dependencies(check));

        expect(result).toEqual({ success: true });
        expect((check.mock.calls[0] as any[])[0]).toMatchObject({
          destinationUrl: "https://gitea.example.com",
          owner: "starred",
          repoName: "test-repo",
          cloneUrl: "https://github.com/ceph/test-repo.git",
          source: { provider: "github", token: "github-token", username: "testuser", repositoryOwner: "ceph" },
        });
        expect(warn.mock.calls.map((call) => String(call[0]))).toContainEqual(
          expect.stringContaining("[Wiki] starred/test-repo has no wiki, but the source has one.")
        );
        expect(warningJobs()).toHaveLength(1);
        expect(warningJobs()[0]).toMatchObject({ message: "The wiki of test-repo is not mirrored", skipNotification: true });
        expect(warningJobs()[0].details).toContain("delete starred/test-repo on the destination");
        expect(savedMetadata().wikiMissingNoticedAt).toBeString();
        warn.mockRestore();
      });

      test("keeps warning in the log but adds no second activity entry", async () => {
        const warn = spyOn(console, "warn");
        const repository = wikiRepository({ wikiMissingNoticedAt: "2026-12-01T00:00:00.000Z" });

        await syncGiteaRepoEnhanced({ config: wikiConfig(true), repository }, dependencies(mock(async () => true)));

        expect(warn.mock.calls.map((call) => String(call[0]))).toContainEqual(expect.stringContaining("[Wiki]"));
        expect(warningJobs()).toHaveLength(0);
        warn.mockRestore();
      });

      test("forgets the notice once the mirror has the wiki", async () => {
        const repository = wikiRepository({ wikiMissingNoticedAt: "2026-12-01T00:00:00.000Z" });

        await syncGiteaRepoEnhanced({ config: wikiConfig(true), repository }, dependencies(mock(async () => false)));

        expect(warningJobs()).toHaveLength(0);
        expect(savedMetadata().wikiMissingNoticedAt).toBeUndefined();
      });

      test("checks nothing with wiki mirroring off, and a failed check does not fail the sync", async () => {
        const check = mock(async () => true);
        await syncGiteaRepoEnhanced({ config: wikiConfig(false), repository: wikiRepository() }, dependencies(check));
        expect(check).not.toHaveBeenCalled();

        const failing = mock(async () => {
          throw new Error("connection refused");
        });
        const result = await syncGiteaRepoEnhanced({ config: wikiConfig(true), repository: wikiRepository() }, dependencies(failing));
        expect(result).toEqual({ success: true });
        expect(warningJobs()).toHaveLength(0);
      });
    });

    describe("destination size (#479)", () => {
      const sizeConfig = {
        userId: "user123",
        githubConfig: { username: "testuser", token: "github-token", privateRepositories: false, mirrorStarred: true },
        giteaConfig: { url: "https://gitea.example.com", token: "encrypted-token", defaultOwner: "testuser", mirrorReleases: false },
      } as unknown as Partial<Config>;
      const sizeRepository = (): Repository => ({
        id: "repo-size", name: "test-repo", fullName: "ceph/test-repo", owner: "ceph",
        cloneUrl: "https://github.com/ceph/test-repo.git", isPrivate: false, isStarred: true,
        status: repoStatusEnum.parse("mirrored"), visibility: "public", userId: "user123",
        mirroredLocation: "starred/test-repo", createdAt: new Date(), updatedAt: new Date(),
      } as Repository);
      const sizeDependencies = {
        getGiteaRepoOwnerAsync: mockGetGiteaRepoOwnerAsync,
        mirrorGitHubReleasesToGitea: mockMirrorGitHubReleasesToGitea,
        mirrorGitRepoIssuesToGitea: mockMirrorGitRepoIssuesToGitea,
        mirrorGitRepoPullRequestsToGitea: mockMirrorGitRepoPullRequestsToGitea,
        mirrorGitRepoLabelsToGitea: mockMirrorGitRepoLabelsToGitea,
        mirrorGitRepoMilestonesToGitea: mockMirrorGitRepoMilestonesToGitea,
        syncRepositoryMetadataToGitea: mockSyncRepositoryMetadataToGitea,
      };
      const repoUrl = "https://gitea.example.com/api/v1/repos/starred/test-repo";

      test("records the size from the lookup the sync already makes", async () => {
        const defaultGet = mockHttpGet.getMockImplementation()!;
        mockHttpGet.mockImplementation(async (url: string, headers?: any) => {
          const response: any = await defaultGet(url, headers);
          return url === repoUrl ? { ...response, data: { ...response.data, size: 2048 } } : response;
        });

        try {
          const result = await syncGiteaRepoEnhanced(
            { config: sizeConfig, repository: sizeRepository() },
            sizeDependencies
          );
          expect(result).toEqual({ success: true });

          const successUpdate = dbUpdateSetCalls.find((data) => "lastMirrored" in data);
          expect(successUpdate.destinationSize).toBe(2048 * 1024);
          expect(successUpdate.storageCheckedAt).toBeInstanceOf(Date);
          // Read from the target lookup, not fetched again.
          expect(mockHttpGet.mock.calls.filter((call) => call[0] === repoUrl)).toHaveLength(1);
        } finally {
          mockHttpGet.mockImplementation(defaultGet);
        }
      });

      test("leaves the stored size alone when the destination reports none", async () => {
        const result = await syncGiteaRepoEnhanced(
          { config: sizeConfig, repository: sizeRepository() },
          sizeDependencies
        );
        expect(result).toEqual({ success: true });

        const successUpdate = dbUpdateSetCalls.find((data) => "lastMirrored" in data);
        expect(successUpdate).toBeDefined();
        expect("destinationSize" in successUpdate).toBe(false);
        expect("storageCheckedAt" in successUpdate).toBe(false);
      });
    });

    describe("a source that turned private (GHSA-xwcj-2r6m-pxrh)", () => {
      const config = {
        userId: "user123",
        githubConfig: { username: "testuser", token: "github-token", privateRepositories: true, mirrorStarred: true },
        giteaConfig: { url: "https://gitea.example.com", token: "encrypted-token", defaultOwner: "testuser" },
      } as unknown as Partial<Config>;
      const repo = (overrides: Partial<Repository> = {}): Repository => ({
        id: "repo-visibility",
        name: "mirror-repo",
        fullName: "user/mirror-repo",
        owner: "user",
        cloneUrl: "https://github.com/user/mirror-repo.git",
        isPrivate: false,
        isStarred: true,
        status: repoStatusEnum.parse("mirrored"),
        visibility: "public",
        userId: "user123",
        createdAt: new Date(),
        updatedAt: new Date(),
        ...overrides,
      } as Repository);
      const deps = (extra: Record<string, unknown> = {}) => ({
        getGiteaRepoOwnerAsync: mockGetGiteaRepoOwnerAsync,
        mirrorGitHubReleasesToGitea: mockMirrorGitHubReleasesToGitea,
        mirrorGitRepoIssuesToGitea: mockMirrorGitRepoIssuesToGitea,
        mirrorGitRepoPullRequestsToGitea: mockMirrorGitRepoPullRequestsToGitea,
        mirrorGitRepoLabelsToGitea: mockMirrorGitRepoLabelsToGitea,
        mirrorGitRepoMilestonesToGitea: mockMirrorGitRepoMilestonesToGitea,
        syncRepositoryMetadataToGitea: mockSyncRepositoryMetadataToGitea,
        ...extra,
      }) as any;
      const privacyPatches = () =>
        mockHttpPatch.mock.calls.filter(([, body]) => (body as any)?.private !== undefined);
      const pullRequests = () =>
        mockHttpPost.mock.calls.filter(([url]) => String(url).includes("/mirror-sync"));

      test("a public mirror is made private before anything is pulled into it", async () => {
        const pullsWhenMadePrivate: number[] = [];
        const original = mockHttpPatch.getMockImplementation()!;
        mockHttpPatch.mockImplementation(async (url: string, body?: any, headers?: any) => {
          if (body?.private === true) pullsWhenMadePrivate.push(pullRequests().length);
          return original(url, body, headers);
        });
        try {
          await syncGiteaRepoEnhanced(
            { config, repository: repo({ isPrivate: true, visibility: "private" }) },
            deps()
          );
        } finally {
          mockHttpPatch.mockImplementation(original);
        }

        expect(privacyPatches()).toHaveLength(1);
        const [url, body, headers] = privacyPatches()[0] as [string, any, any];
        expect(url).toBe("https://gitea.example.com/api/v1/repos/starred/mirror-repo");
        expect(body).toEqual({ private: true });
        expect(headers.Authorization).toBe("token encrypted-token");
        // The pull was asked for, and only after the mirror was private.
        expect(pullsWhenMadePrivate).toEqual([0]);
        expect(pullRequests()).toHaveLength(1);
        // The change shows in the activity log.
        const activity = mockCreateMirrorJob.mock.calls.map(([job]: any[]) => job);
        const entry = activity.find((job) => job.message === "Made the mirror private: mirror-repo");
        expect(entry?.status).toBe("warning");
        expect(entry?.details).toContain("starred/mirror-repo");
      });

      test("an internal source counts as private", async () => {
        await syncGiteaRepoEnhanced(
          { config, repository: repo({ isPrivate: false, visibility: "internal" }) },
          deps()
        );
        expect(privacyPatches()).toHaveLength(1);
      });

      test("a mirror the listing made private a moment ago is not changed or reported twice", async () => {
        const mirrorUrl = "https://gitea.example.com/api/v1/repos/starred/mirror-repo";
        const defaultGet = mockHttpGet.getMockImplementation()!;
        let madePrivateByListing = false;
        mockHttpGet.mockImplementation(async (url: string, headers?: any) => {
          const response: any = await defaultGet(url, headers);
          return url === mirrorUrl && madePrivateByListing
            ? { ...response, data: { ...response.data, private: true } }
            : response;
        });
        // The sync read the mirror as public; the listing that answers the
        // check makes it private before the answer comes back.
        const check = mock(async () => {
          madePrivateByListing = true;
          return true;
        });

        try {
          const result = await syncGiteaRepoEnhanced({ config, repository: repo() }, deps({ checkSourcePrivacy: check }));
          expect(result).toEqual({ success: true });
        } finally {
          mockHttpGet.mockImplementation(defaultGet);
        }

        expect(privacyPatches()).toHaveLength(0);
        expect(pullRequests()).toHaveLength(1);
        const activity = mockCreateMirrorJob.mock.calls.map(([job]: any[]) => job);
        expect(activity.some((job) => job.message === "Made the mirror private: mirror-repo")).toBe(false);
      });

      test("nothing is pulled when the mirror cannot be made private", async () => {
        const original = mockHttpPatch.getMockImplementation()!;
        mockHttpPatch.mockImplementation(async (url: string, body?: any, headers?: any) => {
          if (body?.private === true) {
            throw new MockHttpError("HTTP 403: Forbidden", 403, "Forbidden", "token lacks the scope");
          }
          return original(url, body, headers);
        });
        try {
          await expect(
            syncGiteaRepoEnhanced(
              { config, repository: repo({ isPrivate: true, visibility: "private" }) },
              deps()
            )
          ).rejects.toThrow(
            "user/mirror-repo is private on the source, but its mirror starred/mirror-repo is public and could not be made private (HTTP 403: Forbidden). Nothing was synced."
          );
        } finally {
          mockHttpPatch.mockImplementation(original);
        }

        expect(pullRequests()).toHaveLength(0);
        const failed = dbUpdateSetCalls.find((data) => data.status === "failed");
        expect(failed?.errorMessage).toContain("could not be made private");
      });

      test("a public source keeps its public mirror", async () => {
        await syncGiteaRepoEnhanced({ config, repository: repo() }, deps());
        expect(privacyPatches()).toHaveLength(0);
        expect(pullRequests()).toHaveLength(1);
      });

      test("a mirror that is already private is not looked into", async () => {
        const check = mock(async () => true);
        await syncGiteaRepoEnhanced(
          {
            config,
            repository: repo({
              name: "private-mirror-repo",
              fullName: "user/private-mirror-repo",
              cloneUrl: "https://github.com/user/private-mirror-repo.git",
            }),
          },
          deps({ checkSourcePrivacy: check })
        );
        expect(check).not.toHaveBeenCalled();
        expect(privacyPatches()).toHaveLength(0);
        expect(pullRequests()).toHaveLength(1);
      });

      test("a row that still says public is checked against its own source", async () => {
        const check = mock(async () => true);
        await syncGiteaRepoEnhanced({ config, repository: repo() }, deps({ checkSourcePrivacy: check }));

        expect(check).toHaveBeenCalledTimes(1);
        const [asked] = check.mock.calls[0] as any[];
        expect(asked.repository.fullName).toBe("user/mirror-repo");
        expect(asked.source.id).toBe("source-1");
        // An unreachable source must not stop every sync.
        expect(asked.onError).toBe("stored");
        // With the config, a sync of many repositories lists the source once.
        expect(asked.config).toBe(config);
        expect(privacyPatches()).toHaveLength(1);
      });

      describe("a mirror that still pulls with a token the user replaced", () => {
        const replacedAt = new Date("2026-11-30T10:00:00Z");
        const credentialPatches = () =>
          mockHttpPatch.mock.calls.filter(([, body]) => (body as any)?.mirror_token !== undefined);

        beforeEach(() => {
          (sourceRows[0] as any).tokenChangedAt = replacedAt;
          clearDestinationVersionCache();
        });

        afterEach(() => {
          delete (sourceRows[0] as any).tokenChangedAt;
          giteaVersion = "1.27.0";
          clearDestinationVersionCache();
        });

        test("the privacy check is told, and the mirror gets the new token before it pulls", async () => {
          const check = mock(async () => false);
          const pullsWhenHandedOver: number[] = [];
          const original = mockHttpPatch.getMockImplementation()!;
          mockHttpPatch.mockImplementation(async (url: string, body?: any, headers?: any) => {
            if (body?.mirror_token !== undefined) pullsWhenHandedOver.push(pullRequests().length);
            return original(url, body, headers);
          });
          try {
            await syncGiteaRepoEnhanced(
              { config, repository: repo({ mirrorTokenSetAt: null }) },
              deps({ checkSourcePrivacy: check })
            );
          } finally {
            mockHttpPatch.mockImplementation(original);
          }

          const [asked] = check.mock.calls[0] as any[];
          expect(asked.mirrorTokenReplaced).toBe(true);
          expect(credentialPatches()).toEqual([
            [
              "https://gitea.example.com/api/v1/repos/starred/mirror-repo",
              // The same account name as at creation, and Gitea's own schedule untouched.
              { mirror_username: "testuser", mirror_token: "github-token" },
              { Authorization: "token encrypted-token" },
            ],
          ]);
          expect(pullsWhenHandedOver).toEqual([0]);
          expect(pullRequests()).toHaveLength(1);
          expect(dbUpdateSetCalls).toContainEqual({ mirrorTokenSetAt: replacedAt });
        });

        test("a mirror made before versions were recorded gets the current token once, without counting as replaced", async () => {
          delete (sourceRows[0] as any).tokenChangedAt;
          const check = mock(async () => false);
          await syncGiteaRepoEnhanced(
            { config, repository: repo({ mirrorTokenSetAt: null }) },
            deps({ checkSourcePrivacy: check })
          );
          const [asked] = check.mock.calls[0] as any[];
          expect(asked.mirrorTokenReplaced).toBe(false);
          expect(credentialPatches()).toHaveLength(1);
          expect(dbUpdateSetCalls.some((data) => data.mirrorTokenSetAt instanceof Date)).toBe(true);

          mockHttpPatch.mockClear();
          await syncGiteaRepoEnhanced(
            { config, repository: repo({ mirrorTokenSetAt: new Date("2026-01-01T00:00:00Z") }) },
            deps({ checkSourcePrivacy: check })
          );
          expect(credentialPatches()).toHaveLength(0);
        });

        test("a mirror that already holds the current token is left alone", async () => {
          const check = mock(async () => false);
          await syncGiteaRepoEnhanced(
            { config, repository: repo({ mirrorTokenSetAt: replacedAt }) },
            deps({ checkSourcePrivacy: check })
          );
          const [asked] = check.mock.calls[0] as any[];
          expect(asked.mirrorTokenReplaced).toBe(false);
          expect(credentialPatches()).toHaveLength(0);
        });

        test("Gitea 1.26 and Forgejo cannot take it: the sync goes on with the old token", async () => {
          for (const version of ["1.26.1", "11.0.3+gitea-1.22.0"]) {
            mockHttpPost.mockClear();
            clearDestinationVersionCache();
            giteaVersion = version;
            await syncGiteaRepoEnhanced(
              { config, repository: repo({ mirrorTokenSetAt: null }) },
              deps({ checkSourcePrivacy: mock(async () => false) })
            );
            expect(credentialPatches()).toHaveLength(0);
            expect(pullRequests()).toHaveLength(1);
          }
        });

        test("a destination that refuses the new token does not stop the sync", async () => {
          const original = mockHttpPatch.getMockImplementation()!;
          mockHttpPatch.mockImplementation(async (url: string, body?: any, headers?: any) => {
            if (body?.mirror_token !== undefined) throw new MockHttpError("HTTP 500: Internal Server Error", 500, "Internal Server Error", "");
            return original(url, body, headers);
          });
          try {
            const result = await syncGiteaRepoEnhanced(
              { config, repository: repo({ mirrorTokenSetAt: null }) },
              deps({ checkSourcePrivacy: mock(async () => false) })
            );
            expect(result).toEqual({ success: true });
          } finally {
            mockHttpPatch.mockImplementation(original);
          }
          expect(pullRequests()).toHaveLength(1);
          expect(dbUpdateSetCalls.some((data) => "mirrorTokenSetAt" in data)).toBe(false);
        });
      });
    });

    describe("stalled mirror sync (#493)", () => {
      const stallConfig = {
        userId: "user123",
        githubConfig: { username: "testuser", token: "github-token", privateRepositories: false, mirrorStarred: true },
        giteaConfig: { url: "https://gitea.example.com", token: "encrypted-token", defaultOwner: "testuser", mirrorReleases: false },
      } as unknown as Partial<Config>;
      const stallDependencies = {
        getGiteaRepoOwnerAsync: mockGetGiteaRepoOwnerAsync,
        mirrorGitHubReleasesToGitea: mockMirrorGitHubReleasesToGitea,
        mirrorGitRepoIssuesToGitea: mockMirrorGitRepoIssuesToGitea,
        mirrorGitRepoPullRequestsToGitea: mockMirrorGitRepoPullRequestsToGitea,
        mirrorGitRepoLabelsToGitea: mockMirrorGitRepoLabelsToGitea,
        mirrorGitRepoMilestonesToGitea: mockMirrorGitRepoMilestonesToGitea,
        syncRepositoryMetadataToGitea: mockSyncRepositoryMetadataToGitea,
      };
      const repoUrl = "https://gitea.example.com/api/v1/repos/starred/test-repo";
      const mirrorUpdated = "2026-10-20T07:55:12Z";
      const stallRepository = (metadata?: unknown): Repository => ({
        id: "repo-stall", name: "test-repo", fullName: "ceph/test-repo", owner: "ceph",
        cloneUrl: "https://github.com/ceph/test-repo.git", isPrivate: false, isStarred: true,
        status: repoStatusEnum.parse("synced"), visibility: "public", userId: "user123",
        mirroredLocation: "starred/test-repo", createdAt: new Date(), updatedAt: new Date(),
        metadata: metadata === undefined ? null : JSON.stringify(metadata),
      } as Repository);
      const warningJobs = () =>
        mockCreateMirrorJob.mock.calls
          .map((call: any[]) => call[0])
          .filter((job: any) => job.status === "warning");
      const storedRequest = () => {
        const successUpdate = dbUpdateSetCalls.find((data) => "lastMirrored" in data);
        return JSON.parse(successUpdate.metadata).mirrorSyncRequest;
      };

      const withMirrorUpdated = async (value: string, run: () => Promise<void>) => {
        const defaultGet = mockHttpGet.getMockImplementation()!;
        mockHttpGet.mockImplementation(async (url: string, headers?: any) => {
          const response: any = await defaultGet(url, headers);
          return url === repoUrl
            ? { ...response, data: { ...response.data, mirror_updated: value } }
            : response;
        });
        try {
          await run();
        } finally {
          mockHttpGet.mockImplementation(defaultGet);
        }
      };

      test("records the request against the mirror_updated read before it", async () => {
        await withMirrorUpdated(mirrorUpdated, async () => {
          const result = await syncGiteaRepoEnhanced(
            { config: stallConfig, repository: stallRepository() },
            stallDependencies
          );
          expect(result).toEqual({ success: true });
        });

        expect(storedRequest()).toEqual({
          requestedAt: expect.any(String),
          mirrorUpdatedBefore: mirrorUpdated,
        });
        expect(warningJobs()).toHaveLength(0);
      });

      test("warns once when Gitea never ran the previous request", async () => {
        const requestedAt = new Date(Date.now() - 8 * 60 * 60 * 1000).toISOString();

        await withMirrorUpdated(mirrorUpdated, async () => {
          await syncGiteaRepoEnhanced(
            {
              config: stallConfig,
              repository: stallRepository({ mirrorSyncRequest: { requestedAt, mirrorUpdatedBefore: mirrorUpdated } }),
            },
            stallDependencies
          );
        });

        const warnings = warningJobs();
        expect(warnings).toHaveLength(1);
        expect(warnings[0].message).toBe("Gitea has not run the requested sync for starred/test-repo");
        expect(warnings[0].details).toContain("requested 8 hours ago");
        expect(warnings[0].details).toContain(`still ${mirrorUpdated}`);
        expect(warnings[0].details).toContain("Monitoring > Queues > mirror");
        expect(warnings[0].skipNotification).toBe(true);
        // The original request is kept, now marked as reported.
        expect(storedRequest()).toEqual({
          requestedAt,
          mirrorUpdatedBefore: mirrorUpdated,
          warnedAt: expect.any(String),
        });

        // The next sync finds the same request still waiting and stays quiet.
        mockCreateMirrorJob.mockClear();
        const warnedMetadata = dbUpdateSetCalls.find((data) => "lastMirrored" in data).metadata;
        dbUpdateSetCalls.length = 0;
        await withMirrorUpdated(mirrorUpdated, async () => {
          await syncGiteaRepoEnhanced(
            { config: stallConfig, repository: stallRepository(JSON.parse(warnedMetadata)) },
            stallDependencies
          );
        });
        expect(warningJobs()).toHaveLength(0);
      });

      test("warns once when Gitea's last pull failed", async () => {
        const defaultGet = mockHttpGet.getMockImplementation()!;
        mockHttpGet.mockImplementation(async (url: string, headers?: any) => {
          const response: any = await defaultGet(url, headers);
          return url === repoUrl
            ? { ...response, data: { ...response.data, mirror_updated: "2026-10-20T08:00:03Z", mirror_last_sync_at: mirrorUpdated } }
            : response;
        });
        try {
          await syncGiteaRepoEnhanced({ config: stallConfig, repository: stallRepository() }, stallDependencies);
          const warnings = warningJobs();
          expect(warnings).toHaveLength(1);
          expect(warnings[0].message).toBe("Gitea could not pull starred/test-repo");
          expect(warnings[0].details).toContain(mirrorUpdated);

          mockCreateMirrorJob.mockClear();
          const { metadata } = dbUpdateSetCalls.find((data) => "lastMirrored" in data);
          await syncGiteaRepoEnhanced(
            { config: stallConfig, repository: stallRepository(JSON.parse(metadata)) },
            stallDependencies
          );
          expect(warningJobs()).toHaveLength(0);
        } finally {
          mockHttpGet.mockImplementation(defaultGet);
        }
      });

      test("starts over once Gitea ran the previous request", async () => {
        const requestedAt = new Date(Date.now() - 8 * 60 * 60 * 1000).toISOString();
        const ranAt = "2026-10-20T08:00:03Z";

        await withMirrorUpdated(ranAt, async () => {
          await syncGiteaRepoEnhanced(
            {
              config: stallConfig,
              repository: stallRepository({ mirrorSyncRequest: { requestedAt, mirrorUpdatedBefore: mirrorUpdated } }),
            },
            stallDependencies
          );
        });

        expect(warningJobs()).toHaveLength(0);
        const record = storedRequest();
        expect(record.mirrorUpdatedBefore).toBe(ranAt);
        expect(Date.parse(record.requestedAt)).toBeGreaterThan(Date.parse(requestedAt));
      });
    });

    describe("change detection (#740)", () => {
      const cdConfig = {
        userId: "user123",
        githubConfig: { username: "testuser", token: "github-token", privateRepositories: false, mirrorStarred: true },
        giteaConfig: {
          url: "https://gitea.example.com",
          token: "encrypted-token",
          defaultOwner: "testuser",
          mirrorMetadata: true,
          mirrorIssues: true,
          mirrorPullRequests: true,
          mirrorReleases: true,
        },
      } as unknown as Partial<Config>;
      const cdDependencies = {
        getGiteaRepoOwnerAsync: mockGetGiteaRepoOwnerAsync,
        mirrorGitHubReleasesToGitea: mockMirrorGitHubReleasesToGitea,
        mirrorGitRepoIssuesToGitea: mockMirrorGitRepoIssuesToGitea,
        mirrorGitRepoPullRequestsToGitea: mockMirrorGitRepoPullRequestsToGitea,
        mirrorGitRepoLabelsToGitea: mockMirrorGitRepoLabelsToGitea,
        mirrorGitRepoMilestonesToGitea: mockMirrorGitRepoMilestonesToGitea,
        syncRepositoryMetadataToGitea: mockSyncRepositoryMetadataToGitea,
      };
      const cdRepository = (): Repository => ({
        id: "repo-cd", name: "test-repo", fullName: "ceph/test-repo", owner: "ceph",
        cloneUrl: "https://github.com/ceph/test-repo.git", isPrivate: false, isStarred: true,
        status: repoStatusEnum.parse("synced"), visibility: "public", userId: "user123",
        mirroredLocation: "starred/test-repo", createdAt: new Date(), updatedAt: new Date(),
        metadata: null,
      } as Repository);
      const mirrorSyncPosts = () =>
        mockHttpPost.mock.calls.filter((call) => String(call[0]).includes("/mirror-sync"));
      const storedState = () => {
        const successUpdate = dbUpdateSetCalls.find((data) => "lastMirrored" in data);
        return JSON.parse(successUpdate.metadata).changeDetection;
      };

      test("a plan without the code step asks for no pull and no snapshot", async () => {
        mockShouldCreatePreSyncBackup = true;
        const result = await syncGiteaRepoEnhanced(
          { config: cdConfig, repository: cdRepository(), plan: { steps: new Set(["issues"]) } },
          cdDependencies
        );
        expect(result).toEqual({ pulled: false, steps: ["issues"] });
        expect(mirrorSyncPosts()).toHaveLength(0);
        expect(mockCreatePreSyncBundleBackup).not.toHaveBeenCalled();
        expect(mockMirrorGitRepoIssuesToGitea).toHaveBeenCalledTimes(1);
        expect(mockMirrorGitRepoPullRequestsToGitea).not.toHaveBeenCalled();
        expect(mockMirrorGitHubReleasesToGitea).not.toHaveBeenCalled();
        // Description and topics follow the code or the full sync.
        expect(mockSyncRepositoryMetadataToGitea).not.toHaveBeenCalled();

        const job = mockCreateMirrorJob.mock.calls.map((call: any[]) => call[0]).find((j: any) => j.status === "synced");
        expect(job.message).toBe("Synced issues for repository: test-repo");
        const state = storedState();
        expect(Object.keys(state.steps)).toEqual(["issues"]);
      });

      test("a plan with the code step pulls and records the wiki refs it was given", async () => {
        await syncGiteaRepoEnhanced(
          {
            config: cdConfig,
            repository: cdRepository(),
            plan: { steps: new Set(["code"]), signals: { wiki: "digest-1" } },
          },
          cdDependencies
        );
        expect(mirrorSyncPosts()).toHaveLength(1);
        expect(mockMirrorGitRepoIssuesToGitea).not.toHaveBeenCalled();
        expect(storedState().steps.code).toEqual({ at: expect.any(String), signal: "digest-1" });
      });

      test("a failed step is forgotten so the next run tries it again, the others are kept", async () => {
        mockMirrorGitRepoIssuesToGitea.mockImplementationOnce(() => Promise.reject(new Error("boom")));
        await syncGiteaRepoEnhanced(
          { config: cdConfig, repository: cdRepository(), plan: { steps: new Set(["issues", "pullRequests", "releases"]) } },
          cdDependencies
        );
        const steps = storedState().steps;
        expect(steps.issues).toBeUndefined();
        expect(steps.pullRequests).toBeDefined();
        expect(steps.releases).toBeDefined();
      });

      test("a release still waiting for its tag leaves the releases step unfinished (#746)", async () => {
        mockMirrorGitHubReleasesToGitea.mockImplementationOnce((async () => ({ missingTags: 2 })) as unknown as () => Promise<void>);
        await syncGiteaRepoEnhanced(
          { config: cdConfig, repository: cdRepository(), plan: { steps: new Set(["code", "releases"]) } },
          cdDependencies
        );
        const steps = storedState().steps;
        expect(steps.releases).toBeUndefined();
        expect(steps.code).toBeDefined();
      });

      test("the release pass gets a tag wait only after this sync asked Gitea to pull (#746)", async () => {
        await syncGiteaRepoEnhanced(
          { config: cdConfig, repository: cdRepository(), plan: { steps: new Set(["code", "releases"]) } },
          cdDependencies
        );
        const pulled = (mockMirrorGitHubReleasesToGitea.mock.calls.at(-1) as unknown as [{ waitForTag?: unknown }])[0];
        expect(typeof pulled.waitForTag).toBe("function");

        mockMirrorGitHubReleasesToGitea.mockClear();
        await syncGiteaRepoEnhanced(
          { config: cdConfig, repository: cdRepository(), plan: { steps: new Set(["releases"]) } },
          cdDependencies
        );
        const notPulled = (mockMirrorGitHubReleasesToGitea.mock.calls.at(-1) as unknown as [{ waitForTag?: unknown }])[0];
        expect(notPulled.waitForTag).toBeUndefined();
      });

      test("a sync without a plan (manual, or before #740) records every step", async () => {
        await syncGiteaRepoEnhanced({ config: cdConfig, repository: cdRepository() }, cdDependencies);
        expect(mirrorSyncPosts()).toHaveLength(1);
        expect(Object.keys(storedState().steps).sort()).toEqual(
          ["code", "discussions", "images", "issues", "other", "pullRequests", "releases"]
        );
      });

      test("reads Gitea's Go durations when comparing intervals", () => {
        expect(sameMirrorInterval("8h0m0s", "8h")).toBe(true);
        expect(sameMirrorInterval("1h30m0s", "90m")).toBe(true);
        expect(sameMirrorInterval("24h0m0s", "8h")).toBe(false);
        // Anything unreadable is sent again, as before.
        expect(sameMirrorInterval(undefined, "8h")).toBe(false);
        expect(sameMirrorInterval("0s", "0")).toBe(false);
      });

      test("the mirror interval is only sent when Gitea holds another one", async () => {
        const intervalPatches = () =>
          mockHttpPatch.mock.calls.filter(([, body]) => (body as any)?.mirror_interval !== undefined);
        await syncGiteaRepoEnhanced({ config: cdConfig, repository: cdRepository() }, cdDependencies);
        expect(intervalPatches()).toHaveLength(0);

        await syncGiteaRepoEnhanced(
          {
            config: { ...cdConfig, giteaConfig: { ...cdConfig.giteaConfig, mirrorInterval: "12h" } } as Partial<Config>,
            repository: cdRepository(),
          },
          cdDependencies
        );
        expect(intervalPatches()).toHaveLength(1);
      });
    });

    describe("import still running (#521)", () => {
      // A retry or sync that lands while Gitea (or Forgejo) is still importing:
      // the repository is flagged as a mirror but has no mirror record yet, so
      // mirror-sync would answer 400 "not a mirror".
      const importConfig = {
        userId: "user123",
        githubConfig: { username: "testuser", token: "github-token", privateRepositories: false, mirrorStarred: true },
        giteaConfig: { url: "https://gitea.example.com", token: "encrypted-token", defaultOwner: "testuser", mirrorReleases: false },
      } as unknown as Partial<Config>;
      const repoUrl = "https://gitea.example.com/api/v1/repos/starred/test-repo";
      const importRepository = (): Repository => ({
        id: "repo-import", name: "test-repo", fullName: "ceph/test-repo", owner: "ceph",
        cloneUrl: "https://github.com/ceph/test-repo.git", isPrivate: false, isStarred: true,
        status: repoStatusEnum.parse("failed"), visibility: "public", userId: "user123",
        mirroredLocation: "starred/test-repo", createdAt: new Date(), updatedAt: new Date(),
      } as Repository);

      let repoReads = 0;
      let readsAtMirrorSync: number[] = [];
      let sleeps: number[] = [];

      // A wait on a fake clock, so the test does not sleep through Gitea's import.
      const fastWait = () => {
        let time = 0;
        return (args: any) =>
          realWaitForGiteaImport({
            ...args,
            now: () => time,
            sleep: async (ms: number) => {
              sleeps.push(ms);
              time += ms;
            },
          }) as any;
      };

      /** Gitea reports an import for the first `importingReads` reads of the repository. */
      const withImport = async (importingReads: number, run: () => Promise<void>) => {
        const defaultGet = mockHttpGet.getMockImplementation()!;
        const defaultPost = mockHttpPost.getMockImplementation()!;
        repoReads = 0;
        readsAtMirrorSync = [];
        sleeps = [];
        mockHttpGet.mockImplementation(async (url: string, headers?: any) => {
          const response: any = await defaultGet(url, headers);
          if (url !== repoUrl) return response;
          repoReads++;
          const importing = repoReads <= importingReads;
          return {
            ...response,
            data: { ...response.data, empty: importing, mirror_interval: importing ? "" : "8h0m0s" },
          };
        });
        mockHttpPost.mockImplementation(async (url: string, body?: any, headers?: any) => {
          if (url.includes("/mirror-sync")) readsAtMirrorSync.push(repoReads);
          return defaultPost(url, body, headers);
        });
        try {
          await run();
        } finally {
          mockHttpGet.mockImplementation(defaultGet);
          mockHttpPost.mockImplementation(defaultPost);
        }
      };

      const dependencies = () => ({
        getGiteaRepoOwnerAsync: mockGetGiteaRepoOwnerAsync,
        mirrorGitHubReleasesToGitea: mockMirrorGitHubReleasesToGitea,
        mirrorGitRepoIssuesToGitea: mockMirrorGitRepoIssuesToGitea,
        mirrorGitRepoPullRequestsToGitea: mockMirrorGitRepoPullRequestsToGitea,
        mirrorGitRepoLabelsToGitea: mockMirrorGitRepoLabelsToGitea,
        mirrorGitRepoMilestonesToGitea: mockMirrorGitRepoMilestonesToGitea,
        syncRepositoryMetadataToGitea: mockSyncRepositoryMetadataToGitea,
        waitForGiteaImport: fastWait(),
      });

      test("waits for the import to finish before asking Gitea to sync", async () => {
        await withImport(3, async () => {
          const result = await syncGiteaRepoEnhanced(
            { config: importConfig, repository: importRepository() },
            dependencies()
          );
          expect(result).toEqual({ success: true });
        });

        // The first read finds the import, two polls still do, the third does not.
        expect(sleeps).toHaveLength(3);
        expect(readsAtMirrorSync).toEqual([4]);
      });

      test("says what to do when the import has not finished after the wait", async () => {
        await withImport(Number.POSITIVE_INFINITY, async () => {
          await expect(
            syncGiteaRepoEnhanced({ config: importConfig, repository: importRepository() }, dependencies())
          ).rejects.toThrow(
            "Gitea is still importing starred/test-repo after 30 minutes. Retry once it has finished."
          );
        });

        expect(readsAtMirrorSync).toEqual([]);
        const failure = dbUpdateSetCalls.at(-1);
        expect(failure.status).toBe("failed");
        expect(failure.errorMessage).toContain("delete the repository in Gitea and retry");
      });

      test("a finished mirror is synced without waiting", async () => {
        await withImport(0, async () => {
          await syncGiteaRepoEnhanced({ config: importConfig, repository: importRepository() }, dependencies());
        });

        expect(sleeps).toEqual([]);
        expect(readsAtMirrorSync).toEqual([1]);
      });
    });

    describe("GitHub App sources", () => {
      const appConfig = {
        userId: "user123",
        githubConfig: { username: "testuser", token: "", privateRepositories: false, mirrorStarred: false },
        giteaConfig: { url: "https://gitea.example.com", token: "encrypted-token", defaultOwner: "testuser", mirrorReleases: false, mirrorInterval: "8h" },
      } as unknown as Partial<Config>;
      const appRepository = () => ({
        id: "repo-1", sourceId: "source-1", name: "test-repo", fullName: "ceph/test-repo",
        owner: "ceph", cloneUrl: "https://github.com/ceph/test-repo.git", isPrivate: false,
        isStarred: false, status: repoStatusEnum.parse("mirrored"), visibility: "public",
        userId: "user123", mirroredLocation: "starred/test-repo", createdAt: new Date(), updatedAt: new Date(),
      } as Repository);
      // Injected so the sync makes no GitHub calls with the fake token.
      const appDependencies = {
        getGiteaRepoOwnerAsync: mockGetGiteaRepoOwnerAsync,
        mirrorGitHubReleasesToGitea: mockMirrorGitHubReleasesToGitea,
        mirrorGitRepoIssuesToGitea: mockMirrorGitRepoIssuesToGitea,
        mirrorGitRepoPullRequestsToGitea: mockMirrorGitRepoPullRequestsToGitea,
        mirrorGitRepoLabelsToGitea: mockMirrorGitRepoLabelsToGitea,
        mirrorGitRepoMilestonesToGitea: mockMirrorGitRepoMilestonesToGitea,
        syncRepositoryMetadataToGitea: mockSyncRepositoryMetadataToGitea,
      };
      let originalToken: string | null;

      beforeEach(() => {
        originalToken = sourceRows[0].token;
        sourceRows[0].token = encodeGitHubAppCredentials({ appId: "123", installationId: "456", privateKey: "-----BEGIN PRIVATE KEY-----\ntest\n-----END PRIVATE KEY-----" });
        clearDestinationVersionCache();
      });

      afterEach(() => {
        sourceRows[0].token = originalToken;
        giteaVersion = "1.27.0";
        clearDestinationVersionCache();
      });

      test("refreshes the mirror credentials before triggering a sync", async () => {
        await syncGiteaRepoEnhanced({ config: appConfig, repository: appRepository() }, appDependencies);
        const repoPatches = mockHttpPatch.mock.calls.filter(
          (call) => call[0] === "https://gitea.example.com/api/v1/repos/starred/test-repo"
        );
        // Only the credential refresh: the configured 8h interval is not
        // re-applied, since Gitea would then pull with an expired token.
        expect(repoPatches).toEqual([
          [
            "https://gitea.example.com/api/v1/repos/starred/test-repo",
            { mirror_username: "x-access-token", mirror_token: "ghs_fresh", mirror_interval: "0h" },
            { Authorization: "token encrypted-token" },
          ],
        ]);
        expect(mockHttpPost.mock.calls.some((call) => String(call[0]).includes("/mirror-sync"))).toBe(true);
      });

      test("accepts the Gitea 28+ version line", async () => {
        giteaVersion = "29.0.0+dev-160-g55186ca39b";
        await syncGiteaRepoEnhanced({ config: appConfig, repository: appRepository() }, appDependencies);
        expect(mockHttpPost.mock.calls.some((call) => String(call[0]).includes("/mirror-sync"))).toBe(true);
      });

      test("refuses to sync on Gitea 1.26, which ignores mirror credentials", async () => {
        giteaVersion = "1.26.1";
        await expect(
          syncGiteaRepoEnhanced({ config: appConfig, repository: appRepository() }, appDependencies)
        ).rejects.toThrow("GitHub App sources need Gitea 1.27 or later");
        expect(mockHttpPost.mock.calls.some((call) => String(call[0]).includes("/mirror-sync"))).toBe(false);
      });

      test("refuses to sync on Forgejo", async () => {
        giteaVersion = "11.0.3+gitea-1.22.0";
        await expect(
          syncGiteaRepoEnhanced({ config: appConfig, repository: appRepository() }, appDependencies)
        ).rejects.toThrow("GitHub App sources need Gitea 1.27 or later");
        expect(mockHttpPost.mock.calls.some((call) => String(call[0]).includes("/mirror-sync"))).toBe(false);
      });
    });

    test("finds a mirror transferred to another owner through the search and syncs it there (#400)", async () => {
      const config = {
        userId: "user123",
        githubConfig: {
          username: "testuser",
          token: "github-token",
          privateRepositories: false,
          mirrorStarred: true,
        },
        giteaConfig: {
          url: "https://gitea.example.com",
          token: "encrypted-token",
          defaultOwner: "testuser",
          mirrorReleases: true,
        },
      } as unknown as Partial<Config>;

      // Recorded at starred/moved-repo, which the mock answers with 404; the
      // expected owner is also "starred". Only the search knows where it went.
      const repository = {
        id: "repo400",
        name: "moved-repo",
        fullName: "user/moved-repo",
        owner: "user",
        url: "https://github.com/user/moved-repo",
        cloneUrl: "https://github.com/user/moved-repo.git",
        isPrivate: false,
        isStarred: true,
        status: repoStatusEnum.parse("mirrored"),
        visibility: "public",
        userId: "user123",
        mirroredLocation: "starred/moved-repo",
        createdAt: new Date(),
        updatedAt: new Date(),
      } as Repository;

      const result = await syncGiteaRepoEnhanced(
        { config, repository },
        {
          getGiteaRepoOwnerAsync: mockGetGiteaRepoOwnerAsync,
          mirrorGitHubReleasesToGitea: mockMirrorGitHubReleasesToGitea,
          mirrorGitRepoIssuesToGitea: mockMirrorGitRepoIssuesToGitea,
          mirrorGitRepoPullRequestsToGitea: mockMirrorGitRepoPullRequestsToGitea,
          mirrorGitRepoLabelsToGitea: mockMirrorGitRepoLabelsToGitea,
          mirrorGitRepoMilestonesToGitea: mockMirrorGitRepoMilestonesToGitea,
          syncRepositoryMetadataToGitea: mockSyncRepositoryMetadataToGitea,
        }
      );

      expect(result).toEqual({ success: true });

      const searchCalls = mockHttpGet.mock.calls.filter((call) =>
        String(call[0]).includes("/api/v1/repos/search?")
      );
      expect(searchCalls).toHaveLength(1);
      expect(String(searchCalls[0][0])).toContain("q=moved-repo");

      // The hit for another source with the same name is skipped.
      const mirrorSyncCalls = mockHttpPost.mock.calls.filter((call) =>
        String(call[0]).includes("/mirror-sync")
      );
      expect(mirrorSyncCalls).toHaveLength(1);
      expect(String(mirrorSyncCalls[0][0])).toContain("/api/v1/repos/neworg/moved-repo/mirror-sync");

      // The success write repoints the row so the next run goes straight there.
      const recorded = dbUpdateSetCalls.filter((call) => call.mirroredLocation).pop();
      expect(recorded?.mirroredLocation).toBe("neworg/moved-repo");
      expect(recorded?.status).toBe("synced");
    });

    test("points copied links at a mirror found under another owner, and saves where they point (#700)", async () => {
      const config = {
        userId: "user123",
        githubConfig: {
          username: "testuser",
          token: "github-token",
          privateRepositories: false,
          mirrorStarred: true,
        },
        giteaConfig: {
          url: "https://gitea.example.com",
          token: "encrypted-token",
          defaultOwner: "testuser",
          mirrorReleases: true,
        },
      } as unknown as Partial<Config>;

      const repository = {
        id: "repo700",
        name: "moved-repo",
        fullName: "user/moved-repo",
        owner: "user",
        url: "https://github.com/user/moved-repo",
        cloneUrl: "https://github.com/user/moved-repo.git",
        isPrivate: false,
        isStarred: true,
        status: repoStatusEnum.parse("mirrored"),
        visibility: "public",
        userId: "user123",
        mirroredLocation: "starred/moved-repo",
        metadata: JSON.stringify({ linksLocation: "starred/moved-repo" }),
        createdAt: new Date(),
        updatedAt: new Date(),
      } as Repository;

      const pointed: Array<{ owner: string; repo: string; was?: string }> = [];
      const result = await syncGiteaRepoEnhanced(
        { config, repository },
        {
          getGiteaRepoOwnerAsync: mockGetGiteaRepoOwnerAsync,
          mirrorGitHubReleasesToGitea: mockMirrorGitHubReleasesToGitea,
          mirrorGitRepoIssuesToGitea: mockMirrorGitRepoIssuesToGitea,
          mirrorGitRepoPullRequestsToGitea: mockMirrorGitRepoPullRequestsToGitea,
          mirrorGitRepoLabelsToGitea: mockMirrorGitRepoLabelsToGitea,
          mirrorGitRepoMilestonesToGitea: mockMirrorGitRepoMilestonesToGitea,
          syncRepositoryMetadataToGitea: mockSyncRepositoryMetadataToGitea,
          pointLinksAtMirror: async ({ mirror, state }) => {
            pointed.push({ ...mirror, was: state.linksLocation });
            state.linksLocation = `${mirror.owner}/${mirror.repo}`;
            return true;
          },
        }
      );

      expect(result).toEqual({ success: true });
      expect(pointed).toEqual([{ owner: "neworg", repo: "moved-repo", was: "starred/moved-repo" }]);
      const recorded = dbUpdateSetCalls.filter((call) => call.mirroredLocation).pop();
      expect(recorded?.mirroredLocation).toBe("neworg/moved-repo");
      expect(JSON.parse(String(recorded?.metadata)).linksLocation).toBe("neworg/moved-repo");
    });

    test("still reports not found when every search hit mirrors another source", async () => {
      const config = {
        userId: "user123",
        githubConfig: {
          username: "testuser",
          token: "github-token",
          privateRepositories: false,
          mirrorStarred: true,
        },
        giteaConfig: {
          url: "https://gitea.example.com",
          token: "encrypted-token",
          defaultOwner: "testuser",
          mirrorReleases: true,
        },
      } as unknown as Partial<Config>;

      // Same name as the search hits, but this repository comes from third/.
      const repository = {
        id: "repo401",
        name: "moved-repo",
        fullName: "third/moved-repo",
        owner: "third",
        url: "https://github.com/third/moved-repo",
        cloneUrl: "https://github.com/third/moved-repo.git",
        isPrivate: false,
        isStarred: true,
        status: repoStatusEnum.parse("mirrored"),
        visibility: "public",
        userId: "user123",
        mirroredLocation: "starred/moved-repo",
        createdAt: new Date(),
        updatedAt: new Date(),
      } as Repository;

      await expect(
        syncGiteaRepoEnhanced(
          { config, repository },
          {
            getGiteaRepoOwnerAsync: mockGetGiteaRepoOwnerAsync,
            mirrorGitHubReleasesToGitea: mockMirrorGitHubReleasesToGitea,
            mirrorGitRepoIssuesToGitea: mockMirrorGitRepoIssuesToGitea,
            mirrorGitRepoPullRequestsToGitea: mockMirrorGitRepoPullRequestsToGitea,
            mirrorGitRepoLabelsToGitea: mockMirrorGitRepoLabelsToGitea,
            mirrorGitRepoMilestonesToGitea: mockMirrorGitRepoMilestonesToGitea,
            syncRepositoryMetadataToGitea: mockSyncRepositoryMetadataToGitea,
          }
        )
      ).rejects.toThrow("not found in Gitea");

      const mirrorSyncCalls = mockHttpPost.mock.calls.filter((call) =>
        String(call[0]).includes("/mirror-sync")
      );
      expect(mirrorSyncCalls).toHaveLength(0);
    });

    test("falls back to the archived-{name} candidate when repository.status is 'archived'", async () => {
      // Regression for #331 follow-up: repos archived before mirroredLocation
      // was backfilled on rename (or any lingering false-positive orphan hit)
      // are unreachable by name/expected-owner alone once archiveGiteaRepo has
      // renamed them in Gitea to `archived-{sanitized name}`. syncGiteaRepoEnhanced
      // must still find them via "Manual Sync" without manual intervention.
      const config = {
        userId: "user123",
        githubConfig: {
          username: "testuser",
          token: "github-token",
          privateRepositories: false,
          mirrorStarred: true,
        },
        giteaConfig: {
          url: "https://gitea.example.com",
          token: "encrypted-token",
          defaultOwner: "testuser",
          mirrorReleases: false,
        },
      } as unknown as Partial<Config>;

      const repository = {
        id: "repoArchived1",
        name: "broken-repo",
        fullName: "user/broken-repo",
        owner: "user",
        cloneUrl: "https://github.com/user/broken-repo.git",
        isPrivate: false,
        isStarred: true,
        status: repoStatusEnum.parse("archived"),
        visibility: "public",
        userId: "user123",
        // No mirroredLocation recorded — this repo predates the DB backfill
        // added alongside archiveGiteaRepo's new return value.
        createdAt: new Date(),
        updatedAt: new Date(),
      } as Repository;

      const result = await syncGiteaRepoEnhanced(
        { config, repository },
        {
          getGiteaRepoOwnerAsync: mockGetGiteaRepoOwnerAsync,
          mirrorGitHubReleasesToGitea: mockMirrorGitHubReleasesToGitea,
          mirrorGitRepoIssuesToGitea: mockMirrorGitRepoIssuesToGitea,
          mirrorGitRepoPullRequestsToGitea: mockMirrorGitRepoPullRequestsToGitea,
          mirrorGitRepoLabelsToGitea: mockMirrorGitRepoLabelsToGitea,
          mirrorGitRepoMilestonesToGitea: mockMirrorGitRepoMilestonesToGitea,
          syncRepositoryMetadataToGitea: mockSyncRepositoryMetadataToGitea,
        }
      );

      expect(result).toEqual({ success: true });

      const mirrorSyncCalls = mockHttpPost.mock.calls.filter((call) =>
        String(call[0]).includes("/mirror-sync")
      );
      expect(mirrorSyncCalls).toHaveLength(1);
      expect(String(mirrorSyncCalls[0][0])).toContain(
        "/api/v1/repos/starred/archived-broken-repo/mirror-sync"
      );
      // The base (pre-archive) name must have been probed and rejected
      // (404) before falling back to the archived-{name} candidate.
      const repoInfoGets = mockHttpGet.mock.calls.filter((call) =>
        String(call[0]).includes("/api/v1/repos/starred/")
      );
      expect(
        repoInfoGets.some((call) =>
          String(call[0]).endsWith("/api/v1/repos/starred/broken-repo")
        )
      ).toBe(true);
      expect(
        repoInfoGets.some((call) =>
          String(call[0]).endsWith("/api/v1/repos/starred/archived-broken-repo")
        )
      ).toBe(true);
    });

    test("finds a legacy cleanup mirror by its archived- name", async () => {
      // A row cleanup archived before status "archived" was kept may say only
      // isArchived. Its mirror lives at archived-{name}, which mirrors this
      // row's source, and no location is recorded.
      const config = {
        userId: "user123",
        githubConfig: {
          username: "testuser",
          token: "github-token",
          privateRepositories: false,
          mirrorStarred: true,
        },
        giteaConfig: {
          url: "https://gitea.example.com",
          token: "encrypted-token",
          defaultOwner: "testuser",
          mirrorReleases: false,
        },
      } as unknown as Partial<Config>;

      const repository = {
        id: "repoLegacyArchived1",
        name: "broken-repo",
        fullName: "user/broken-repo",
        owner: "user",
        cloneUrl: "https://github.com/user/broken-repo.git",
        isPrivate: false,
        isStarred: true,
        isArchived: true,
        status: repoStatusEnum.parse("failed"),
        visibility: "public",
        userId: "user123",
        createdAt: new Date(),
        updatedAt: new Date(),
      } as Repository;

      const result = await syncGiteaRepoEnhanced(
        { config, repository },
        {
          getGiteaRepoOwnerAsync: mockGetGiteaRepoOwnerAsync,
          mirrorGitHubReleasesToGitea: mockMirrorGitHubReleasesToGitea,
          mirrorGitRepoIssuesToGitea: mockMirrorGitRepoIssuesToGitea,
          mirrorGitRepoPullRequestsToGitea: mockMirrorGitRepoPullRequestsToGitea,
          mirrorGitRepoLabelsToGitea: mockMirrorGitRepoLabelsToGitea,
          mirrorGitRepoMilestonesToGitea: mockMirrorGitRepoMilestonesToGitea,
          syncRepositoryMetadataToGitea: mockSyncRepositoryMetadataToGitea,
        }
      );

      expect(result).toEqual({ success: true });
      const mirrorSyncCalls = mockHttpPost.mock.calls.filter((call) =>
        String(call[0]).includes("/mirror-sync")
      );
      expect(mirrorSyncCalls).toHaveLength(1);
      expect(String(mirrorSyncCalls[0][0])).toContain(
        "/api/v1/repos/starred/archived-broken-repo/mirror-sync"
      );
    });

    test("adopts canonical identity from response body when GET follows a stale-name redirect", async () => {
      // Regression for #331 follow-up, verified end-to-end on Forgejo 15.0.3:
      // when a repo has been renamed (e.g. by the orphan-archive flow, or
      // manually by a user), Forgejo answers a GET for the OLD name with a
      // 301 redirect to the new name. Bun's fetch follows it silently and
      // returns 200 with the repo's CURRENT data in the body, while the
      // code still has the stale name it requested. If syncGiteaRepoEnhanced
      // kept using the requested (stale) name for the follow-up POST
      // .../mirror-sync, that POST would hit the same 301, get its method
      // downgraded to GET per the WHATWG redirect spec, and the POST-only
      // endpoint would return 405. This must work for non-archived repos
      // too — a user renaming a repo in Forgejo manually is the general case.
      const config = {
        userId: "user123",
        githubConfig: {
          username: "testuser",
          token: "github-token",
          privateRepositories: false,
          mirrorStarred: true,
        },
        giteaConfig: {
          url: "https://gitea.example.com",
          token: "encrypted-token",
          defaultOwner: "testuser",
          mirrorReleases: false,
        },
      } as unknown as Partial<Config>;

      const repository = {
        id: "repoRenamed1",
        name: "renamed-repo",
        fullName: "user/renamed-repo",
        owner: "user",
        cloneUrl: "https://github.com/user/renamed-repo.git",
        isPrivate: false,
        isStarred: true,
        status: repoStatusEnum.parse("mirrored"),
        visibility: "public",
        userId: "user123",
        // Stale: recorded before the rename happened in Gitea/Forgejo.
        mirroredLocation: "starred/renamed-repo",
        createdAt: new Date(),
        updatedAt: new Date(),
      } as Repository;

      const result = await syncGiteaRepoEnhanced(
        { config, repository },
        {
          getGiteaRepoOwnerAsync: mockGetGiteaRepoOwnerAsync,
          mirrorGitHubReleasesToGitea: mockMirrorGitHubReleasesToGitea,
          mirrorGitRepoIssuesToGitea: mockMirrorGitRepoIssuesToGitea,
          mirrorGitRepoPullRequestsToGitea: mockMirrorGitRepoPullRequestsToGitea,
          mirrorGitRepoLabelsToGitea: mockMirrorGitRepoLabelsToGitea,
          mirrorGitRepoMilestonesToGitea: mockMirrorGitRepoMilestonesToGitea,
          syncRepositoryMetadataToGitea: mockSyncRepositoryMetadataToGitea,
        }
      );

      expect(result).toEqual({ success: true });

      const mirrorSyncCalls = mockHttpPost.mock.calls.filter((call) =>
        String(call[0]).includes("/mirror-sync")
      );
      expect(mirrorSyncCalls).toHaveLength(1);
      expect(String(mirrorSyncCalls[0][0])).toContain(
        "/api/v1/repos/starred/archived-renamed-repo/mirror-sync"
      );
      expect(String(mirrorSyncCalls[0][0])).not.toContain(
        "/api/v1/repos/starred/renamed-repo/mirror-sync"
      );
    });

    test("keeps archived repos archived and skips the mirror-interval PATCH on Manual Sync", async () => {
      // Documented contract (AutomationSettings.tsx): "Archive renames mirror
      // backups with an archived- prefix and disables automatic syncs—use
      // Manual Sync when you want to refresh." A successful Manual Sync of an
      // archived repo must therefore refresh once WITHOUT (a) flipping status
      // to "synced" (which would re-enroll it into the scheduler's auto-sync
      // pool), (b) clearing the archived errorMessage annotation, or
      // (c) PATCHing the mirror interval (which would re-enable Forgejo's own
      // periodic pulling that archiveGiteaRepo disabled).
      const config = {
        userId: "user123",
        githubConfig: {
          username: "testuser",
          token: "github-token",
          privateRepositories: false,
          mirrorStarred: true,
        },
        giteaConfig: {
          url: "https://gitea.example.com",
          token: "encrypted-token",
          defaultOwner: "testuser",
          mirrorReleases: false,
          // Would normally trigger the mirror-interval PATCH on every sync.
          mirrorInterval: "8h",
        },
      } as unknown as Partial<Config>;

      const repository = {
        id: "repoArchived2",
        name: "broken-repo",
        fullName: "user/broken-repo",
        owner: "user",
        url: "https://github.com/user/broken-repo",
        cloneUrl: "https://github.com/user/broken-repo.git",
        isPrivate: false,
        isStarred: true,
        status: repoStatusEnum.parse("archived"),
        isArchived: true,
        visibility: "public",
        userId: "user123",
        errorMessage: "Repository archived - no longer on the source",
        createdAt: new Date(),
        updatedAt: new Date(),
      } as Repository;

      const result = await syncGiteaRepoEnhanced(
        { config, repository },
        {
          getGiteaRepoOwnerAsync: mockGetGiteaRepoOwnerAsync,
          mirrorGitHubReleasesToGitea: mockMirrorGitHubReleasesToGitea,
          mirrorGitRepoIssuesToGitea: mockMirrorGitRepoIssuesToGitea,
          mirrorGitRepoPullRequestsToGitea: mockMirrorGitRepoPullRequestsToGitea,
          mirrorGitRepoLabelsToGitea: mockMirrorGitRepoLabelsToGitea,
          mirrorGitRepoMilestonesToGitea: mockMirrorGitRepoMilestonesToGitea,
          syncRepositoryMetadataToGitea: mockSyncRepositoryMetadataToGitea,
        }
      );

      expect(result).toEqual({ success: true });

      // The mirror-sync itself must still happen (that's the point of
      // Manual Sync on an archived repo).
      const mirrorSyncCalls = mockHttpPost.mock.calls.filter((call) =>
        String(call[0]).includes("/mirror-sync")
      );
      expect(mirrorSyncCalls).toHaveLength(1);
      expect(String(mirrorSyncCalls[0][0])).toContain(
        "/api/v1/repos/starred/archived-broken-repo/mirror-sync"
      );

      // No mirror-interval PATCH despite config.giteaConfig.mirrorInterval.
      // (A mirror with no recorded token is given the current one, which
      // changes nothing else.)
      expect(mockHttpPatch.mock.calls.filter(([, body]) => (body as any)?.mirror_interval !== undefined)).toEqual([]);

      // The success-path DB update (the one recording lastMirrored) keeps
      // status "archived" and does not clear errorMessage.
      const successUpdate = dbUpdateSetCalls.find((data) => "lastMirrored" in data);
      expect(successUpdate).toBeDefined();
      expect(successUpdate.status).toBe("archived");
      expect("errorMessage" in successUpdate).toBe(false);
      expect(successUpdate.mirroredLocation).toBe("starred/archived-broken-repo");
    });

    // Status "archived" means archived by cleanup, and nothing else (#801).
    // A repository archived only on its source keeps syncing, and a cleanup-
    // archived row stays archived, with its message, on every write of a
    // failed run: each inner failure write rethrows into the outer one.
    describe("archived status means archived by cleanup (#801)", () => {
      const config = {
        userId: "user123",
        githubConfig: {
          username: "testuser",
          token: "github-token",
          privateRepositories: false,
          mirrorStarred: true,
        },
        giteaConfig: {
          url: "https://gitea.example.com",
          token: "encrypted-token",
          defaultOwner: "testuser",
          mirrorReleases: false,
          // The mirror holds "8h", so a sync that may send it does.
          mirrorInterval: "24h",
        },
      } as unknown as Partial<Config>;

      const row = (overrides: Partial<Repository> = {}): Repository => ({
        id: "repo-801",
        name: "test-repo",
        fullName: "user/test-repo",
        owner: "user",
        url: "https://github.com/user/test-repo",
        cloneUrl: "https://github.com/user/test-repo.git",
        isPrivate: false,
        isStarred: true,
        status: repoStatusEnum.parse("synced"),
        visibility: "public",
        userId: "user123",
        createdAt: new Date(),
        updatedAt: new Date(),
        ...overrides,
      } as Repository);

      const cleanupArchived = (overrides: Partial<Repository> = {}): Repository =>
        row({
          status: repoStatusEnum.parse("archived"),
          isArchived: true,
          errorMessage: "Repository archived - no longer on the source",
          ...overrides,
        });

      const deps = () => ({
        getGiteaRepoOwnerAsync: mockGetGiteaRepoOwnerAsync,
        mirrorGitHubReleasesToGitea: mockMirrorGitHubReleasesToGitea,
        mirrorGitRepoIssuesToGitea: mockMirrorGitRepoIssuesToGitea,
        mirrorGitRepoPullRequestsToGitea: mockMirrorGitRepoPullRequestsToGitea,
        mirrorGitRepoLabelsToGitea: mockMirrorGitRepoLabelsToGitea,
        mirrorGitRepoMilestonesToGitea: mockMirrorGitRepoMilestonesToGitea,
        syncRepositoryMetadataToGitea: mockSyncRepositoryMetadataToGitea,
      });

      /** mirror-sync answers with `error`; every other POST as usual. */
      const withMirrorSyncError = async (error: Error, run: () => Promise<void>) => {
        const defaultPost = mockHttpPost.getMockImplementation()!;
        mockHttpPost.mockImplementation(async (url: string, body?: any, headers?: any) => {
          if (url.includes("/mirror-sync")) throw error;
          return defaultPost(url, body, headers);
        });
        try {
          await run();
        } finally {
          mockHttpPost.mockImplementation(defaultPost);
        }
      };

      const expectStaysArchived = () => {
        expect(dbUpdateSetCalls.length).toBeGreaterThan(0);
        expect(dbUpdateSetCalls.filter((set) => set.status === "failed")).toEqual([]);
        expect(dbUpdateSetCalls.filter((set) => "errorMessage" in set)).toEqual([]);
        expect(dbUpdateSetCalls.at(-1).status).toBe("archived");
      };

      test("keeps syncing a repository archived on its source", async () => {
        const result = await syncGiteaRepoEnhanced(
          { config, repository: row({ isArchived: true }) },
          deps()
        );

        expect(result).toEqual({ success: true });
        expect(
          mockHttpPatch.mock.calls
            .filter(([, body]) => (body as any)?.mirror_interval !== undefined)
            .map(([url, body]) => [url, (body as any).mirror_interval])
        ).toEqual([["https://gitea.example.com/api/v1/repos/starred/test-repo", "24h"]]);
        const statuses = dbUpdateSetCalls.map((set) => set.status).filter(Boolean);
        expect(statuses.at(-1)).toBe("synced");
        const successUpdate = dbUpdateSetCalls.find((set) => "lastMirrored" in set);
        expect(successUpdate.errorMessage).toBeNull();
      });

      test("a failed sync of an archived row stays archived", async () => {
        await withMirrorSyncError(
          new HttpError("Internal Server Error", 500, "Internal Server Error"),
          async () => {
            await expect(
              syncGiteaRepoEnhanced({ config, repository: cleanupArchived() }, deps())
            ).rejects.toThrow("Internal Server Error");
          }
        );

        expectStaysArchived();
      });

      test("a 405 on an archived row keeps it archived", async () => {
        await withMirrorSyncError(
          new HttpError("Method Not Allowed", 405, "Method Not Allowed", ""),
          async () => {
            await expect(
              syncGiteaRepoEnhanced({ config, repository: cleanupArchived() }, deps())
            ).rejects.toThrow("Method Not Allowed");
          }
        );

        expectStaysArchived();
      });

      test("a 'not a mirror' answer keeps an archived row archived", async () => {
        await withMirrorSyncError(
          new HttpError(
            "Bad Request",
            400,
            "Bad Request",
            JSON.stringify({ message: "Repository is not a mirror" })
          ),
          async () => {
            await expect(
              syncGiteaRepoEnhanced({ config, repository: cleanupArchived() }, deps())
            ).rejects.toThrow("Bad Request");
          }
        );

        expectStaysArchived();
      });

      test("a non-mirror target keeps an archived row archived", async () => {
        await expect(
          syncGiteaRepoEnhanced(
            {
              config,
              repository: cleanupArchived({
                name: "non-mirror-repo",
                fullName: "user/non-mirror-repo",
                url: "https://github.com/user/non-mirror-repo",
                cloneUrl: "https://github.com/user/non-mirror-repo.git",
              }),
            },
            deps()
          )
        ).rejects.toThrow("Repository non-mirror-repo is not a mirror. Cannot sync.");

        expectStaysArchived();
      });

      test("a failed sync of a synced row becomes failed", async () => {
        await withMirrorSyncError(
          new HttpError("Internal Server Error", 500, "Internal Server Error"),
          async () => {
            await expect(syncGiteaRepoEnhanced({ config, repository: row() }, deps())).rejects.toThrow(
              "Internal Server Error"
            );
          }
        );

        const last = dbUpdateSetCalls.at(-1);
        expect(last.status).toBe("failed");
        expect(last.errorMessage).toBe("Internal Server Error");
      });
    });

    test("rejects an archived-{name} fallback candidate whose original_url points at a different source", async () => {
      // Two sources sharing a base name: the user mirrors user/collide-repo,
      // but starred/archived-collide-repo in Gitea is the archived mirror of
      // otheruser/collide-repo. The guessed archived-{name} fallback must be
      // rejected via its original_url instead of syncing (and rewriting the
      // DB row of) the wrong repository. With every candidate exhausted, the
      // sync fails with the not-found error.
      const config = {
        userId: "user123",
        githubConfig: {
          username: "testuser",
          token: "github-token",
          privateRepositories: false,
          mirrorStarred: true,
        },
        giteaConfig: {
          url: "https://gitea.example.com",
          token: "encrypted-token",
          defaultOwner: "testuser",
          mirrorReleases: false,
        },
      } as unknown as Partial<Config>;

      const repository = {
        id: "repoCollide1",
        name: "collide-repo",
        fullName: "user/collide-repo",
        owner: "user",
        url: "https://github.com/user/collide-repo",
        cloneUrl: "https://github.com/user/collide-repo.git",
        isPrivate: false,
        isStarred: true,
        status: repoStatusEnum.parse("archived"),
        isArchived: true,
        visibility: "public",
        userId: "user123",
        // No mirroredLocation — forces reliance on the guessed fallback.
        createdAt: new Date(),
        updatedAt: new Date(),
      } as Repository;

      await expect(
        syncGiteaRepoEnhanced(
          { config, repository },
          {
            getGiteaRepoOwnerAsync: mockGetGiteaRepoOwnerAsync,
            mirrorGitHubReleasesToGitea: mockMirrorGitHubReleasesToGitea,
            mirrorGitRepoIssuesToGitea: mockMirrorGitRepoIssuesToGitea,
            mirrorGitRepoPullRequestsToGitea: mockMirrorGitRepoPullRequestsToGitea,
            mirrorGitRepoLabelsToGitea: mockMirrorGitRepoLabelsToGitea,
            mirrorGitRepoMilestonesToGitea: mockMirrorGitRepoMilestonesToGitea,
            syncRepositoryMetadataToGitea: mockSyncRepositoryMetadataToGitea,
          }
        )
      ).rejects.toThrow("Repository collide-repo not found in Gitea. Tried locations:");

      // The wrong repo must never receive a mirror-sync POST.
      const mirrorSyncCalls = mockHttpPost.mock.calls.filter((call) =>
        String(call[0]).includes("/mirror-sync")
      );
      expect(mirrorSyncCalls).toHaveLength(0);
      // The fallback candidate WAS probed (and then rejected by the guard).
      expect(
        mockHttpGet.mock.calls.some((call) =>
          String(call[0]).endsWith("/api/v1/repos/starred/archived-collide-repo")
        )
      ).toBe(true);
    });

    test("blocks sync when pre-sync snapshot fails and blocking is enabled", async () => {
      mockShouldCreatePreSyncBackup = true;
      mockShouldBlockSyncOnBackupFailure = true;
      mockCreatePreSyncBundleBackup.mockImplementation(() =>
        Promise.reject(new Error("simulated backup failure"))
      );

      const config = {
        userId: "user123",
        githubConfig: {
          username: "testuser",
          token: "github-token",
          privateRepositories: false,
          mirrorStarred: true,
        },
        giteaConfig: {
          url: "https://gitea.example.com",
          token: "encrypted-token",
          defaultOwner: "testuser",
          mirrorReleases: false,
          backupStrategy: "always",
          blockSyncOnBackupFailure: true,
        },
      } as unknown as Partial<Config>;

      const repository = {
        id: "repo456",
        name: "mirror-repo",
        fullName: "user/mirror-repo",
        owner: "user",
        cloneUrl: "https://github.com/user/mirror-repo.git",
        isPrivate: false,
        isStarred: true,
        status: repoStatusEnum.parse("mirrored"),
        visibility: "public",
        userId: "user123",
        createdAt: new Date(),
        updatedAt: new Date(),
      } as Repository;

      await expect(
        syncGiteaRepoEnhanced(
          { config, repository },
          {
            getGiteaRepoOwnerAsync: mockGetGiteaRepoOwnerAsync,
            mirrorGitHubReleasesToGitea: mockMirrorGitHubReleasesToGitea,
            mirrorGitRepoIssuesToGitea: mockMirrorGitRepoIssuesToGitea,
            mirrorGitRepoPullRequestsToGitea: mockMirrorGitRepoPullRequestsToGitea,
            mirrorGitRepoLabelsToGitea: mockMirrorGitRepoLabelsToGitea,
            mirrorGitRepoMilestonesToGitea: mockMirrorGitRepoMilestonesToGitea,
            syncRepositoryMetadataToGitea: mockSyncRepositoryMetadataToGitea,
          }
        )
      ).rejects.toThrow("Snapshot failed; sync blocked to protect history.");

      const mirrorSyncCalls = mockHttpPost.mock.calls.filter((call) =>
        String(call[0]).includes("/mirror-sync")
      );
      expect(mirrorSyncCalls.length).toBe(0);
    });

    test("syncs an empty mirror, which has nothing to snapshot, without logging a snapshot", async () => {
      mockShouldCreatePreSyncBackup = true;
      mockShouldBlockSyncOnBackupFailure = true;
      mockCreatePreSyncBundleBackup.mockImplementation(() =>
        Promise.resolve({ bundlePath: null })
      );

      const config = {
        userId: "user123",
        githubConfig: {
          username: "testuser",
          token: "github-token",
          privateRepositories: false,
          mirrorStarred: true,
        },
        giteaConfig: {
          url: "https://gitea.example.com",
          token: "encrypted-token",
          defaultOwner: "testuser",
          mirrorReleases: false,
          backupStrategy: "always",
          blockSyncOnBackupFailure: true,
        },
      } as unknown as Partial<Config>;

      const repository = {
        id: "repo456",
        name: "mirror-repo",
        fullName: "user/mirror-repo",
        owner: "user",
        cloneUrl: "https://github.com/user/mirror-repo.git",
        isPrivate: false,
        isStarred: true,
        status: repoStatusEnum.parse("mirrored"),
        visibility: "public",
        userId: "user123",
        createdAt: new Date(),
        updatedAt: new Date(),
      } as Repository;

      await syncGiteaRepoEnhanced(
        { config, repository },
        {
          getGiteaRepoOwnerAsync: mockGetGiteaRepoOwnerAsync,
          mirrorGitHubReleasesToGitea: mockMirrorGitHubReleasesToGitea,
          mirrorGitRepoIssuesToGitea: mockMirrorGitRepoIssuesToGitea,
          mirrorGitRepoPullRequestsToGitea: mockMirrorGitRepoPullRequestsToGitea,
          mirrorGitRepoLabelsToGitea: mockMirrorGitRepoLabelsToGitea,
          mirrorGitRepoMilestonesToGitea: mockMirrorGitRepoMilestonesToGitea,
          syncRepositoryMetadataToGitea: mockSyncRepositoryMetadataToGitea,
        }
      );

      expect(mockCreatePreSyncBundleBackup).toHaveBeenCalledTimes(1);
      const mirrorSyncCalls = mockHttpPost.mock.calls.filter((call) =>
        String(call[0]).includes("/mirror-sync")
      );
      expect(mirrorSyncCalls.length).toBe(1);
      expect(mockCreateMirrorJob.mock.calls.filter((call: any[]) => call[0]?.kind === "snapshot")).toEqual([]);
    });

    test("continues sync when pre-sync snapshot fails and blocking is disabled", async () => {
      mockShouldCreatePreSyncBackup = true;
      mockShouldBlockSyncOnBackupFailure = false;
      mockCreatePreSyncBundleBackup.mockImplementation(() =>
        Promise.reject(new Error("simulated backup failure"))
      );

      const config = {
        userId: "user123",
        githubConfig: {
          username: "testuser",
          token: "github-token",
          privateRepositories: false,
          mirrorStarred: true,
        },
        giteaConfig: {
          url: "https://gitea.example.com",
          token: "encrypted-token",
          defaultOwner: "testuser",
          mirrorReleases: false,
          backupBeforeSync: true,
          blockSyncOnBackupFailure: false,
        },
      } as unknown as Partial<Config>;

      const repository = {
        id: "repo457",
        name: "mirror-repo",
        fullName: "user/mirror-repo",
        owner: "user",
        cloneUrl: "https://github.com/user/mirror-repo.git",
        isPrivate: false,
        isStarred: true,
        status: repoStatusEnum.parse("mirrored"),
        visibility: "public",
        userId: "user123",
        createdAt: new Date(),
        updatedAt: new Date(),
      } as Repository;

      const result = await syncGiteaRepoEnhanced(
        { config, repository },
        {
          getGiteaRepoOwnerAsync: mockGetGiteaRepoOwnerAsync,
          mirrorGitHubReleasesToGitea: mockMirrorGitHubReleasesToGitea,
          mirrorGitRepoIssuesToGitea: mockMirrorGitRepoIssuesToGitea,
          mirrorGitRepoPullRequestsToGitea: mockMirrorGitRepoPullRequestsToGitea,
          mirrorGitRepoLabelsToGitea: mockMirrorGitRepoLabelsToGitea,
          mirrorGitRepoMilestonesToGitea: mockMirrorGitRepoMilestonesToGitea,
          syncRepositoryMetadataToGitea: mockSyncRepositoryMetadataToGitea,
        }
      );

      expect(result).toEqual({ success: true });
      const mirrorSyncCalls = mockHttpPost.mock.calls.filter((call) =>
        String(call[0]).includes("/mirror-sync")
      );
      expect(mirrorSyncCalls.length).toBe(1);
    });

    test("mirrors metadata components when enabled and not previously synced", async () => {
      const config = {
        userId: "user123",
        githubConfig: {
          username: "testuser",
          token: "github-token",
          privateRepositories: true,
          mirrorStarred: false,
        },
        giteaConfig: {
          url: "https://gitea.example.com",
          token: "encrypted-token",
          defaultOwner: "testuser",
          mirrorReleases: true,
          mirrorMetadata: true,
          mirrorIssues: true,
          mirrorPullRequests: true,
          mirrorLabels: true,
          mirrorMilestones: true,
        },
      } as unknown as Partial<Config>;

      const repository = {
        id: "repo789",
        name: "metadata-repo",
        fullName: "user/metadata-repo",
        owner: "user",
        cloneUrl: "https://github.com/user/metadata-repo.git",
        isPrivate: false,
        isStarred: false,
        status: repoStatusEnum.parse("mirrored"),
        visibility: "public",
        userId: "user123",
        createdAt: new Date(),
        updatedAt: new Date(),
        metadata: null,
      } as Repository;

      await syncGiteaRepoEnhanced(
        { config, repository },
        {
          getGiteaRepoOwnerAsync: mockGetGiteaRepoOwnerAsync,
          mirrorGitHubReleasesToGitea: mockMirrorGitHubReleasesToGitea,
          mirrorGitRepoIssuesToGitea: mockMirrorGitRepoIssuesToGitea,
          mirrorGitRepoPullRequestsToGitea: mockMirrorGitRepoPullRequestsToGitea,
          mirrorGitRepoLabelsToGitea: mockMirrorGitRepoLabelsToGitea,
          mirrorGitRepoMilestonesToGitea: mockMirrorGitRepoMilestonesToGitea,
          syncRepositoryMetadataToGitea: mockSyncRepositoryMetadataToGitea,
        }
      );

      expect(mockMirrorGitHubReleasesToGitea).toHaveBeenCalledTimes(1);
      expect(mockMirrorGitRepoIssuesToGitea).toHaveBeenCalledTimes(1);
      expect(mockMirrorGitRepoPullRequestsToGitea).toHaveBeenCalledTimes(1);
      expect(mockMirrorGitRepoMilestonesToGitea).toHaveBeenCalledTimes(1);
      // Labels should be skipped because issues already import them
      expect(mockMirrorGitRepoLabelsToGitea).not.toHaveBeenCalled();
      // Milestones run first and their ids reach the issues and pull
      // requests passes, which assign each item to its milestone (#460).
      const issuesArgs = (mockMirrorGitRepoIssuesToGitea.mock.calls[0] as any[])[0];
      const pullsArgs = (mockMirrorGitRepoPullRequestsToGitea.mock.calls[0] as any[])[0];
      expect(issuesArgs.milestoneIds).toBe(mockMilestoneIds);
      expect(pullsArgs.milestoneIds).toBe(mockMilestoneIds);
    });

    test("skips every metadata kind when GitHub answers 404 for the repository (#608)", async () => {
      const config = {
        userId: "user123",
        githubConfig: {
          username: "testuser",
          token: "github-token",
          privateRepositories: true,
          mirrorStarred: false,
        },
        giteaConfig: {
          url: "https://gitea.example.com",
          token: "encrypted-token",
          defaultOwner: "testuser",
          mirrorReleases: true,
          mirrorMetadata: true,
          mirrorIssues: true,
          mirrorPullRequests: true,
          mirrorLabels: true,
          mirrorMilestones: true,
          mirrorSecurityAdvisories: true,
        },
      } as unknown as Partial<Config>;

      const repository = {
        id: "repo-gone",
        name: "metadata-repo",
        fullName: "user/metadata-repo",
        owner: "user",
        cloneUrl: "https://github.com/user/metadata-repo.git",
        isPrivate: false,
        isStarred: false,
        status: repoStatusEnum.parse("mirrored"),
        visibility: "public",
        userId: "user123",
        createdAt: new Date(),
        updatedAt: new Date(),
        metadata: null,
      } as Repository;

      const mirrorAdvisories = mock(() => Promise.resolve());
      mockSyncRepositoryMetadataToGitea.mockImplementationOnce(() =>
        Promise.resolve({ sourceNotFound: true }),
      );
      const warnings: string[] = [];
      const originalWarn = console.warn;
      console.warn = (...args: unknown[]) => {
        warnings.push(args.map(String).join(" "));
      };
      try {
        await syncGiteaRepoEnhanced(
          { config, repository },
          {
            getGiteaRepoOwnerAsync: mockGetGiteaRepoOwnerAsync,
            mirrorGitHubReleasesToGitea: mockMirrorGitHubReleasesToGitea,
            mirrorGitRepoIssuesToGitea: mockMirrorGitRepoIssuesToGitea,
            mirrorGitRepoPullRequestsToGitea: mockMirrorGitRepoPullRequestsToGitea,
            mirrorGitRepoLabelsToGitea: mockMirrorGitRepoLabelsToGitea,
            mirrorGitRepoMilestonesToGitea: mockMirrorGitRepoMilestonesToGitea,
            syncRepositoryMetadataToGitea: mockSyncRepositoryMetadataToGitea,
            mirrorSecurityAdvisoriesToGitea: mirrorAdvisories as any,
          }
        );
      } finally {
        console.warn = originalWarn;
      }

      expect(mockMirrorGitHubReleasesToGitea).not.toHaveBeenCalled();
      expect(mockMirrorGitRepoIssuesToGitea).not.toHaveBeenCalled();
      expect(mockMirrorGitRepoPullRequestsToGitea).not.toHaveBeenCalled();
      expect(mockMirrorGitRepoMilestonesToGitea).not.toHaveBeenCalled();
      expect(mockMirrorGitRepoLabelsToGitea).not.toHaveBeenCalled();
      expect(mirrorAdvisories).not.toHaveBeenCalled();
      // One line says why, instead of a failure per kind.
      const about = warnings.filter((line) => line.includes("user/metadata-repo"));
      expect(about).toEqual([
        "[Sync] Skipped metadata for user/metadata-repo: GitHub answers 404 for it, so it was deleted or the token can no longer see it.",
      ]);
    });

    test("skips issues and PRs when metadata shows they were already synced", async () => {
      const config = {
        userId: "user123",
        githubConfig: {
          username: "testuser",
          token: "github-token",
          privateRepositories: true,
          mirrorStarred: false,
        },
        giteaConfig: {
          url: "https://gitea.example.com",
          token: "encrypted-token",
          defaultOwner: "testuser",
          mirrorReleases: false,
          mirrorMetadata: true,
          mirrorIssues: true,
          mirrorPullRequests: true,
          mirrorLabels: true,
          mirrorMilestones: true,
        },
      } as unknown as Partial<Config>;

      const repository = {
        id: "repo790",
        name: "already-synced-repo",
        fullName: "user/already-synced-repo",
        owner: "user",
        cloneUrl: "https://github.com/user/already-synced-repo.git",
        isPrivate: false,
        isStarred: false,
        status: repoStatusEnum.parse("mirrored"),
        visibility: "public",
        userId: "user123",
        createdAt: new Date(),
        updatedAt: new Date(),
        metadata: JSON.stringify({
          components: {
            releases: true,
            issues: true,
            pullRequests: true,
            labels: true,
            milestones: true,
          },
          lastSyncedAt: new Date().toISOString(),
        }),
      } as Repository;

      await syncGiteaRepoEnhanced(
        { config, repository },
        {
          getGiteaRepoOwnerAsync: mockGetGiteaRepoOwnerAsync,
          mirrorGitHubReleasesToGitea: mockMirrorGitHubReleasesToGitea,
          mirrorGitRepoIssuesToGitea: mockMirrorGitRepoIssuesToGitea,
          mirrorGitRepoPullRequestsToGitea: mockMirrorGitRepoPullRequestsToGitea,
          mirrorGitRepoLabelsToGitea: mockMirrorGitRepoLabelsToGitea,
          mirrorGitRepoMilestonesToGitea: mockMirrorGitRepoMilestonesToGitea,
          syncRepositoryMetadataToGitea: mockSyncRepositoryMetadataToGitea,
        }
      );

      // Metadata reconciliation now runs on every sync (mirror* functions
      // are idempotent and PATCH existing entries by marker/name/title).
      // Releases are still skipped here because the flag is off in this config.
      // Labels are still skipped because the issues path also handles labels.
      expect(mockMirrorGitHubReleasesToGitea).not.toHaveBeenCalled();
      expect(mockMirrorGitRepoIssuesToGitea).toHaveBeenCalledTimes(1);
      expect(mockMirrorGitRepoPullRequestsToGitea).toHaveBeenCalledTimes(1);
      expect(mockMirrorGitRepoLabelsToGitea).not.toHaveBeenCalled();
      expect(mockMirrorGitRepoMilestonesToGitea).toHaveBeenCalledTimes(1);
    });

    test("mirrors metadata through an anonymous client for a tokenless GitHub source", async () => {
      // WP2: a GitHub source connected without a token still drives metadata
      // mirroring. ensureOctokit falls back to an anonymous public client
      // (60 req/hr) instead of skipping metadata entirely.
      const originalToken = sourceRows[0].token;
      sourceRows[0].token = null;
      try {
        const config = {
          userId: "user123",
          githubConfig: {
            username: "testuser",
            token: "github-token",
            privateRepositories: false,
            mirrorStarred: true,
          },
          giteaConfig: {
            url: "https://gitea.example.com",
            token: "encrypted-token",
            defaultOwner: "testuser",
            mirrorReleases: true,
          },
        } as unknown as Partial<Config>;

        const repository = {
          id: "repo456",
          name: "mirror-repo",
          fullName: "user/mirror-repo",
          owner: "user",
          cloneUrl: "https://github.com/user/mirror-repo.git",
          isPrivate: false,
          isStarred: true,
          status: repoStatusEnum.parse("mirrored"),
          visibility: "public",
          userId: "user123",
          createdAt: new Date(),
          updatedAt: new Date(),
        } as Repository;

        const result = await syncGiteaRepoEnhanced(
          { config, repository },
          {
            getGiteaRepoOwnerAsync: mockGetGiteaRepoOwnerAsync,
            mirrorGitHubReleasesToGitea: mockMirrorGitHubReleasesToGitea,
            mirrorGitRepoIssuesToGitea: mockMirrorGitRepoIssuesToGitea,
            mirrorGitRepoPullRequestsToGitea: mockMirrorGitRepoPullRequestsToGitea,
            mirrorGitRepoLabelsToGitea: mockMirrorGitRepoLabelsToGitea,
            mirrorGitRepoMilestonesToGitea: mockMirrorGitRepoMilestonesToGitea,
            syncRepositoryMetadataToGitea: mockSyncRepositoryMetadataToGitea,
          }
        );

        expect(result).toEqual({ success: true });
        // The metadata reconciliation and the release mirror both received
        // a non-null client resolved from the tokenless GitHub source.
        expect(mockSyncRepositoryMetadataToGitea).toHaveBeenCalledTimes(1);
        const metadataCall = mockSyncRepositoryMetadataToGitea.mock.calls[0][0];
        expect(metadataCall.octokit).not.toBeNull();
        expect(mockMirrorGitHubReleasesToGitea).toHaveBeenCalledTimes(1);
        expect(
          mockMirrorGitHubReleasesToGitea.mock.calls[0][0].octokit
        ).toBeDefined();
      } finally {
        sourceRows[0].token = originalToken;
      }
    });

    test("skips GitHub metadata for a repository pinned to a GitLab source", async () => {
      // WP2 guard: only GitHub sources get an Octokit. A repository pinned
      // to a GitLab source resolves no client and metadata stays skipped.
      const originalRows = sourceRows.splice(
        0,
        sourceRows.length,
        {
          id: "source-gitlab",
          userId: "user123",
          name: "GitLab",
          provider: "gitlab",
          url: "https://gitlab.com",
          username: "",
          token: "gitlab-token",
          enabled: true,
          createdAt: new Date(0),
          updatedAt: new Date(0),
        }
      );
      try {
        const config = {
          userId: "user123",
          githubConfig: {
            username: "testuser",
            token: "github-token",
            privateRepositories: false,
            mirrorStarred: false,
          },
          giteaConfig: {
            url: "https://gitea.example.com",
            token: "encrypted-token",
            defaultOwner: "testuser",
            mirrorReleases: true,
          },
        } as unknown as Partial<Config>;

        const repository = {
          id: "repo794",
          name: "mirror-repo",
          fullName: "group/mirror-repo",
          owner: "group",
          cloneUrl: "https://gitlab.com/group/mirror-repo.git",
          isPrivate: false,
          isStarred: false,
          status: repoStatusEnum.parse("mirrored"),
          visibility: "public",
          userId: "user123",
          sourceId: "source-gitlab",
          sourceProvider: "gitlab",
          sourceUrl: "https://gitlab.com",
          createdAt: new Date(),
          updatedAt: new Date(),
        } as Repository;

        const result = await syncGiteaRepoEnhanced(
          { config, repository },
          {
            getGiteaRepoOwnerAsync: mockGetGiteaRepoOwnerAsync,
            mirrorGitHubReleasesToGitea: mockMirrorGitHubReleasesToGitea,
            mirrorGitRepoIssuesToGitea: mockMirrorGitRepoIssuesToGitea,
            mirrorGitRepoPullRequestsToGitea: mockMirrorGitRepoPullRequestsToGitea,
            mirrorGitRepoLabelsToGitea: mockMirrorGitRepoLabelsToGitea,
            mirrorGitRepoMilestonesToGitea: mockMirrorGitRepoMilestonesToGitea,
            syncRepositoryMetadataToGitea: mockSyncRepositoryMetadataToGitea,
          }
        );

        expect(result).toEqual({ success: true });
        // No GitHub client for a GitLab source: metadata reconciliation is
        // handed a null octokit and the GitHub-only mirrors never run.
        expect(mockSyncRepositoryMetadataToGitea).toHaveBeenCalledTimes(1);
        const metadataCall = mockSyncRepositoryMetadataToGitea.mock.calls[0][0];
        expect(metadataCall.octokit).toBeNull();
        expect(mockMirrorGitHubReleasesToGitea).not.toHaveBeenCalled();
      } finally {
        sourceRows.splice(0, sourceRows.length, ...originalRows);
      }
    });

    test("forwards the release filters to a Gitea source release mirror", async () => {
      // The Gitea/Forgejo source path has its own release mirror (#440); it has
      // to receive the same resolved filters as the GitHub path.
      const originalRows = sourceRows.splice(
        0,
        sourceRows.length,
        {
          id: "source-gitea",
          userId: "user123",
          name: "Gitea",
          provider: "gitea",
          url: "https://git.example.com",
          username: "",
          token: "source-token",
          enabled: true,
          createdAt: new Date(0),
          updatedAt: new Date(0),
        }
      );
      try {
        const config = {
          userId: "user123",
          githubConfig: {
            username: "testuser",
            token: "github-token",
            privateRepositories: false,
            mirrorStarred: false,
          },
          giteaConfig: {
            url: "https://gitea.example.com",
            token: "encrypted-token",
            defaultOwner: "testuser",
            mirrorReleases: true,
            releaseIncludeTags: ["v*"],
          },
        } as unknown as Partial<Config>;

        const repository = {
          id: "repo795",
          name: "mirror-repo",
          fullName: "group/mirror-repo",
          owner: "group",
          cloneUrl: "https://git.example.com/group/mirror-repo.git",
          isPrivate: false,
          isStarred: false,
          status: repoStatusEnum.parse("mirrored"),
          visibility: "public",
          userId: "user123",
          sourceId: "source-gitea",
          sourceProvider: "gitea",
          sourceUrl: "https://git.example.com",
          mirrorOverrides: { releaseExcludeTags: ["*-rc.*"] },
          createdAt: new Date(),
          updatedAt: new Date(),
        } as unknown as Repository;

        const result = await syncGiteaRepoEnhanced(
          { config, repository },
          {
            getGiteaRepoOwnerAsync: mockGetGiteaRepoOwnerAsync,
            mirrorGitHubReleasesToGitea: mockMirrorGitHubReleasesToGitea,
            mirrorGiteaSourceReleasesToGitea: mockMirrorGiteaSourceReleasesToGitea,
            mirrorGitRepoIssuesToGitea: mockMirrorGitRepoIssuesToGitea,
            mirrorGitRepoPullRequestsToGitea: mockMirrorGitRepoPullRequestsToGitea,
            mirrorGitRepoLabelsToGitea: mockMirrorGitRepoLabelsToGitea,
            mirrorGitRepoMilestonesToGitea: mockMirrorGitRepoMilestonesToGitea,
            syncRepositoryMetadataToGitea: mockSyncRepositoryMetadataToGitea,
          }
        );

        expect(result).toEqual({ success: true });
        expect(mockMirrorGitHubReleasesToGitea).not.toHaveBeenCalled();
        expect(mockMirrorGiteaSourceReleasesToGitea).toHaveBeenCalledTimes(1);
        const releaseCall = mockMirrorGiteaSourceReleasesToGitea.mock.calls[0][0] as any;
        expect(releaseCall.connection.token).toBe("source-token");
        expect(releaseCall.releaseIncludeTags).toEqual(["v*"]);
        expect(releaseCall.releaseExcludeTags).toEqual(["*-rc.*"]);
      } finally {
        sourceRows.splice(0, sourceRows.length, ...originalRows);
      }
    });

    test("reads a Gitea source's issues, pull requests, labels and milestones from that instance (#720)", async () => {
      const originalRows = sourceRows.splice(0, sourceRows.length, {
        id: "source-gitea",
        userId: "user123",
        name: "Forgejo",
        provider: "gitea",
        url: "https://git.example.com",
        username: "",
        token: "source-token",
        enabled: true,
        createdAt: new Date(0),
        updatedAt: new Date(0),
      });
      try {
        const config = {
          userId: "user123",
          githubConfig: { username: "testuser", token: "github-token", privateRepositories: false, mirrorStarred: false },
          giteaConfig: {
            url: "https://gitea.example.com",
            token: "encrypted-token",
            defaultOwner: "testuser",
            mirrorReleases: false,
            mirrorMetadata: true,
            mirrorIssues: true,
            mirrorPullRequests: true,
            mirrorLabels: true,
            mirrorMilestones: true,
          },
        } as unknown as Partial<Config>;
        const repository = {
          id: "repo720",
          name: "mirror-repo",
          fullName: "group/mirror-repo",
          owner: "group",
          cloneUrl: "https://git.example.com/group/mirror-repo.git",
          isPrivate: false,
          isStarred: false,
          status: repoStatusEnum.parse("mirrored"),
          visibility: "public",
          userId: "user123",
          sourceId: "source-gitea",
          sourceProvider: "gitea",
          sourceUrl: "https://git.example.com",
          createdAt: new Date(),
          updatedAt: new Date(),
        } as unknown as Repository;

        const result = await syncGiteaRepoEnhanced(
          { config, repository },
          {
            getGiteaRepoOwnerAsync: mockGetGiteaRepoOwnerAsync,
            mirrorGitHubReleasesToGitea: mockMirrorGitHubReleasesToGitea,
            mirrorGiteaSourceReleasesToGitea: mockMirrorGiteaSourceReleasesToGitea,
            mirrorGitRepoIssuesToGitea: mockMirrorGitRepoIssuesToGitea,
            mirrorGitRepoPullRequestsToGitea: mockMirrorGitRepoPullRequestsToGitea,
            mirrorGitRepoLabelsToGitea: mockMirrorGitRepoLabelsToGitea,
            mirrorGitRepoMilestonesToGitea: mockMirrorGitRepoMilestonesToGitea,
            syncRepositoryMetadataToGitea: mockSyncRepositoryMetadataToGitea,
          }
        );

        expect(result).toEqual({ success: true });
        const { metadataSourceName } = await import("./source-providers/gitea-metadata");
        for (const pass of [mockMirrorGitRepoMilestonesToGitea, mockMirrorGitRepoIssuesToGitea, mockMirrorGitRepoPullRequestsToGitea]) {
          expect(pass).toHaveBeenCalledTimes(1);
          expect(metadataSourceName((pass.mock.calls[0] as any[])[0].octokit)).toBe("git.example.com");
        }
        // Issues bring their labels along.
        expect(mockMirrorGitRepoLabelsToGitea).not.toHaveBeenCalled();
        // Topics and description stay with the GitHub client, which a Gitea source has none of.
        expect((mockSyncRepositoryMetadataToGitea.mock.calls[0] as any[])[0].octokit).toBeNull();
      } finally {
        sourceRows.splice(0, sourceRows.length, ...originalRows);
      }
    });

    test("reads a GitLab source's issues, merge requests, labels and milestones from GitLab, and no releases (#726)", async () => {
      const originalRows = sourceRows.splice(0, sourceRows.length, {
        id: "source-gitlab",
        userId: "user123",
        name: "GitLab",
        provider: "gitlab",
        url: "https://gitlab.example.com",
        username: "alice",
        token: "source-token",
        enabled: true,
        createdAt: new Date(0),
        updatedAt: new Date(0),
      });
      try {
        const config = {
          userId: "user123",
          githubConfig: { username: "testuser", token: "github-token", privateRepositories: false, mirrorStarred: false },
          giteaConfig: {
            url: "https://gitea.example.com",
            token: "encrypted-token",
            defaultOwner: "testuser",
            mirrorReleases: true,
            mirrorMetadata: true,
            mirrorIssues: true,
            mirrorPullRequests: true,
            mirrorLabels: true,
            mirrorMilestones: true,
          },
        } as unknown as Partial<Config>;
        const repository = {
          id: "repo726",
          name: "mirror-repo",
          fullName: "group/sub/mirror-repo",
          owner: "group",
          url: "https://gitlab.example.com/group/sub/mirror-repo",
          cloneUrl: "https://gitlab.example.com/group/sub/mirror-repo.git",
          isPrivate: false,
          isStarred: false,
          status: repoStatusEnum.parse("mirrored"),
          visibility: "public",
          userId: "user123",
          sourceId: "source-gitlab",
          sourceProvider: "gitlab",
          sourceUrl: "https://gitlab.example.com",
          sourceRepoId: "4321",
          createdAt: new Date(),
          updatedAt: new Date(),
        } as unknown as Repository;

        const result = await syncGiteaRepoEnhanced(
          { config, repository },
          {
            getGiteaRepoOwnerAsync: mockGetGiteaRepoOwnerAsync,
            mirrorGitHubReleasesToGitea: mockMirrorGitHubReleasesToGitea,
            mirrorGiteaSourceReleasesToGitea: mockMirrorGiteaSourceReleasesToGitea,
            mirrorGitRepoIssuesToGitea: mockMirrorGitRepoIssuesToGitea,
            mirrorGitRepoPullRequestsToGitea: mockMirrorGitRepoPullRequestsToGitea,
            mirrorGitRepoLabelsToGitea: mockMirrorGitRepoLabelsToGitea,
            mirrorGitRepoMilestonesToGitea: mockMirrorGitRepoMilestonesToGitea,
            syncRepositoryMetadataToGitea: mockSyncRepositoryMetadataToGitea,
          }
        );

        expect(result).toEqual({ success: true });
        const { metadataSourceName } = await import("./source-providers/metadata-client");
        for (const pass of [mockMirrorGitRepoMilestonesToGitea, mockMirrorGitRepoIssuesToGitea, mockMirrorGitRepoPullRequestsToGitea]) {
          expect(pass).toHaveBeenCalledTimes(1);
          expect(metadataSourceName((pass.mock.calls[0] as any[])[0].octokit)).toBe("gitlab.example.com");
        }
        expect(mockMirrorGitRepoLabelsToGitea).not.toHaveBeenCalled();
        // GitLab releases are not read.
        expect(mockMirrorGitHubReleasesToGitea).not.toHaveBeenCalled();
        expect(mockMirrorGiteaSourceReleasesToGitea).not.toHaveBeenCalled();
        expect((mockSyncRepositoryMetadataToGitea.mock.calls[0] as any[])[0].octokit).toBeNull();
      } finally {
        sourceRows.splice(0, sourceRows.length, ...originalRows);
      }
    });

    test("copies a GitLab project's container images from GitLab, with the source's token (#749)", async () => {
      const originalRows = sourceRows.splice(0, sourceRows.length, {
        id: "source-gitlab",
        userId: "user123",
        name: "GitLab",
        provider: "gitlab",
        url: "https://gitlab.example.com",
        username: "alice",
        token: "source-token",
        enabled: true,
        createdAt: new Date(0),
        updatedAt: new Date(0),
      });
      try {
        const config = {
          userId: "user123",
          githubConfig: { username: "testuser", token: "github-token", privateRepositories: false, mirrorStarred: false },
          giteaConfig: {
            url: "https://gitea.example.com",
            token: "encrypted-token",
            defaultOwner: "testuser",
            mirrorReleases: false,
            mirrorContainerImages: true,
          },
        } as unknown as Partial<Config>;
        const repository = {
          id: "repo749",
          name: "mirror-repo",
          fullName: "group/sub/mirror-repo",
          owner: "group",
          url: "https://gitlab.example.com/group/sub/mirror-repo",
          cloneUrl: "https://gitlab.example.com/group/sub/mirror-repo.git",
          isPrivate: false,
          isStarred: false,
          status: repoStatusEnum.parse("mirrored"),
          visibility: "public",
          userId: "user123",
          sourceId: "source-gitlab",
          sourceProvider: "gitlab",
          sourceUrl: "https://gitlab.example.com",
          sourceRepoId: "4321",
          createdAt: new Date(),
          updatedAt: new Date(),
        } as unknown as Repository;
        const gitLabImages = mock(async () => ({ packages: 1, copied: 1, upToDate: 0, failed: 0 }));
        const gitHubImages = mock(async () => ({ packages: 0, copied: 0, upToDate: 0, failed: 0 }));

        const result = await syncGiteaRepoEnhanced(
          { config, repository },
          {
            getGiteaRepoOwnerAsync: mockGetGiteaRepoOwnerAsync,
            mirrorGitHubReleasesToGitea: mockMirrorGitHubReleasesToGitea,
            mirrorGitRepoIssuesToGitea: mockMirrorGitRepoIssuesToGitea,
            mirrorGitRepoPullRequestsToGitea: mockMirrorGitRepoPullRequestsToGitea,
            mirrorGitRepoLabelsToGitea: mockMirrorGitRepoLabelsToGitea,
            mirrorGitRepoMilestonesToGitea: mockMirrorGitRepoMilestonesToGitea,
            syncRepositoryMetadataToGitea: mockSyncRepositoryMetadataToGitea,
            mirrorContainerImagesToGitea: gitHubImages,
            mirrorGitLabContainerImagesToGitea: gitLabImages,
          }
        );

        expect(result).toEqual({ success: true });
        expect(gitHubImages).not.toHaveBeenCalled();
        expect(gitLabImages).toHaveBeenCalledTimes(1);
        const call = (gitLabImages.mock.calls[0] as any[])[0];
        expect(call).toMatchObject({ project: "4321", giteaRepoName: "mirror-repo" });
        expect(call.connection).toMatchObject({ provider: "gitlab", url: "https://gitlab.example.com", username: "alice" });
        expect(call.connection.token).toBeString();
      } finally {
        sourceRows.splice(0, sourceRows.length, ...originalRows);
      }
    });
  });

  describe("transferGiteaRepo", () => {
    const config = {
      giteaConfig: {
        url: "https://gitea.example.com",
        token: "encrypted-token",
        defaultOwner: "testuser",
      },
    } as unknown as Partial<Config>;

    test("a completed transfer answers with the new owner and is not pending (#400)", async () => {
      const result = await transferGiteaRepo({
        config,
        owner: "mirrors",
        repoName: "done-repo",
        newOwner: "archive",
      });

      expect(result.pending).toBe(false);
      expect(result.repo.owner).toEqual({ login: "archive" });
      const call = mockHttpPost.mock.calls.find((c) =>
        String(c[0]).includes("/api/v1/repos/mirrors/done-repo/transfer")
      );
      expect(call).toBeDefined();
      expect((call as any[])[1]).toEqual({ new_owner: "archive" });
    });

    test("a transfer waiting for acceptance keeps the old owner and is pending", async () => {
      const result = await transferGiteaRepo({
        config,
        owner: "mirrors",
        repoName: "pending-repo",
        newOwner: "someone",
      });

      expect(result.pending).toBe(true);
      expect(result.repo.owner).toEqual({ login: "mirrors" });
    });
  });
});

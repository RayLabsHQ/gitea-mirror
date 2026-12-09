import { describe, test, expect, mock, beforeEach, afterEach } from "bun:test";
import { runsIsolated } from "@/tests/isolated";

// The module mocks below would leak into the test files that run after
// this one, so the mocks and tests only run in a child process.
const isChild = runsIsolated(import.meta.path);
import type { MirrorRepoRequest } from "@/types/mirror";
import { POST } from "./mirror-repo";

// Mock the database module
const mockConfigRow = [{
  id: "config-id",
  userId: "user-id",
  githubConfig: {
    token: "github-token",
    preserveOrgStructure: false,
    mirrorIssues: false
  },
  giteaConfig: {
    url: "https://gitea.example.com",
    token: "gitea-token",
    username: "giteauser"
  }
}];

const mockRepoRows = [
  {
    id: "repo-id-1",
    name: "test-repo-1",
    visibility: "public",
    status: "pending",
    organization: null,
    lastMirrored: null,
    errorMessage: null,
    forkedFrom: null,
    mirroredLocation: ""
  },
  {
    id: "repo-id-2",
    name: "test-repo-2",
    visibility: "public",
    status: "pending",
    organization: null,
    lastMirrored: null,
    errorMessage: null,
    forkedFrom: null,
    mirroredLocation: ""
  }
];

const mockDb = {
  select: mock(() => ({
    from: mock((table: any) => ({
      where: mock(() => {
        // Return config for configs table
        if (table === mockConfigs) {
          return {
            orderBy: mock(() => ({
              limit: mock(() => Promise.resolve(mockConfigRow))
            })),
            limit: mock(() => Promise.resolve(mockConfigRow))
          };
        }
        if (table === mockOrganizations) return Promise.resolve(mockOrgRows);
        // Return repositories for repositories table
        return Promise.resolve(mockRepoRows);
      })
    }))
  }))
};

const mockConfigs = {};
const mockRepositories = {};
const mockOrganizations = {};
/** Organization rows the block check reads (#714). */
let mockOrgRows: { normalizedName: string; errorMessage: string | null }[] = [];

if (isChild) mock.module("@/lib/db", () => ({
  db: mockDb,
  configs: mockConfigs,
  repositories: mockRepositories,
  users: {},
  organizations: mockOrganizations,
  mirrorJobs: {},
  events: {},
  accounts: {},
  sessions: {}
}));

// Mock the gitea module
const mockMirrorGithubRepoToGitea = mock(() => Promise.resolve());
const mockMirrorGitHubOrgRepoToGiteaOrg = mock(() => Promise.resolve());

if (isChild) mock.module("@/lib/gitea", () => ({
  mirrorGithubRepoToGitea: mockMirrorGithubRepoToGitea,
  mirrorGitHubOrgRepoToGiteaOrg: mockMirrorGitHubOrgRepoToGiteaOrg,
  getGiteaRepoOwnerAsync: mock(() => Promise.resolve("test-owner")),
  isRepoPresentInGitea: mock(() => Promise.resolve(true)),
  syncGiteaRepo: mock(() => Promise.resolve({ success: true })),
}));

// Mock the github module
const mockCreateGitHubClient = mock(() => ({}));

if (isChild) mock.module("@/lib/github", () => ({
  createGitHubClient: mockCreateGitHubClient
}));

// The route builds the GitHub client per repository from its own source row.
// One GitHub source mirrors the pre-multi-source fixtures (same token).
if (isChild) mock.module("@/lib/sources", () => ({
  listSources: mock(async (userId: string) =>
    userId === "user-id"
      ? [
          {
            id: "source-1",
            userId,
            name: "GitHub",
            provider: "github",
            url: "https://github.com",
            username: "",
            token: "github-token",
            enabled: true,
            createdAt: new Date(0),
            updatedAt: new Date(0),
          },
        ]
      : []
  ),
  findSourceForRepository: (repo: any, list: any[]) => {
    if (repo.sourceId) {
      const byId = list.find((source) => source.id === repo.sourceId);
      if (byId) return byId;
    }
    const normalized = "https://github.com";
    return list.find((candidate: any) => candidate.provider === "github" && candidate.url === normalized) ?? null;
  },
  decryptSourceToken: (token: string | null | undefined) => token ?? "",
  resolveGitHubApiBaseUrl: (url: string | null | undefined) => {
    const trimmed = url?.trim().replace(/\/+$/, "") ?? "";
    if (!trimmed || trimmed === "https://github.com") return undefined;
    return `${trimmed}/api/v3`;
  },
}));

// Mock the concurrency module
const mockProcessWithResilience = mock(() => Promise.resolve([]));

if (isChild) mock.module("@/lib/utils/concurrency", () => ({
  processWithResilience: mockProcessWithResilience
}));

// Mock drizzle-orm
if (isChild) mock.module("drizzle-orm", () => ({
  and: mock(() => ({})),
  eq: mock(() => ({})),
  inArray: mock(() => ({}))
}));

// Mock the types
if (isChild) mock.module("@/types/Repository", () => ({
  repositoryVisibilityEnum: {
    parse: mock((value: string) => value)
  },
  repoStatusEnum: {
    parse: mock((value: string) => value)
  }
}));

describe.skipIf(!isChild)("Repository Mirroring API", () => {
  // Mock console.log and console.error to prevent test output noise
  let originalConsoleLog: typeof console.log;
  let originalConsoleError: typeof console.error;

  beforeEach(() => {
    originalConsoleLog = console.log;
    originalConsoleError = console.error;
    console.log = mock(() => {});
    console.error = mock(() => {});
  });

  afterEach(() => {
    console.log = originalConsoleLog;
    console.error = originalConsoleError;
  });

  test("returns 401 when request is unauthenticated", async () => {
    const request = new Request("http://localhost/api/job/mirror-repo", {
      method: "POST",
      headers: {
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        repositoryIds: ["repo-id-1", "repo-id-2"]
      })
    });

    const response = await POST({ request } as any);

    expect(response.status).toBe(401);

    const data = await response.json();
    expect(data.success).toBe(false);
    expect(data.error).toBe("Unauthorized");
  });

  test("returns 400 if repositoryIds is missing", async () => {
    const request = new Request("http://localhost/api/job/mirror-repo", {
      method: "POST",
      headers: {
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        userId: "user-id"
      })
    });

    const response = await POST({
      request,
      locals: {
        session: { userId: "user-id" },
      },
    } as any);

    expect(response.status).toBe(400);

    const data = await response.json();
    expect(data.success).toBe(false);
    expect(data.message).toBe("repositoryIds are required.");
  });

  test("returns 200 and starts mirroring repositories", async () => {
    const request = new Request("http://localhost/api/job/mirror-repo", {
      method: "POST",
      headers: {
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        userId: "user-id",
        repositoryIds: ["repo-id-1", "repo-id-2"]
      })
    });

    const response = await POST({
      request,
      locals: {
        session: { userId: "user-id" },
      },
    } as any);

    expect(response.status).toBe(200);

    const data = await response.json();
    expect(data.success).toBe(true);
    expect(data.message).toBe("Mirror job started.");
    expect(data.repositories).toBeDefined();
  });

  test("returns 409 and mirrors nothing when the repositories' organization is blocked", async () => {
    const reason = "acme on the source now belongs to a different account. Nothing is imported for it.";
    const repoRows = mockRepoRows.map((repo) => ({ ...repo }));
    mockRepoRows.forEach((repo: any) => { repo.organization = "acme"; });
    mockOrgRows = [{ normalizedName: "acme", errorMessage: reason }];
    mockProcessWithResilience.mockClear();
    try {
      const request = new Request("http://localhost/api/job/mirror-repo", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ repositoryIds: ["repo-id-1", "repo-id-2"] }),
      });

      const response = await POST({ request, locals: { session: { userId: "user-id" } } } as any);

      expect(response.status).toBe(409);
      expect((await response.json()).error).toBe(reason);
      expect(mockProcessWithResilience).not.toHaveBeenCalled();
    } finally {
      mockRepoRows.splice(0, mockRepoRows.length, ...repoRows);
      mockOrgRows = [];
    }
  });
});

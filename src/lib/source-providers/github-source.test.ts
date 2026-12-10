import { describe, expect, mock, test } from "bun:test";
import { GitHubSourceProvider, type GithubRestRepository } from "./github-source";
import { encodeGitHubAppCredentials } from "@/lib/github-app-credentials";
import { generateKeyPairSync } from "node:crypto";

type ListForOrgParams = { org: string; type: "public" | "private" | "member"; per_page: number };
type OrgReposPage = (GithubRestRepository & { id: number })[];

function repo(id: number, name: string, owner = "acme"): GithubRestRepository & { id: number } {
  return {
    id,
    name,
    full_name: `${owner}/${name}`,
    html_url: `https://github.com/${owner}/${name}`,
    clone_url: `https://github.com/${owner}/${name}.git`,
    owner: { login: owner, id: 500, type: "Organization" },
    private: false,
    fork: false,
    has_issues: true,
    archived: false,
    size: 10,
    default_branch: "main",
    visibility: "public",
  };
}

/** Octokit errors carry the HTTP status; build the same shape here. */
function apiError(status: number, message = `HTTP ${status}`): Error {
  return Object.assign(new Error(message), { status });
}

const connection = {
  provider: "github" as const,
  url: "https://github.com",
  username: "me",
  token: "gh-secret",
  userId: "u1",
};

test("GitHub App lists installed repositories without using user or starred APIs", async () => {
  const provider = new GitHubSourceProvider({ ...connection, token: encodeGitHubAppCredentials({
    appId: "123", installationId: "456", privateKey: "-----BEGIN PRIVATE KEY-----\ntest\n-----END PRIVATE KEY-----",
  }) });
  const request = mock(async (route: string) => {
    expect(route).toBe("GET /installation/repositories");
    return { data: { total_count: 1, repositories: [repo(1, "private-tool")] } };
  });
  Object.defineProperty(provider, "octokit", { value: { request } });
  const repos = await provider.listRepositories({});
  expect(repos.map((item) => item.fullName)).toEqual(["acme/private-tool"]);
  expect(await provider.listStarredRepositories({})).toEqual([]);
});

test("GitHub App listing applies the same account filters as the token listing", async () => {
  const provider = new GitHubSourceProvider({ ...connection, token: encodeGitHubAppCredentials({
    appId: "123", installationId: "456", privateKey: "-----BEGIN PRIVATE KEY-----\ntest\n-----END PRIVATE KEY-----",
  }) });
  const personal = { ...repo(4, "dotfiles", "me"), owner: { login: "me", type: "User" } };
  const repositories = [
    repo(1, "tool"),
    { ...repo(2, "forked"), fork: true },
    repo(3, "other-tool", "other-org"),
    personal,
  ];
  const request = mock(async () => ({ data: { total_count: repositories.length, repositories } }));
  Object.defineProperty(provider, "octokit", { value: { request } });
  const config = {
    githubConfig: { skipForks: true, skipPersonalRepos: true, includeOrganizations: ["acme"] },
  } as any;

  expect((await provider.listRepositories(config)).map((item) => item.fullName)).toEqual(["acme/tool"]);
  // Cleanup lists past the allowlist, like the token path.
  expect(
    (await provider.listRepositories(config, { includeAllOrgsOverride: true })).map((item) => item.fullName)
  ).toEqual(["acme/tool", "other-org/other-tool"]);
  // Every installation org is discovered; the allowlist only narrows imports.
  const { organizations } = await provider.listOrganizations(config);
  expect(organizations.map((org) => org.name).sort()).toEqual(["acme", "other-org"]);
});

test("GitHub App listing skips archived repositories unless includeArchived is on", async () => {
  const provider = new GitHubSourceProvider({ ...connection, token: encodeGitHubAppCredentials({
    appId: "123", installationId: "456", privateKey: "-----BEGIN PRIVATE KEY-----\ntest\n-----END PRIVATE KEY-----",
  }) });
  const repositories = [
    repo(1, "tool"),
    { ...repo(2, "old-tool"), archived: true },
    { ...repo(3, "legacy", "archive-only-org"), archived: true },
  ];
  const request = mock(async () => ({ data: { total_count: repositories.length, repositories } }));
  Object.defineProperty(provider, "octokit", { value: { request } });
  const config = { githubConfig: { includeArchived: false } } as any;

  expect((await provider.listRepositories(config)).map((item) => item.fullName)).toEqual(["acme/tool"]);
  expect(
    (await provider.listRepositories({ githubConfig: { includeArchived: true } } as any)).map((item) => item.fullName)
  ).toEqual(["acme/tool", "acme/old-tool", "archive-only-org/legacy"]);
  // Cleanup lists archived repositories too, so they are not looked up as orphans.
  expect(
    (await provider.listRepositories(config, { includeArchivedOverride: true })).map((item) => item.fullName)
  ).toEqual(["acme/tool", "acme/old-tool", "archive-only-org/legacy"]);
  // An organization with only archived repositories is still discovered.
  const { organizations } = await provider.listOrganizations(config);
  expect(organizations.map((org) => org.name).sort()).toEqual(["acme", "archive-only-org"]);
});

test("a listing reports every repository before the selection rules, with its visibility", async () => {
  const repositories = [
    repo(1, "tool"),
    { ...repo(2, "forked"), fork: true },
    { ...repo(3, "went-private", "other-org"), private: true, visibility: "private" },
  ];
  const config = { githubConfig: { skipForks: true, includeOrganizations: ["acme"] } } as any;
  const reports: Array<{ repos: any[]; complete: boolean }> = [];
  const onListed = (repos: any[], info: { complete: boolean }) => void reports.push({ repos, complete: info.complete });
  const summary = (report: { repos: any[] }) =>
    report.repos.map((item) => [item.fullName, item.isPrivate, item.visibility, item.sourceProvider, item.sourceUrl]);
  const everything = [
    ["acme/tool", false, "public", "github", "https://github.com"],
    ["acme/forked", false, "public", "github", "https://github.com"],
    ["other-org/went-private", true, "private", "github", "https://github.com"],
  ];

  // A personal access token: the account's own listing.
  const affiliations: string[] = [];
  const tokenProvider = new GitHubSourceProvider(connection);
  Object.defineProperty(tokenProvider, "octokit", {
    value: {
      repos: { listForAuthenticatedUser: () => {} },
      paginate: async (_route: unknown, params: { affiliation: string }) => {
        affiliations.push(params.affiliation);
        return repositories;
      },
    },
  });
  expect((await tokenProvider.listRepositories(config, { onListed })).map((item) => item.fullName)).toEqual(["acme/tool"]);
  expect(summary(reports[0])).toEqual(everything);
  expect(reports[0].complete).toBe(true);

  // With collaborator repositories off, GitHub is not asked for them, so the
  // listing cannot stand in for a check of every tracked repository.
  await tokenProvider.listRepositories(
    { githubConfig: { ...config.githubConfig, includeCollaboratorRepos: false } } as any,
    { onListed }
  );
  expect(affiliations).toEqual(["owner,collaborator,organization_member", "owner,organization_member"]);
  expect(reports[1].complete).toBe(false);

  // A GitHub App: the installation's repositories.
  const appProvider = new GitHubSourceProvider({ ...connection, token: encodeGitHubAppCredentials({
    appId: "123", installationId: "456", privateKey: "-----BEGIN PRIVATE KEY-----\ntest\n-----END PRIVATE KEY-----",
  }) });
  Object.defineProperty(appProvider, "octokit", {
    value: { request: async () => ({ data: { total_count: repositories.length, repositories } }) },
  });
  expect((await appProvider.listRepositories(config, { onListed })).map((item) => item.fullName)).toEqual(["acme/tool"]);
  expect(summary(reports[2])).toEqual(everything);
  expect(reports[2].complete).toBe(true);
});

test("GitHub App Octokit authenticates requests with an installation token", async () => {
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048, privateKeyEncoding: { type: "pkcs8", format: "pem" }, publicKeyEncoding: { type: "spki", format: "pem" } });
  const provider = new GitHubSourceProvider({ ...connection, token: encodeGitHubAppCredentials({ appId: "789", installationId: "987", privateKey }) });
  const originalFetch = globalThis.fetch;
  const requests: string[] = [];
  globalThis.fetch = (async (input, init) => {
    const url = String(input);
    requests.push(url);
    if (url.endsWith("/access_tokens")) {
      return new Response(JSON.stringify({ token: "ghs_live", expires_at: new Date(Date.now() + 3600_000).toISOString() }), { status: 201, headers: { "Content-Type": "application/json" } });
    }
    expect(new Headers(init?.headers).get("authorization")).toBe("token ghs_live");
    return new Response(JSON.stringify({ total_count: 1, repositories: [repo(1, "private-tool")] }), { status: 200, headers: { "Content-Type": "application/json" } });
  }) as typeof fetch;
  try {
    expect(await provider.testConnection()).toEqual({ login: "me" });
    expect((await provider.listRepositories({})).map((item) => item.fullName)).toEqual(["acme/private-tool"]);
    expect(requests).toHaveLength(3);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

function installOctokitDouble(
  provider: GitHubSourceProvider,
  paginate: (fn: unknown, params: ListForOrgParams) => Promise<OrgReposPage>
) {
  const double = { repos: { listForOrg: {} }, paginate };
  Object.defineProperty(provider, "octokit", { value: double });
}

describe("GitHubSourceProvider.listOrganizationRepositories", () => {
  test("without a token lists public repositories only", async () => {
    const paginate = mock(async (_fn: unknown, params: ListForOrgParams): Promise<OrgReposPage> => {
      expect(params.org).toBe("acme");
      expect(params.type).toBe("public");
      return [repo(1, "tool")];
    });
    const provider = new GitHubSourceProvider({ ...connection, token: "" });
    installOctokitDouble(provider, paginate);

    const repos = await provider.listOrganizationRepositories("acme");

    expect(paginate).toHaveBeenCalledTimes(1);
    expect(repos.map((r) => r.fullName)).toEqual(["acme/tool"]);
    expect(repos[0].organization).toBe("acme");
    expect(repos[0].sourceProvider).toBe("github");
    expect(repos[0].sourceUrl).toBe("https://github.com");
    expect(repos[0].sourceRepoId).toBe("1");
    expect(repos[0].sourceOwnerId).toBe("500");
  });

  test("keeps public repositories when the org refuses the private and member passes with 403", async () => {
    const paginate = mock(async (_fn: unknown, params: ListForOrgParams): Promise<OrgReposPage> => {
      if (params.type === "public") return [repo(1, "tool")];
      throw apiError(403, "Resource not accessible by integration");
    });
    const provider = new GitHubSourceProvider(connection);
    installOctokitDouble(provider, paginate);

    const repos = await provider.listOrganizationRepositories("acme");

    expect(paginate).toHaveBeenCalledTimes(3);
    expect(repos.map((r) => r.fullName)).toEqual(["acme/tool"]);
  });

  test("degrades the same way when the private and member passes answer 401", async () => {
    const paginate = mock(async (_fn: unknown, params: ListForOrgParams): Promise<OrgReposPage> => {
      if (params.type === "public") return [repo(1, "tool")];
      throw apiError(401, "Bad credentials");
    });
    const provider = new GitHubSourceProvider(connection);
    installOctokitDouble(provider, paginate);

    const repos = await provider.listOrganizationRepositories("acme");

    expect(paginate).toHaveBeenCalledTimes(3);
    expect(repos.map((r) => r.fullName)).toEqual(["acme/tool"]);
  });

  test("dedupes repositories that are reachable through several listing types", async () => {
    const paginate = mock(async (_fn: unknown, params: ListForOrgParams): Promise<OrgReposPage> => {
      if (params.type === "public") return [repo(1, "tool")];
      if (params.type === "private") return [repo(1, "tool"), repo(2, "gadget")];
      return [repo(2, "gadget"), repo(3, "widget")];
    });
    const provider = new GitHubSourceProvider(connection);
    installOctokitDouble(provider, paginate);

    const repos = await provider.listOrganizationRepositories("acme");

    expect(paginate).toHaveBeenCalledTimes(3);
    expect(repos.map((r) => r.fullName)).toEqual(["acme/tool", "acme/gadget", "acme/widget"]);
  });

  test("rethrows failures of the public pass even without a token", async () => {
    const paginate = mock(async (_fn: unknown, _params: ListForOrgParams): Promise<OrgReposPage> => {
      throw apiError(500, "boom");
    });
    const provider = new GitHubSourceProvider({ ...connection, token: "" });
    installOctokitDouble(provider, paginate);

    await expect(provider.listOrganizationRepositories("acme")).rejects.toThrow("boom");
    expect(paginate).toHaveBeenCalledTimes(1);
  });

  test("rethrows errors without an authz status from the private pass", async () => {
    const paginate = mock(async (_fn: unknown, params: ListForOrgParams): Promise<OrgReposPage> => {
      if (params.type === "public") return [repo(1, "tool")];
      throw new Error("network reset");
    });
    const provider = new GitHubSourceProvider(connection);
    installOctokitDouble(provider, paginate);

    await expect(provider.listOrganizationRepositories("acme")).rejects.toThrow("network reset");
    expect(paginate).toHaveBeenCalledTimes(2);
  });
});

describe("GitHubSourceProvider user accounts (#644)", () => {
  function userRepo(id: number, name: string, extra: Partial<GithubRestRepository> = {}) {
    return { ...repo(id, name, "octocat"), owner: { login: "octocat", type: "User" }, ...extra };
  }

  test("getUser returns the user in the organization shape, and null for an organization or a 404", async () => {
    const provider = new GitHubSourceProvider(connection);
    const answers: Record<string, unknown> = {
      octocat: { login: "octocat", type: "User", avatar_url: "https://a/1", public_repos: 8, created_at: "2011-01-25T18:44:36Z", updated_at: "2026-01-01T00:00:00Z" },
      github: { login: "github", type: "Organization", avatar_url: "https://a/2", public_repos: 500 },
    };
    const getByUsername = mock(async ({ username }: { username: string }) => {
      if (!(username in answers)) throw apiError(404);
      return { data: answers[username] };
    });
    Object.defineProperty(provider, "octokit", { value: { users: { getByUsername } } });

    expect(await provider.getUser("octocat")).toMatchObject({
      name: "octocat",
      avatarUrl: "https://a/1",
      membershipRole: "member",
      repositoryCount: 8,
    });
    expect(await provider.getUser("github")).toBeNull();
    expect(await provider.getUser("nobody")).toBeNull();
  });

  test("getUser passes on errors other than a 404", async () => {
    const provider = new GitHubSourceProvider(connection);
    Object.defineProperty(provider, "octokit", {
      value: { users: { getByUsername: async () => { throw apiError(403, "rate limit"); } } },
    });
    await expect(provider.getUser("octocat")).rejects.toThrow("rate limit");
  });

  test("getAccountById names the account with that id now, and null for a deleted one (#714)", async () => {
    const provider = new GitHubSourceProvider(connection);
    const accounts: Record<number, unknown> = {
      42: { login: "acme-new", type: "Organization" },
      7: { login: "octo-new", type: "User" },
    };
    const request = mock(async (route: string, params: { account_id: number }) => {
      expect(route).toBe("GET /user/{account_id}");
      if (!(params.account_id in accounts)) throw apiError(404);
      return { data: accounts[params.account_id] };
    });
    Object.defineProperty(provider, "octokit", { value: { request } });

    expect(await provider.getAccountById("42")).toEqual({ name: "acme-new", kind: "organization" });
    expect(await provider.getAccountById("7")).toEqual({ name: "octo-new", kind: "user" });
    expect(await provider.getAccountById("13")).toBeNull();
  });

  test("getAccountById passes on errors other than a 404", async () => {
    const provider = new GitHubSourceProvider(connection);
    Object.defineProperty(provider, "octokit", {
      value: { request: async () => { throw apiError(403, "rate limit"); } },
    });
    await expect(provider.getAccountById("42")).rejects.toThrow("rate limit");
  });

  test("listUserRepositories lists what the user owns, once each, without disabled ones", async () => {
    const provider = new GitHubSourceProvider(connection);
    const paginate = mock(async (_fn: unknown, params: { username: string; type: string; per_page: number }) => {
      expect(params).toEqual({ username: "octocat", type: "owner", per_page: 100 });
      return [userRepo(1, "Hello-World"), userRepo(1, "Hello-World"), userRepo(2, "old", { disabled: true } as any), userRepo(3, "Spoon-Knife", { fork: true })];
    });
    Object.defineProperty(provider, "octokit", { value: { repos: { listForUser: {} }, paginate } });

    const repos = await provider.listUserRepositories("octocat");

    expect(repos.map((r) => r.fullName)).toEqual(["octocat/Hello-World", "octocat/Spoon-Knife"]);
    // Forks stay in: the fork policy belongs to the caller.
    expect(repos[1].isForked).toBe(true);
    // A user's repositories carry no organization from GitHub.
    expect(repos[0].organization).toBeUndefined();
  });
});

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
    owner: { login: owner, type: "Organization" },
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

type ListForUserParams = { username: string; type: string; per_page: number };

function userRepo(id: number, name: string, owner = "torvalds"): GithubRestRepository {
  return { ...repo(id, name, owner), owner: { login: owner, type: "User" } };
}

describe("GitHubSourceProvider.listUserRepositories", () => {
  function installUserDouble(
    provider: GitHubSourceProvider,
    paginate: (fn: unknown, params: ListForUserParams) => Promise<GithubRestRepository[]>
  ) {
    Object.defineProperty(provider, "octokit", { value: { repos: { listForUser: {} }, paginate } });
  }

  test("asks for the owned repositories only, so collaborators' repositories stay out", async () => {
    const paginate = mock(async (_fn: unknown, params: ListForUserParams) => {
      expect(params.username).toBe("torvalds");
      expect(params.type).toBe("owner");
      expect(params.per_page).toBe(100);
      return [userRepo(2325298, "linux")];
    });
    const provider = new GitHubSourceProvider({ ...connection, token: "" });
    installUserDouble(provider, paginate);

    const repos = await provider.listUserRepositories("torvalds");

    expect(paginate).toHaveBeenCalledTimes(1);
    expect(repos.map((r) => r.fullName)).toEqual(["torvalds/linux"]);
    // A user is not an organization, so placement must not treat it as one.
    expect(repos[0].organization).toBeUndefined();
    expect(repos[0].sourceProvider).toBe("github");
    expect(repos[0].sourceUrl).toBe("https://github.com");
  });

  test("keeps the numeric upstream id, which survives a rename or a transfer", async () => {
    const paginate = mock(async (): Promise<GithubRestRepository[]> => [
      userRepo(2325298, "linux"),
      { ...userRepo(10, "no-id") , id: undefined },
    ]);
    const provider = new GitHubSourceProvider(connection);
    installUserDouble(provider, paginate);

    const repos = await provider.listUserRepositories("torvalds");

    expect(repos[0].sourceRepoId).toBe("2325298");
    expect(repos[1].sourceRepoId).toBeNull();
  });

  test("forks stay in the listing, because the watch decides whether to mirror them", async () => {
    const paginate = mock(async (): Promise<GithubRestRepository[]> => [
      userRepo(1, "own"),
      { ...userRepo(2, "copied"), fork: true, parent: { full_name: "other/copied" } },
    ]);
    const provider = new GitHubSourceProvider(connection);
    installUserDouble(provider, paginate);

    const repos = await provider.listUserRepositories("torvalds");

    expect(repos.map((r) => r.fullName)).toEqual(["torvalds/own", "torvalds/copied"]);
    expect(repos[1].isForked).toBe(true);
    expect(repos[1].forkedFrom).toBe("other/copied");
  });

  test("drops archived and disabled repositories differently: only disabled ones disappear", async () => {
    const paginate = mock(async (): Promise<GithubRestRepository[]> => [
      { ...userRepo(1, "archived"), archived: true },
      { ...userRepo(2, "disabled"), disabled: true },
    ]);
    const provider = new GitHubSourceProvider(connection);
    installUserDouble(provider, paginate);

    const repos = await provider.listUserRepositories("torvalds");

    expect(repos.map((r) => r.fullName)).toEqual(["torvalds/archived"]);
    expect(repos[0].isArchived).toBe(true);
  });

  test("keeps one row when GitHub repeats a repository across pages", async () => {
    const paginate = mock(async (): Promise<GithubRestRepository[]> => [
      userRepo(1, "linux"),
      userRepo(2, "klib"),
      userRepo(1, "linux"),
    ]);
    const provider = new GitHubSourceProvider(connection);
    installUserDouble(provider, paginate);

    const repos = await provider.listUserRepositories("torvalds");

    expect(repos.map((r) => r.fullName)).toEqual(["torvalds/linux", "torvalds/klib"]);
  });
});

describe("GitHubSourceProvider.getUserAccount", () => {
  function installUserDouble(provider: GitHubSourceProvider, getByUsername: (params: { username: string }) => Promise<any>) {
    Object.defineProperty(provider, "octokit", { value: { users: { getByUsername } } });
  }

  test("reads the login, id and avatar of a public user", async () => {
    const provider = new GitHubSourceProvider({ ...connection, token: "" });
    installUserDouble(provider, async ({ username }) => ({
      data: { login: username, id: 1024025, avatar_url: "https://avatars.githubusercontent.com/u/1024025", html_url: "https://github.com/torvalds", type: "User" },
    }));

    expect(await provider.getUserAccount!("torvalds")).toEqual({
      login: "torvalds",
      id: "1024025",
      avatarUrl: "https://avatars.githubusercontent.com/u/1024025",
      profileUrl: "https://github.com/torvalds",
      isOrganization: false,
    });
  });

  test("marks organizations, which have their own flow", async () => {
    const provider = new GitHubSourceProvider(connection);
    installUserDouble(provider, async () => ({ data: { login: "torvalds", id: 1, type: "Organization" } }));

    expect((await provider.getUserAccount!("torvalds"))?.isOrganization).toBe(true);
  });

  test("an unknown login answers null", async () => {
    const provider = new GitHubSourceProvider(connection);
    installUserDouble(provider, async () => {
      throw apiError(404, "Not Found");
    });

    expect(await provider.getUserAccount!("no-such-account")).toBeNull();
  });

  test("a rate limit is reported instead of looking like a missing account", async () => {
    const provider = new GitHubSourceProvider(connection);
    installUserDouble(provider, async () => {
      throw apiError(403, "API rate limit exceeded");
    });

    await expect(provider.getUserAccount!("torvalds")).rejects.toThrow("API rate limit exceeded");
  });
});

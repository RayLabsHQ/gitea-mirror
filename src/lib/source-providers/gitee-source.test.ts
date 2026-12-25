import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import type { GiteeRelease, GiteeRepository } from "./gitee-source";
import { runsIsolated } from "@/tests/isolated";

const isChild = runsIsolated(import.meta.path);

// The outbound guard looks up gitee.com before the faked fetch is called. A
// slow answer from the CI runner's DNS once ran a test past its timeout, so
// lookups fail at once and the guard leaves the name to fetch.
if (isChild) {
  const dns = await import("node:dns/promises");
  mock.module("node:dns/promises", () => ({
    ...dns,
    lookup: async (hostname: string) => {
      throw Object.assign(new Error(`getaddrinfo ENOTFOUND ${hostname}`), { code: "ENOTFOUND" });
    },
  }));
}

const { GiteeSourceProvider, mapGiteeRelease, mapGiteeRepository } = isChild
  ? await import("./gitee-source")
  : ({} as typeof import("./gitee-source"));

type Call = { url: string; headers: Record<string, string> };

function json(body: unknown, init: { status?: number; headers?: Record<string, string> } = {}) {
  return new Response(body === undefined ? null : JSON.stringify(body), {
    status: init.status ?? 200,
    headers: { "content-type": "application/json", ...init.headers },
  });
}

function repo(
  overrides: Partial<GiteeRepository> & {
    path: string;
    owner: string;
    namespaceType?: "personal" | "group" | "enterprise";
  }
): GiteeRepository {
  const { owner, namespaceType = "personal", ...rest } = overrides;
  return {
    id: 1,
    name: overrides.path,
    full_name: `${owner}/${overrides.path}`,
    html_url: `https://gitee.com/${owner}/${overrides.path}.git`,
    namespace: { type: namespaceType, path: owner, name: owner },
    owner: { login: owner, name: owner, type: namespaceType === "personal" ? "User" : "Organization" },
    private: false,
    public: true,
    internal: false,
    fork: false,
    has_issues: true,
    archived: false,
    default_branch: "master",
    created_at: "2024-01-01T00:00:00+08:00",
    updated_at: "2024-06-01T00:00:00+08:00",
    ...rest,
  };
}

function release(overrides: Partial<GiteeRelease> & { tag_name: string }): GiteeRelease {
  return {
    id: 1,
    name: overrides.tag_name,
    body: `Notes for ${overrides.tag_name}`,
    draft: false,
    prerelease: false,
    created_at: "2025-01-01T00:00:00+08:00",
    published_at: "2025-01-01T00:00:00+08:00",
    assets: [],
    ...overrides,
  };
}

const connection = {
  provider: "gitee" as const,
  url: "https://gitee.com",
  username: "me",
  token: "gitee-secret",
};

let originalFetch: typeof globalThis.fetch;
let calls: Call[];

function installFetch(route: (url: string) => Response | Promise<Response>) {
  globalThis.fetch = mock(async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(input), headers: (init?.headers as Record<string, string>) ?? {} });
    return route(String(input));
  }) as unknown as typeof globalThis.fetch;
}

beforeEach(() => {
  originalFetch = globalThis.fetch;
  calls = [];
});

afterEach(() => {
  globalThis.fetch = originalFetch;
});

describe.skipIf(!isChild)("mapGiteeRepository", () => {
  test("maps the repository payload using URL path slugs and strips .git from html_url", () => {
    const mapped = mapGiteeRepository(
      repo({
        path: "tool",
        name: "工具仓库",
        owner: "acme",
        namespaceType: "group",
        fork: true,
        parent: { full_name: "upstream/tool" },
        language: "TypeScript",
      }),
      connection
    );
    expect(mapped.name).toBe("tool");
    expect(mapped.fullName).toBe("acme/tool");
    expect(mapped.url).toBe("https://gitee.com/acme/tool");
    expect(mapped.cloneUrl).toBe("https://gitee.com/acme/tool.git");
    expect(mapped.owner).toBe("acme");
    expect(mapped.organization).toBe("acme");
    expect(mapped.isForked).toBe(true);
    expect(mapped.forkedFrom).toBe("upstream/tool");
    expect(mapped.language).toBe("TypeScript");
    expect(mapped.sourceProvider).toBe("gitee");
    expect(mapped.sourceUrl).toBe("https://gitee.com");
    expect(mapped.sourceRepoId).toBe("1");
  });

  test("uses namespace.path as owner even when owner.login is an org member", () => {
    const mapped = mapGiteeRepository(
      repo({
        path: "service",
        owner: "acme",
        namespaceType: "enterprise",
      }),
      connection
    );
    const withMemberCreator = mapGiteeRepository(
      {
        ...repo({ path: "service", owner: "acme", namespaceType: "group" }),
        owner: { login: "alice", type: "User" },
      },
      connection
    );
    expect(mapped.organization).toBe("acme");
    expect(withMemberCreator.owner).toBe("acme");
    expect(withMemberCreator.organization).toBe("acme");
  });

  test("private and internal repositories are both private for the mirror", () => {
    expect(
      mapGiteeRepository(repo({ path: "a", owner: "me", private: true, public: 0 }), connection)
        .visibility
    ).toBe("private");
    const internal = mapGiteeRepository(
      repo({ path: "b", owner: "me", internal: true, public: 2 }),
      connection
    );
    expect(internal.visibility).toBe("internal");
    expect(internal.isPrivate).toBe(true);
    expect(mapGiteeRepository(repo({ path: "c", owner: "me" }), connection).isPrivate).toBe(false);
  });
});

describe.skipIf(!isChild)("mapGiteeRelease", () => {
  test("drops source archive links and unnamed assets, and flags external assets", () => {
    const mapped = mapGiteeRelease(
      release({
        tag_name: "v1.0.0",
        assets: [
          {
            browser_download_url: "https://gitee.com/acme/tool/repository/archive/v1.0.0.zip",
          },
          {
            name: "v1.0.0.tar.gz",
            browser_download_url: "https://gitee.com/acme/tool/repository/archive/v1.0.0.tar.gz",
          },
          {
            name: "v1.0.0.zip",
            browser_download_url: "https://gitee.com/acme/tool/archive/refs/tags/v1.0.0.zip",
          },
          {
            name: "v1.0.0.tar.gz",
            browser_download_url: "https://gitee.com/acme/tool/archive/refs/tags/v1.0.0.tar.gz",
          },
          {
            name: "tool-linux.tar.gz",
            size: 1024,
            browser_download_url: "https://gitee.com/acme/tool/releases/download/v1.0.0/tool-linux.tar.gz",
          },
          {
            name: "mirror.bin",
            size: 2048,
            browser_download_url: "https://cdn.example.com/mirror.bin",
          },
        ],
      }),
      "https://gitee.com"
    );

    expect(mapped.assets).toEqual([
      {
        name: "tool-linux.tar.gz",
        size: 1024,
        browser_download_url: "https://gitee.com/acme/tool/releases/download/v1.0.0/tool-linux.tar.gz",
      },
      {
        name: "mirror.bin",
        size: 2048,
        browser_download_url: "https://cdn.example.com/mirror.bin",
        external: true,
      },
    ]);
  });
});

describe.skipIf(!isChild)("GiteeSourceProvider", () => {
  test("lists the account's repositories with Bearer auth and distinguishes orgs via namespace", async () => {
    installFetch((url) => {
      if (url.includes("/api/v5/user/repos?")) {
        return json(
          [
            repo({ path: "mine", owner: "me", namespaceType: "personal" }),
            repo({ path: "tool", owner: "acme", namespaceType: "group" }),
            repo({ path: "shared", owner: "bob", namespaceType: "personal" }),
          ],
          { headers: { total_count: "3", total_page: "1" } }
        );
      }
      return json({ message: "unexpected" }, { status: 500 });
    });

    const listed: Array<{ names: string[]; complete: boolean }> = [];
    const repos = await new GiteeSourceProvider(connection).listRepositories(
      {},
      {
        onListed: (all, info) =>
          void listed.push({ names: all.map((r) => r.fullName), complete: info.complete }),
      }
    );

    expect(listed).toEqual([{ names: ["me/mine", "acme/tool", "bob/shared"], complete: true }]);
    expect(calls[0].headers.Authorization).toBe("Bearer gitee-secret");
    expect(calls[0].url).toBe(
      "https://gitee.com/api/v5/user/repos?type=all&sort=updated&direction=desc&per_page=100&page=1"
    );
    expect(repos.map((r) => [r.fullName, r.organization ?? null])).toEqual([
      ["me/mine", null],
      ["acme/tool", "acme"],
      ["bob/shared", null],
    ]);
  });

  test("pages through starred repositories until total_page is reached", async () => {
    const page = (start: number, count: number) =>
      Array.from({ length: count }, (_, i) => repo({ path: `r${start + i}`, owner: "me" }));
    installFetch((url) => {
      if (url.includes("/api/v5/user/starred?") && url.endsWith("&page=1")) {
        return json(page(0, 100), { headers: { total_count: "110", total_page: "2" } });
      }
      if (url.includes("/api/v5/user/starred?") && url.endsWith("&page=2")) {
        return json(page(100, 10), { headers: { total_count: "110", total_page: "2" } });
      }
      return json({ message: "unexpected" }, { status: 500 });
    });

    const repos = await new GiteeSourceProvider(connection).listStarredRepositories({});
    expect(repos).toHaveLength(110);
    expect(repos.every((r) => r.isStarred)).toBe(true);
    expect(calls).toHaveLength(2);
  });

  test("without a token it lists the user's public repositories", async () => {
    installFetch((url) => {
      if (url.includes("/api/v5/users/me/repos?")) {
        return json([repo({ path: "pub", owner: "me" })], { headers: { total_page: "1" } });
      }
      return json({ message: "unexpected" }, { status: 500 });
    });
    const repos = await new GiteeSourceProvider({ ...connection, token: "" }).listRepositories({});
    expect(repos.map((r) => r.fullName)).toEqual(["me/pub"]);
    expect(calls.every((c) => c.headers.Authorization === undefined)).toBe(true);
  });

  test("without a username or token it refuses to list instead of asking for /users//...", async () => {
    installFetch(() => json({ message: "unexpected" }, { status: 500 }));
    const anonymous = new GiteeSourceProvider({ ...connection, username: "", token: "" });
    await expect(anonymous.listRepositories({})).rejects.toThrow("no username or token");
    await expect(anonymous.listStarredRepositories({})).rejects.toThrow("no username or token");
    expect(calls).toHaveLength(0);
  });

  test("getRepository returns null on 404 and maps org repositories", async () => {
    installFetch((url) => {
      if (url.endsWith("/api/v5/repos/acme/tool")) {
        return json(repo({ path: "tool", owner: "acme", namespaceType: "group" }));
      }
      if (url.endsWith("/api/v5/repos/acme/missing")) {
        return json({ message: "404 Project Not Found" }, { status: 404 });
      }
      return json({ message: "unexpected" }, { status: 500 });
    });
    const provider = new GiteeSourceProvider(connection);
    const found = await provider.getRepository("acme", "tool");
    expect(found?.organization).toBe("acme");
    expect(await provider.getRepository("acme", "missing")).toBeNull();
  });

  test("isRepositoryStarred maps 204 to true and 404 to false", async () => {
    installFetch((url) => {
      if (url.endsWith("/api/v5/user/starred/acme/tool")) return new Response(null, { status: 204 });
      return json({ message: "not found" }, { status: 404 });
    });
    const provider = new GiteeSourceProvider(connection);
    expect(await provider.isRepositoryStarred("acme", "tool")).toBe(true);
    expect(await provider.isRepositoryStarred("acme", "other")).toBe(false);
  });

  test("lists organizations with their repository counts from total_count", async () => {
    installFetch((url) => {
      if (url.includes("/api/v5/user/orgs?")) {
        return json(
          [{ login: "oschina", name: "开源中国", avatar_url: "https://a/oschina.png" }],
          { headers: { total_page: "1" } }
        );
      }
      if (url.includes("/api/v5/orgs/oschina/repos?type=all&per_page=1&page=1")) {
        return json([{}], { headers: { total_count: "12" } });
      }
      return json({ message: "unexpected" }, { status: 500 });
    });
    const { organizations } = await new GiteeSourceProvider(connection).listOrganizations({});
    expect(organizations).toEqual([
      expect.objectContaining({
        name: "oschina",
        avatarUrl: "https://a/oschina.png",
        repositoryCount: 12,
      }),
    ]);
  });

  test("getOrganization reads an org with its repo count and returns null on 404", async () => {
    installFetch((url) => {
      if (url.endsWith("/api/v5/orgs/oschina")) {
        return json({ login: "oschina", avatar_url: "https://a/oschina.png" });
      }
      if (url.includes("/api/v5/orgs/oschina/repos?type=all&per_page=1&page=1")) {
        return json([{}], { headers: { total_count: "12" } });
      }
      if (url.endsWith("/api/v5/orgs/missing")) {
        return json({ message: "404" }, { status: 404 });
      }
      return json({ message: "unexpected" }, { status: 500 });
    });
    const provider = new GiteeSourceProvider(connection);
    const org = await provider.getOrganization("oschina");
    expect(org).toEqual(expect.objectContaining({ name: "oschina", repositoryCount: 12 }));
    expect(await provider.getOrganization("missing")).toBeNull();
  });

  test("listOrganizationRepositories pages through the organization's repositories", async () => {
    installFetch((url) => {
      if (url.includes("/api/v5/orgs/oschina/repos?")) {
        return json([repo({ path: "gitee", owner: "oschina", namespaceType: "group" })], {
          headers: { total_count: "1", total_page: "1" },
        });
      }
      return json({ message: "unexpected" }, { status: 500 });
    });

    const repos = await new GiteeSourceProvider(connection).listOrganizationRepositories("oschina");
    expect(calls[0].url).toBe("https://gitee.com/api/v5/orgs/oschina/repos?type=all&per_page=100&page=1");
    expect(repos.map((r) => r.fullName)).toEqual(["oschina/gitee"]);
    expect(repos[0].organization).toBe("oschina");
    expect(repos[0].sourceProvider).toBe("gitee");
  });

  test("without a token it says an organization needs one instead of asking Gitee, which answers 500", async () => {
    installFetch((url) => {
      if (url.includes("/api/v5/users/me/orgs?")) {
        return json([{ login: "oschina" }], { headers: { total_page: "1" } });
      }
      return json({ message: "500 Internal Server Error" }, { status: 500 });
    });
    const anonymous = new GiteeSourceProvider({ ...connection, token: "" });

    await expect(anonymous.listOrganizationRepositories("oschina")).rejects.toThrow("only with a token");
    const { organizations, failedOrgs } = await anonymous.listOrganizations({});
    expect(organizations).toEqual([]);
    expect(failedOrgs.map((org) => org.reason)).toEqual([expect.stringContaining("only with a token")]);
    expect(calls.some((c) => c.url.includes("/orgs/oschina/repos"))).toBe(false);
  });

  test("listReleases requests newest first with direction=desc and respects limit and enough", async () => {
    installFetch((url) => {
      if (url.includes("/api/v5/repos/acme/tool/releases?") && url.endsWith("&page=1")) {
        return json(
          [
            release({ tag_name: "v2.0.0", prerelease: false }),
            release({ tag_name: "v1.9.0-rc.1", prerelease: true }),
          ],
          { headers: { total_count: "3", total_page: "2" } }
        );
      }
      if (url.includes("/api/v5/repos/acme/tool/releases?") && url.endsWith("&page=2")) {
        return json([release({ tag_name: "v1.0.0", prerelease: false })], {
          headers: { total_count: "3", total_page: "2" },
        });
      }
      return json({ message: "unexpected" }, { status: 500 });
    });

    const provider = new GiteeSourceProvider(connection);
    const releases = await provider.listReleases("acme", "tool", 2, (soFar) =>
      soFar.some((item) => !item.prerelease)
    );
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(
      "https://gitee.com/api/v5/repos/acme/tool/releases?direction=desc&per_page=2&page=1"
    );
    expect(releases.map((r) => r.tag_name)).toEqual(["v2.0.0", "v1.9.0-rc.1"]);
  });

  test("listReleases reads the releases past the first page once each", async () => {
    const tags = Array.from({ length: 200 }, (_, i) => `v${200 - i}`);
    installFetch((url) => {
      const query = new URL(url).searchParams;
      const page = Number(query.get("page"));
      const size = Number(query.get("per_page"));
      return json(tags.slice((page - 1) * size, page * size).map((tag) => release({ tag_name: tag })), { headers: { total_count: "200" } });
    });

    const releases = await new GiteeSourceProvider(connection).listReleases("acme", "tool", 150);
    expect(releases.map((r) => r.tag_name)).toEqual(tags.slice(0, 150));
  });

  test("testConnection reads /api/v5/user", async () => {
    installFetch(() => json({ login: "me", name: "Me", avatar_url: "https://a/me.png" }));
    const account = await new GiteeSourceProvider(connection).testConnection();
    expect(calls[0].url).toBe("https://gitee.com/api/v5/user");
    expect(calls[0].headers.Authorization).toBe("Bearer gitee-secret");
    expect(account).toEqual({ login: "me", name: "Me", avatarUrl: "https://a/me.png" });
  });

  test("resolveRepositoryPath takes the first two segments and strips .git", () => {
    const provider = new GiteeSourceProvider(connection);
    expect(provider.resolveRepositoryPath(["oschina", "gitee.git", "tree", "master"])).toEqual({
      owner: "oschina",
      repo: "gitee",
    });
    expect(provider.resolveRepositoryPath(["only"])).toBeNull();
  });
});

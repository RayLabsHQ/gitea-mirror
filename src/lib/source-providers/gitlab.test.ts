import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import {
  GitLabSourceProvider,
  gitLabPageSizes,
  mapGitLabProject,
  resetGitLabPageSizeWarning,
  resolveGitLabRepositoryPath,
  type GitLabProject,
} from "./gitlab";
import { SourceApiError } from "./http";

type Call = { url: string; headers: Record<string, string> };

function json(body: unknown, init: { status?: number; headers?: Record<string, string> } = {}) {
  return new Response(body === undefined ? null : JSON.stringify(body), {
    status: init.status ?? 200,
    headers: { "content-type": "application/json", ...(init.headers ?? {}) },
  });
}

function project(overrides: Partial<GitLabProject> = {}): GitLabProject {
  return {
    id: 1,
    name: "Widget",
    path: "widget",
    path_with_namespace: "me/widget",
    web_url: "https://gitlab.example.com/me/widget",
    http_url_to_repo: "https://gitlab.example.com/me/widget.git",
    namespace: { kind: "user", path: "me", full_path: "me" },
    visibility: "public",
    default_branch: "main",
    created_at: "2024-01-01T00:00:00Z",
    last_activity_at: "2024-06-01T00:00:00Z",
    ...overrides,
  };
}

const connection = {
  provider: "gitlab" as const,
  url: "https://gitlab.example.com",
  username: "me",
  token: "glpat-secret",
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

describe("mapGitLabProject", () => {
  test("flattens a subgroup project onto its top level group", () => {
    const repo = mapGitLabProject(
      project({
        path_with_namespace: "acme/tools/widget",
        namespace: { kind: "group", path: "tools", full_path: "acme/tools" },
        web_url: "https://gitlab.example.com/acme/tools/widget",
        http_url_to_repo: "https://gitlab.example.com/acme/tools/widget.git",
      }),
      connection
    );

    expect(repo.fullName).toBe("acme/tools/widget");
    expect(repo.name).toBe("widget");
    expect(repo.owner).toBe("acme");
    expect(repo.organization).toBe("acme");
    expect(repo.cloneUrl).toBe("https://gitlab.example.com/acme/tools/widget.git");
    expect(repo.sourceProvider).toBe("gitlab");
    expect(repo.sourceUrl).toBe("https://gitlab.example.com");
    expect(repo.sourceRepoId).toBe("1");
  });

  test("uses the URL safe path as the name and leaves personal projects without an organization", () => {
    const repo = mapGitLabProject(project({ name: "My Widget", path: "my-widget" }), connection);
    expect(repo.name).toBe("my-widget");
    expect(repo.owner).toBe("me");
    expect(repo.organization).toBeUndefined();
    expect(repo.isStarred).toBe(false);
    expect(repo.isDisabled).toBe(false);
  });

  test("internal projects are private as far as a backup is concerned", () => {
    const repo = mapGitLabProject(project({ visibility: "internal" }), connection);
    expect(repo.visibility).toBe("internal");
    expect(repo.isPrivate).toBe(true);
    expect(mapGitLabProject(project({ visibility: "public" }), connection).isPrivate).toBe(false);
  });

  test("maps forks, archived state, disabled issues and dates", () => {
    const repo = mapGitLabProject(
      project({
        forked_from_project: { path_with_namespace: "upstream/widget" },
        archived: true,
        issues_access_level: "disabled",
      }),
      connection
    );
    expect(repo.isForked).toBe(true);
    expect(repo.forkedFrom).toBe("upstream/widget");
    expect(repo.isArchived).toBe(true);
    expect(repo.hasIssues).toBe(false);
    expect(repo.createdAt.toISOString()).toBe("2024-01-01T00:00:00.000Z");
    expect(repo.updatedAt.toISOString()).toBe("2024-06-01T00:00:00.000Z");
  });
});

describe("resolveGitLabRepositoryPath", () => {
  test("keeps nested groups as the owner and cuts deep links at the dash", () => {
    expect(resolveGitLabRepositoryPath(["acme", "tools", "widget", "-", "tree", "main"])).toEqual({
      owner: "acme/tools",
      repo: "widget",
    });
    expect(resolveGitLabRepositoryPath(["acme", "widget.git"])).toEqual({
      owner: "acme",
      repo: "widget",
    });
    expect(resolveGitLabRepositoryPath(["acme"])).toBeNull();
  });
});

describe("GitLabSourceProvider", () => {
  test("lists membership projects with the token, follows x-next-page and applies the config filters", async () => {
    const page1 = [
      project({ id: 1 }),
      project({
        id: 2,
        path: "tool",
        path_with_namespace: "acme/tools/tool",
        namespace: { kind: "group", path: "tools", full_path: "acme/tools" },
      }),
    ];
    const page2 = [
      project({
        id: 3,
        path: "forked",
        path_with_namespace: "me/forked",
        forked_from_project: { path_with_namespace: "upstream/forked" },
      }),
    ];
    installFetch((url) => {
      // "per_page=100" also contains "page=1", so match the page parameter itself.
      if (url.endsWith("&page=1")) return json(page1, { headers: { "x-next-page": "2" } });
      if (url.endsWith("&page=2")) return json(page2);
      return json({ message: "unexpected" }, { status: 500 });
    });

    const provider = new GitLabSourceProvider(connection);
    const listed: Array<{ names: string[]; complete: boolean }> = [];
    const repos = await provider.listRepositories(
      { githubConfig: { skipForks: true } as any },
      { onListed: (all, info) => void listed.push({ names: all.map((r) => r.fullName), complete: info.complete }) }
    );
    // Reported in full, the skipped fork included, so a tracked repository
    // that turned private is noticed whatever the selection rules say now.
    expect(listed).toEqual([{ names: ["me/widget", "acme/tools/tool", "me/forked"], complete: true }]);

    expect(calls[0].url).toBe(
      "https://gitlab.example.com/api/v4/projects?membership=true&order_by=id&sort=asc&per_page=100&page=1"
    );
    expect(calls[0].headers["PRIVATE-TOKEN"]).toBe("glpat-secret");
    expect(calls).toHaveLength(2);
    // A short page that is not the last one is still followed by the next page.
    expect(calls[1].url.endsWith("&per_page=100&page=2")).toBe(true);
    expect(repos.map((r) => r.fullName)).toEqual(["me/widget", "acme/tools/tool"]);
    expect(repos[1].organization).toBe("acme");
  });

  describe("a page that times out", () => {
    const TOTAL = 230;
    const all = Array.from({ length: TOTAL }, (_, i) =>
      project({ id: i + 1, path: `p${i + 1}`, path_with_namespace: `me/p${i + 1}` })
    );
    const timeout = () => {
      throw new DOMException("The operation timed out.", "TimeoutError");
    };
    /** A GitLab that serves `all` in id order and times out past `slowAbove` items a page. */
    function slowGitLab(slowAbove: number, isSlow: (page: number, perPage: number) => boolean = () => true) {
      installFetch((url) => {
        const query = new URL(url).searchParams;
        const perPage = Number(query.get("per_page"));
        const page = Number(query.get("page"));
        if (perPage > slowAbove && isSlow(page, perPage)) timeout();
        const start = (page - 1) * perPage;
        return json(all.slice(start, start + perPage), {
          headers: start + perPage < TOTAL ? { "x-next-page": String(page + 1) } : {},
        });
      });
    }
    const sizes = () => calls.map((c) => Number(new URL(c.url).searchParams.get("per_page")));
    const ids = (repos: { fullName: string }[]) => repos.map((r) => r.fullName);
    let warn: ReturnType<typeof spyOn>;
    beforeEach(() => {
      warn = spyOn(console, "warn").mockImplementation(() => {});
    });
    afterEach(() => warn.mockRestore());

    test("a fast instance is listed 100 a page", async () => {
      slowGitLab(100);
      const repos = await new GitLabSourceProvider(connection).listRepositories({});
      expect(sizes()).toEqual([100, 100, 100]);
      expect(ids(repos)).toEqual(all.map((p) => p.path_with_namespace!));
      expect(warn).not.toHaveBeenCalled();
    });

    test("steps down until a page answers and keeps that size (#506)", async () => {
      slowGitLab(20);
      const repos = await new GitLabSourceProvider(connection).listRepositories({});
      expect(sizes().slice(0, 3)).toEqual([100, 50, 20]);
      expect(sizes().slice(3).every((size) => size === 20)).toBe(true);
      expect(calls).toHaveLength(2 + Math.ceil(TOTAL / 20));
      expect(ids(repos)).toEqual(all.map((p) => p.path_with_namespace!));
      expect(warn).toHaveBeenCalledTimes(2);
    });

    test("a step down in the middle lists every project once", async () => {
      // Page 1 of 100 answers, page 2 of 100 does not, page 3 of 50 does not.
      slowGitLab(20, (page) => page > 1);
      const repos = await new GitLabSourceProvider(connection).listRepositories({});
      expect(sizes().slice(0, 4)).toEqual([100, 100, 50, 20]);
      expect(calls[2].url).toContain("&per_page=50&page=3");
      expect(calls[3].url).toContain("&per_page=20&page=6");
      expect(ids(repos)).toEqual(all.map((p) => p.path_with_namespace!));
    });

    test("drops the items it already has when the new page starts before them", async () => {
      // 100 at 100, then 50 at 50 (150 listed), then 20 a page: page 8 covers 141 to 160.
      slowGitLab(20, (page, perPage) => (perPage === 100 && page === 2) || (perPage === 50 && page === 4));
      const repos = await new GitLabSourceProvider(connection).listRepositories({});
      expect(sizes().slice(0, 6)).toEqual([100, 100, 50, 50, 20, 20]);
      expect(calls[4].url).toContain("&per_page=20&page=8");
      expect(ids(repos)).toEqual(all.map((p) => p.path_with_namespace!));
    });

    test("gives up with the timeout when 10 a page still times out", async () => {
      slowGitLab(0);
      await expect(new GitLabSourceProvider(connection).listRepositories({})).rejects.toMatchObject({
        name: "TimeoutError",
      });
      expect(sizes()).toEqual([100, 50, 20, 10]);
    });

    test("any other error fails at once", async () => {
      installFetch(() => json({ message: "boom" }, { status: 500 }));
      await expect(new GitLabSourceProvider(connection).listRepositories({})).rejects.toBeInstanceOf(SourceApiError);
      expect(calls).toHaveLength(1);
    });

    describe("GITLAB_PAGE_SIZE", () => {
      const saved = process.env.GITLAB_PAGE_SIZE;
      afterEach(() => {
        if (saved === undefined) delete process.env.GITLAB_PAGE_SIZE;
        else process.env.GITLAB_PAGE_SIZE = saved;
        resetGitLabPageSizeWarning();
      });

      test("a slow instance set to 20 never waits on a timeout", async () => {
        process.env.GITLAB_PAGE_SIZE = "20";
        slowGitLab(20);
        const repos = await new GitLabSourceProvider(connection).listRepositories({});
        expect(sizes().every((size) => size === 20)).toBe(true);
        expect(calls).toHaveLength(Math.ceil(TOTAL / 20));
        expect(ids(repos)).toEqual(all.map((p) => p.path_with_namespace!));
        expect(warn).not.toHaveBeenCalled();
      });

      test("still steps down below the size it starts at", async () => {
        process.env.GITLAB_PAGE_SIZE = "30";
        slowGitLab(10);
        const repos = await new GitLabSourceProvider(connection).listRepositories({});
        expect(sizes().slice(0, 3)).toEqual([30, 20, 10]);
        expect(ids(repos)).toEqual(all.map((p) => p.path_with_namespace!));
      });

      test("an invalid value warns once and starts at 100", async () => {
        process.env.GITLAB_PAGE_SIZE = "500";
        slowGitLab(100);
        await new GitLabSourceProvider(connection).listRepositories({});
        await new GitLabSourceProvider(connection).listRepositories({});
        expect(sizes()[0]).toBe(100);
        expect(warn).toHaveBeenCalledTimes(1);
        expect(String(warn.mock.calls[0][0])).toContain("GITLAB_PAGE_SIZE");
      });
    });
  });

  describe("gitLabPageSizes", () => {
    let warn: ReturnType<typeof spyOn>;
    beforeEach(() => {
      resetGitLabPageSizeWarning();
      warn = spyOn(console, "warn").mockImplementation(() => {});
    });
    afterEach(() => warn.mockRestore());

    test("defaults to 100, then 50, 20 and 10", () => {
      expect(gitLabPageSizes(undefined)).toEqual([100, 50, 20, 10]);
      expect(gitLabPageSizes("")).toEqual([100, 50, 20, 10]);
      expect(gitLabPageSizes("  ")).toEqual([100, 50, 20, 10]);
      expect(warn).not.toHaveBeenCalled();
    });

    test("starts at the configured size and keeps the smaller defaults below it", () => {
      expect(gitLabPageSizes("20")).toEqual([20, 10]);
      expect(gitLabPageSizes(" 30 ")).toEqual([30, 20, 10]);
      expect(gitLabPageSizes("50")).toEqual([50, 20, 10]);
      expect(gitLabPageSizes("10")).toEqual([10]);
      expect(gitLabPageSizes("100")).toEqual([100, 50, 20, 10]);
    });

    test("ignores values outside 10 to 100 or not a whole number", () => {
      for (const value of ["0", "9", "101", "abc", "20.5", "-20", "1e2"]) {
        expect(gitLabPageSizes(value)).toEqual([100, 50, 20, 10]);
      }
      expect(warn).toHaveBeenCalledTimes(1);
    });
  });

  test("stops at 50,000 items", async () => {
    // localhost resolves from the hosts file, so the 500 requests need no DNS.
    const local = { ...connection, url: "https://localhost" };
    installFetch((url) => {
      const page = Number(new URL(url).searchParams.get("page"));
      return json(
        Array.from({ length: 100 }, (_, i) => project({ id: (page - 1) * 100 + i })),
        { headers: { "x-next-page": String(page + 1) } }
      );
    });
    const repos = await new GitLabSourceProvider(local).listStarredRepositories({});
    expect(calls).toHaveLength(500);
    expect(repos).toHaveLength(50_000);
  });

  test("without a token it lists the user's public projects and sends no token header", async () => {
    installFetch(() => json([project()]));

    const provider = new GitLabSourceProvider({ ...connection, token: "" });
    const repos = await provider.listRepositories({});

    expect(calls[0].url.startsWith("https://gitlab.example.com/api/v4/users/me/projects?")).toBe(true);
    expect(calls[0].headers["PRIVATE-TOKEN"]).toBeUndefined();
    expect(repos).toHaveLength(1);
  });

  test("without a username or token it refuses to list instead of asking for /users//... (#589)", async () => {
    installFetch(() => json([project()]));
    const anonymous = new GitLabSourceProvider({ ...connection, username: "", token: "" });
    await expect(anonymous.listRepositories({})).rejects.toThrow("no username or token");
    await expect(anonymous.listStarredRepositories({})).rejects.toThrow("no username or token");
    expect(calls).toHaveLength(0);
  });

  test("starred projects are flagged as starred", async () => {
    installFetch(() => json([project()]));
    const repos = await new GitLabSourceProvider(connection).listStarredRepositories({});
    expect(calls[0].url).toContain("/api/v4/projects?starred=true");
    expect(repos[0].isStarred).toBe(true);
  });

  test("getRepository encodes the project path, returns null on 404 and throws otherwise", async () => {
    installFetch((url) => {
      if (url.endsWith("/api/v4/projects/acme%2Ftools%2Fwidget")) return json(project());
      if (url.endsWith("/api/v4/projects/acme%2Fmissing")) return json({ message: "404 Not Found" }, { status: 404 });
      return json({ message: "boom" }, { status: 500 });
    });
    const provider = new GitLabSourceProvider(connection);

    expect((await provider.getRepository("acme/tools", "widget"))?.fullName).toBe("me/widget");
    expect(await provider.getRepository("acme", "missing")).toBeNull();
    await expect(provider.getRepository("acme", "broken")).rejects.toBeInstanceOf(SourceApiError);
  });

  test("lists top level groups and counts their projects from x-total", async () => {
    installFetch((url) => {
      if (url.includes("/api/v4/groups?")) {
        return json([{ id: 7, full_path: "acme", avatar_url: null }, { id: 8, full_path: "ignored" }]);
      }
      if (url.includes("/api/v4/groups/7/projects?")) return json([{}], { headers: { "x-total": "12" } });
      return json({ message: "unexpected" }, { status: 500 });
    });
    const { organizations, failedOrgs } = await new GitLabSourceProvider(connection).listOrganizations(
      {},
      new Set(["ignored"])
    );

    expect(calls[0].url).toContain("top_level_only=true");
    expect(organizations).toHaveLength(1);
    expect(organizations[0].name).toBe("acme");
    expect(organizations[0].repositoryCount).toBe(12);
    expect(failedOrgs).toEqual([]);
  });

  test("getOrganization reads a group by path and counts its projects, null on 404", async () => {
    installFetch((url) => {
      if (url.endsWith("/api/v4/groups/acme")) return json({ id: 7, full_path: "acme" });
      if (url.includes("/api/v4/groups/7/projects?")) return json([{}], { headers: { "x-total": "12" } });
      if (url.endsWith("/api/v4/groups/missing")) return json({ message: "404 Not Found" }, { status: 404 });
      return json({ message: "unexpected" }, { status: 500 });
    });
    const provider = new GitLabSourceProvider(connection);

    const org = await provider.getOrganization("acme");
    expect(org?.name).toBe("acme");
    expect(org?.repositoryCount).toBe(12);
    expect(await provider.getOrganization("missing")).toBeNull();
  });

  test("listOrganizationRepositories includes subgroups and flattens them onto the group", async () => {
    installFetch((url) => {
      if (url.includes("/api/v4/groups/acme/projects?")) {
        return json([
          project({
            path: "tool",
            path_with_namespace: "acme/tools/tool",
            namespace: { kind: "group", path: "tools", full_path: "acme/tools" },
          }),
        ]);
      }
      return json({ message: "unexpected" }, { status: 500 });
    });

    const repos = await new GitLabSourceProvider(connection).listOrganizationRepositories("acme");

    expect(calls[0].url).toContain("include_subgroups=true");
    expect(repos.map((r) => r.fullName)).toEqual(["acme/tools/tool"]);
    expect(repos[0].organization).toBe("acme");
    expect(repos[0].sourceProvider).toBe("gitlab");
  });

  test("isRepositoryStarred matches the full path among starred search results", async () => {
    installFetch(() =>
      json([project({ path_with_namespace: "other/widget" }), project({ path_with_namespace: "Acme/Widget" })])
    );
    const provider = new GitLabSourceProvider(connection);
    expect(await provider.isRepositoryStarred("acme", "widget")).toBe(true);
    expect(await provider.isRepositoryStarred("acme", "gadget")).toBe(false);
    expect(calls[0].url).toContain("starred=true");
    expect(calls[0].url).toContain("search=widget");
  });

  test("testConnection reads /user and requires a token", async () => {
    installFetch(() => json({ username: "me", name: "Me", avatar_url: "https://a/b.png" }));
    const account = await new GitLabSourceProvider(connection).testConnection();
    expect(calls[0].url).toBe("https://gitlab.example.com/api/v4/user");
    expect(account).toEqual({ login: "me", name: "Me", avatarUrl: "https://a/b.png" });

    await expect(new GitLabSourceProvider({ ...connection, token: "" }).testConnection()).rejects.toThrow(
      /token is required/
    );
  });
});

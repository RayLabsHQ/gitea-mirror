import { describe, expect, test } from "bun:test";
import type { GitRepo } from "@/types/Repository";
import { filterSourceRepositories, withoutArchived } from "./filters";

function repo(overrides: Partial<GitRepo> & { owner: string; name: string }): GitRepo {
  return {
    fullName: `${overrides.owner}/${overrides.name}`,
    url: `https://example.com/${overrides.owner}/${overrides.name}`,
    cloneUrl: `https://example.com/${overrides.owner}/${overrides.name}.git`,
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
    importedAt: new Date(),
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  };
}

const own = repo({ owner: "me", name: "mine" });
const collaborator = repo({ owner: "friend", name: "shared" });
const acme = repo({ owner: "acme", name: "tool", organization: "acme" });
const globex = repo({ owner: "globex", name: "app", organization: "globex" });
const fork = repo({ owner: "me", name: "forked", isForked: true });
const all = [own, collaborator, acme, globex, fork];

describe("filterSourceRepositories", () => {
  test("keeps everything with the default config", () => {
    const kept = filterSourceRepositories(all, { config: {}, username: "me" });
    expect(kept).toHaveLength(5);
  });

  test("skipForks drops forks", () => {
    const kept = filterSourceRepositories(all, {
      config: { githubConfig: { skipForks: true } as any },
      username: "me",
    });
    expect(kept.map((r) => r.name)).not.toContain("forked");
    expect(kept).toHaveLength(4);
  });

  test("skipPersonalRepos drops the configured account's own repos, not org repos", () => {
    const kept = filterSourceRepositories(all, {
      config: { githubConfig: { skipPersonalRepos: true } as any },
      username: "ME",
    });
    expect(kept.map((r) => r.name).sort()).toEqual(["app", "shared", "tool"]);
  });

  test("includeCollaboratorRepos=false drops other users' personal repos only", () => {
    const kept = filterSourceRepositories(all, {
      config: { githubConfig: { includeCollaboratorRepos: false } as any },
      username: "me",
    });
    expect(kept.map((r) => r.name)).not.toContain("shared");
    expect(kept.map((r) => r.name)).toContain("tool");
    expect(kept.map((r) => r.name)).toContain("mine");
  });

  test("the collaborator override wins over the config", () => {
    const kept = filterSourceRepositories(all, {
      config: { githubConfig: { includeCollaboratorRepos: false } as any },
      options: { includeCollaboratorReposOverride: true },
      username: "me",
    });
    expect(kept.map((r) => r.name)).toContain("shared");
  });

  test("an organization allowlist keeps only listed org repos and leaves personal repos alone", () => {
    const kept = filterSourceRepositories(all, {
      config: { githubConfig: { includeOrganizations: [" Acme "] } as any },
      username: "me",
    });
    expect(kept.map((r) => r.name).sort()).toEqual(["forked", "mine", "shared", "tool"]);
  });

  test("includeAllOrgsOverride ignores the allowlist", () => {
    const kept = filterSourceRepositories(all, {
      config: { githubConfig: { includeOrganizations: ["acme"] } as any },
      options: { includeAllOrgsOverride: true },
      username: "me",
    });
    expect(kept).toHaveLength(5);
  });
});

describe("filterSourceRepositories - archived repositories", () => {
  const archived = repo({ owner: "acme", name: "old-tool", organization: "acme", isArchived: true });
  const repos = [acme, archived];

  test("keeps archived repos with the default config", () => {
    const kept = filterSourceRepositories(repos, { config: {}, username: "me" });
    expect(kept.map((r) => r.name).sort()).toEqual(["old-tool", "tool"]);
  });

  test("includeArchived=false drops archived repos", () => {
    const kept = filterSourceRepositories(repos, {
      config: { githubConfig: { includeArchived: false } as any },
      username: "me",
    });
    expect(kept.map((r) => r.name)).toEqual(["tool"]);
  });

  test("includeArchivedOverride keeps archived repos when includeArchived is off", () => {
    const kept = filterSourceRepositories(repos, {
      config: { githubConfig: { includeArchived: false } as any },
      options: { includeArchivedOverride: true },
      username: "me",
    });
    expect(kept.map((r) => r.name).sort()).toEqual(["old-tool", "tool"]);
  });
});

describe("withoutArchived (organization and starred imports)", () => {
  const archived = repo({ owner: "acme", name: "old-tool", organization: "acme", isArchived: true });

  test("keeps everything unless includeArchived is false", () => {
    expect(withoutArchived([acme, archived], {}).map((r) => r.name)).toEqual(["tool", "old-tool"]);
    expect(
      withoutArchived([acme, archived], { githubConfig: { includeArchived: true } as any }).map((r) => r.name)
    ).toEqual(["tool", "old-tool"]);
    expect(
      withoutArchived([acme, archived], { githubConfig: { includeArchived: false } as any }).map((r) => r.name)
    ).toEqual(["tool"]);
  });
});

describe("filterSourceRepositories - per-organization fork pins", () => {
  const acmeFork = repo({ owner: "acme", name: "forked-tool", organization: "acme", isForked: true });
  const globexFork = repo({ owner: "globex", name: "forked-app", organization: "globex", isForked: true });
  const repos = [own, acme, acmeFork, globexFork];

  test("a pinned org drops only its own forks", () => {
    const kept = filterSourceRepositories(repos, {
      config: {},
      options: { orgForkOverrides: new Map([["acme", true]]) },
      username: "me",
    });
    expect(kept.map((r) => r.name).sort()).toEqual(["forked-app", "mine", "tool"]);
  });

  test("a false pin keeps that org's forks when the global switch skips forks", () => {
    const kept = filterSourceRepositories(repos, {
      config: { githubConfig: { skipForks: true } as any },
      options: { orgForkOverrides: new Map([["globex", false]]) },
      username: "me",
    });
    expect(kept.map((r) => r.name).sort()).toEqual(["forked-app", "mine", "tool"]);
  });

  test("pins do not affect non-fork repositories", () => {
    const kept = filterSourceRepositories([acme, acmeFork], {
      config: {},
      options: { orgForkOverrides: new Map([["acme", true]]) },
      username: "me",
    });
    expect(kept.map((r) => r.name)).toEqual(["tool"]);
  });

  test("a repository org name is matched against map keys case-insensitively", () => {
    // Map keys come from organizations.normalizedName (lowercase); the repo's
    // organization can carry any casing from the source host.
    const casedFork = repo({ owner: "Acme", name: "forked-tool", organization: "Acme", isForked: true });
    const kept = filterSourceRepositories([casedFork], {
      config: {},
      options: { orgForkOverrides: new Map([["acme", true]]) },
      username: "me",
    });
    expect(kept).toHaveLength(0);
  });
});

/**
 * Preserve Structure and the source account's own repositories (#752).
 * Everyone else's personal repositories keep their owner's name; your own
 * went to the destination account, which is a bot account for some. The
 * ownReposInOrg setting puts them in an organization with your name too.
 *
 * gitea.test.ts replaces ./gitea with a stand-in, so this file loads the real
 * resolvers in its own process.
 */
import { describe, expect, test } from "bun:test";
import { runsIsolated } from "@/tests/isolated";
import type { Config } from "@/types/config";
import type { Repository } from "@/lib/db/schema";

const isolated = runsIsolated(import.meta.path);

const gitea = isolated
  ? await import("@/lib/gitea")
  : ({} as typeof import("@/lib/gitea"));

function config({
  ownReposInOrg,
  mirrorStrategy = "preserve",
  owner = "zwimer",
  defaultOwner = "mirror-bot",
}: { ownReposInOrg?: boolean; mirrorStrategy?: string; owner?: string; defaultOwner?: string } = {}): Partial<Config> {
  return {
    userId: "user-1",
    githubConfig: {
      owner,
      starredReposOrg: "starred",
      starredReposMode: "dedicated-org",
      mirrorStrategy,
      ...(ownReposInOrg === undefined ? {} : { ownReposInOrg }),
    } as any,
    giteaConfig: {
      url: "https://gitea.example.com",
      token: "t",
      defaultOwner,
      organization: "github-mirrors",
    } as any,
  };
}

function repo(fullName: string, overrides: Partial<Repository> = {}): Repository {
  const [owner, name] = fullName.split("/");
  return {
    id: fullName,
    name,
    fullName,
    owner,
    organization: null,
    isStarred: false,
    destinationOrg: null,
    ...overrides,
  } as unknown as Repository;
}

const owner = (cfg: Partial<Config>, repository: Repository, sourceUsername?: string) =>
  gitea.getGiteaRepoOwner({ config: cfg, repository, sourceUsername });

describe.skipIf(!isolated)("Preserve Structure with your own repositories (#752)", () => {
  test("off, your own repositories go to the destination account, as before", () => {
    expect(owner(config(), repo("zwimer/foo"))).toBe("mirror-bot");
    expect(owner(config({ ownReposInOrg: false }), repo("zwimer/foo"))).toBe("mirror-bot");
    expect(owner(config(), repo("alice/bar"))).toBe("alice");
  });

  test("on, they keep your name like everyone else's", () => {
    const cfg = config({ ownReposInOrg: true });
    expect(owner(cfg, repo("zwimer/foo"))).toBe("zwimer");
    expect(owner(cfg, repo("alice/bar"))).toBe("alice");
    expect(owner(cfg, repo("acme/tool", { organization: "acme" } as Partial<Repository>))).toBe("acme");
  });

  test("on, each source's account keeps its own name", () => {
    const cfg = config({ ownReposInOrg: true });
    expect(owner(cfg, repo("zwimer-lab/tool"), "zwimer-lab")).toBe("zwimer-lab");
    // Off, a repository of the source it came from goes to the destination account.
    expect(owner(config(), repo("zwimer-lab/tool"), "zwimer-lab")).toBe("mirror-bot");
  });

  test("a name that is the destination account itself stays the destination account, in its spelling", () => {
    const cfg = config({ ownReposInOrg: true, owner: "Zwimer", defaultOwner: "zwimer" });
    expect(owner(cfg, repo("Zwimer/foo"))).toBe("zwimer");
    // Someone else's repository whose owner is spelled like the destination account.
    expect(owner(config({ defaultOwner: "Alice" }), repo("alice/bar"))).toBe("Alice");
  });

  test("only Preserve Structure reads it", () => {
    for (const mirrorStrategy of ["single-org", "mixed"]) {
      expect(owner(config({ ownReposInOrg: true, mirrorStrategy }), repo("zwimer/foo"))).toBe("github-mirrors");
    }
    expect(owner(config({ ownReposInOrg: true, mirrorStrategy: "flat-user" }), repo("zwimer/foo"))).toBe("mirror-bot");
  });

  test("starred placement and per-repository destinations still come first", () => {
    const cfg = config({ ownReposInOrg: true });
    expect(owner(cfg, repo("zwimer/dots", { isStarred: true } as Partial<Repository>))).toBe("starred");
    expect(
      gitea.resolveDestinationOwner({
        config: cfg,
        repository: repo("zwimer/foo", { destinationOrg: "elsewhere" } as Partial<Repository>),
      })
    ).toBe("elsewhere");
    expect(gitea.resolveDestinationOwner({ config: cfg, repository: repo("zwimer/foo") })).toBe("zwimer");
  });
});

describe.skipIf(!isolated)("Preserve Structure with a Git URL source (#764)", () => {
  const gist = (fullName: string, repoOwner: string) =>
    repo(fullName, {
      owner: repoOwner,
      sourceProvider: "git",
      sourceUrl: "https://gist.github.com",
    } as Partial<Repository>);

  test("a repository in a folder keeps the folder as its owner", () => {
    // The source has no account, so its username is empty.
    expect(owner(config(), gist("frankrolf/705464bc", "frankrolf"), "")).toBe("frankrolf");
    expect(owner(config(), gist("frankrolf/705464bc", "frankrolf"))).toBe("frankrolf");
  });

  test("one at the root of the host stays with the destination account", () => {
    expect(owner(config(), gist("gist.github.com/705464bc", "gist.github.com"), "")).toBe("mirror-bot");
  });

  test("the other strategies are unchanged", () => {
    expect(owner(config({ mirrorStrategy: "flat-user" }), gist("frankrolf/705464bc", "frankrolf"), "")).toBe("mirror-bot");
    expect(owner(config({ mirrorStrategy: "single-org" }), gist("frankrolf/705464bc", "frankrolf"), "")).toBe("github-mirrors");
  });
});

describe.skipIf(!isolated)("Names the destination refuses (#771)", () => {
  const fromGitLab = (fullName: string, overrides: Partial<Repository> = {}) =>
    repo(fullName, { sourceProvider: "gitlab", sourceUrl: "https://gitlab.com", ...overrides } as Partial<Repository>);

  test("an organization Gitea refuses goes to the closest valid name", () => {
    const group = fromGitLab("_foo/bar", { organization: "_foo" } as Partial<Repository>);
    expect(owner(config(), group)).toBe("foo");
    expect(owner(config({ mirrorStrategy: "mixed" }), group)).toBe("foo");
    expect(owner(config(), fromGitLab("alice_/tool"))).toBe("alice");
    expect(
      owner(config(), repo("~sircmpwn/hare", { owner: "~sircmpwn", sourceProvider: "git", sourceUrl: "https://git.sr.ht" } as Partial<Repository>), "")
    ).toBe("sircmpwn");
  });

  test("valid names and push destinations are left alone", () => {
    expect(owner(config(), fromGitLab("foo.bar/tool", { organization: "foo.bar" } as Partial<Repository>))).toBe("foo.bar");
    const gitlabDestination = config();
    gitlabDestination.giteaConfig = { ...gitlabDestination.giteaConfig, provider: "gitlab" } as any;
    expect(owner(gitlabDestination, fromGitLab("_foo/bar", { organization: "_foo" } as Partial<Repository>))).toBe("_foo");
  });

  test("a name with nothing valid left goes to the destination account", () => {
    expect(owner(config(), fromGitLab("___/bar", { organization: "___" } as Partial<Repository>))).toBe("mirror-bot");
  });
});

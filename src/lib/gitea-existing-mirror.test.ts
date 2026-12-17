/**
 * What the mirror paths do when the mirror is already on the destination (#496).
 *
 * A reverse proxy can time out on the migrate call while Gitea carries on. The
 * retry then finds the repository in place, and used to record that it exists and
 * stop, so the row went green without the releases, issues or anything else a
 * first mirror brings. It now hands over to a full sync, after waiting for an
 * import Gitea is still running.
 *
 * bun's mock.module is process wide, so the mocks stay in an isolated child
 * process, same harness as gitea-org-mirror-destination.test.ts.
 */
import { beforeEach, describe, expect, mock, test } from "bun:test";
import { HttpError } from "./http-client";

const CHILD_FLAG = "GITEA_EXISTING_MIRROR_ISOLATED";
const isChild = !!process.env[CHILD_FLAG];

if (!isChild) {
  test("existing mirror handling (#496) - isolated child suite", () => {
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

const CLONE_URL = "https://github.com/acme/demo.git";

let claimAnswer: Array<{ id: string }> = [];
let rowWrites: Array<Record<string, any>> = [];
let migrateCalls = 0;
let importFinished = true;
let importPolls = 0;
let repoGone = false;
let syncCalls: Array<{ args: any; importFinishedAtCall: boolean }> = [];
let syncError: Error | null = null;
// For the migrate call that goes unanswered (#521).
let existsBeforeMigrate = true;
let existsAfterMigrate = true;
let migrateError: Error | null = null;
let readsAfterMigrate = 0;
// Whether the destination lets the configured token push to the mirror.
let pushAllowed = true;
// False when a regular repository, not a mirror, holds the name.
let existingIsMirror = true;
// Every request the run sent through the global fetch.
let fetchCalls: Array<{ method: string; url: string }> = [];
// What the migrate calls carried, and what the source says about the
// repository when it is asked (GHSA-xwcj-2r6m-pxrh).
let migratePayloads: Array<Record<string, any>> = [];
let sourceLookups: string[] = [];
let sourceAnswer: { isPrivate: boolean; visibility: string } | Error | null = null;

// When set, the mirror is only at this owner/name, as after a change of
// strategy that has not been moved yet (#757).
let onlyAt: string | null = null;
// Organizations created on the destination, and what creating one throws.
let orgCreations: string[] = [];
let orgCreationError: Error | null = null;
// When set, the destination holds exactly these repositories before the
// migrate call, keyed by lowercase owner/name, instead of a mirror of
// CLONE_URL wherever one is asked for (#800).
let destinationRepos: Record<string, { mirror: boolean; original_url: string }> | null = null;
// What a search of the destination by source finds, in the server's order.
let searchHits: any[] = [];

/** What the destination map says about a location, when one is set. */
const mappedRepo = (location?: string) =>
  destinationRepos && location !== undefined ? destinationRepos[location.toLowerCase()] : undefined;

/** Whether the repository is on the destination at this point of the run. */
const repoThere = (location?: string) => {
  if (repoGone) return false;
  if (destinationRepos && location !== undefined && migrateCalls === 0) return !!mappedRepo(location);
  return (
    (onlyAt === null || location === undefined || location.toLowerCase() === onlyAt.toLowerCase()) &&
    (migrateCalls === 0 ? existsBeforeMigrate : existsAfterMigrate)
  );
};

if (isChild) {
  const repositoriesTable = { __table: "repositories" } as any;

  const rows = (list: any[]) => {
    const promise: any = Promise.resolve(list);
    promise.limit = () => Promise.resolve(list);
    return promise;
  };

  mock.module("@/lib/db", () => ({
    db: {
      select: () => ({ from: () => ({ where: () => rows([]) }) }),
      update: () => ({
        set: (data: Record<string, any>) => {
          rowWrites.push(data);
          return {
            where: () => {
              const result: any = Promise.resolve();
              result.returning = () => Promise.resolve(claimAnswer);
              return result;
            },
          };
        },
      }),
      insert: () => ({ values: () => Promise.resolve() }),
      delete: () => ({ where: () => Promise.resolve() }),
    },
    repositories: repositoriesTable,
    organizations: {},
    configs: {},
    mirrorJobs: {},
    users: {},
    events: {},
    sessions: {},
    accounts: {},
  }));

  mock.module("@/lib/helpers", () => ({ createMirrorJob: mock(async () => "job-id") }));

  mock.module("@/lib/sources", () => ({
    listSources: mock(async () => [
      {
        id: "source-1",
        userId: "user-1",
        name: "GitHub (me)",
        provider: "github",
        url: "https://github.com",
        username: "me",
        token: "gh-token",
        enabled: true,
        createdAt: new Date(0),
        updatedAt: new Date(0),
      },
    ]),
    findSourceForRepository: (_repo: any, list: any[]) => list[0] ?? null,
    findSourceForOrganization: () => null,
    decryptSourceToken: (token: string | null | undefined) => token ?? "",
    sourceAccessToken: async (source: { token?: string | null }) => source.token ?? "",
    isGitHubAppSource: () => false,
    resolveGitHubApiBaseUrl: () => undefined,
  }));

  // Copied before mocking: mock.module patches the namespace in place.
  const actualProviders = { ...(await import("@/lib/source-providers")) };
  mock.module("@/lib/source-providers", () => ({
    ...actualProviders,
    createSourceProviderFromSource: () => ({
      getRepository: async (owner: string, name: string) => {
        sourceLookups.push(`${owner}/${name}`);
        if (sourceAnswer instanceof Error) throw sourceAnswer;
        return sourceAnswer && { fullName: `${owner}/${name}`, ...sourceAnswer };
      },
    }),
  }));

  const actualHttp = await import("./http-client");
  const actualEnhanced = await import("./gitea-enhanced");
  const actualEncryption = await import("./utils/config-encryption");
  const actualWait = await import("./gitea-import-wait");
  // Kept apart: mock.module patches the namespace above in place, so reading the
  // function from it after the mock is registered would call the mock itself.
  const realWaitForGiteaImport = actualWait.waitForGiteaImport;

  mock.module("@/lib/http-client", () => ({
    ...actualHttp,
    httpGet: mock(async (url: string) => {
      throw new actualHttp.HttpError(`GET ${url} -> 404`, 404, "not found");
    }),
    httpPost: mock(async (url: string, body?: any) => {
      if (url.includes("/repos/migrate")) {
        migrateCalls++;
        migratePayloads.push(body);
        if (migrateError) throw migrateError;
      }
      return { data: { id: 1 }, status: 201, statusText: "Created", headers: new Headers() };
    }),
  }));

  mock.module("@/lib/gitea-enhanced", () => ({
    ...actualEnhanced,
    // Gitea's answers during and after an import, as seen on 1.24.7.
    getGiteaRepoInfo: mock(async ({ owner, repoName }: any) => {
      if (!repoThere(`${owner}/${repoName}`)) return null;
      if (migrateCalls > 0) readsAfterMigrate++;
      const mapped = mappedRepo(`${owner}/${repoName}`);
      if (!(mapped?.mirror ?? existingIsMirror)) {
        return { id: 1, name: repoName, owner: { login: owner }, mirror: false, private: false, empty: false };
      }
      return {
        id: 1,
        name: repoName,
        owner: { login: owner },
        mirror: true,
        private: false,
        original_url: mapped?.original_url ?? CLONE_URL,
        permissions: { admin: false, push: pushAllowed, pull: true },
        empty: !importFinished,
        mirror_interval: importFinished ? "8h0m0s" : "",
      };
    }),
    getOrCreateGiteaOrgEnhanced: mock(async ({ orgName }: any) => {
      orgCreations.push(orgName);
      if (orgCreationError) throw orgCreationError;
      return 42;
    }),
    // A source search finds nothing unless a case gives it hits, so by default
    // only the recorded and expected places count.
    findGiteaMirrorBySource: mock(async ({ accept }: any) => {
      for (const hit of searchHits) {
        if (!accept || (await accept(hit))) return hit;
      }
      return null;
    }),
    syncGiteaRepoEnhanced: mock(async (args: any) => {
      syncCalls.push({ args, importFinishedAtCall: importFinished });
      if (syncError) throw syncError;
    }),
  }));

  mock.module("@/lib/gitea-import-wait", () => ({
    ...actualWait,
    waitForGiteaImport: (args: any) =>
      realWaitForGiteaImport({
        ...args,
        sleep: async () => {
          importPolls++;
          if (importPolls === 2) importFinished = true;
        },
      }),
  }));

  mock.module("@/lib/utils/config-encryption", () => ({
    ...actualEncryption,
    decryptConfigTokens: (config: any) => config,
  }));

  // isRepoPresentInGitea reads the repository through the global fetch.
  globalThis.fetch = mock(async (url: any, init?: RequestInit) => {
    fetchCalls.push({ method: (init?.method ?? "GET").toUpperCase(), url: String(url) });
    const location = String(url).match(/\/api\/v1\/repos\/([^/]+\/[^/?]+)/)?.[1];
    return new Response("{}", { status: repoThere(location) ? 200 : 404 });
  }) as any;
}

const { mirrorGithubRepoToGitea, mirrorGitHubRepoToGiteaOrg, mirrorGitHubOrgRepoToGiteaOrg, checkRepoLocation } = isChild
  ? await import("./gitea")
  : ({} as any);
const { forgetVisibilityChecks, noteVisibilityConfirmed } = isChild
  ? await import("./source-visibility")
  : ({} as any);

const config = {
  id: "config-1",
  userId: "user-1",
  githubConfig: { token: "gh-token", owner: "me" },
  giteaConfig: {
    url: "https://gitea.test",
    token: "gitea-token",
    defaultOwner: "meuser",
    addTopics: false,
  },
} as any;

const repository = {
  id: "repo-1",
  userId: "user-1",
  configId: "config-1",
  name: "demo",
  fullName: "acme/demo",
  owner: "acme",
  organization: null,
  url: "https://github.com/acme/demo",
  cloneUrl: CLONE_URL,
  sourceProvider: "github",
  sourceUrl: "https://github.com",
  destinationProvider: "gitea",
  destinationUrl: "",
  isPrivate: false,
  isForked: false,
  isStarred: false,
  isArchived: false,
  status: "imported",
  mirroredLocation: "",
} as any;

const paths = [
  {
    name: "user path",
    location: "meuser/demo",
    run: () => mirrorGithubRepoToGitea({ config, octokit: {} as any, repository }),
  },
  {
    name: "organization path",
    location: "acme/demo",
    run: () =>
      mirrorGitHubRepoToGiteaOrg({
        config,
        octokit: {} as any,
        repository,
        giteaOrgId: 5,
        orgName: "acme",
      }),
  },
];

beforeEach(() => {
  claimAnswer = [{ id: "repo-1" }];
  rowWrites = [];
  migrateCalls = 0;
  importFinished = true;
  importPolls = 0;
  repoGone = false;
  syncCalls = [];
  syncError = null;
  existsBeforeMigrate = true;
  existsAfterMigrate = true;
  migrateError = null;
  readsAfterMigrate = 0;
  pushAllowed = true;
  existingIsMirror = true;
  fetchCalls = [];
  migratePayloads = [];
  sourceLookups = [];
  sourceAnswer = null;
  onlyAt = null;
  orgCreations = [];
  orgCreationError = null;
  destinationRepos = null;
  searchHits = [];
  if (isChild) forgetVisibilityChecks();
});

describe.skipIf(!isChild)("a change of strategy that was not moved yet (#757)", () => {
  // Mirrored with Single Organization into "single", now Preserve Structure puts it under "acme".
  const moved = { ...repository, status: "failed", mirroredLocation: "single/demo" };
  const toAcme = (repo = moved) =>
    mirrorGitHubOrgRepoToGiteaOrg({ config, octokit: {} as any, repository: repo, orgName: "acme" });

  test("Retry finds the mirror where it was mirrored first", async () => {
    onlyAt = "single/demo";

    expect(await checkRepoLocation({ config, repository: moved, expectedOwner: "acme" })).toEqual({
      present: true,
      actualOwner: "single",
    });
    onlyAt = "single/demo-acme";
    const renamed = { ...moved, mirroredLocation: "single/demo-acme" };
    expect((await checkRepoLocation({ config, repository: renamed, expectedOwner: "acme" })).present).toBe(true);
  });

  test("the mirror is synced where it is, and the new strategy's organization is not created", async () => {
    onlyAt = "single/demo";

    await toAcme();

    expect(orgCreations).toEqual([]);
    expect(migrateCalls).toBe(0);
    expect(syncCalls).toHaveLength(1);
    expect(syncCalls[0].args.repository.mirroredLocation).toBe("single/demo");
  });

  test("a repository mirrored nowhere gets its organization with the mirror", async () => {
    existsBeforeMigrate = false;
    sourceAnswer = { isPrivate: false, visibility: "public" };

    await toAcme({ ...repository, status: "imported", mirroredLocation: "" });

    expect(orgCreations).toEqual(["acme"]);
    expect(migrateCalls).toBe(1);
    expect(migratePayloads[0].uid).toBe(42);
  });

  test("an organization that cannot be created fails the row with the reason", async () => {
    existsBeforeMigrate = false;
    orgCreationError = new Error("Permission denied: Your Gitea user account does not have permission to create organizations.");

    await expect(toAcme({ ...repository, status: "imported", mirroredLocation: "" })).rejects.toThrow("Permission denied");

    expect(migrateCalls).toBe(0);
    const failure = rowWrites.find((write) => write.status === "failed");
    expect(failure?.errorMessage).toContain("Permission denied");
  });
});

for (const path of paths) {
  describe.skipIf(!isChild)(`existing mirror, ${path.name}`, () => {
    test("runs a full sync instead of only recording that the mirror exists", async () => {
      await path.run();

      expect(migrateCalls).toBe(0);
      expect(syncCalls).toHaveLength(1);
      const { args } = syncCalls[0];
      expect(args.alreadyClaimed).toBe(true);
      expect(args.repository.id).toBe("repo-1");
      expect(args.repository.mirroredLocation).toBe(path.location);
      expect(args.repository.destinationUrl).toBe("https://gitea.test");

      // The row is claimed like any other mirror and never marked done here:
      // that is the sync's to write once the work has happened.
      expect(rowWrites[0]).toMatchObject({ status: "mirroring", mirroredLocation: path.location });
      expect(rowWrites.some((write) => write.status === "mirrored")).toBe(false);
    });

    test("leaves a regular repository at the name alone and says why", async () => {
      existingIsMirror = false;

      await expect(path.run()).rejects.toThrow("is not a mirror, so Gitea Mirror left it alone");

      expect(fetchCalls.filter((call) => call.method === "DELETE")).toEqual([]);
      expect(migrateCalls).toBe(0);
      expect(syncCalls).toHaveLength(0);
      const failure = rowWrites.find((write) => write.status === "failed");
      expect(failure?.errorMessage).toContain(`${path.location} already exists on the destination and is not a mirror`);
      expect(failure?.mirroredLocation).toBe("");
    });

    test("waits for an import Gitea is still running, then syncs", async () => {
      importFinished = false;

      await path.run();

      expect(importPolls).toBe(2);
      expect(syncCalls).toHaveLength(1);
      expect(syncCalls[0].importFinishedAtCall).toBe(true);
    });

    test("fails the row and keeps its location when the sync fails", async () => {
      syncError = new Error("Gitea said no");

      await expect(path.run()).rejects.toThrow("Failed to mirror repository: Gitea said no");

      const failure = rowWrites.at(-1)!;
      expect(failure.status).toBe("failed");
      expect(failure.errorMessage).toBe("Gitea said no");
      expect("mirroredLocation" in failure).toBe(false);
    });

    test("puts the row back, not failed, when the source rate limit stops it (#660)", async () => {
      syncError = Object.assign(new Error("GitHub API rate limit exceeded; requests are paused until 12:47"), {
        status: 403,
      });

      await expect(path.run()).rejects.toBe(syncError);

      expect(rowWrites.some((write) => write.status === "failed")).toBe(false);
      const restore = rowWrites.at(-1)!;
      expect(restore.status).toBe("imported");
      expect("errorMessage" in restore).toBe(false);
      expect("mirroredLocation" in restore).toBe(false);
    });

    test("does nothing when another run owns the row, and says it skipped (#744)", async () => {
      claimAnswer = [];

      const result = await path.run();

      expect(syncCalls).toHaveLength(0);
      expect(migrateCalls).toBe(0);
      expect(result).toEqual({ skipped: true, reason: "already-in-progress" });
    });

    test("a first mirror another run owns is skipped and says so (#744)", async () => {
      claimAnswer = [];
      existsBeforeMigrate = false;

      const result = await path.run();

      expect(migrateCalls).toBe(0);
      expect(result).toEqual({ skipped: true, reason: "already-in-progress" });
    });
  });
}

// The same server answering at a new address: the row still records the old
// one, and the configured server proves it holds the row's mirror.
for (const path of paths) {
  describe.skipIf(!isChild)(`destination moved to a new address, ${path.name}`, () => {
    const run = (overrides: Record<string, unknown>) => {
      Object.assign(repository, overrides);
      return path.run();
    };
    const restore = () =>
      Object.assign(repository, { destinationUrl: "", status: "imported", mirroredLocation: "" });

    test("repoints the row at the configured destination and syncs the mirror", async () => {
      try {
        await run({ destinationUrl: "https://gitea-old.test", status: "failed" });
      } finally {
        restore();
      }

      expect(rowWrites[0]).toMatchObject({
        destinationProvider: "gitea",
        destinationUrl: "https://gitea.test",
      });
      expect(migrateCalls).toBe(0);
      expect(syncCalls).toHaveLength(1);
      expect(syncCalls[0].args.repository.mirroredLocation).toBe(path.location);
    });

    test("refuses a mirror of the row's source the configured token cannot push to", async () => {
      pushAllowed = false;
      try {
        await expect(
          run({ destinationUrl: "https://gitea-old.test", status: "failed" })
        ).rejects.toThrow("but the configured destination is Gitea (https://gitea.test)");
      } finally {
        restore();
      }

      expect(rowWrites.some((write) => write.destinationUrl === "https://gitea.test")).toBe(false);
      expect(syncCalls).toHaveLength(0);
    });

    test("still refuses when the configured server has no mirror of the row", async () => {
      repoGone = true;
      try {
        await expect(
          run({ destinationUrl: "https://gitea-old.test", status: "failed" })
        ).rejects.toThrow(
          "is mirrored to Gitea (https://gitea-old.test) but the configured destination is Gitea (https://gitea.test)"
        );
      } finally {
        restore();
      }

      expect(rowWrites.some((write) => write.destinationUrl === "https://gitea.test")).toBe(false);
      expect(migrateCalls).toBe(0);
      expect(syncCalls).toHaveLength(0);
    });
  });
}

// Our request gives up after five minutes (Bun's fetch default) while Gitea, or
// Forgejo, carries on importing a large repository. Failing the mirror there sent
// the retry into a repository with no mirror record yet (#521).
const timedOut = () => new HttpError("Network error: The operation timed out.", 0, "Network Error");

for (const path of paths) {
  describe.skipIf(!isChild)(`visibility of a new mirror (GHSA-xwcj-2r6m-pxrh), ${path.name}`, () => {
    beforeEach(() => {
      existsBeforeMigrate = false;
    });

    test("a repository that turned private since it was imported gets a private mirror", async () => {
      // The row still says public, as it did when the repository was imported.
      sourceAnswer = { isPrivate: true, visibility: "private" };

      await path.run();

      expect(sourceLookups).toEqual(["acme/demo"]);
      expect(migratePayloads).toHaveLength(1);
      expect(migratePayloads[0].private).toBe(true);
      // And the row is corrected.
      expect(rowWrites).toContainEqual(expect.objectContaining({ isPrivate: true, visibility: "private" }));
    });

    test("a repository that is still public gets a public mirror", async () => {
      sourceAnswer = { isPrivate: false, visibility: "public" };

      await path.run();

      expect(sourceLookups).toEqual(["acme/demo"]);
      expect(migratePayloads[0].private).toBe(false);
    });

    test("a repository that a listing named a moment ago is not asked for again", async () => {
      sourceAnswer = { isPrivate: true, visibility: "private" };
      noteVisibilityConfirmed("repo-1");

      await path.run();

      expect(sourceLookups).toEqual([]);
      expect(migratePayloads[0].private).toBe(false);
    });

    test("no mirror is created when the source cannot say", async () => {
      sourceAnswer = new Error("connect ETIMEDOUT");

      await expect(path.run()).rejects.toThrow(
        "Could not check whether acme/demo is private on the source: connect ETIMEDOUT"
      );

      expect(migrateCalls).toBe(0);
      expect(rowWrites.find((write) => write.status === "failed")?.errorMessage).toContain(
        "Could not check whether acme/demo is private on the source"
      );
    });
  });
}

for (const path of paths) {
  describe.skipIf(!isChild)(`migrate call cut off, ${path.name}`, () => {
    beforeEach(() => {
      existsBeforeMigrate = false;
      importFinished = false;
    });

    test("follows the import Gitea carried on with instead of failing", async () => {
      migrateError = timedOut();

      await path.run();

      expect(migrateCalls).toBe(1);
      expect(importPolls).toBe(2);
      expect(rowWrites.some((write) => write.status === "failed")).toBe(false);
      expect(rowWrites.at(-1)).toMatchObject({ status: "mirrored", mirroredLocation: path.location });
    });

    test("a proxy timing out on the call is followed the same way", async () => {
      migrateError = new HttpError("HTTP 504: Gateway Timeout", 504, "Gateway Timeout");

      await path.run();

      expect(importPolls).toBe(2);
      expect(rowWrites.at(-1)).toMatchObject({ status: "mirrored" });
    });

    test("fails as before when Gitea has no such repository", async () => {
      migrateError = timedOut();
      existsAfterMigrate = false;

      await expect(path.run()).rejects.toThrow("The operation timed out.");

      expect(importPolls).toBe(0);
      expect(rowWrites.at(-1)).toMatchObject({ status: "failed" });
    });

    test("an answer from Gitea is reported, not waited on", async () => {
      migrateError = new HttpError("HTTP 422: Unprocessable Entity", 422, "Unprocessable Entity");

      await expect(path.run()).rejects.toThrow("HTTP 422");

      expect(readsAfterMigrate).toBe(0);
      expect(importPolls).toBe(0);
      expect(rowWrites.at(-1)).toMatchObject({ status: "failed" });
    });
  });
}

// ADD_OWNER_TO_MIRROR_NAME (#800): a mirror that lands in an owner other than
// its source owner gets the source owner in its name.
const WIDGET_URL = "https://github.com/OctoOrg/widget.git";
const widget = {
  ...repository,
  name: "widget",
  fullName: "OctoOrg/widget",
  owner: "OctoOrg",
  url: "https://github.com/OctoOrg/widget",
  cloneUrl: WIDGET_URL,
  isStarred: true,
} as any;

/** The harness config with starred repositories in "mirror" and the given settings on top. */
const namingConfig = (githubConfig: Record<string, unknown>, giteaConfig: Record<string, unknown> = {}) =>
  ({
    ...config,
    githubConfig: {
      ...config.githubConfig,
      starredReposMode: "dedicated-org",
      starredReposOrg: "mirror",
      ...githubConfig,
    },
    giteaConfig: { ...config.giteaConfig, ...giteaConfig },
  }) as any;

const namingPaths = [
  {
    name: "user path",
    run: (cfg: any, repo: any) => mirrorGithubRepoToGitea({ config: cfg, octokit: {} as any, repository: repo }),
  },
  {
    name: "organization path",
    run: (cfg: any, repo: any) =>
      mirrorGitHubRepoToGiteaOrg({ config: cfg, octokit: {} as any, repository: repo, giteaOrgId: 5, orgName: "mirror" }),
  },
];

for (const path of namingPaths) {
  describe.skipIf(!isChild)(`owner in the mirror name (#800), ${path.name}`, () => {
    beforeEach(() => {
      destinationRepos = {};
      sourceAnswer = { isPrivate: false, visibility: "public" };
    });

    test("adds the owner with prefix", async () => {
      await path.run(namingConfig({ addOwnerToMirrorName: true, starredDuplicateStrategy: "prefix" }), widget);

      expect(migratePayloads).toHaveLength(1);
      expect(migratePayloads[0].repo_name).toBe("OctoOrg-widget");
    });

    test("adds the owner with suffix", async () => {
      await path.run(namingConfig({ addOwnerToMirrorName: true, starredDuplicateStrategy: "suffix" }), widget);

      expect(migratePayloads[0].repo_name).toBe("widget-OctoOrg");
    });

    test("numbers a clash", async () => {
      destinationRepos = {
        "mirror/octoorg-widget": { mirror: true, original_url: "https://github.com/other/widget" },
      };

      await path.run(namingConfig({ addOwnerToMirrorName: true, starredDuplicateStrategy: "prefix" }), widget);

      expect(migratePayloads[0].repo_name).toBe("OctoOrg-widget-1");
    });

    test("adds the owner to a repository that is not starred", async () => {
      await path.run(
        namingConfig(
          { addOwnerToMirrorName: true, mirrorStrategy: "single-org", starredDuplicateStrategy: "prefix" },
          { organization: "mirror" }
        ),
        { ...widget, isStarred: false }
      );

      expect(migratePayloads).toHaveLength(1);
      expect(migratePayloads[0].repo_name).toBe("OctoOrg-widget");
    });

    for (const enabled of [true, false]) {
      test(`reuses an existing mirror under another name, switch ${enabled ? "on" : "off"}`, async () => {
        const other = { mirror: true, original_url: "https://github.com/octoorg/widget.git" };
        destinationRepos = { "mirror/octoorg-widget": other };
        searchHits = [{ id: 7, name: "octoorg-widget", owner: { login: "mirror" }, ...other }];

        await path.run(namingConfig({ addOwnerToMirrorName: enabled, starredDuplicateStrategy: "prefix" }), widget);

        expect(migrateCalls).toBe(0);
        expect(rowWrites[0].mirroredLocation).toBe("mirror/octoorg-widget");
        expect(syncCalls[0].args.repository.mirroredLocation).toBe("mirror/octoorg-widget");
      });
    }

    test("reuses the bare mirror with the switch on", async () => {
      destinationRepos = { "mirror/widget": { mirror: true, original_url: WIDGET_URL } };

      await path.run(namingConfig({ addOwnerToMirrorName: true, starredDuplicateStrategy: "prefix" }), widget);

      expect(migrateCalls).toBe(0);
      expect(rowWrites[0].mirroredLocation).toBe("mirror/widget");
    });

    test("own repo keeps its name", async () => {
      const tool = {
        ...widget,
        name: "tool",
        fullName: "me/tool",
        owner: "me",
        url: "https://github.com/me/tool",
        cloneUrl: "https://github.com/me/tool.git",
        isStarred: false,
      };

      await path.run(
        namingConfig({ addOwnerToMirrorName: true, mirrorStrategy: "single-org" }, { organization: "mirror" }),
        tool
      );

      expect(migratePayloads[0].repo_name).toBe("tool");
    });

    if (path.name === "user path") {
      test("preserve keeps the name", async () => {
        await path.run(
          namingConfig({ addOwnerToMirrorName: true, mirrorStrategy: "preserve" }),
          { ...widget, isStarred: false }
        );

        expect(migratePayloads[0].repo_owner).toBe("OctoOrg");
        expect(migratePayloads[0].repo_name).toBe("widget");
      });
    }

    test("switch off keeps today's name", async () => {
      await path.run(namingConfig({ starredDuplicateStrategy: "prefix" }), widget);

      expect(migratePayloads[0].repo_name).toBe("widget");
    });
  });
}

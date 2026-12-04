/**
 * Watched users: subscribing to a public account, registering the repositories
 * it owns, and following a repository that is renamed or transferred.
 *
 * Runs against the real schema in an in-memory SQLite database that replaces
 * @/lib/db through mock.module, with the source provider and the notification
 * service faked, so the file runs in its own process.
 */
import { beforeEach, describe, expect, mock, test } from "bun:test";
import { Database } from "bun:sqlite";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { eq } from "drizzle-orm";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import * as schema from "@/lib/db/schema";
import { normalizeGitRepoToInsert } from "@/lib/repo-utils";
import { runsIsolated } from "@/tests/isolated";
import type { GitRepo } from "@/types/Repository";

const isolated = runsIsolated(import.meta.path);

const sqlite = new Database(":memory:");
const db = drizzle({ client: sqlite });

function applyMigrations(): void {
  const folder = join(process.cwd(), "drizzle");
  const journal = JSON.parse(readFileSync(join(folder, "meta", "_journal.json"), "utf8")) as {
    entries: { tag: string }[];
  };
  for (const entry of journal.entries) {
    const sql = readFileSync(join(folder, `${entry.tag}.sql`), "utf8");
    for (const statement of sql.split("--> statement-breakpoint")) {
      if (statement.trim()) sqlite.run(statement);
    }
  }
}

const USER = "user-1";
const CONFIG_ID = "config-1";
const SOURCE_ID = "src-github";

/** What the faked source reports for an account. */
let accounts: Record<string, SourceUserAccountLike> = {};
let listing: GitRepo[] = [];
let supportsUserListings = true;
let sources: any[] = [];
const listedAccounts: string[] = [];
const notifications: any[] = [];
/** The activity entries discovery records, taken from the faked helpers. */
const jobLog: any[] = [];

type SourceUserAccountLike = {
  login: string;
  id: string;
  avatarUrl?: string | null;
  profileUrl?: string | null;
  isOrganization: boolean;
};

function gitRepo(id: string | null, fullName: string, extra: Partial<GitRepo> = {}): GitRepo {
  const [owner, name] = fullName.split("/");
  return {
    name,
    fullName,
    url: `https://github.com/${fullName}`,
    cloneUrl: `https://github.com/${fullName}.git`,
    owner,
    organization: undefined,
    mirroredLocation: "",
    destinationOrg: null,
    sourceRepoId: id,
    isPrivate: false,
    isForked: false,
    hasIssues: true,
    isStarred: false,
    isArchived: false,
    size: 10,
    hasLFS: false,
    hasSubmodules: false,
    language: null,
    description: null,
    defaultBranch: "main",
    visibility: "public",
    status: "imported",
    isDisabled: false,
    sourceProvider: "github",
    sourceUrl: "https://github.com",
    ...extra,
  } as GitRepo;
}

/** A source that can (or cannot) read another account's repositories. */
function makeProvider(): any {
  if (!supportsUserListings) return { connection: { provider: "github", url: "https://github.com" } };
  return {
    connection: { provider: "github", url: "https://github.com", username: "", token: "", userId: USER },
    getUserAccount: async (login: string) => accounts[login.toLowerCase()] ?? null,
    listUserRepositories: async (login: string) => {
      listedAccounts.push(login);
      return listing;
    },
  };
}

if (isolated) {
  process.env.ENCRYPTION_SECRET ??= "user-discovery-test-secret-0123456789";
  applyMigrations();
  // Copy the real exports before mocking: mock.module patches the namespace.
  const realProviders = { ...(await import("@/lib/source-providers")) };
  const realSources = { ...(await import("@/lib/sources")) };
  const realNotifications = { ...(await import("@/lib/notification-service")) };
  mock.module("@/lib/db", () => ({ ...schema, db }));
  mock.module("@/lib/source-providers", () => ({
    ...realProviders,
    createSourceProviderFromSource: () => makeProvider(),
    createSourceProvider: () => makeProvider(),
  }));
  mock.module("@/lib/sources", () => ({
    ...realSources,
    listSources: async () => sources,
  }));
  mock.module("@/lib/notification-service", () => ({
    ...realNotifications,
    triggerNewRepositoriesNotification: async (args: any) => {
      notifications.push(args);
    },
  }));
  // The preload mocks @/lib/helpers to a no-op; record the calls instead, so a
  // rename can be checked without writing into the job history.
  mock.module("@/lib/helpers", () => ({
    createMirrorJob: async (args: any) => {
      jobLog.push(args);
      return "job-1";
    },
    createEvent: async () => {},
  }));
}

// Imported in both runs: the pure helpers are checked without mocks, and in the
// child this happens after mock.module, so the discovery tests see the fakes.
const {
  addWatchedUser,
  discoverWatchedUser,
  isValidDiscoveryInterval,
  isWatchedUserDue,
  normalizeWatchedUserLogin,
  recordWatchedUserError,
  resolveWatchedUserSource,
  updateWatchedUserCounts,
} = await import("@/lib/user-discovery");

describe("normalizeWatchedUserLogin", () => {
  test("accepts the account name and a pasted profile URL alike", () => {
    expect(normalizeWatchedUserLogin("torvalds")).toBe("torvalds");
    expect(normalizeWatchedUserLogin("  Torvalds  ")).toBe("Torvalds");
    expect(normalizeWatchedUserLogin("https://github.com/torvalds")).toBe("torvalds");
    expect(normalizeWatchedUserLogin("https://github.com/torvalds/")).toBe("torvalds");
  });

  test("rejects anything that is not an account", () => {
    expect(normalizeWatchedUserLogin("")).toBeNull();
    expect(normalizeWatchedUserLogin("two words")).toBeNull();
    expect(normalizeWatchedUserLogin("-leading-dash")).toBeNull();
    // A reserved root segment is never an account, even though it is a valid name.
    expect(normalizeWatchedUserLogin("https://github.com/login")).toBeNull();
  });
});

describe("resolveWatchedUserSource", () => {
  const github = { id: SOURCE_ID, provider: "github", enabled: true };
  const gitea = { id: "src-gitea", provider: "gitea", enabled: true };

  test("a pinned source is used even when it is not the primary one", () => {
    expect(resolveWatchedUserSource({ sourceId: "src-gitea" }, [github, gitea] as any)?.id).toBe("src-gitea");
  });

  test("without a pin the first source that can list accounts reads the watch", () => {
    expect(resolveWatchedUserSource({ sourceId: null }, [gitea, github] as any)?.id).toBe(SOURCE_ID);
  });

  test("a dangling pin falls back to anonymous access instead of failing", () => {
    expect(resolveWatchedUserSource({ sourceId: "deleted-source" }, [github] as any)).toBeNull();
    expect(resolveWatchedUserSource({ sourceId: "deleted-source" }, [gitea] as any)).toBeNull();
  });
});

describe("discovery intervals", () => {
  test("only periods the scheduler can parse are accepted", () => {
    expect(isValidDiscoveryInterval!("30m")).toBe(true);
    expect(isValidDiscoveryInterval!("8h")).toBe(true);
    expect(isValidDiscoveryInterval!("0")).toBe(false);
    expect(isValidDiscoveryInterval!("every hour")).toBe(false);
    expect(isValidDiscoveryInterval!("")).toBe(false);
    expect(isValidDiscoveryInterval!(undefined)).toBe(false);
  });

  test("a watch's own interval wins over the scheduler's, and a new watch is due", () => {
    const now = Date.now();
    expect(isWatchedUserDue({ discoveryInterval: null, lastDiscoveredAt: null }, 3_600_000, now)).toBe(true);
    expect(isWatchedUserDue({ discoveryInterval: null, lastDiscoveredAt: new Date(now - 60_000) }, 3_600_000, now)).toBe(false);
    expect(isWatchedUserDue({ discoveryInterval: "30m", lastDiscoveredAt: new Date(now - 40 * 60_000) }, 86_400_000, now)).toBe(true);
    // An unreadable interval falls back instead of disabling the watch.
    expect(isWatchedUserDue({ discoveryInterval: "nonsense", lastDiscoveredAt: new Date(now - 60_000) }, 3_600_000, now)).toBe(false);
  });
});

if (isolated) {
  async function insertWatch(extra: Record<string, unknown> = {}) {
    const id = `watch-${Object.keys(extra).length}-${Math.random().toString(36).slice(2, 8)}`;
    await db
      .insert(schema.watchedUsers)
      .values({
        id,
        userId: USER,
        configId: CONFIG_ID,
        login: "torvalds",
        normalizedLogin: "torvalds",
        sourceAccountId: "1024025",
        sourceId: SOURCE_ID,
        ...extra,
      } as any);
    return db.select().from(schema.watchedUsers).where(eq(schema.watchedUsers.id, id)).get();
  }

  async function insertRepo(fullName: string, extra: Record<string, unknown> = {}) {
    const record = normalizeGitRepoToInsert(gitRepo(null, fullName, extra as Partial<GitRepo>), {
      userId: USER,
      configId: CONFIG_ID,
      sourceId: SOURCE_ID,
    });
    await db.insert(schema.repositories).values({ ...record, ...extra } as any);
    return record;
  }

  async function repoRows() {
    return db.select().from(schema.repositories).where(eq(schema.repositories.userId, USER));
  }

  describe("watched user discovery", () => {
    beforeEach(async () => {
      for (const table of ["mirror_jobs", "repositories", "watched_users", "configs", "users"]) {
        sqlite.run(`DELETE FROM ${table}`);
      }
      accounts = {};
      listing = [];
      supportsUserListings = true;
      listedAccounts.length = 0;
      notifications.length = 0;
      jobLog.length = 0;
      sources = [
        {
          id: SOURCE_ID,
          name: "GitHub",
          provider: "github",
          url: "https://github.com",
          username: "me",
          token: "gh-secret",
          enabled: true,
        },
      ];

      sqlite.run(`INSERT INTO users (id, email) VALUES ('${USER}', '${USER}@example.com')`);
      await db.insert(schema.configs).values({
        id: CONFIG_ID,
        userId: USER,
        name: "Default",
        isActive: true,
        githubConfig: {} as any,
        giteaConfig: { url: "https://gitea.example.com", defaultOwner: "mirror" } as any,
        scheduleConfig: { enabled: false } as any,
        cleanupConfig: { enabled: false } as any,
      } as any);
    });

    test("subscribing stores what the source reports about the account", async () => {
      accounts["torvalds"] = {
        login: "Torvalds",
        id: "1024025",
        avatarUrl: "https://avatars.githubusercontent.com/u/1024025",
        profileUrl: "https://github.com/Torvalds",
        isOrganization: false,
      };

      const { watch, created } = await addWatchedUser({
        userId: USER,
        configId: CONFIG_ID,
        login: "https://github.com/torvalds/",
      });

      expect(created).toBe(true);
      // The source's own spelling is kept, the lower-cased form is what matches.
      expect(watch!.login).toBe("Torvalds");
      expect(watch!.normalizedLogin).toBe("torvalds");
      expect(watch!.sourceAccountId).toBe("1024025");
      expect(watch!.avatarUrl).toBe("https://avatars.githubusercontent.com/u/1024025");
      expect(watch!.sourceId).toBe(SOURCE_ID);
      expect(watch!.enabled).toBe(true);
    });

    test("adding the same account twice keeps one watch", async () => {
      accounts["torvalds"] = { login: "torvalds", id: "1024025", isOrganization: false };

      const first = await addWatchedUser({ userId: USER, configId: CONFIG_ID, login: "torvalds" });
      const second = await addWatchedUser({ userId: USER, configId: CONFIG_ID, login: "Torvalds" });

      expect(second.created).toBe(false);
      expect(second.watch.id).toBe(first.watch.id);
      expect(await db.select().from(schema.watchedUsers)).toHaveLength(1);
    });

    test("a login the source does not know is reported instead of stored", async () => {
      await expect(addWatchedUser({ userId: USER, configId: CONFIG_ID, login: "no-such-account" })).rejects.toThrow(
        /No account named "no-such-account"/
      );
      expect(await db.select().from(schema.watchedUsers)).toHaveLength(0);
    });

    test("an organization keeps its own flow", async () => {
      accounts["torvalds"] = { login: "torvalds", id: "1", isOrganization: true };

      await expect(addWatchedUser({ userId: USER, configId: CONFIG_ID, login: "torvalds" })).rejects.toThrow(
        /is an organization/
      );
      expect(await db.select().from(schema.watchedUsers)).toHaveLength(0);
    });

    test("a name that is not an account never reaches the source", async () => {
      await expect(addWatchedUser({ userId: USER, configId: CONFIG_ID, login: "two words" })).rejects.toThrow(
        /is not a usable account name/
      );
      expect(listedAccounts).toEqual([]);
    });

    test("a host that cannot list another account's repositories says so", async () => {
      supportsUserListings = false;

      await expect(addWatchedUser({ userId: USER, configId: CONFIG_ID, login: "torvalds" })).rejects.toThrow(
        /cannot list the repositories of another account/
      );
    });

    test("the first pass registers every owned repository as imported", async () => {
      const watch = await insertWatch({ destinationOrg: "archive" });
      listing = [
        gitRepo("111", "torvalds/linux"),
        gitRepo("222", "torvalds/subsurface", { isForked: true, forkedFrom: "other/subsurface" }),
      ];

      const result = await discoverWatchedUser!({
        config: { id: CONFIG_ID } as any,
        userId: USER,
        watch: watch!,
        phase: "initial discovery",
      });

      expect(result).toEqual({ ran: true, listed: 2, imported: 2, alreadyTracked: 0, renamed: 0 });
      const rows = await repoRows();
      expect(rows.map((row) => row.fullName).sort()).toEqual(["torvalds/linux", "torvalds/subsurface"]);
      expect(rows.every((row) => row.status === "imported")).toBe(true);
      expect(rows.every((row) => row.watchedUserId === watch!.id)).toBe(true);
      expect(rows.map((row) => row.sourceRepoId).sort()).toEqual(["111", "222"]);
      // The watch's destination goes onto the row; the account itself is not an organization.
      expect(rows.every((row) => row.destinationOrg === "archive")).toBe(true);
      expect(rows.every((row) => row.organization === null)).toBe(true);
      expect(rows.every((row) => row.sourceId === SOURCE_ID)).toBe(true);
    });

    test("a second pass adds nothing that is already tracked", async () => {
      const watch = await insertWatch();
      listing = [gitRepo("111", "torvalds/linux"), gitRepo("222", "torvalds/klib")];
      await discoverWatchedUser!({ config: { id: CONFIG_ID } as any, userId: USER, watch: watch!, phase: "test" });

      const second = await discoverWatchedUser!({
        config: { id: CONFIG_ID } as any,
        userId: USER,
        watch: watch!,
        phase: "scheduled sync",
      });

      expect(second.imported).toBe(0);
      expect(second.alreadyTracked).toBe(2);
      expect(await repoRows()).toHaveLength(2);
    });

    test("a repository published later is picked up by the next pass", async () => {
      const watch = await insertWatch();
      listing = [gitRepo("111", "torvalds/linux")];
      await discoverWatchedUser!({ config: { id: CONFIG_ID } as any, userId: USER, watch: watch!, phase: "test" });

      listing = [gitRepo("111", "torvalds/linux"), gitRepo("333", "torvalds/new-tool")];
      const result = await discoverWatchedUser!({
        config: { id: CONFIG_ID } as any,
        userId: USER,
        watch: watch!,
        phase: "scheduled sync",
      });

      expect(result.imported).toBe(1);
      expect((await repoRows()).map((row) => row.fullName).sort()).toEqual(["torvalds/linux", "torvalds/new-tool"]);
    });

    test("forks follow the global switch unless the watch overrides it", async () => {
      const watch = await insertWatch();
      listing = [gitRepo("111", "torvalds/linux"), gitRepo("222", "torvalds/copy", { isForked: true })];

      const skipped = await discoverWatchedUser!({
        config: { id: CONFIG_ID, githubConfig: { skipForks: true } } as any,
        userId: USER,
        watch: watch!,
        phase: "test",
      });
      expect(skipped.imported).toBe(1);
      expect((await repoRows()).map((row) => row.fullName)).toEqual(["torvalds/linux"]);

      await db.delete(schema.repositories);
      const pinned = await discoverWatchedUser!({
        config: { id: CONFIG_ID, githubConfig: { skipForks: true } } as any,
        userId: USER,
        watch: { ...watch!, mirrorOverrides: { skipForks: false } },
        phase: "test",
      });
      expect(pinned.imported).toBe(2);
    });

    test("a disabled watch lists nothing", async () => {
      const watch = await insertWatch({ enabled: false });

      const result = await discoverWatchedUser!({
        config: { id: CONFIG_ID } as any,
        userId: USER,
        watch: watch!,
        phase: "test",
      });

      expect(result.ran).toBe(false);
      expect(listedAccounts).toEqual([]);
    });

    test("the counts shown in the UI follow the listing and the mirror states", async () => {
      const watch = await insertWatch();
      listing = [gitRepo("111", "torvalds/linux"), gitRepo("222", "torvalds/klib"), gitRepo("333", "torvalds/doc")];
      await discoverWatchedUser!({ config: { id: CONFIG_ID } as any, userId: USER, watch: watch!, phase: "test" });
      await db
        .update(schema.repositories)
        .set({ status: "mirrored" })
        .where(eq(schema.repositories.name, "linux"));
      await db
        .update(schema.repositories)
        .set({ status: "synced" })
        .where(eq(schema.repositories.name, "klib"));

      await updateWatchedUserCounts!(watch!.id, 3);

      const stored = await db.select().from(schema.watchedUsers).where(eq(schema.watchedUsers.id, watch!.id)).get();
      expect(stored!.repositoryCount).toBe(3);
      expect(stored!.mirroredRepositoryCount).toBe(2);
      expect(stored!.lastDiscoveredAt).toBeInstanceOf(Date);
    });

    test("a failed pass leaves a reason for the UI, and the next one clears it", async () => {
      const watch = await insertWatch();

      await recordWatchedUserError!(watch!.id, "API rate limit exceeded for user 1024025.");
      let stored = await db.select().from(schema.watchedUsers).where(eq(schema.watchedUsers.id, watch!.id)).get();
      expect(stored!.errorMessage).toBe("API rate limit exceeded for user 1024025.");

      await updateWatchedUserCounts!(watch!.id, 0);
      stored = await db.select().from(schema.watchedUsers).where(eq(schema.watchedUsers.id, watch!.id)).get();
      expect(stored!.errorMessage).toBeNull();
    });

    test("new repositories are announced as belonging to the watched account", async () => {
      const watch = await insertWatch();
      listing = [gitRepo("111", "torvalds/linux"), gitRepo("222", "torvalds/klib")];

      await discoverWatchedUser!({ config: { id: CONFIG_ID } as any, userId: USER, watch: watch!, phase: "test" });

      expect(notifications).toHaveLength(1);
      expect(notifications[0]).toMatchObject({
        userId: USER,
        kind: "watched",
        groupLabel: "torvalds",
        repositoryNames: ["torvalds/linux", "torvalds/klib"],
      });
    });

    test("a renamed repository keeps its row, its mirror and its history", async () => {
      const watch = await insertWatch();
      const row = await insertRepo("torvalds/old-name", {
        sourceRepoId: "111",
        watchedUserId: watch!.id,
        status: "mirrored",
        sourceMissingSince: new Date(),
      });
      listing = [gitRepo("111", "torvalds/new-name")];

      const result = await discoverWatchedUser!({
        config: { id: CONFIG_ID } as any,
        userId: USER,
        watch: watch!,
        phase: "scheduled sync",
      });

      // The updated row claims the new name in the identity set, so the same
      // pass never inserts a second row for it.
      expect(result).toEqual({ ran: true, listed: 1, imported: 0, alreadyTracked: 1, renamed: 1 });
      const rows = await repoRows();
      expect(rows).toHaveLength(1);
      expect(rows[0].id).toBe(row.id);
      expect(rows[0].fullName).toBe("torvalds/new-name");
      expect(rows[0].status).toBe("mirrored");
      // The source is back in the listing, so the cleanup wait is over.
      expect(rows[0].sourceMissingSince).toBeNull();

      expect(jobLog).toHaveLength(1);
      expect(jobLog[0]).toMatchObject({
        userId: USER,
        repositoryId: row.id,
        repositoryName: "torvalds/new-name",
        status: "warning",
      });
      expect(jobLog[0].message).toContain("torvalds/old-name is now torvalds/new-name");
    });

    test("a transferred repository is found again under its new owner", async () => {
      const watch = await insertWatch();
      const row = await insertRepo("torvalds/linux", { sourceRepoId: "111", watchedUserId: watch!.id });
      listing = [gitRepo("111", "new-owner/linux", { owner: "new-owner" })];

      const result = await discoverWatchedUser!({
        config: { id: CONFIG_ID } as any,
        userId: USER,
        watch: watch!,
        phase: "scheduled sync",
      });

      expect(result.renamed).toBe(1);
      expect(result.imported).toBe(0);
      const rows = await repoRows();
      expect(rows).toHaveLength(1);
      expect(rows[0].id).toBe(row.id);
      expect(rows[0].fullName).toBe("new-owner/linux");
      expect(rows[0].owner).toBe("new-owner");
      // The watch still owns the row, so its counts stay right.
      expect(rows[0].watchedUserId).toBe(watch!.id);
    });

    test("a rename is skipped when another row already holds the new name", async () => {
      const watch = await insertWatch();
      const moved = await insertRepo("torvalds/old-name", { sourceRepoId: "111", watchedUserId: watch!.id });
      const taken = await insertRepo("torvalds/new-name", { sourceRepoId: "999", watchedUserId: watch!.id });
      listing = [gitRepo("111", "torvalds/new-name")];

      const result = await discoverWatchedUser!({
        config: { id: CONFIG_ID } as any,
        userId: USER,
        watch: watch!,
        phase: "scheduled sync",
      });

      expect(result.renamed).toBe(0);
      expect(result.imported).toBe(0);
      expect(result.alreadyTracked).toBe(1);
      const rows = await repoRows();
      expect(rows).toHaveLength(2);
      expect(rows.map((row) => row.id).sort()).toEqual([moved.id, taken.id].sort());
    });

    test("a repository that vanishes upstream is left where it is", async () => {
      const watch = await insertWatch();
      const row = await insertRepo("torvalds/gone", {
        sourceRepoId: "111",
        watchedUserId: watch!.id,
        status: "mirrored",
      });
      listing = [gitRepo("222", "torvalds/kept")];

      const result = await discoverWatchedUser!({
        config: { id: CONFIG_ID } as any,
        userId: USER,
        watch: watch!,
        phase: "scheduled sync",
      });

      expect(result.imported).toBe(1);
      const rows = await repoRows();
      expect(rows.map((row2) => row2.fullName).sort()).toEqual(["torvalds/gone", "torvalds/kept"]);
      expect(rows.find((row2) => row2.id === row.id)!.status).toBe("mirrored");
    });

    test("without a GitHub source the account is still read anonymously", async () => {
      sources = [{ id: "src-gitea", name: "Gitea", provider: "gitea", url: "https://git.example.org", username: "", token: null, enabled: true }];
      const watch = await insertWatch({ sourceId: null });
      listing = [gitRepo("111", "torvalds/linux")];

      const result = await discoverWatchedUser!({
        config: { id: CONFIG_ID } as any,
        userId: USER,
        watch: watch!,
        phase: "scheduled sync",
      });

      expect(result.imported).toBe(1);
      // No source could be resolved, so the row is registered without one.
      expect((await repoRows())[0].sourceId).toBeNull();
    });
  });
}

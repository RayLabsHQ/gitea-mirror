/**
 * Route tests for POST /api/watched-users/:id/mirror: the "Mirror User" button.
 * The pass lists the account first so repositories published since the last
 * discovery are included, then hands everything without a mirror to the shared
 * background runner. Only the repositories of this watch count, and a listing
 * that fails must not stop the mirror of what is already registered.
 *
 * Runs against the real schema in an in-memory SQLite database with @/lib/db,
 * the source provider, the sources list and the mirror runner replaced through
 * mock.module. bun's mock.module is process-wide and leaks into other test
 * files, so this file registers nothing in the shared process and re-runs
 * itself in an isolated child (the same harness as ../index.test.ts).
 */
import { describe, test, expect, mock, beforeEach } from "bun:test";
import { Database } from "bun:sqlite";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import * as schema from "@/lib/db/schema";
import type { GitRepo } from "@/types/Repository";

const CHILD_FLAG = "GM_WATCHED_USER_MIRROR_ROUTE_ISOLATED";
const isChild = !!process.env[CHILD_FLAG];

if (!isChild) {
  test("watched user mirror route - isolated child suite", () => {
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

/** What the faked source reports for the account. */
let listing: GitRepo[] = [];
let listingError: Error | null = null;

/** What the route handed to the background mirror runner. */
let mirrored: string[][] = [];

function makeProvider(): any {
  return {
    connection: { provider: "github", url: "https://github.com", username: "", token: "", userId: "user-1" },
    getUserAccount: async (login: string) => ({ login, id: "1024025", isOrganization: false }),
    listUserRepositories: async () => {
      if (listingError) throw listingError;
      return listing;
    },
  };
}

if (isChild) {
  process.env.ENCRYPTION_SECRET ??= "watched-user-mirror-test-secret-0123456789";
  applyMigrations();
  // The seeds below only cover the tables the route touches.
  sqlite.run("PRAGMA foreign_keys = OFF");

  mock.module("@/lib/auth-guards", () => ({
    requireAuthenticatedUserId: mock(async () => ({ userId: "user-1" })),
  }));

  mock.module("@/lib/db", () => ({ ...schema, db }));

  const realProviders = { ...(await import("@/lib/source-providers")) };
  mock.module("@/lib/source-providers", () => ({
    ...realProviders,
    createSourceProviderFromSource: () => makeProvider(),
    createSourceProvider: () => makeProvider(),
  }));

  const realSources = { ...(await import("@/lib/sources")) };
  mock.module("@/lib/sources", () => ({
    ...realSources,
    listSources: async () => [
      {
        id: "src-github",
        userId: "user-1",
        name: "GitHub",
        provider: "github",
        url: "https://github.com",
        username: "",
        token: null,
        enabled: true,
      },
    ],
  }));

  const realNotifications = { ...(await import("@/lib/notification-service")) };
  mock.module("@/lib/notification-service", () => ({
    ...realNotifications,
    triggerNewRepositoriesNotification: async () => {},
  }));

  // The git work itself is covered by the mirror-repo route tests. Here we only
  // want to know which repositories were handed over, and that it happened once.
  const realRunner = { ...(await import("@/lib/mirror-runner")) };
  mock.module("@/lib/mirror-runner", () => ({
    ...realRunner,
    mirrorRepositoriesInBackground: mock(({ repos }: any) => {
      mirrored.push(repos.map((repo: any) => repo.fullName).sort());
    }),
  }));
}

const { POST } = isChild ? await import("./mirror") : { POST: undefined as any };

function mirror(id: string) {
  return POST({
    params: { id },
    request: new Request(`http://localhost/api/watched-users/${id}/mirror`, { method: "POST" }),
    locals: { session: { userId: "user-1" } },
  } as any);
}

function gitRepo(name: string, id: string | null, owner = "torvalds"): GitRepo {
  return {
    name,
    fullName: `${owner}/${name}`,
    url: `https://github.com/${owner}/${name}`,
    cloneUrl: `https://github.com/${owner}/${name}.git`,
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
  } as GitRepo;
}

function addRepository(fullName: string, status: string, watchedUserId: string | null): void {
  sqlite.run(
    `INSERT INTO repositories (id, user_id, config_id, name, full_name, normalized_full_name, url, clone_url, owner, default_branch, status, watched_user_id)
     VALUES (lower(hex(randomblob(16))), 'user-1', 'config-1', ?, ?, ?, ?, ?, ?, 'main', ?, ?)`,
    [
      fullName.split("/")[1],
      fullName,
      fullName.toLowerCase(),
      `https://github.com/${fullName}`,
      `https://github.com/${fullName}.git`,
      fullName.split("/")[0],
      status,
      watchedUserId,
    ]
  );
}

function watchRow(id: string) {
  return sqlite
    .query("SELECT repository_count, mirrored_repository_count, error_message FROM watched_users WHERE id = ?")
    .get(id) as any;
}

beforeEach(async () => {
  if (!isChild) return;
  sqlite.run("DELETE FROM repositories");
  sqlite.run("DELETE FROM watched_users");
  sqlite.run("DELETE FROM configs");
  sqlite.run("DELETE FROM users");
  mirrored = [];

  sqlite.run(`INSERT INTO users (id, email) VALUES ('user-1', 'user-1@example.com')`);
  await db
    .insert(schema.configs)
    .values({
      id: "config-1",
      userId: "user-1",
      name: "Default",
      isActive: true,
      githubConfig: {} as any,
      giteaConfig: {
        url: "https://gitea.example.com",
        defaultOwner: "mirror",
        token: "secret-token",
      } as any,
      scheduleConfig: { enabled: false } as any,
      cleanupConfig: { enabled: false } as any,
    } as any);

  sqlite.run(
    `INSERT INTO watched_users (id, user_id, config_id, login, normalized_login, avatar_url, profile_url, source_id, enabled, repository_count, mirrored_repository_count, error_message)
     VALUES ('watch-1', 'user-1', 'config-1', 'torvalds', 'torvalds', '', '', 'src-github', 1, 0, 0, 'old failure'),
            ('watch-2', 'user-2', 'config-2', 'other', 'other', '', '', NULL, 1, 0, 0, NULL)`
  );

  listing = [gitRepo("linux", "2325298"), gitRepo("klib", "1234567")];
  listingError = null;
});

describe.skipIf(!isChild)("POST /api/watched-users/:id/mirror", () => {
  test("lists the account, then mirrors what has no mirror yet", async () => {
    const response = await mirror("watch-1");
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.discovery).toMatchObject({ ran: true, listed: 2, imported: 2 });
    expect(body.queued).toBe(2);
    expect(body.message).toContain("2 repositories of torvalds");
    expect(mirrored).toEqual([["torvalds/klib", "torvalds/linux"]]);
  });

  test("repositories that already have a mirror are left alone", async () => {
    addRepository("torvalds/linux", "mirrored", "watch-1");
    addRepository("torvalds/subs", "synced", "watch-1");
    addRepository("torvalds/klib", "failed", "watch-1");

    const response = await mirror("watch-1");
    expect((await response.json()).queued).toBe(1);
    // The listing adds nothing here, so only the failed repository is retried.
    expect(mirrored).toEqual([["torvalds/klib"]]);
  });

  test("only the repositories of this watch are mirrored", async () => {
    listing = [gitRepo("klib", "1234567")];
    addRepository("torvalds/klib", "imported", "watch-1");
    addRepository("other/other-repo", "imported", "watch-2");
    addRepository("someone/manual", "imported", null);

    const response = await mirror("watch-1");
    expect((await response.json()).queued).toBe(1);
    expect(mirrored).toEqual([["torvalds/klib"]]);
  });

  test("everything mirrored already answers without a job", async () => {
    addRepository("torvalds/linux", "mirrored", "watch-1");
    listing = [gitRepo("linux", "2325298")];

    const response = await mirror("watch-1");
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.queued).toBe(0);
    expect(body.message).toContain("already mirrored");
    expect(mirrored).toEqual([]);
  });

  test("a failing listing still mirrors what is registered", async () => {
    addRepository("torvalds/linux", "imported", "watch-1");
    listingError = new Error("rate limit exceeded for unauthenticated requests");

    const response = await mirror("watch-1");
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.discovery).toBeNull();
    expect(body.queued).toBe(1);
    expect(mirrored).toEqual([["torvalds/linux"]]);
    expect(watchRow("watch-1").error_message).toContain("rate limit exceeded");
  });

  test("another user's watch is not touched", async () => {
    const response = await mirror("watch-2");
    expect(response.status).toBe(404);
    expect(mirrored).toEqual([]);
  });

  test("an unknown id answers 404", async () => {
    const response = await mirror("nope");
    expect(response.status).toBe(404);
  });

  test("a configuration without a destination token is refused", async () => {
    sqlite.run("UPDATE configs SET gitea_config = '{\"url\":\"https://gitea.example.com\"}'");
    const response = await mirror("watch-1");
    expect(response.status).toBe(400);
    expect((await response.json()).error).toContain("destination token");
    expect(mirrored).toEqual([]);
  });
});

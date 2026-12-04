/**
 * Route tests for POST /api/watched-users/:id/discover: re-listing one watched
 * account on demand. New repositories are registered, a repository that moved
 * is followed by its upstream id, and a source that cannot be read leaves the
 * reason on the row instead of failing the request outright.
 *
 * Runs against the real schema in an in-memory SQLite database with @/lib/db,
 * the source provider and the sources list replaced through mock.module. bun's
 * mock.module is process-wide and leaks into other test files, so this file
 * registers nothing in the shared process and re-runs itself in an isolated
 * child (the same harness as ../index.test.ts).
 */
import { describe, test, expect, mock, beforeEach } from "bun:test";
import { Database } from "bun:sqlite";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import * as schema from "@/lib/db/schema";
import type { GitRepo } from "@/types/Repository";

const CHILD_FLAG = "GM_WATCHED_USER_DISCOVER_ROUTE_ISOLATED";
const isChild = !!process.env[CHILD_FLAG];

if (!isChild) {
  test("watched user discover route - isolated child suite", () => {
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
  process.env.ENCRYPTION_SECRET ??= "watched-user-discover-test-secret-0123456789";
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
}

const { POST } = isChild ? await import("./discover") : { POST: undefined as any };

function discover(id: string) {
  return POST({
    params: { id },
    request: new Request(`http://localhost/api/watched-users/${id}/discover`, { method: "POST" }),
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

function repoRows(): { fullName: string; status: string; watchedUserId: string | null }[] {
  const rows = sqlite
    .query("SELECT full_name, status, watched_user_id FROM repositories ORDER BY full_name")
    .all() as any[];
  return rows.map((row) => ({
    fullName: row.full_name,
    status: row.status,
    watchedUserId: row.watched_user_id,
  }));
}

function watchRow(id: string) {
  return sqlite
    .query("SELECT id, repository_count, mirrored_repository_count, error_message, last_discovered_at FROM watched_users WHERE id = ?")
    .get(id) as any;
}

beforeEach(async () => {
  if (!isChild) return;
  sqlite.run("DELETE FROM repositories");
  sqlite.run("DELETE FROM watched_users");
  sqlite.run("DELETE FROM configs");
  sqlite.run("DELETE FROM users");

  sqlite.run(`INSERT INTO users (id, email) VALUES ('user-1', 'user-1@example.com')`);
  await db
    .insert(schema.configs)
    .values({
      id: "config-1",
      userId: "user-1",
      name: "Default",
      isActive: true,
      githubConfig: {} as any,
      giteaConfig: { url: "https://gitea.example.com", defaultOwner: "mirror" } as any,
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

describe.skipIf(!isChild)("POST /api/watched-users/:id/discover", () => {
  test("registers what is new and refreshes the counts", async () => {
    const response = await discover("watch-1");
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.discovery).toEqual({ ran: true, listed: 2, imported: 2, alreadyTracked: 0, renamed: 0 });
    expect(repoRows()).toEqual([
      { fullName: "torvalds/klib", status: "imported", watchedUserId: "watch-1" },
      { fullName: "torvalds/linux", status: "imported", watchedUserId: "watch-1" },
    ]);
    expect(body.watchedUser).toMatchObject({ repositoryCount: 2, mirroredRepositoryCount: 0 });
    // A successful pass clears the reason stored by an earlier failure.
    expect(watchRow("watch-1").error_message).toBeNull();
    expect(watchRow("watch-1").last_discovered_at).not.toBeNull();
  });

  test("a repository that is already tracked is not added again", async () => {
    await discover("watch-1");
    const response = await discover("watch-1");
    expect(response.status).toBe(200);
    expect((await response.json()).discovery).toMatchObject({ listed: 2, imported: 0, alreadyTracked: 2 });
    expect(repoRows()).toHaveLength(2);
  });

  test("a renamed repository keeps its row and its mirror", async () => {
    await discover("watch-1");
    sqlite.run("UPDATE repositories SET full_name = 'torvalds/old-name', normalized_full_name = 'torvalds/old-name' WHERE full_name = 'torvalds/linux'");
    sqlite.run("UPDATE repositories SET status = 'mirrored' WHERE full_name = 'torvalds/old-name'");

    const response = await discover("watch-1");
    expect((await response.json()).discovery).toMatchObject({ imported: 0, renamed: 1 });
    expect(repoRows()).toEqual([
      { fullName: "torvalds/klib", status: "imported", watchedUserId: "watch-1" },
      { fullName: "torvalds/linux", status: "mirrored", watchedUserId: "watch-1" },
    ]);
  });

  test("a disabled watch discovers nothing", async () => {
    sqlite.run("UPDATE watched_users SET enabled = 0 WHERE id = 'watch-1'");
    const response = await discover("watch-1");
    expect(response.status).toBe(200);
    expect((await response.json()).discovery).toMatchObject({ ran: false, listed: 0, imported: 0 });
    expect(repoRows()).toEqual([]);
  });

  test("another user's watch is not touched", async () => {
    const response = await discover("watch-2");
    expect(response.status).toBe(404);
    expect(repoRows()).toEqual([]);
  });

  test("an unknown id answers 404", async () => {
    const response = await discover("nope");
    expect(response.status).toBe(404);
  });

  test("without an active configuration the request is refused", async () => {
    sqlite.run("DELETE FROM configs");
    const response = await discover("watch-1");
    expect(response.status).toBe(400);
    expect((await response.json()).error).toContain("No active configuration");
  });

  test("a source that cannot be read keeps the reason on the row", async () => {
    listingError = new Error("rate limit exceeded for unauthenticated requests");
    const response = await discover("watch-1");
    expect(response.status).toBe(500);
    expect(watchRow("watch-1").error_message).toContain("rate limit exceeded");
    expect(repoRows()).toEqual([]);
  });
});

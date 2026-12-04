/**
 * Route tests for GET, PATCH and DELETE /api/watched-users/:id: reading one
 * watched account, changing its settings, and stopping the watch, which drops
 * its repositories from Gitea Mirror but leaves the mirrors alone.
 *
 * Runs against the real schema in an in-memory SQLite database. The route
 * imports @/lib/db, which is replaced with that database through mock.module.
 * bun's mock.module is process-wide and leaks into other test files, so this
 * file registers nothing in the shared process and re-runs itself in an
 * isolated child (the same harness as ../[id].test.ts).
 */
import { describe, test, expect, mock, beforeEach } from "bun:test";
import { Database } from "bun:sqlite";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import * as schema from "@/lib/db/schema";

const CHILD_FLAG = "GM_WATCHED_USER_BY_ID_ROUTE_ISOLATED";
const isChild = !!process.env[CHILD_FLAG];

if (!isChild) {
  test("watched user by id route - isolated child suite", () => {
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

let sourceRows: any[] = [];

if (isChild) {
  process.env.ENCRYPTION_SECRET ??= "watched-user-by-id-test-secret-0123456789";
  applyMigrations();
  // The seeds below only cover the tables the route touches.
  sqlite.run("PRAGMA foreign_keys = OFF");

  mock.module("@/lib/auth-guards", () => ({
    requireAuthenticatedUserId: mock(async () => ({ userId: "user-1" })),
  }));

  mock.module("@/lib/db", () => ({ ...schema, db }));

  const realSources = { ...(await import("@/lib/sources")) };
  mock.module("@/lib/sources", () => ({
    ...realSources,
    listSources: async () => sourceRows,
  }));
}

const routes = isChild
  ? await import("./[id]")
  : { GET: undefined as any, PATCH: undefined as any, DELETE: undefined as any };

function call(method: "GET" | "PATCH" | "DELETE", id: string, body?: Record<string, unknown>) {
  const route = routes[method];
  const init: RequestInit = { method };
  if (body) {
    init.headers = { "Content-Type": "application/json" };
    init.body = JSON.stringify(body);
  }
  return route({
    params: { id },
    request: new Request(`http://localhost/api/watched-users/${id}`, init),
    locals: { session: { userId: "user-1" } },
  } as any);
}

function watchRow(id: string) {
  return sqlite
    .query(
      "SELECT id, login, enabled, auto_mirror, discovery_interval, destination_org, source_id, error_message FROM watched_users WHERE id = ?"
    )
    .get(id) as any;
}

function repoIds(): string[] {
  return (sqlite.query("SELECT id FROM repositories ORDER BY id").all() as { id: string }[]).map((r) => r.id);
}

beforeEach(() => {
  if (!isChild) return;
  sqlite.run("DELETE FROM repositories");
  sqlite.run("DELETE FROM watched_users");
  sqlite.run(
    `INSERT INTO watched_users (id, user_id, config_id, login, normalized_login, avatar_url, profile_url, source_id, enabled, repository_count, mirrored_repository_count)
     VALUES ('watch-1', 'user-1', 'config-1', 'torvalds', 'torvalds', '', '', 'src-github', 1, 2, 1),
            ('watch-2', 'user-2', 'config-2', 'other', 'other', '', '', NULL, 1, 0, 0)`
  );
  sqlite.run(
    `INSERT INTO repositories (id, user_id, config_id, name, full_name, normalized_full_name, url, clone_url, owner, default_branch, status, watched_user_id)
     VALUES ('repo-linux', 'user-1', 'config-1', 'linux', 'torvalds/linux', 'torvalds/linux', 'https://github.com/torvalds/linux', 'https://github.com/torvalds/linux.git', 'torvalds', 'main', 'mirrored', 'watch-1'),
            ('repo-klib', 'user-1', 'config-1', 'klib', 'torvalds/klib', 'torvalds/klib', 'https://github.com/torvalds/klib', 'https://github.com/torvalds/klib.git', 'torvalds', 'main', 'imported', 'watch-1'),
            ('repo-theirs', 'user-2', 'config-2', 'other', 'other/thing', 'other/thing', 'https://github.com/other/thing', 'https://github.com/other/thing.git', 'other', 'main', 'mirrored', 'watch-2')`
  );
  sourceRows = [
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
  ];
});

describe.skipIf(!isChild)("GET /api/watched-users/:id", () => {
  test("returns the account of this user", async () => {
    const response = await call("GET", "watch-1");
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.watchedUser).toMatchObject({ id: "watch-1", login: "torvalds", sourceId: "src-github" });
  });

  test("another user's account is not there", async () => {
    const response = await call("GET", "watch-2");
    expect(response.status).toBe(404);
  });
});

describe.skipIf(!isChild)("PATCH /api/watched-users/:id", () => {
  test("changing one setting leaves the others alone", async () => {
    const response = await call("PATCH", "watch-1", { destinationOrg: "archive" });
    expect(response.status).toBe(200);
    const row = watchRow("watch-1");
    expect(row.destination_org).toBe("archive");
    expect(row.enabled).toBe(1);
    expect(row.source_id).toBe("src-github");
    expect(row.discovery_interval).toBeNull();
  });

  test("disabling the watch keeps its repositories", async () => {
    const response = await call("PATCH", "watch-1", { enabled: false, autoMirror: false });
    expect(response.status).toBe(200);
    const row = watchRow("watch-1");
    expect(row.enabled).toBe(0);
    expect(row.auto_mirror).toBe(0);
    expect(repoIds()).toEqual(["repo-klib", "repo-linux", "repo-theirs"]);
  });

  test("null returns a value to the global setting", async () => {
    await call("PATCH", "watch-1", { discoveryInterval: "30m", destinationOrg: "archive" });
    const response = await call("PATCH", "watch-1", { discoveryInterval: null, destinationOrg: null });
    expect(response.status).toBe(200);
    const row = watchRow("watch-1");
    expect(row.discovery_interval).toBeNull();
    expect(row.destination_org).toBeNull();
  });

  test("an interval the scheduler cannot use answers 400 and changes nothing", async () => {
    const response = await call("PATCH", "watch-1", { discoveryInterval: "nightly" });
    expect(response.status).toBe(400);
    expect((await response.json()).error).toContain("Invalid discovery interval");
    expect(watchRow("watch-1").discovery_interval).toBeNull();
  });

  test("a source that is not the user's answers 400", async () => {
    const response = await call("PATCH", "watch-1", { sourceId: "src-theirs" });
    expect(response.status).toBe(400);
    expect(watchRow("watch-1").source_id).toBe("src-github");
  });

  test("a source can be unpinned", async () => {
    const response = await call("PATCH", "watch-1", { sourceId: null });
    expect(response.status).toBe(200);
    expect(watchRow("watch-1").source_id).toBeNull();
  });

  test("another user's account is not there and stays unchanged", async () => {
    const response = await call("PATCH", "watch-2", { destinationOrg: "stolen" });
    expect(response.status).toBe(404);
    expect(watchRow("watch-2").destination_org).toBeNull();
  });
});

describe.skipIf(!isChild)("DELETE /api/watched-users/:id", () => {
  test("stops the watch and drops its repositories from the app", async () => {
    const response = await call("DELETE", "watch-1");
    expect(response.status).toBe(200);
    expect(watchRow("watch-1")).toBeNull();
    // Only this watch's rows go; the other user keeps theirs.
    expect(repoIds()).toEqual(["repo-theirs"]);
  });

  test("another user's watch is left alone", async () => {
    const response = await call("DELETE", "watch-2");
    expect(response.status).toBe(404);
    expect(watchRow("watch-2")).not.toBeNull();
    expect(repoIds()).toHaveLength(3);
  });

  test("an unknown id answers 404", async () => {
    const response = await call("DELETE", "nope");
    expect(response.status).toBe(404);
  });
});

/**
 * Route tests for GET and POST /api/watched-users: listing the watched
 * accounts, and registering one, which runs the first discovery straight away.
 *
 * Runs against the real schema in an in-memory SQLite database. The route
 * imports @/lib/db, which is replaced with that database through mock.module,
 * together with the source provider and the sources list. bun's mock.module is
 * process-wide and leaks into other test files, so this file registers nothing
 * in the shared process and re-runs itself in an isolated child (the same
 * harness as ../organizations/[id]/status.test.ts).
 */
import { describe, test, expect, mock, beforeEach } from "bun:test";
import { Database } from "bun:sqlite";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import * as schema from "@/lib/db/schema";
import type { GitRepo } from "@/types/Repository";

const CHILD_FLAG = "GM_WATCHED_USERS_ROUTE_ISOLATED";
const isChild = !!process.env[CHILD_FLAG];

if (!isChild) {
  test("watched users route - isolated child suite", () => {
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

/** What the faked source reports. */
let accounts: Record<string, any> = {};
let listing: GitRepo[] = [];
let sourceRows: any[] = [];

function makeProvider(source?: any): any {
  const connection = {
    provider: source?.provider ?? "github",
    url: source?.url ?? "https://github.com",
    username: "",
    token: "",
    userId: "user-1",
  };
  // Only a GitHub connection can read another account's repositories.
  if (connection.provider !== "github") return { connection };
  return {
    connection,
    getUserAccount: async (login: string) => accounts[login.toLowerCase()] ?? null,
    listUserRepositories: async (login: string) => listing.filter((repo) => repo.owner === login),
  };
}

if (isChild) {
  process.env.ENCRYPTION_SECRET ??= "watched-users-route-test-secret-0123456789";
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
    createSourceProviderFromSource: (source: any) => makeProvider(source),
    createSourceProvider: () => makeProvider(),
  }));

  const realSources = { ...(await import("@/lib/sources")) };
  mock.module("@/lib/sources", () => ({
    ...realSources,
    listSources: async () => sourceRows,
  }));

  const realNotifications = { ...(await import("@/lib/notification-service")) };
  mock.module("@/lib/notification-service", () => ({
    ...realNotifications,
    triggerNewRepositoriesNotification: async () => {},
  }));
}

const routes = isChild ? await import("./index") : { GET: undefined as any, POST: undefined as any };

function get() {
  return routes.GET({
    request: new Request("http://localhost/api/watched-users"),
    locals: { session: { userId: "user-1" } },
  } as any);
}

function post(body: Record<string, unknown>) {
  return routes.POST({
    request: new Request("http://localhost/api/watched-users", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }),
    locals: { session: { userId: "user-1" } },
  } as any);
}

function gitRepo(owner: string, name: string, id: string | null = null): GitRepo {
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

function watchRows(): { id: string; login: string; autoMirror: boolean | null; discoveryInterval: string | null; destinationOrg: string | null }[] {
  const rows = sqlite
    .query("SELECT id, login, auto_mirror, discovery_interval, destination_org FROM watched_users ORDER BY login")
    .all() as any[];
  // A raw query sees SQLite integers where the schema maps booleans.
  return rows.map((row) => ({
    id: row.id,
    login: row.login,
    autoMirror: row.auto_mirror === null ? null : row.auto_mirror === 1,
    discoveryInterval: row.discovery_interval,
    destinationOrg: row.destination_org,
  }));
}

function repoRows(): { fullName: string; watchedUserId: string | null; destinationOrg: string | null; status: string }[] {
  const rows = sqlite
    .query("SELECT full_name, watched_user_id, destination_org, status FROM repositories ORDER BY full_name")
    .all() as any[];
  return rows.map((row) => ({
    fullName: row.full_name,
    watchedUserId: row.watched_user_id,
    destinationOrg: row.destination_org,
    status: row.status,
  }));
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

  accounts = {
    torvalds: {
      login: "torvalds",
      id: "1024025",
      avatarUrl: "https://avatars.githubusercontent.com/u/1024025",
      profileUrl: "https://github.com/torvalds",
      isOrganization: false,
    },
    acme: { login: "acme", id: "401141", avatarUrl: null, profileUrl: null, isOrganization: true },
  };
  listing = [gitRepo("torvalds", "linux", "2325298"), gitRepo("torvalds", "klib", "1234567")];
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

describe.skipIf(!isChild)("GET /api/watched-users", () => {
  test("lists the accounts of this user only", async () => {
    sqlite.run(
      `INSERT INTO watched_users (id, user_id, config_id, login, normalized_login, avatar_url, profile_url, repository_count, mirrored_repository_count)
       VALUES ('watch-1', 'user-1', 'config-1', 'torvalds', 'torvalds', '', '', 2, 1),
              ('watch-2', 'user-2', 'config-2', 'other', 'other', '', '', 0, 0)`
    );

    const response = await get();
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.success).toBe(true);
    expect(body.watchedUsers.map((row: { id: string }) => row.id)).toEqual(["watch-1"]);
    expect(body.watchedUsers[0]).toMatchObject({ login: "torvalds", repositoryCount: 2, mirroredRepositoryCount: 1 });
  });

  test("an empty list is still a successful answer", async () => {
    const response = await get();
    expect(response.status).toBe(200);
    expect((await response.json()).watchedUsers).toEqual([]);
  });
});

describe.skipIf(!isChild)("POST /api/watched-users", () => {
  test("registers the account and mirrors what the first discovery found", async () => {
    const response = await post({ user: "torvalds" });
    expect(response.status).toBe(201);
    const body = await response.json();

    expect(body.watchedUser).toMatchObject({
      login: "torvalds",
      sourceAccountId: "1024025",
      sourceId: "src-github",
      enabled: true,
      // Nothing was chosen, so the watch inherits the global auto-mirror.
      autoMirror: null,
      repositoryCount: 2,
    });
    expect(body.discovery).toMatchObject({ ran: true, listed: 2, imported: 2, alreadyTracked: 0, renamed: 0 });

    expect(repoRows()).toEqual([
      { fullName: "torvalds/klib", watchedUserId: body.watchedUser.id, destinationOrg: null, status: "imported" },
      { fullName: "torvalds/linux", watchedUserId: body.watchedUser.id, destinationOrg: null, status: "imported" },
    ]);
  });

  test("a profile URL is accepted and the settings apply before the first discovery", async () => {
    const response = await post({
      user: "https://github.com/torvalds",
      discoveryInterval: "30m",
      autoMirror: false,
      destinationOrg: "archive",
    });
    expect(response.status).toBe(201);
    const body = await response.json();

    expect(watchRows()).toEqual([
      {
        id: body.watchedUser.id,
        login: "torvalds",
        autoMirror: false,
        discoveryInterval: "30m",
        destinationOrg: "archive",
      },
    ]);
    // The destination of the watch is written onto the rows, which is how the
    // placement lookup finds it later.
    for (const row of repoRows()) {
      expect(row.destinationOrg).toBe("archive");
    }
  });

  test("a second watch of the same account answers 409 and adds nothing", async () => {
    const first = await post({ user: "torvalds" });
    expect(first.status).toBe(201);
    const before = repoRows().length;

    const response = await post({ user: "Torvalds" });
    expect(response.status).toBe(409);
    const body = await response.json();
    expect(body.error).toContain("already watching");
    expect(body.watchedUser.id).toBe((await first.json()).watchedUser.id);

    expect(watchRows()).toHaveLength(1);
    expect(repoRows()).toHaveLength(before);
  });

  test("an account the source does not know answers 404 and stores nothing", async () => {
    const response = await post({ user: "no-such-account" });
    expect(response.status).toBe(404);
    expect((await response.json()).error).toContain("No account named");
    expect(watchRows()).toEqual([]);
    expect(repoRows()).toEqual([]);
  });

  test("an organization answers 404 and points at the organization flow", async () => {
    const response = await post({ user: "acme" });
    expect(response.status).toBe(404);
    expect((await response.json()).error).toContain("organization");
    expect(watchRows()).toEqual([]);
  });

  test("a URL that is not an account answers 400", async () => {
    const response = await post({ user: "https://github.com/settings/tokens" });
    expect(response.status).toBe(400);
    expect((await response.json()).error).toContain("not a usable account name");
    expect(watchRows()).toEqual([]);
  });

  test("an interval the scheduler cannot use answers 400 before anything is stored", async () => {
    const response = await post({ user: "torvalds", discoveryInterval: "every other day" });
    expect(response.status).toBe(400);
    expect((await response.json()).error).toContain("Invalid discovery interval");
    expect(watchRows()).toEqual([]);
  });

  test("a source id that is not the user's answers 400", async () => {
    const response = await post({ user: "torvalds", sourceId: "src-theirs" });
    expect(response.status).toBe(400);
    expect((await response.json()).error).toContain("belongs to this user");
    expect(watchRows()).toEqual([]);
  });

  test("without an active configuration the request is refused", async () => {
    sqlite.run("DELETE FROM configs");
    const response = await post({ user: "torvalds" });
    expect(response.status).toBe(400);
    expect((await response.json()).error).toContain("No active configuration");
    expect(watchRows()).toEqual([]);
  });

  test("a source pinned to a host that cannot list accounts answers 400", async () => {
    sourceRows = [
      {
        id: "src-gitea",
        userId: "user-1",
        name: "Gitea",
        provider: "gitea",
        url: "https://gitea.example.com",
        username: "",
        token: null,
        enabled: true,
      },
    ];
    const response = await post({ user: "torvalds", sourceId: "src-gitea" });
    expect(response.status).toBe(400);
    expect((await response.json()).error).toContain("cannot list the repositories of another account");
    expect(watchRows()).toEqual([]);
  });

  test("with no GitHub source the account is read anonymously", async () => {
    sourceRows = [];
    const response = await post({ user: "torvalds" });
    expect(response.status).toBe(201);
    const body = await response.json();
    expect(body.watchedUser.sourceId).toBeNull();
    expect(body.discovery.imported).toBe(2);
  });
});

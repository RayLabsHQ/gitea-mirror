/**
 * Making a mirror private once its source turned private
 * (GHSA-xwcj-2r6m-pxrh), on each kind of destination, and the check a
 * scheduled run makes for repositories it never syncs.
 *
 * Runs against the real schema in an in-memory SQLite database that replaces
 * @/lib/db through mock.module, with the destination faked through the
 * global fetch, so the file runs in its own process.
 */
import { afterAll, beforeEach, describe, expect, mock, test } from "bun:test";
import { Database } from "bun:sqlite";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import * as schema from "@/lib/db/schema";
import { runsIsolated } from "@/tests/isolated";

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

/** The fake destination: what it holds and what it was asked. */
const destination = {
  /** URL of a repository or project -> its JSON, as the host would answer. */
  repositories: new Map<string, Record<string, unknown>>(),
  /** What /api/v1/version answers; none answers 404, as a host without it. */
  version: null as string | null,
  requests: [] as Array<{ method: string; url: string; body: unknown; auth: string | null }>,
  refuseChanges: false,
};
const activity: Array<Record<string, any>> = [];
const originalFetch = globalThis.fetch;
/** The fake source host: what it shows the current token, and what it was asked. */
const sourceHost = {
  repositories: new Map<string, { fullName: string; isPrivate: boolean; visibility: string }>(),
  lookups: [] as string[],
};

// The shared test setup replaces token decryption with a pass-through, so the
// configs below hold the token in the clear.
const TOKEN = "destination-token";

if (isolated) {
  applyMigrations();
  const realProviders = { ...(await import("@/lib/source-providers")) };
  mock.module("@/lib/db", () => ({ ...schema, db }));
  mock.module("@/lib/source-providers", () => ({
    ...realProviders,
    createSourceProviderFromSource: () => ({
      getRepository: async (owner: string, name: string) => {
        sourceHost.lookups.push(`${owner}/${name}`);
        return sourceHost.repositories.get(`${owner}/${name}`) ?? null;
      },
      listRepositories: async () => [],
      listStarredRepositories: async () => [],
    }),
  }));
  mock.module("@/lib/helpers", () => ({
    createMirrorJob: async (job: Record<string, any>) => {
      activity.push(job);
      return "job-id";
    },
  }));
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = (init?.method ?? "GET").toUpperCase();
    const headers = new Headers(init?.headers as HeadersInit);
    destination.requests.push({
      method,
      url,
      body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
      auth: headers.get("authorization") ?? headers.get("private-token"),
    });
    if (url.endsWith("/api/v1/version") && destination.version) {
      return new Response(JSON.stringify({ version: destination.version }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    const found = destination.repositories.get(url);
    if (!found) return new Response(JSON.stringify({ message: "not found" }), { status: 404 });
    const sent = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    if (method === "PATCH" && sent?.mirror_token !== undefined) {
      // A new mirror token changes nothing else.
      return new Response(JSON.stringify(found), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    if (method !== "GET") {
      if (destination.refuseChanges) return new Response(JSON.stringify({ message: "forbidden" }), { status: 403, statusText: "Forbidden" });
      found.private = true;
      found.visibility = "private";
    }
    return new Response(JSON.stringify(found), { status: 200, headers: { "Content-Type": "application/json" } });
  }) as typeof fetch;
}

afterAll(() => {
  globalThis.fetch = originalFetch;
});

const privacy = isolated
  ? await import("@/lib/mirror-privacy")
  : (undefined as unknown as typeof import("@/lib/mirror-privacy"));
const { forgetVisibilityChecks } = isolated
  ? await import("@/lib/source-visibility")
  : { forgetVisibilityChecks: () => {} };

const giteaConfig = () =>
  ({
    id: "config-1",
    userId: "user-1",
    giteaConfig: { provider: "gitea", url: "https://gitea.test", token: TOKEN, defaultOwner: "me" },
  }) as any;
const pushConfig = (provider: "github" | "gitlab", url: string) =>
  ({
    id: "config-1",
    userId: "user-1",
    giteaConfig: { provider, url, token: TOKEN, defaultOwner: "me" },
  }) as any;

const row = (overrides: Record<string, unknown> = {}) => ({
  id: "repo-1",
  userId: "user-1",
  name: "app",
  fullName: "me/app",
  mirroredLocation: "me/app",
  destinationProvider: "gitea",
  destinationUrl: "https://gitea.test",
  ...overrides,
});

const GITEA_REPO = "https://gitea.test/api/v1/repos/me/app";
const changes = () => destination.requests.filter((request) => request.method !== "GET");

function seedRepo(fullName: string, overrides: Record<string, unknown> = {}): void {
  const now = new Date();
  db.insert(schema.repositories)
    .values({
      id: `repo-${fullName}`,
      userId: "user-1",
      configId: "config-1",
      name: fullName.split("/").pop()!,
      fullName,
      normalizedFullName: fullName.toLowerCase(),
      url: `https://github.com/${fullName}`,
      cloneUrl: `https://github.com/${fullName}.git`,
      owner: fullName.split("/")[0],
      sourceProvider: "github",
      sourceUrl: "https://github.com",
      destinationProvider: "gitea",
      destinationUrl: "https://gitea.test",
      mirroredLocation: fullName,
      isPrivate: true,
      visibility: "private",
      defaultBranch: "main",
      status: "mirrored",
      createdAt: now,
      updatedAt: now,
      ...overrides,
    } as any)
    .run();
}

describe.skipIf(!isolated)("making the mirror of a private repository private", () => {
  beforeEach(() => {
    sqlite.run("DELETE FROM repositories");
    sqlite.run("DELETE FROM sources");
    sqlite.run("DELETE FROM configs");
    sqlite.run("DELETE FROM users");
    const now = Date.now();
    sqlite.run(
      "INSERT INTO users (id, email, email_verified, created_at, updated_at) VALUES ('user-1', 'u@example.com', 1, ?, ?)",
      [now, now]
    );
    sqlite.run(
      `INSERT INTO configs (id, user_id, name, is_active, github_config, gitea_config, schedule_config, cleanup_config, created_at, updated_at)
       VALUES ('config-1', 'user-1', 'Default', 1, '{}', '{}', '{}', '{}', ?, ?)`,
      [now, now]
    );
    destination.repositories.clear();
    destination.requests.length = 0;
    destination.refuseChanges = false;
    destination.version = null;
    sourceHost.repositories.clear();
    sourceHost.lookups.length = 0;
    activity.length = 0;
    forgetVisibilityChecks();
    privacy.forgetFailedMirrorLocks();
  });

  describe("on Gitea and Forgejo", () => {
    test("a public mirror is made private with the destination token", async () => {
      destination.repositories.set(GITEA_REPO, { name: "app", mirror: true, private: false });

      expect(await privacy.makeMirrorPrivate({ config: giteaConfig(), repository: row() })).toBe("made-private");
      expect(changes()).toEqual([
        { method: "PATCH", url: GITEA_REPO, body: { private: true }, auth: "token destination-token" },
      ]);
    });

    test("a private mirror is left alone", async () => {
      destination.repositories.set(GITEA_REPO, { name: "app", mirror: true, private: true });

      expect(await privacy.makeMirrorPrivate({ config: giteaConfig(), repository: row() })).toBe("already-private");
      expect(changes()).toEqual([]);
    });

    test("nothing is changed when the mirror is gone or a regular repository holds the name", async () => {
      expect(await privacy.makeMirrorPrivate({ config: giteaConfig(), repository: row() })).toBe("no-mirror");

      destination.repositories.set(GITEA_REPO, { name: "app", mirror: false, private: false });
      expect(await privacy.makeMirrorPrivate({ config: giteaConfig(), repository: row() })).toBe("no-mirror");
      expect(changes()).toEqual([]);
    });

    test("a repository that was never mirrored needs no request", async () => {
      expect(
        await privacy.makeMirrorPrivate({ config: giteaConfig(), repository: row({ mirroredLocation: "" }) })
      ).toBe("no-mirror");
      expect(destination.requests).toEqual([]);
    });

    test("the configured token is not tried on a mirror recorded on another server", async () => {
      expect(
        await privacy.makeMirrorPrivate({
          config: giteaConfig(),
          repository: row({ destinationUrl: "https://old-gitea.test" }),
        })
      ).toBe("other-destination");
      expect(destination.requests).toEqual([]);
    });
  });

  describe("on push targets", () => {
    test("a public GitHub repository is made private", async () => {
      const url = "https://api.github.com/repos/me/app";
      destination.repositories.set(url, { name: "app", owner: { login: "me" }, private: false });

      expect(
        await privacy.makeMirrorPrivate({
          config: pushConfig("github", "https://github.com"),
          repository: row({ destinationProvider: "github", destinationUrl: "https://github.com" }),
        })
      ).toBe("made-private");
      expect(changes()).toEqual([
        { method: "PATCH", url, body: { private: true }, auth: "Bearer destination-token" },
      ]);
    });

    test("a public GitLab project in a subgroup is made private", async () => {
      const url = "https://gitlab.com/api/v4/projects/group%2Fsub%2Fapp";
      destination.repositories.set(url, {
        name: "app",
        path: "app",
        path_with_namespace: "group/sub/app",
        namespace: { full_path: "group/sub" },
        visibility: "public",
      });

      expect(
        await privacy.makeMirrorPrivate({
          config: pushConfig("gitlab", "https://gitlab.com"),
          repository: row({
            mirroredLocation: "group/sub/app",
            destinationProvider: "gitlab",
            destinationUrl: "https://gitlab.com",
          }),
        })
      ).toBe("made-private");
      expect(changes().map(({ method, url: changed, body }) => ({ method, url: changed, body }))).toEqual([
        { method: "PUT", url, body: { visibility: "private" } },
      ]);
    });

    test("an internal GitLab project already counts as private", async () => {
      const url = "https://gitlab.com/api/v4/projects/me%2Fapp";
      destination.repositories.set(url, { name: "app", path: "app", path_with_namespace: "me/app", visibility: "internal" });

      expect(
        await privacy.makeMirrorPrivate({
          config: pushConfig("gitlab", "https://gitlab.com"),
          repository: row({ destinationProvider: "gitlab", destinationUrl: "https://gitlab.com" }),
        })
      ).toBe("already-private");
      expect(changes()).toEqual([]);
    });
  });

  describe("the Activity Log", () => {
    test("a mirror that was made private gets a warning entry", async () => {
      destination.repositories.set(GITEA_REPO, { name: "app", mirror: true, private: false });

      expect(await privacy.lockMirrorOfPrivateSource({ config: giteaConfig(), repository: row() })).toBe("made-private");
      expect(activity).toHaveLength(1);
      expect(activity[0]).toMatchObject({
        userId: "user-1",
        repositoryId: "repo-1",
        status: "warning",
        message: "Made the mirror private: app",
        details: "me/app is private on the source now, so its mirror me/app was made private.",
      });
    });

    test("a listing and a sync that both get to the same mirror leave one entry", async () => {
      const mirror = { name: "app", mirror: true, private: false };
      destination.repositories.set(GITEA_REPO, mirror);

      await privacy.lockMirrorOfPrivateSource({ config: giteaConfig(), repository: row() });
      // The sync beside it read the mirror while it was still public.
      mirror.private = false;
      await privacy.lockMirrorOfPrivateSource({ config: giteaConfig(), repository: row() });

      expect(changes()).toHaveLength(2);
      expect(activity).toHaveLength(1);
    });

    test("a mirror that is private already leaves no entry", async () => {
      destination.repositories.set(GITEA_REPO, { name: "app", mirror: true, private: true });

      await privacy.lockMirrorOfPrivateSource({ config: giteaConfig(), repository: row() });
      expect(activity).toEqual([]);
    });

    test("a mirror that could not be made private gets a failure entry, and nothing is thrown", async () => {
      destination.repositories.set(GITEA_REPO, { name: "app", mirror: true, private: false });
      destination.refuseChanges = true;

      expect(await privacy.lockMirrorOfPrivateSource({ config: giteaConfig(), repository: row() })).toBe("failed");
      expect(activity).toHaveLength(1);
      expect(activity[0].status).toBe("failed");
      expect(activity[0].message).toBe("Could not make the mirror private: app");
      expect(activity[0].details).toContain("its mirror me/app could not be checked or made private (HTTP 403: Forbidden)");
    });
  });

  describe("repositories a scheduled run does not sync", () => {
    test("ignored and waiting repositories that are private have their mirrors checked", async () => {
      seedRepo("me/ignored", { status: "ignored" });
      seedRepo("me/waiting", { status: "pending-approval", isPrivate: false, visibility: "internal" });
      seedRepo("me/archived", { status: "archived" });
      // Not these: public, never mirrored, or synced by the run itself.
      seedRepo("me/public", { status: "ignored", isPrivate: false, visibility: "public" });
      seedRepo("me/unmirrored", { status: "ignored", mirroredLocation: "" });
      seedRepo("me/synced", { status: "synced" });
      for (const name of ["ignored", "waiting", "archived", "public", "unmirrored", "synced"]) {
        destination.repositories.set(`https://gitea.test/api/v1/repos/me/${name}`, { name, mirror: true, private: false });
      }

      await privacy.recheckMirrorsOfPrivateSources({ userId: "user-1", config: giteaConfig() });

      expect(changes().map((request) => request.url).sort()).toEqual([
        "https://gitea.test/api/v1/repos/me/archived",
        "https://gitea.test/api/v1/repos/me/ignored",
        "https://gitea.test/api/v1/repos/me/waiting",
      ]);
      expect(destination.requests.some((request) => /\/(public|unmirrored|synced)$/.test(request.url))).toBe(false);
      expect(activity.map((entry) => entry.message).sort()).toEqual([
        "Made the mirror private: archived",
        "Made the mirror private: ignored",
        "Made the mirror private: waiting",
      ]);

      // The next run finds them private and changes nothing.
      destination.requests.length = 0;
      await privacy.recheckMirrorsOfPrivateSources({ userId: "user-1", config: giteaConfig() });
      expect(changes()).toEqual([]);
    });

    test("a mirror that could not be made private is tried again by the next run, whatever its status", async () => {
      // A synced repository: the run may skip it as synced lately.
      seedRepo("me/app", { status: "synced" });
      const repository = row({ id: "repo-me/app" });
      destination.repositories.set(GITEA_REPO, { name: "app", mirror: true, private: false });
      destination.refuseChanges = true;
      expect(await privacy.lockMirrorOfPrivateSource({ config: giteaConfig(), repository })).toBe("failed");

      destination.refuseChanges = false;
      destination.requests.length = 0;
      await privacy.recheckMirrorsOfPrivateSources({ userId: "user-1", config: giteaConfig() });

      expect(changes().map((request) => request.url)).toEqual([GITEA_REPO]);
      expect(activity.map((entry) => entry.message)).toEqual([
        "Could not make the mirror private: app",
        "Made the mirror private: app",
      ]);

      // Done: later runs leave a synced repository to its sync again.
      destination.requests.length = 0;
      await privacy.recheckMirrorsOfPrivateSources({ userId: "user-1", config: giteaConfig() });
      expect(destination.requests).toEqual([]);
    });

    test("one mirror that cannot be made private does not stop the rest", async () => {
      seedRepo("me/a", { status: "ignored" });
      seedRepo("me/b", { status: "ignored" });
      for (const name of ["a", "b"]) {
        destination.repositories.set(`https://gitea.test/api/v1/repos/me/${name}`, { name, mirror: true, private: false });
      }
      destination.refuseChanges = true;

      await privacy.recheckMirrorsOfPrivateSources({ userId: "user-1", config: giteaConfig() });

      expect(changes()).toHaveLength(2);
      expect(activity.map((entry) => entry.status)).toEqual(["failed", "failed"]);
    });
  });

  describe("unsynced mirrors that still pull with a token the user replaced", () => {
    // An hour ago, in whole seconds as the database keeps it.
    const replacedAt = new Date((Math.floor(Date.now() / 1000) - 3600) * 1000);
    const seedSource = (overrides: Record<string, unknown> = {}) =>
      db.insert(schema.sources)
        .values({
          id: "src-1",
          userId: "user-1",
          name: "GitHub (me)",
          provider: "github",
          url: "https://github.com",
          username: "me",
          token: "ghp_new",
          tokenChangedAt: replacedAt,
          ...overrides,
        } as any)
        .run();
    const publicRow = (status: string, overrides: Record<string, unknown> = {}) => ({
      status,
      isPrivate: false,
      visibility: "public",
      sourceId: "src-1",
      mirrorTokenSetAt: null,
      ...overrides,
    });

    test("one the current token cannot find gets its mirror made private; the rest are left alone", async () => {
      seedSource();
      seedRepo("me/hidden", publicRow("ignored"));
      seedRepo("me/visible", publicRow("pending-approval"));
      seedRepo("me/current", publicRow("ignored", { mirrorTokenSetAt: replacedAt }));
      seedRepo("me/synced", publicRow("synced"));
      for (const name of ["hidden", "visible", "current", "synced"]) {
        destination.repositories.set(`https://gitea.test/api/v1/repos/me/${name}`, { name, mirror: true, private: false });
      }
      sourceHost.repositories.set("me/visible", { fullName: "me/visible", isPrivate: false, visibility: "public" });

      await privacy.recheckMirrorsWithReplacedTokens({ userId: "user-1", config: giteaConfig() });

      // Only the unsynced mirrors holding the old token are worth asking about.
      expect(sourceHost.lookups.sort()).toEqual(["me/hidden", "me/visible"]);
      expect(changes().map((request) => request.url)).toEqual(["https://gitea.test/api/v1/repos/me/hidden"]);
      expect(activity.map((entry) => entry.message)).toEqual(["Made the mirror private: hidden"]);

      // The next run: the closed mirror needs no question, the public answer holds for the hour.
      sourceHost.lookups.length = 0;
      destination.requests.length = 0;
      await privacy.recheckMirrorsWithReplacedTokens({ userId: "user-1", config: giteaConfig() });
      expect(sourceHost.lookups).toEqual([]);
      expect(changes()).toEqual([]);
    });

    test("on Gitea 1.27 the mirrors get the current token first, and need no question", async () => {
      destination.version = "1.27.0";
      // The handover reads the destination from the stored settings.
      sqlite.run("UPDATE configs SET gitea_config = ?", [JSON.stringify(giteaConfig().giteaConfig)]);
      seedSource();
      seedRepo("me/hidden", publicRow("ignored"));
      seedRepo("me/synced", publicRow("synced"));
      for (const name of ["hidden", "synced"]) {
        destination.repositories.set(`https://gitea.test/api/v1/repos/me/${name}`, { name, mirror: true, private: false });
      }

      await privacy.recheckMirrorsWithReplacedTokens({ userId: "user-1", config: giteaConfig() });

      // Every mirror of the source, ignored or not, since Gitea pulls them all.
      expect(changes().map((request) => [request.url, (request.body as any)?.mirror_token]).sort()).toEqual([
        ["https://gitea.test/api/v1/repos/me/hidden", "ghp_new"],
        ["https://gitea.test/api/v1/repos/me/synced", "ghp_new"],
      ]);
      expect(sourceHost.lookups).toEqual([]);
      expect(activity).toEqual([]);
      const versions = sqlite.query("SELECT mirror_token_set_at AS at FROM repositories").all() as Array<{ at: number }>;
      expect(versions.map((row) => row.at * 1000)).toEqual([replacedAt.getTime(), replacedAt.getTime()]);
    });

    test("nothing is asked without a recorded replacement, for an App source, or on a push target", async () => {
      seedRepo("me/hidden", publicRow("ignored"));
      destination.repositories.set("https://gitea.test/api/v1/repos/me/hidden", { name: "hidden", mirror: true, private: false });

      seedSource({ tokenChangedAt: null });
      await privacy.recheckMirrorsWithReplacedTokens({ userId: "user-1", config: giteaConfig() });

      sqlite.run("DELETE FROM sources");
      seedSource({ token: 'github-app:v1:' + JSON.stringify({ appId: "123", installationId: "456", privateKey: "-----BEGIN PRIVATE KEY-----\\ntest\\n-----END PRIVATE KEY-----" }) });
      await privacy.recheckMirrorsWithReplacedTokens({ userId: "user-1", config: giteaConfig() });

      sqlite.run("DELETE FROM sources");
      seedSource();
      await privacy.recheckMirrorsWithReplacedTokens({ userId: "user-1", config: pushConfig("github", "https://github.com") });

      expect(sourceHost.lookups).toEqual([]);
      expect(changes()).toEqual([]);
    });
  });
});

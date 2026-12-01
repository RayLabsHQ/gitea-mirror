/**
 * A pull mirror keeps the token it was created with. When the user replaces
 * a source's token, the mirrors get the new one where the destination allows
 * it (GHSA-xwcj-2r6m-pxrh).
 *
 * Runs against the real schema in an in-memory SQLite database that replaces
 * @/lib/db through mock.module, with the destination's HTTP API faked, so
 * the file runs in its own process.
 */
import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { eq } from "drizzle-orm";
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

class FakeHttpError extends Error {
  constructor(message: string, public status: number) {
    super(message);
    this.name = "HttpError";
  }
}

/** The fake destination: its version, and what it was asked to change. */
const destination = {
  version: "1.27.3",
  patches: [] as Array<{ url: string; body: any; auth: string }>,
  refuse: new Map<string, number>(),
};

if (isolated) {
  process.env.ENCRYPTION_SECRET ??= "source-token-handover-test-secret-0123456789";
  applyMigrations();
  const realHttp = { ...(await import("@/lib/http-client")) };
  const { decrypt } = await import("@/lib/utils/encryption");
  const preloadedEncryption = { ...(await import("@/lib/utils/config-encryption")) };
  mock.module("@/lib/db", () => ({ ...schema, db }));
  // The preload makes this a pass-through for every file; here the stored
  // Gitea token is encrypted, so it must be decrypted before it is sent.
  mock.module("@/lib/utils/config-encryption", () => ({
    ...preloadedEncryption,
    decryptConfigTokens: (config: any) => ({
      ...config,
      giteaConfig: { ...config.giteaConfig, token: decrypt(config.giteaConfig?.token ?? "") },
    }),
  }));
  mock.module("@/lib/http-client", () => ({
    ...realHttp,
    HttpError: FakeHttpError,
    httpGet: async (url: string) => {
      if (url.endsWith("/api/v1/version")) return { data: { version: destination.version }, status: 200 };
      throw new FakeHttpError(`unexpected GET ${url}`, 500);
    },
    httpPatch: async (url: string, body: any, headers: Record<string, string>) => {
      const status = destination.refuse.get(url);
      if (status) throw new FakeHttpError(`HTTP ${status}`, status);
      destination.patches.push({ url, body, auth: headers.Authorization });
      return { data: {}, status: 200 };
    },
  }));
}

const { encrypt } = isolated
  ? await import("@/lib/utils/encryption")
  : { encrypt: (value: string) => value };
const handover = isolated
  ? await import("@/lib/source-token-handover")
  : (undefined as unknown as typeof import("@/lib/source-token-handover"));
const sources = isolated
  ? await import("@/lib/sources")
  : (undefined as unknown as typeof import("@/lib/sources"));
const credentials = isolated
  ? await import("@/lib/gitea-mirror-credentials")
  : (undefined as unknown as typeof import("@/lib/gitea-mirror-credentials"));

const added = new Date("2026-01-01T00:00:00Z");
const replacedAt = new Date("2026-11-30T10:00:00Z");
const GITEA = "https://gitea.example.com";

function seedConfig(giteaConfig: Record<string, unknown> = {}) {
  db.insert(schema.configs)
    .values({
      id: "config-1",
      userId: "user-1",
      name: "Default",
      isActive: true,
      githubConfig: {},
      giteaConfig: { url: GITEA, token: encrypt("gitea-token"), defaultOwner: "me", ...giteaConfig },
      scheduleConfig: {},
      cleanupConfig: {},
    } as any)
    .run();
}

function seedSource(overrides: Record<string, unknown> = {}) {
  db.insert(schema.sources)
    .values({
      id: "src-1",
      userId: "user-1",
      name: "GitHub (octocat)",
      provider: "github",
      url: "https://github.com",
      username: "octocat",
      token: encrypt("ghp_new"),
      tokenChangedAt: replacedAt,
      createdAt: added,
      updatedAt: added,
      ...overrides,
    } as any)
    .run();
}

function seedRepo(name: string, overrides: Record<string, unknown> = {}): string {
  const id = `repo-${name}`;
  db.insert(schema.repositories)
    .values({
      id,
      userId: "user-1",
      configId: "config-1",
      sourceId: "src-1",
      name,
      fullName: `octocat/${name}`,
      normalizedFullName: `octocat/${name}`,
      url: `https://github.com/octocat/${name}`,
      cloneUrl: `https://github.com/octocat/${name}.git`,
      owner: "octocat",
      defaultBranch: "main",
      status: "mirrored",
      mirroredLocation: `mirrors/${name}`,
      destinationProvider: "gitea",
      destinationUrl: GITEA,
      ...overrides,
    } as any)
    .run();
  return id;
}

function tokenVersion(id: string): number | null {
  const [row] = db
    .select({ at: schema.repositories.mirrorTokenSetAt })
    .from(schema.repositories)
    .where(eq(schema.repositories.id, id))
    .all();
  return row.at ? row.at.getTime() : null;
}

describe.skipIf(!isolated)("handing a replaced source token to the pull mirrors", () => {
  let warn: ReturnType<typeof spyOn>;

  beforeEach(() => {
    for (const table of ["repositories", "sources", "configs", "users"]) sqlite.run(`DELETE FROM ${table}`);
    const now = Date.now();
    sqlite.run(
      "INSERT INTO users (id, email, email_verified, created_at, updated_at) VALUES ('user-1', 'u@example.com', 1, ?, ?)",
      [now, now]
    );
    destination.version = "1.27.3";
    destination.patches.length = 0;
    destination.refuse.clear();
    credentials.clearDestinationVersionCache();
    warn = spyOn(console, "warn").mockImplementation(() => {});
  });

  afterEach(() => {
    warn.mockRestore();
  });

  test("every mirror created with an older token gets the new one, and records which", async () => {
    seedConfig();
    seedSource();
    const old = seedRepo("old");
    const unrecorded = seedRepo("unrecorded", { mirrorTokenSetAt: null });
    const current = seedRepo("current", { mirrorTokenSetAt: replacedAt });
    seedRepo("old-recorded", { mirrorTokenSetAt: added });

    const result = await handover.handOverSourceToken({ userId: "user-1", sourceId: "src-1" });

    expect(result).toEqual({ updated: 3, failed: 0 });
    expect(destination.patches.map((patch) => patch.url).sort()).toEqual([
      `${GITEA}/api/v1/repos/mirrors/old`,
      `${GITEA}/api/v1/repos/mirrors/old-recorded`,
      `${GITEA}/api/v1/repos/mirrors/unrecorded`,
    ]);
    for (const patch of destination.patches) {
      // Same account name as at creation; Gitea's own schedule is left alone.
      expect(patch.body).toEqual({ mirror_username: "octocat", mirror_token: "ghp_new" });
      expect(patch.auth).toBe("token gitea-token");
    }
    expect(tokenVersion(old)).toBe(replacedAt.getTime());
    expect(tokenVersion(unrecorded)).toBe(replacedAt.getTime());
    expect(tokenVersion(current)).toBe(replacedAt.getTime());
  });

  test("mirrors of other sources, on another destination, or not mirrored yet are left alone", async () => {
    seedConfig();
    seedSource();
    seedSource({ id: "src-2", username: "other", tokenChangedAt: replacedAt });
    seedRepo("elsewhere", { destinationUrl: "https://old-gitea.example.com" });
    seedRepo("other-source", { sourceId: "src-2" });
    seedRepo("not-yet", { mirroredLocation: "" });

    const result = await handover.handOverSourceToken({ userId: "user-1", sourceId: "src-1" });

    expect(result).toEqual({ updated: 0, failed: 0 });
    expect(destination.patches).toEqual([]);
  });

  test("a mirror that is gone is skipped; one the destination refuses keeps its old version and is reported", async () => {
    seedConfig();
    seedSource();
    seedRepo("gone");
    const refused = seedRepo("refused");
    const fine = seedRepo("fine");
    destination.refuse.set(`${GITEA}/api/v1/repos/mirrors/gone`, 404);
    destination.refuse.set(`${GITEA}/api/v1/repos/mirrors/refused`, 403);

    const result = await handover.handOverSourceToken({ userId: "user-1", sourceId: "src-1" });

    expect(result).toEqual({ updated: 1, failed: 1 });
    expect(tokenVersion(fine)).toBe(replacedAt.getTime());
    expect(tokenVersion(refused)).toBeNull();
    expect(String(warn.mock.calls.at(-1)?.[0])).toContain("1 mirror(s) of GitHub (octocat) kept the old token (mirrors/refused)");
  });

  test("Forgejo and Gitea before 1.27 cannot take a new token: nothing is sent, and the log says so", async () => {
    for (const version of ["1.26.1", "11.0.3+gitea-1.22.0"]) {
      for (const table of ["repositories", "sources", "configs"]) sqlite.run(`DELETE FROM ${table}`);
      credentials.clearDestinationVersionCache();
      destination.version = version;
      seedConfig();
      seedSource();
      const old = seedRepo("old");

      const result = await handover.handOverSourceToken({ userId: "user-1", sourceId: "src-1" });

      expect(result).toEqual({ updated: 0, failed: 0, skipped: "unsupported" });
      expect(destination.patches).toEqual([]);
      expect(tokenVersion(old)).toBeNull();
      expect(String(warn.mock.calls.at(-1)?.[0])).toContain("1 existing mirror(s) keep pulling with the old one");
    }
  });

  test("a push target holds no source token, and an App source gets fresh tokens at every sync", async () => {
    seedConfig({ provider: "github", url: "https://github.com" });
    seedSource();
    seedRepo("old", { destinationProvider: "github", destinationUrl: "https://github.com" });
    expect(await handover.handOverSourceToken({ userId: "user-1", sourceId: "src-1" })).toEqual({
      updated: 0,
      failed: 0,
      skipped: "push-target",
    });

    for (const table of ["repositories", "sources", "configs"]) sqlite.run(`DELETE FROM ${table}`);
    seedConfig();
    seedSource({ token: encrypt('github-app:v1:' + JSON.stringify({ appId: "123", installationId: "456", privateKey: "-----BEGIN PRIVATE KEY-----\\ntest\\n-----END PRIVATE KEY-----" })) });
    seedRepo("old");
    expect(await handover.handOverSourceToken({ userId: "user-1", sourceId: "src-1" })).toEqual({
      updated: 0,
      failed: 0,
      skipped: "github-app",
    });
    expect(destination.patches).toEqual([]);
  });

  describe("mirrors made before token versions were recorded", () => {
    test("get the current token once, though no change was recorded", async () => {
      seedConfig();
      seedSource({ token: encrypt("ghp_same"), tokenChangedAt: null });
      const unknown = seedRepo("unknown", { mirrorTokenSetAt: null });
      seedRepo("known", { mirrorTokenSetAt: added });

      const result = await handover.handOverSourceToken({ userId: "user-1", sourceId: "src-1", scheduled: true });

      expect(result).toEqual({ updated: 1, failed: 0 });
      expect(destination.patches.map((patch) => patch.url)).toEqual([`${GITEA}/api/v1/repos/mirrors/unknown`]);
      expect(destination.patches[0].body).toEqual({ mirror_username: "octocat", mirror_token: "ghp_same" });
      // The version of a token never replaced: when the source was added.
      expect(tokenVersion(unknown)).toBe(added.getTime());

      destination.patches.length = 0;
      expect(await handover.handOverSourceToken({ userId: "user-1", sourceId: "src-1", scheduled: true })).toEqual({ updated: 0, failed: 0 });
      expect(destination.patches).toEqual([]);
    });

    test("one the destination refuses is not worth a warning; a replaced one is", async () => {
      seedConfig();
      seedSource({ tokenChangedAt: null });
      seedRepo("unknown", { mirrorTokenSetAt: null });
      destination.refuse.set(`${GITEA}/api/v1/repos/mirrors/unknown`, 403);

      expect(await handover.handOverSourceToken({ userId: "user-1", sourceId: "src-1", scheduled: true })).toEqual({ updated: 0, failed: 1 });
      expect(warn).not.toHaveBeenCalled();
    });

    test("a scheduled run says nothing when the destination cannot take tokens", async () => {
      destination.version = "1.26.1";
      seedConfig();
      seedSource();
      seedRepo("old");

      const result = await handover.handOverSourceToken({ userId: "user-1", sourceId: "src-1", scheduled: true });

      expect(result).toEqual({ updated: 0, failed: 0, skipped: "unsupported" });
      expect(warn).not.toHaveBeenCalled();
    });

    test("a source without a token has nothing to give", async () => {
      seedConfig();
      seedSource({ token: null });
      seedRepo("public");
      expect(await handover.handOverSourceToken({ userId: "user-1", sourceId: "src-1" })).toEqual({
        updated: 0,
        failed: 0,
        skipped: "no-token",
      });
      expect(destination.patches).toEqual([]);
    });
  });

  describe("from a token change", () => {
    test("saving a different token records the change and hands it over", async () => {
      seedConfig();
      seedSource({ token: encrypt("ghp_old"), tokenChangedAt: null });
      const old = seedRepo("old", { mirrorTokenSetAt: added });

      await sources.updateSource("user-1", "src-1", { token: "ghp_new" });
      await sources.settleSourceTokenHandovers();

      const [row] = db.select().from(schema.sources).where(eq(schema.sources.id, "src-1")).all();
      expect(row.tokenChangedAt).not.toBeNull();
      expect(destination.patches).toHaveLength(1);
      expect(destination.patches[0].body.mirror_token).toBe("ghp_new");
      expect(tokenVersion(old)).toBe(row.tokenChangedAt!.getTime());
    });

    test("a source added again takes over the old mirrors, and they get its token", async () => {
      seedConfig();
      // The repositories of a deleted source: no source, same host.
      const orphan = seedRepo("orphan", {
        sourceId: null,
        sourceProvider: "github",
        sourceUrl: "https://github.com",
        mirrorTokenSetAt: added,
      });

      const created = await sources.createSource("user-1", {
        provider: "github",
        url: "https://github.com",
        username: "octocat",
        token: "ghp_readded",
      });
      await sources.settleSourceTokenHandovers();

      const [row] = db.select().from(schema.sources).where(eq(schema.sources.id, created.id)).all();
      expect(row.tokenChangedAt).not.toBeNull();
      const [repo] = db.select().from(schema.repositories).where(eq(schema.repositories.id, orphan)).all();
      expect(repo.sourceId).toBe(created.id);
      expect(destination.patches.map((patch) => [patch.url, patch.body.mirror_token])).toEqual([
        [`${GITEA}/api/v1/repos/mirrors/orphan`, "ghp_readded"],
      ]);
      expect(tokenVersion(orphan)).toBe(row.tokenChangedAt!.getTime());
    });

    test("saving the same token, or leaving the field empty, changes nothing", async () => {
      seedConfig();
      seedSource({ token: encrypt("ghp_old"), tokenChangedAt: null });
      seedRepo("old", { mirrorTokenSetAt: added });

      await sources.updateSource("user-1", "src-1", { token: "ghp_old" });
      await sources.updateSource("user-1", "src-1", { token: "", name: "Renamed" });
      await sources.settleSourceTokenHandovers();

      const [row] = db.select().from(schema.sources).where(eq(schema.sources.id, "src-1")).all();
      expect(row.tokenChangedAt).toBeNull();
      expect(row.name).toBe("Renamed");
      expect(destination.patches).toEqual([]);
    });
  });
});

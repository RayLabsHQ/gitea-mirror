/**
 * A repository that turned private after it was mirrored must not keep a
 * public mirror (GHSA-xwcj-2r6m-pxrh). These tests cover how the stored
 * visibility is kept current and when the source is asked about one
 * repository.
 *
 * Runs against the real schema in an in-memory SQLite database that replaces
 * @/lib/db through mock.module, with the source host faked, so the file runs
 * in its own process.
 */
import { beforeEach, describe, expect, mock, test } from "bun:test";
import { Database } from "bun:sqlite";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { eq } from "drizzle-orm";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import * as schema from "@/lib/db/schema";
import type { GitRepo } from "@/types/Repository";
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

type Listed = {
  fullName: string;
  isPrivate: boolean;
  visibility: string;
  sourceProvider?: string;
  sourceUrl?: string;
  sourceRepoId?: string | null;
  pushedAt?: number | null;
  isArchived?: boolean;
};
const listed = (fullName: string, visibility: "public" | "private" | "internal", extra: Partial<Listed> = {}): Listed => ({
  fullName,
  isPrivate: visibility !== "public",
  visibility,
  sourceProvider: "github",
  sourceUrl: "https://github.com",
  ...extra,
});

/** What the fake source host was asked, and what it answers. */
const host = {
  lookups: [] as string[],
  listings: [] as Array<{ source: string; options: any }>,
  repositories: new Map<string, Listed>(),
  lookupError: null as Error | null,
  listingError: null as Error | null,
  everything: [] as Listed[],
  complete: true,
  starred: [] as Listed[],
  starredListings: 0,
};

/** Mirrors the listener asked the destination side to make private. */
const locked: Array<{ fullName: string; location: string; config: unknown }> = [];
let lockError: Error | null = null;
const config = { id: "config-1", userId: "user-1" } as any;

const sourceRows: any[] = [];
const source = (overrides: Record<string, unknown> = {}) => ({
  id: "src-gh",
  userId: "user-1",
  name: "GitHub",
  provider: "github",
  url: "https://github.com",
  username: "me",
  token: "token",
  enabled: true,
  ...overrides,
});

if (isolated) {
  process.env.ENCRYPTION_SECRET ??= "source-visibility-test-secret-0123456789";
  applyMigrations();
  // Copy the real exports before mocking: mock.module patches the namespace.
  const realProviders = { ...(await import("@/lib/source-providers")) };
  const realSources = { ...(await import("@/lib/sources")) };
  mock.module("@/lib/db", () => ({ ...schema, db }));
  mock.module("@/lib/source-providers", () => ({
    ...realProviders,
    createSourceProviderFromSource: (row: any) => ({
      listRepositories: async (_config: unknown, options: any) => {
        host.listings.push({ source: row.id, options });
        if (host.listingError) throw host.listingError;
        await options?.onListed?.(host.everything, { complete: host.complete });
        return [];
      },
      listStarredRepositories: async () => {
        host.starredListings++;
        return host.starred;
      },
      getRepository: async (owner: string, name: string) => {
        host.lookups.push(`${owner}/${name}`);
        if (host.lookupError) throw host.lookupError;
        return host.repositories.get(`${owner}/${name}`) ?? null;
      },
    }),
  }));
  // The destination side has its own tests (mirror-privacy.test.ts).
  mock.module("@/lib/mirror-privacy", () => ({
    lockMirrorOfPrivateSource: async (args: any) => {
      locked.push({ fullName: args.repository.fullName, location: args.repository.mirroredLocation, config: args.config });
      if (lockError) throw lockError;
      return "made-private";
    },
  }));
  mock.module("@/lib/sources", () => ({
    ...realSources,
    listSources: async () => sourceRows,
    // The fake rows hold their token in the clear.
    decryptSourceToken: (token: string | null | undefined) => token ?? "",
  }));
}

const visibility = isolated
  ? await import("@/lib/source-visibility")
  : (undefined as unknown as typeof import("@/lib/source-visibility"));

function seedRepo(fullName: string, overrides: Record<string, unknown> = {}): string {
  const id = `repo-${fullName}`;
  const now = new Date();
  db.insert(schema.repositories)
    .values({
      id,
      userId: "user-1",
      configId: "config-1",
      sourceId: "src-gh",
      name: fullName.split("/").pop()!,
      fullName,
      normalizedFullName: fullName.toLowerCase(),
      url: `https://github.com/${fullName}`,
      cloneUrl: `https://github.com/${fullName}.git`,
      owner: fullName.split("/")[0],
      sourceProvider: "github",
      sourceUrl: "https://github.com",
      isPrivate: false,
      visibility: "public",
      defaultBranch: "main",
      status: "mirrored",
      createdAt: now,
      updatedAt: now,
      ...overrides,
    } as any)
    .run();
  return id;
}

function stored(id: string) {
  const [row] = db
    .select({ isPrivate: schema.repositories.isPrivate, visibility: schema.repositories.visibility })
    .from(schema.repositories)
    .where(eq(schema.repositories.id, id))
    .all();
  return row;
}

function rateLimitError(): Error {
  return Object.assign(new Error("API rate limit exceeded for user ID 1."), { status: 403 });
}

describe.skipIf(!isolated)("stored visibility follows the source", () => {
  beforeEach(() => {
    sqlite.run("DELETE FROM repositories");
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
    host.lookups.length = 0;
    host.listings.length = 0;
    host.repositories.clear();
    host.lookupError = null;
    host.listingError = null;
    host.everything = [];
    host.complete = true;
    host.starred = [];
    host.starredListings = 0;
    locked.length = 0;
    lockError = null;
    sourceRows.splice(0, sourceRows.length, source());
    visibility.forgetVisibilityChecks();
  });

  describe("comparing a listing with the tracked rows", () => {
    const row = (fullName: string, overrides: Record<string, unknown> = {}) => ({
      id: fullName,
      fullName,
      normalizedFullName: fullName.toLowerCase(),
      sourceProvider: "github",
      sourceUrl: "https://github.com",
      isPrivate: false,
      visibility: "public",
      ...overrides,
    });

    test("a repository that turned private is found", () => {
      expect(
        visibility.findVisibilityChanges([row("me/app"), row("me/site")], [listed("me/app", "private"), listed("me/site", "public")])
      ).toEqual([{ id: "me/app", fullName: "me/app", isPrivate: true, visibility: "private" }]);
    });

    test("internal counts as private, and names match in any casing", () => {
      expect(visibility.findVisibilityChanges([row("Me/App")], [listed("me/app", "internal")])).toEqual([
        { id: "Me/App", fullName: "Me/App", isPrivate: true, visibility: "internal" },
      ]);
    });

    test("a repository that turned public is recorded as public", () => {
      expect(
        visibility.findVisibilityChanges([row("me/app", { isPrivate: true, visibility: "private" })], [listed("me/app", "public")])
      ).toEqual([{ id: "me/app", fullName: "me/app", isPrivate: false, visibility: "public" }]);
    });

    test("the same name on another host is a different repository", () => {
      expect(
        visibility.findVisibilityChanges(
          [row("me/app")],
          [listed("me/app", "private", { sourceProvider: "gitlab", sourceUrl: "https://gitlab.com" })]
        )
      ).toEqual([]);
    });

    test("rows the listing does not name are left alone", () => {
      expect(visibility.findVisibilityChanges([row("me/app")], [listed("me/other", "private")])).toEqual([]);
    });
  });

  test("a listing updates the rows it names", async () => {
    const app = seedRepo("me/app");
    const site = seedRepo("me/site");
    const old = seedRepo("me/old", { isPrivate: true, visibility: "private" });

    const changes = await visibility.refreshTrackedVisibility("user-1", [
      listed("me/app", "private"),
      listed("me/site", "public"),
      listed("me/old", "public"),
    ]);

    expect(changes.map((change) => change.fullName).sort()).toEqual(["me/app", "me/old"]);
    expect(stored(app)).toEqual({ isPrivate: true, visibility: "private" });
    expect(stored(site)).toEqual({ isPrivate: false, visibility: "public" });
    expect(stored(old)).toEqual({ isPrivate: false, visibility: "public" });
  });

  const storedArchived = (id: string) =>
    db
      .select({ isArchived: schema.repositories.isArchived })
      .from(schema.repositories)
      .where(eq(schema.repositories.id, id))
      .all()[0]?.isArchived;

  test("a listing updates isArchived both ways", async () => {
    const archived = seedRepo("me/archived", { isArchived: false });
    const restored = seedRepo("me/restored", { isArchived: true });

    const changes = await visibility.refreshTrackedVisibility("user-1", [
      listed("me/archived", "public", { isArchived: true }),
      listed("me/restored", "public", { isArchived: false }),
    ]);

    // Only visibility changes are reported.
    expect(changes).toEqual([]);
    expect(storedArchived(archived)).toBe(true);
    expect(storedArchived(restored)).toBe(false);

    // Written with the visibility when both change.
    const both = await visibility.refreshTrackedVisibility("user-1", [
      listed("me/archived", "private", { isArchived: false }),
    ]);
    expect(both.map((change) => change.fullName)).toEqual(["me/archived"]);
    expect(stored(archived)).toEqual({ isPrivate: true, visibility: "private" });
    expect(storedArchived(archived)).toBe(false);
  });

  test("a listing without isArchived leaves it alone", async () => {
    const app = seedRepo("me/app", { isArchived: true });

    await visibility.refreshTrackedVisibility("user-1", [listed("me/app", "private")]);

    expect(stored(app)).toEqual({ isPrivate: true, visibility: "private" });
    expect(storedArchived(app)).toBe(true);
  });

  test("a listing notes each tracked repository's last push for change detection (#740)", async () => {
    const { forgetSourceActivity, sourceActivitySince } = await import("@/lib/change-detection");
    forgetSourceActivity();
    const app = seedRepo("me/app");
    const site = seedRepo("me/site");
    const pushedAt = Date.parse("2026-12-10T10:00:00Z");
    const before = Date.now();

    await visibility.refreshTrackedVisibility("user-1", [
      listed("me/app", "public", { pushedAt }),
      listed("me/site", "public"),
      listed("me/untracked", "public", { pushedAt }),
    ]);

    expect(sourceActivitySince(app, before)).toBe(pushedAt);
    // Unknown when the listing does not say.
    expect(sourceActivitySince(site, before)).toBeUndefined();
    // Not trusted for a run that started after the listing.
    expect(sourceActivitySince(app, Date.now() + 1000)).toBeUndefined();
  });

  describe("mirrors of repositories that turned private", () => {
    const turnedPrivate = async (listing: Listed[]) => {
      const rows: string[] = [];
      await visibility.refreshTrackedVisibility("user-1", listing, {
        onTurnedPrivate: async (row) => void rows.push(`${row.fullName} -> ${row.mirroredLocation}`),
      });
      return rows;
    };

    test("each one with a mirror is handed over, once", async () => {
      seedRepo("me/app", { mirroredLocation: "me/app" });
      seedRepo("me/ignored", { mirroredLocation: "org/ignored", status: "ignored" });
      seedRepo("me/site", { mirroredLocation: "me/site" });
      const listing = [listed("me/app", "private"), listed("me/ignored", "internal"), listed("me/site", "public")];

      expect(await turnedPrivate(listing)).toEqual(["me/app -> me/app", "me/ignored -> org/ignored"]);
      // The rows say private now, so the next listing has nothing to hand over.
      expect(await turnedPrivate(listing)).toEqual([]);
    });

    test("a repository without a mirror, or one that was private already, is not", async () => {
      seedRepo("me/imported", { mirroredLocation: "", status: "imported" });
      seedRepo("me/internal", { mirroredLocation: "me/internal", isPrivate: true, visibility: "internal" });

      expect(await turnedPrivate([listed("me/imported", "private"), listed("me/internal", "private")])).toEqual([]);
    });

    test("one mirror that cannot be made private does not stop the others", async () => {
      const first = seedRepo("me/a", { mirroredLocation: "me/a" });
      const second = seedRepo("me/b", { mirroredLocation: "me/b" });
      const seen: string[] = [];

      await visibility.refreshTrackedVisibility("user-1", [listed("me/a", "private"), listed("me/b", "private")], {
        onTurnedPrivate: async (row) => {
          seen.push(row.fullName);
          throw new Error("403 Forbidden");
        },
      });

      expect(seen.sort()).toEqual(["me/a", "me/b"]);
      expect(stored(first)).toEqual({ isPrivate: true, visibility: "private" });
      expect(stored(second)).toEqual({ isPrivate: true, visibility: "private" });
    });
  });

  describe("what a listing reports", () => {
    const listedInFull = () => visibility.sourceListedSince("src-gh", Date.now() - 60_000);

    test("a full listing refreshes the rows and counts as listing the source", async () => {
      const app = seedRepo("me/app");
      await visibility.visibilityListener("user-1", source(), config)([listed("me/app", "private")] as any, { complete: true });

      expect(stored(app)).toEqual({ isPrivate: true, visibility: "private" });
      expect(listedInFull()).toBe(true);
    });

    test("a listing that left repositories out refreshes the rows it has, and no more", async () => {
      const app = seedRepo("me/app");
      await visibility.visibilityListener("user-1", source(), config)([listed("me/app", "private")] as any, { complete: false });

      expect(stored(app)).toEqual({ isPrivate: true, visibility: "private" });
      expect(listedInFull()).toBe(false);
    });

    test("only the repositories it names count as confirmed", async () => {
      const app = seedRepo("me/app");
      const other = seedRepo("someone/other");
      await visibility.visibilityListener("user-1", source(), config)([listed("me/app", "public")] as any, { complete: true });

      expect(visibility.visibilityConfirmedRecently(app)).toBe(true);
      // A full listing says nothing about a repository it did not return.
      expect(visibility.visibilityConfirmedRecently(other)).toBe(false);
    });

    test("a confirmation holds for an hour", () => {
      const now = Date.now();
      visibility.noteVisibilityConfirmed("repo-1", now - visibility.VISIBILITY_TRUST_MS + 1000);
      expect(visibility.visibilityConfirmedRecently("repo-1", now)).toBe(true);
      visibility.noteVisibilityConfirmed("repo-1", now - visibility.VISIBILITY_TRUST_MS - 1000);
      expect(visibility.visibilityConfirmedRecently("repo-1", now)).toBe(false);
      expect(visibility.visibilityConfirmedRecently(null, now)).toBe(false);
    });

    test("the mirror of a repository that turned private is made private on the configured destination", async () => {
      seedRepo("me/app", { mirroredLocation: "me/app" });
      await visibility.visibilityListener("user-1", source(), config)([listed("me/app", "private")] as any, { complete: true });

      expect(locked).toEqual([{ fullName: "me/app", location: "me/app", config }]);
    });

    test("a mirror that cannot be made private does not fail the listing", async () => {
      seedRepo("me/app", { mirroredLocation: "me/app" });
      lockError = new Error("destination is down");

      await visibility.visibilityListener("user-1", source(), config)([listed("me/app", "private")] as any, { complete: true });

      expect(locked).toHaveLength(1);
      expect(listedInFull()).toBe(true);
    });

    test("rows without the source's id for the repository take it from the listing", async () => {
      const old = seedRepo("me/old");
      const known = seedRepo("me/known", { sourceRepoId: "2" });
      const recreated = seedRepo("me/recreated", { sourceRepoId: "3" });

      await visibility.reportListedRepositories("user-1", config, [
        listed("me/old", "public", { sourceRepoId: "1" }),
        listed("me/known", "public", { sourceRepoId: "2" }),
        // Deleted and made again under the same name: the row follows the name.
        listed("me/recreated", "public", { sourceRepoId: "30" }),
        listed("me/untracked", "public", { sourceRepoId: "4" }),
      ] as any);

      const ids = Object.fromEntries(
        db
          .select({ id: schema.repositories.id, sourceRepoId: schema.repositories.sourceRepoId })
          .from(schema.repositories)
          .all()
          .map((row) => [row.id, row.sourceRepoId])
      );
      expect(ids).toEqual({ [old]: "1", [known]: "2", [recreated]: "30" });
    });

    test("a starred or an organization listing is reported the same way", async () => {
      const starred = seedRepo("someone/starred", { mirroredLocation: "starred/starred" });

      expect(await visibility.reportListedRepositories("user-1", config, [listed("someone/starred", "private")] as any)).toBe(true);

      expect(stored(starred)).toEqual({ isPrivate: true, visibility: "private" });
      expect(visibility.visibilityConfirmedRecently(starred)).toBe(true);
      expect(locked.map((entry) => entry.location)).toEqual(["starred/starred"]);
      // It is not a listing of the whole source.
      expect(listedInFull()).toBe(false);
    });

    test("a repository archived on its source is stored as archived (#801)", async () => {
      const app = seedRepo("me/app", { isArchived: false });
      const now = new Date();
      const repo: GitRepo = {
        name: "app",
        fullName: "me/app",
        url: "https://github.com/me/app",
        cloneUrl: "https://github.com/me/app.git",
        owner: "me",
        sourceProvider: "github",
        sourceUrl: "https://github.com",
        isPrivate: false,
        isForked: false,
        hasIssues: true,
        isStarred: false,
        isArchived: true,
        size: 1,
        hasLFS: false,
        hasSubmodules: false,
        defaultBranch: "main",
        visibility: "public",
        status: "imported",
        importedAt: now,
        createdAt: now,
        updatedAt: now,
      };

      expect(await visibility.reportListedRepositories("user-1", config, [repo])).toBe(true);

      expect(storedArchived(app)).toBe(true);
    });
  });

  describe("asking whether one repository is private", () => {
    const repository = (fullName: string, overrides: Record<string, unknown> = {}) => ({
      id: `repo-${fullName}`,
      fullName,
      owner: fullName.split("/")[0],
      name: fullName.split("/").pop()!,
      isPrivate: false,
      visibility: "public",
      ...overrides,
    });

    test("a row that says private is believed without a request", async () => {
      seedRepo("me/app", { isPrivate: true, visibility: "private" });
      expect(
        await visibility.checkSourcePrivacy({
          repository: repository("me/app", { isPrivate: true, visibility: "private" }),
          source: source() as any,
          onError: "stored",
        })
      ).toBe(true);
      expect(host.lookups).toEqual([]);
    });

    test("a row refreshed after the caller loaded it is believed too", async () => {
      seedRepo("me/app", { isPrivate: true, visibility: "private" });
      expect(
        await visibility.checkSourcePrivacy({ repository: repository("me/app"), source: source() as any, onError: "stored" })
      ).toBe(true);
      expect(host.lookups).toEqual([]);
    });

    test("a repository a listing named in the last hour is not asked for", async () => {
      seedRepo("me/app");
      await visibility.visibilityListener("user-1", source(), config)([listed("me/app", "public")] as any, { complete: true });

      expect(
        await visibility.checkSourcePrivacy({ repository: repository("me/app"), source: source() as any, onError: "stored" })
      ).toBe(false);
      expect(host.lookups).toEqual([]);
    });

    test("a repository the listing did not name is asked for, however full the listing was", async () => {
      seedRepo("me/app");
      seedRepo("someone/other");
      host.repositories.set("someone/other", listed("someone/other", "internal"));
      await visibility.visibilityListener("user-1", source(), config)([listed("me/app", "public")] as any, { complete: true });

      expect(
        await visibility.checkSourcePrivacy({ repository: repository("someone/other"), source: source() as any, onError: "stored" })
      ).toBe(true);
      expect(host.lookups).toEqual(["someone/other"]);
    });

    test("an answer holds for an hour, so the next sync does not ask again", async () => {
      seedRepo("me/app");
      host.repositories.set("me/app", listed("me/app", "public"));

      for (let sync = 0; sync < 3; sync++) {
        expect(
          await visibility.checkSourcePrivacy({ repository: repository("me/app"), source: source() as any, onError: "stored" })
        ).toBe(false);
      }
      expect(host.lookups).toEqual(["me/app"]);
    });

    test("otherwise the source is asked, and a private answer is stored", async () => {
      const app = seedRepo("me/app");
      host.repositories.set("me/app", listed("me/app", "private"));

      expect(
        await visibility.checkSourcePrivacy({ repository: repository("me/app"), source: source() as any, onError: "stored" })
      ).toBe(true);
      expect(host.lookups).toEqual(["me/app"]);
      expect(stored(app)).toEqual({ isPrivate: true, visibility: "private" });
    });

    test("a subgroup project is asked for by its full path", async () => {
      seedRepo("group/sub/app");
      host.repositories.set("group/sub/app", listed("group/sub/app", "internal"));

      expect(
        await visibility.checkSourcePrivacy({
          // Stored with the top level group as owner.
          repository: repository("group/sub/app", { owner: "group" }),
          source: source({ provider: "gitlab", url: "https://gitlab.com" }) as any,
          onError: "stored",
        })
      ).toBe(true);
      expect(host.lookups).toEqual(["group/sub/app"]);
    });

    test("a public or missing repository stays public", async () => {
      seedRepo("me/app");
      seedRepo("me/gone");
      host.repositories.set("me/app", listed("me/app", "public"));

      for (const name of ["me/app", "me/gone"]) {
        expect(
          await visibility.checkSourcePrivacy({ repository: repository(name), source: source() as any, onError: "stored" })
        ).toBe(false);
      }
      expect(host.lookups).toEqual(["me/app", "me/gone"]);
    });

    test("a missing repository is not trusted for the hour: the next sync asks again", async () => {
      seedRepo("me/gone");
      for (let sync = 0; sync < 2; sync++) {
        expect(
          await visibility.checkSourcePrivacy({ repository: repository("me/gone"), source: source() as any, onError: "stored" })
        ).toBe(false);
      }
      expect(host.lookups).toEqual(["me/gone", "me/gone"]);
    });

    describe("a mirror that still pulls with a token the source has replaced", () => {
      const replacedAt = new Date(Date.now() - 60_000);

      test("a repository the current token cannot find counts as private, without storing it as private", async () => {
        const hidden = seedRepo("me/hidden");
        expect(
          await visibility.checkSourcePrivacy({
            repository: repository("me/hidden"),
            source: source({ tokenChangedAt: replacedAt }) as any,
            onError: "stored",
            mirrorTokenReplaced: true,
          })
        ).toBe(true);
        expect(host.lookups).toEqual(["me/hidden"]);
        // It may just be gone: the row keeps what the source last said.
        expect(stored(hidden)).toEqual({ isPrivate: false, visibility: "public" });
      });

      test("a repository the current token finds public stays public", async () => {
        seedRepo("me/app");
        host.repositories.set("me/app", listed("me/app", "public"));
        expect(
          await visibility.checkSourcePrivacy({
            repository: repository("me/app"),
            source: source({ tokenChangedAt: replacedAt }) as any,
            onError: "stored",
            mirrorTokenReplaced: true,
          })
        ).toBe(false);
      });

      test("a listing from before the token was replaced does not vouch for it", async () => {
        seedRepo("me/app");
        await visibility.visibilityListener("user-1", source(), config)([listed("me/app", "public")] as any, { complete: true });
        // Replaced a moment after that listing, and the repository is hidden now.
        const later = source({ tokenChangedAt: new Date(Date.now() + 60_000) });

        expect(
          await visibility.checkSourcePrivacy({
            repository: repository("me/app"),
            source: later as any,
            onError: "stored",
            mirrorTokenReplaced: true,
          })
        ).toBe(true);
        expect(host.lookups).toEqual(["me/app"]);
      });

      test("a listing made with the current token still counts", async () => {
        seedRepo("me/app");
        await visibility.visibilityListener("user-1", source(), config)([listed("me/app", "public")] as any, { complete: true });

        expect(
          await visibility.checkSourcePrivacy({
            repository: repository("me/app"),
            source: source({ tokenChangedAt: replacedAt }) as any,
            onError: "stored",
            mirrorTokenReplaced: true,
          })
        ).toBe(false);
        expect(host.lookups).toEqual([]);
      });
    });

    test("a source without a token or an API is never asked", async () => {
      seedRepo("me/app");
      for (const row of [source({ token: null }), source({ provider: "git" }), null]) {
        expect(
          await visibility.checkSourcePrivacy({ repository: repository("me/app"), source: row as any, onError: "throw" })
        ).toBe(false);
      }
      expect(host.lookups).toEqual([]);
    });

    test("an unreachable source: a sync goes by the stored value, a new mirror is refused", async () => {
      seedRepo("me/app");
      host.lookupError = new Error("connect ETIMEDOUT");

      expect(
        await visibility.checkSourcePrivacy({ repository: repository("me/app"), source: source() as any, onError: "stored" })
      ).toBe(false);
      await expect(
        visibility.checkSourcePrivacy({ repository: repository("me/app"), source: source() as any, onError: "throw" })
      ).rejects.toThrow("Could not check whether me/app is private on the source: connect ETIMEDOUT");
    });

    test("a rate limit is passed on either way", async () => {
      seedRepo("me/app");
      host.lookupError = rateLimitError();

      for (const onError of ["stored", "throw"] as const) {
        await expect(
          visibility.checkSourcePrivacy({ repository: repository("me/app"), source: source() as any, onError })
        ).rejects.toThrow("API rate limit exceeded");
      }
    });
  });

  describe("many single requests become one listing", () => {
    const names = Array.from({ length: 15 }, (_, index) => `me/repo-${index + 1}`);
    const ask = (fullName: string, extra: Record<string, unknown> = {}) =>
      visibility.checkSourcePrivacy({
        repository: {
          id: `repo-${fullName}`,
          fullName,
          owner: fullName.split("/")[0],
          name: fullName.split("/").pop()!,
          isPrivate: false,
          visibility: "public",
        },
        source: source() as any,
        userId: "user-1",
        config,
        onError: "stored",
        ...extra,
      });

    beforeEach(() => {
      for (const name of names) {
        seedRepo(name, { mirroredLocation: name });
        host.repositories.set(name, listed(name, "public"));
      }
      // The last one turned private.
      host.repositories.set(names[14], listed(names[14], "private"));
      host.everything = names.map((name) => host.repositories.get(name)!);
    });

    test("past ten requests the source is listed once, and the listing answers the rest", async () => {
      const answers: boolean[] = [];
      for (const name of names) answers.push(await ask(name));

      expect(host.lookups).toEqual(names.slice(0, visibility.ASKS_BEFORE_LISTING));
      expect(host.listings).toHaveLength(1);
      expect(host.listings[0].options.includeCollaboratorReposOverride).toBe(true);
      expect(answers.slice(0, 14).every((answer) => answer === false)).toBe(true);
      expect(answers[14]).toBe(true);
      expect(stored(`repo-${names[14]}`)).toEqual({ isPrivate: true, visibility: "private" });
      // The listing made that mirror private itself.
      expect(locked.map((entry) => entry.location)).toEqual([names[14]]);
    });

    test("syncs that run side by side share the one listing", async () => {
      const answers = await Promise.all(names.map((name) => ask(name)));

      expect(host.listings).toHaveLength(1);
      expect(host.lookups).toHaveLength(visibility.ASKS_BEFORE_LISTING);
      expect(answers[14]).toBe(true);
    });

    test("a repository the listing does not name is still asked for, and the source is not listed again", async () => {
      seedRepo("someone/other");
      host.repositories.set("someone/other", listed("someone/other", "private"));
      seedRepo("someone/else");
      for (const name of names) await ask(name);
      host.lookups.length = 0;

      expect(await ask("someone/other")).toBe(true);
      expect(await ask("someone/else")).toBe(false);

      expect(host.lookups).toEqual(["someone/other", "someone/else"]);
      expect(host.listings).toHaveLength(1);
    });

    test("a listing that fails falls back to single requests, and is not tried for every repository", async () => {
      host.listingError = new Error("502 Bad Gateway");

      const answers: boolean[] = [];
      for (const name of names) answers.push(await ask(name));

      expect(host.listings).toHaveLength(1);
      expect(host.lookups).toEqual(names);
      expect(answers[14]).toBe(true);
    });

    test("a rate limit during that listing is passed on", async () => {
      for (const name of names.slice(0, visibility.ASKS_BEFORE_LISTING)) await ask(name);
      host.listingError = rateLimitError();

      await expect(ask(names[10])).rejects.toThrow("API rate limit exceeded");
    });

    test("without the user's config every repository is asked for", async () => {
      for (const name of names) await ask(name, { config: undefined });

      expect(host.listings).toHaveLength(0);
      expect(host.lookups).toEqual(names);
    });

    test("a source that was listed in the last hour is not listed again for this", async () => {
      // A listing that named none of these, such as a token that lost access.
      await visibility.visibilityListener("user-1", source(), config)([] as any, { complete: true });

      for (const name of names) await ask(name);

      expect(host.listings).toHaveLength(0);
      expect(host.lookups).toEqual(names);
    });
  });

  describe("listing the sources before a sync", () => {
    test("every repository the account can reach is listed, with the selection rules off", async () => {
      const app = seedRepo("me/app", { mirroredLocation: "me/app" });
      host.everything = [listed("me/app", "private")];

      await visibility.refreshVisibilityFromSources({ userId: "user-1", config });

      expect(host.listings).toHaveLength(1);
      expect(host.listings[0].options.includeCollaboratorReposOverride).toBe(true);
      expect(host.listings[0].options.includeAllOrgsOverride).toBe(true);
      expect(stored(app)).toEqual({ isPrivate: true, visibility: "private" });
      expect(visibility.sourceListedSince("src-gh", Date.now() - 60_000)).toBe(true);
      // Its mirror is made private right away, not at some later sync.
      expect(locked.map((entry) => entry.location)).toEqual(["me/app"]);
    });

    test("a source the import already listed in this run is not listed twice", async () => {
      const runStarted = Date.now();
      visibility.noteSourceListed("src-gh", runStarted + 5);

      await visibility.refreshVisibilityFromSources({ userId: "user-1", config: {}, since: runStarted });
      expect(host.listings).toHaveLength(0);

      // A listing from before this run does not count.
      visibility.noteSourceListed("src-gh", runStarted - 60_000);
      await visibility.refreshVisibilityFromSources({ userId: "user-1", config: {}, since: runStarted });
      expect(host.listings).toHaveLength(1);
    });

    test("sources that are off, have no token or are plain git hosts are skipped", async () => {
      sourceRows.splice(
        0,
        sourceRows.length,
        source({ id: "off", enabled: false }),
        source({ id: "public-only", token: null }),
        source({ id: "git", provider: "git" }),
        source({ id: "gitlab", provider: "gitlab", url: "https://gitlab.com" })
      );

      await visibility.refreshVisibilityFromSources({ userId: "user-1", config: {} });
      expect(host.listings.map((listing) => listing.source)).toEqual(["gitlab"]);
    });

    test("a source that cannot be listed is skipped, and its repositories are asked for one by one", async () => {
      seedRepo("me/app");
      host.listingError = new Error("502 Bad Gateway");
      host.repositories.set("me/app", listed("me/app", "private"));

      const runStarted = Date.now();
      await visibility.refreshVisibilityFromSources({ userId: "user-1", config: {}, since: runStarted });
      // Tried once in this run, not again.
      await visibility.refreshVisibilityFromSources({ userId: "user-1", config: {}, since: runStarted });
      expect(host.listings).toHaveLength(1);

      expect(
        await visibility.checkSourcePrivacy({
          repository: { id: "repo-me/app", fullName: "me/app", owner: "me", name: "app", isPrivate: false, visibility: "public" },
          source: source() as any,
          onError: "stored",
        })
      ).toBe(true);
      expect(host.lookups).toEqual(["me/app"]);
    });

    test("starred repositories are listed too when they are imported", async () => {
      const starred = seedRepo("someone/starred", { mirroredLocation: "starred/starred" });
      host.starred = [listed("someone/starred", "private")];

      await visibility.refreshVisibilityFromSources({ userId: "user-1", config: {} });
      expect(host.starredListings).toBe(0);
      expect(stored(starred)).toEqual({ isPrivate: false, visibility: "public" });

      visibility.forgetVisibilityChecks();
      await visibility.refreshVisibilityFromSources({
        userId: "user-1",
        config: { githubConfig: { includeStarred: true } } as any,
      });
      expect(host.starredListings).toBe(1);
      expect(stored(starred)).toEqual({ isPrivate: true, visibility: "private" });
      expect(locked.map((entry) => entry.location)).toEqual(["starred/starred"]);
    });

    test("a rate limit stops the listing", async () => {
      host.listingError = rateLimitError();
      await expect(visibility.refreshVisibilityFromSources({ userId: "user-1", config: {} })).rejects.toThrow(
        "API rate limit exceeded"
      );
    });
  });
});

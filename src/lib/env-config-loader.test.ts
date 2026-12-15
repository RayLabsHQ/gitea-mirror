/**
 * The env loader runs on every start once a GitHub or Gitea credential is set
 * through the environment. A true/false variable that is not set must keep
 * what the Configuration page stored. It used to read as false and was saved
 * over it, so topics, issue mirroring, private repositories, the schedule and
 * more turned back off at each restart.
 *
 * Runs against the real schema in an in-memory SQLite database that replaces
 * @/lib/db through mock.module, so the file runs in its own process.
 */
import { beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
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

/** The credentials that make the loader run. */
const CREDENTIALS: Record<string, string> = {
  GITHUB_USERNAME: "octocat",
  GITHUB_TOKEN: "ghp_test",
  GITEA_URL: "https://gitea.example.com",
  GITEA_USERNAME: "mirror",
  GITEA_TOKEN: "gitea_test",
};

/** Every variable a test here sets, cleared before each test. */
const TOUCHED = [
  ...Object.keys(CREDENTIALS),
  "STARRED_MAX_SIZE_MB",
  "GITEA_ADD_TOPICS",
  "MIRROR_ISSUES",
  "PRIVATE_REPOSITORIES",
  "PUBLIC_REPOSITORIES",
  "INCLUDE_PRIVATE",
  "INCLUDE_PUBLIC",
  "SKIP_FORKS",
  "SCHEDULE_ENABLED",
  "SCHEDULE_SKIP_RECENTLY_MIRRORED",
  "GITEA_MIRROR_INTERVAL",
  "SCHEDULE_INTERVAL",
  "SCHEDULE_SYNC_ONLY_CHANGED",
  "DELAY",
  "AUTO_IMPORT_REPOS",
  "CLEANUP_ENABLED",
  "CLEANUP_DELETE_IF_NOT_IN_GITHUB",
  "CLEANUP_DRY_RUN",
  "CLEANUP_ORPHANED_REPO_GRACE_DAYS",
  "MIRROR_STRATEGY",
  "PRESERVE_ORG_STRUCTURE",
  "GITEA_ORGANIZATION",
  "ENVIRONMENT_SEEDING",
  "RELEASE_PRERELEASE_LIMIT",
  "RELEASE_PRERELEASE_ASSET_LIMIT",
  "STARRED_REPOS_MODE",
  "MIRROR_SECURITY_ADVISORIES",
  "MIRROR_DISCUSSIONS",
  "MIRROR_CONTAINER_IMAGES",
  "CONTAINER_IMAGE_LIMIT",
  "CONTAINER_IMAGE_SKIP_TAGS",
  "CONTAINER_IMAGE_KEEP_TAGS",
  "PRUNE_OLD_CONTAINER_IMAGE_TAGS",
  "INCLUDE_ARCHIVED",
  "OWN_REPOS_IN_ORG",
  "ADD_OWNER_TO_MIRROR_NAME",
];

if (isolated) {
  process.env.ENCRYPTION_SECRET ??= "env-config-loader-test-secret-0123456789";
  applyMigrations();
  mock.module("@/lib/db", () => ({ ...schema, db }));
}

const { createDefaultConfig } = isolated
  ? await import("@/lib/utils/config-defaults")
  : ({} as Partial<typeof import("@/lib/utils/config-defaults")>);
const { initializeConfigFromEnv, SEEDED_VARIABLES } = isolated
  ? await import("@/lib/env-config-loader")
  : ({} as Partial<typeof import("@/lib/env-config-loader")>);

async function stored() {
  const rows = await db.select().from(schema.configs).where(eq(schema.configs.userId, "user-1"));
  expect(rows).toHaveLength(1);
  return rows[0] as any;
}

/** Saves what a user would set on the Configuration page. */
async function storeFromConfigurationPage() {
  await createDefaultConfig!({ userId: "user-1" });
  const row = await stored();
  await db
    .update(schema.configs)
    .set({
      githubConfig: { ...row.githubConfig, includePrivate: true, skipForks: true, includeForks: false },
      giteaConfig: { ...row.giteaConfig, addTopics: true, mirrorIssues: true },
      scheduleConfig: { ...row.scheduleConfig, enabled: true, skipRecentlyMirrored: true, autoImport: false },
      cleanupConfig: { ...row.cleanupConfig, enabled: true, deleteIfNotInGitHub: true, dryRun: false },
    })
    .where(eq(schema.configs.userId, "user-1"));
}

if (isolated) {
  describe("env loader true/false variables", () => {
    beforeEach(() => {
      sqlite.run("DELETE FROM sources");
      sqlite.run("DELETE FROM configs");
      sqlite.run("DELETE FROM users");
      sqlite.run("INSERT INTO users (id, email) VALUES ('user-1', 'one@example.com')");
      for (const key of TOUCHED) delete process.env[key];
      Object.assign(process.env, CREDENTIALS);
    });

    test("keep what the Configuration page stored when they are not set", async () => {
      await storeFromConfigurationPage();

      await initializeConfigFromEnv!();

      const row = await stored();
      expect(row.githubConfig).toMatchObject({ includePrivate: true, skipForks: true, includeForks: false });
      expect(row.giteaConfig).toMatchObject({ addTopics: true, mirrorIssues: true });
      expect(row.scheduleConfig).toMatchObject({ enabled: true, skipRecentlyMirrored: true, autoImport: false });
      expect(row.cleanupConfig).toMatchObject({ enabled: true, deleteIfNotInGitHub: true, dryRun: false });
    });

    test("set to false still turn a switch off", async () => {
      await storeFromConfigurationPage();
      process.env.GITEA_ADD_TOPICS = "false";
      process.env.MIRROR_ISSUES = "false";
      process.env.SCHEDULE_ENABLED = "false";
      process.env.AUTO_IMPORT_REPOS = "false";
      process.env.CLEANUP_ENABLED = "false";

      await initializeConfigFromEnv!();

      const row = await stored();
      expect(row.giteaConfig).toMatchObject({ addTopics: false, mirrorIssues: false });
      expect(row.scheduleConfig).toMatchObject({ enabled: false, autoImport: false });
      expect(row.cleanupConfig.enabled).toBe(false);
    });

    test("set to true turn a switch on, in any case", async () => {
      await createDefaultConfig!({ userId: "user-1" });
      process.env.MIRROR_ISSUES = "TRUE";
      process.env.INCLUDE_PRIVATE = "true";

      await initializeConfigFromEnv!();

      const row = await stored();
      expect(row.giteaConfig).toMatchObject({ mirrorIssues: true, mirrorMetadata: true });
      expect(row.githubConfig.includePrivate).toBe(true);
    });

    test("INCLUDE_PRIVATE and INCLUDE_PUBLIC set to false leave those repositories out (#721)", async () => {
      await createDefaultConfig!({ userId: "user-1" });
      expect((await stored()).githubConfig).toMatchObject({ includePrivate: true, includePublic: true });
      process.env.INCLUDE_PRIVATE = "false";
      process.env.INCLUDE_PUBLIC = "false";

      await initializeConfigFromEnv!();

      expect((await stored()).githubConfig).toMatchObject({ includePrivate: false, includePublic: false });
    });

    test("PRIVATE_REPOSITORIES and PUBLIC_REPOSITORIES are ignored, with a line when false (#721)", async () => {
      await createDefaultConfig!({ userId: "user-1" });
      process.env.PRIVATE_REPOSITORIES = "false";
      process.env.PUBLIC_REPOSITORIES = "false";
      const log = spyOn(console, "log");
      try {
        await initializeConfigFromEnv!();
        const lines = log.mock.calls.map((call) => String(call[0]));
        expect(lines.some((line) => line.includes("PRIVATE_REPOSITORIES=false is ignored") && line.includes("INCLUDE_PRIVATE=false"))).toBe(true);
        expect(lines.some((line) => line.includes("PUBLIC_REPOSITORIES=false is ignored") && line.includes("INCLUDE_PUBLIC=false"))).toBe(true);
      } finally {
        log.mockRestore();
      }

      expect((await stored()).githubConfig).toMatchObject({ includePrivate: true, includePublic: true });
    });

    test("an interval variable still switches the schedule on, next to SCHEDULE_ENABLED=false", async () => {
      await createDefaultConfig!({ userId: "user-1" });
      process.env.SCHEDULE_ENABLED = "false";
      process.env.GITEA_MIRROR_INTERVAL = "8h";

      await initializeConfigFromEnv!();

      expect((await stored()).scheduleConfig.enabled).toBe(true);
    });

    test("SCHEDULE_SYNC_ONLY_CHANGED turns change detection off; unset keeps what is stored (#740)", async () => {
      await createDefaultConfig!({ userId: "user-1" });
      await initializeConfigFromEnv!();
      expect((await stored()).scheduleConfig.syncOnlyChanged).toBe(true);

      process.env.SCHEDULE_SYNC_ONLY_CHANGED = "false";
      await initializeConfigFromEnv!();
      expect((await stored()).scheduleConfig.syncOnlyChanged).toBe(false);

      delete process.env.SCHEDULE_SYNC_ONLY_CHANGED;
      await initializeConfigFromEnv!();
      expect((await stored()).scheduleConfig.syncOnlyChanged).toBe(false);
    });

    test("CLEANUP_DELETE_IF_NOT_IN_GITHUB=true switches cleanup on", async () => {
      await createDefaultConfig!({ userId: "user-1" });
      const row = await stored();
      await db
        .update(schema.configs)
        .set({ cleanupConfig: { ...row.cleanupConfig, enabled: false } })
        .where(eq(schema.configs.userId, "user-1"));
      process.env.CLEANUP_DELETE_IF_NOT_IN_GITHUB = "true";

      await initializeConfigFromEnv!();

      expect((await stored()).cleanupConfig).toMatchObject({ enabled: true, deleteIfNotInGitHub: true });
    });

    test("CLEANUP_ORPHANED_REPO_GRACE_DAYS sets the wait; unset or unusable keeps the stored one (#549)", async () => {
      await createDefaultConfig!({ userId: "user-1" });
      const row = await stored();
      await db
        .update(schema.configs)
        .set({ cleanupConfig: { ...row.cleanupConfig, orphanedRepoGraceDays: 3 } })
        .where(eq(schema.configs.userId, "user-1"));

      await initializeConfigFromEnv!();
      expect((await stored()).cleanupConfig.orphanedRepoGraceDays).toBe(3);

      process.env.CLEANUP_ORPHANED_REPO_GRACE_DAYS = "seven";
      await initializeConfigFromEnv!();
      expect((await stored()).cleanupConfig.orphanedRepoGraceDays).toBe(3);

      process.env.CLEANUP_ORPHANED_REPO_GRACE_DAYS = "14";
      await initializeConfigFromEnv!();
      expect((await stored()).cleanupConfig.orphanedRepoGraceDays).toBe(14);
    });

    test("a first start without a stored configuration gets the documented defaults", async () => {
      await initializeConfigFromEnv!();

      const row = await stored();
      expect(row.giteaConfig.addTopics).toBe(true);
      expect(row.scheduleConfig).toMatchObject({ skipRecentlyMirrored: true, autoImport: true });
      expect(row.cleanupConfig).toMatchObject({ deleteIfNotInGitHub: true, dryRun: true });
    });

    test("keep a mirror strategy chosen on the Configuration page", async () => {
      await createDefaultConfig!({ userId: "user-1" });
      const row = await stored();
      await db
        .update(schema.configs)
        .set({ githubConfig: { ...row.githubConfig, mirrorStrategy: "mixed" } })
        .where(eq(schema.configs.userId, "user-1"));
      process.env.GITEA_ORGANIZATION = "github-mirrors";

      await initializeConfigFromEnv!();

      expect((await stored()).githubConfig.mirrorStrategy).toBe("mixed");
    });

    test("work out the strategy as before when it is set or nothing is stored", async () => {
      process.env.GITEA_ORGANIZATION = "github-mirrors";
      await initializeConfigFromEnv!();
      expect((await stored()).githubConfig.mirrorStrategy).toBe("single-org");

      process.env.PRESERVE_ORG_STRUCTURE = "true";
      await initializeConfigFromEnv!();
      expect((await stored()).githubConfig.mirrorStrategy).toBe("preserve");

      process.env.MIRROR_STRATEGY = "flat-user";
      await initializeConfigFromEnv!();
      expect((await stored()).githubConfig.mirrorStrategy).toBe("flat-user");
    });

    test("OWN_REPOS_IN_ORG sets where Preserve puts your own repositories, and unset keeps what is stored (#752)", async () => {
      await initializeConfigFromEnv!();
      expect((await stored()).githubConfig.ownReposInOrg).toBe(false);

      process.env.OWN_REPOS_IN_ORG = "true";
      await initializeConfigFromEnv!();
      expect((await stored()).githubConfig.ownReposInOrg).toBe(true);

      delete process.env.OWN_REPOS_IN_ORG;
      await initializeConfigFromEnv!();
      expect((await stored()).githubConfig.ownReposInOrg).toBe(true);

      process.env.OWN_REPOS_IN_ORG = "false";
      await initializeConfigFromEnv!();
      expect((await stored()).githubConfig.ownReposInOrg).toBe(false);
    });

    test("ADD_OWNER_TO_MIRROR_NAME is seeded, and unset keeps the stored value", async () => {
      expect(SEEDED_VARIABLES).toContain("ADD_OWNER_TO_MIRROR_NAME");

      process.env.ADD_OWNER_TO_MIRROR_NAME = "true";
      await initializeConfigFromEnv!();
      expect((await stored()).githubConfig.addOwnerToMirrorName).toBe(true);

      delete process.env.ADD_OWNER_TO_MIRROR_NAME;
      await initializeConfigFromEnv!();
      expect((await stored()).githubConfig.addOwnerToMirrorName).toBe(true);

      process.env.ADD_OWNER_TO_MIRROR_NAME = "false";
      await initializeConfigFromEnv!();
      expect((await stored()).githubConfig.addOwnerToMirrorName).toBe(false);
    });

    test("RELEASE_PRERELEASE_LIMIT stores 0 as a value, and unset keeps what is stored (#560)", async () => {
      await initializeConfigFromEnv!();
      expect((await stored()).giteaConfig.prereleaseLimit).toBeNull();

      process.env.RELEASE_PRERELEASE_LIMIT = "0";
      await initializeConfigFromEnv!();
      expect((await stored()).giteaConfig.prereleaseLimit).toBe(0);

      delete process.env.RELEASE_PRERELEASE_LIMIT;
      await initializeConfigFromEnv!();
      expect((await stored()).giteaConfig.prereleaseLimit).toBe(0);

      process.env.RELEASE_PRERELEASE_LIMIT = "3";
      await initializeConfigFromEnv!();
      expect((await stored()).giteaConfig.prereleaseLimit).toBe(3);
    });

    test("RELEASE_PRERELEASE_ASSET_LIMIT stores 0 as a value, and unset keeps what is stored (#588)", async () => {
      await initializeConfigFromEnv!();
      expect((await stored()).giteaConfig.prereleaseAssetLimit).toBeNull();

      process.env.RELEASE_PRERELEASE_ASSET_LIMIT = "0";
      await initializeConfigFromEnv!();
      expect((await stored()).giteaConfig.prereleaseAssetLimit).toBe(0);

      delete process.env.RELEASE_PRERELEASE_ASSET_LIMIT;
      await initializeConfigFromEnv!();
      expect((await stored()).giteaConfig.prereleaseAssetLimit).toBe(0);

      process.env.RELEASE_PRERELEASE_ASSET_LIMIT = "3";
      await initializeConfigFromEnv!();
      expect((await stored()).giteaConfig.prereleaseAssetLimit).toBe(3);
    });

    test("STARRED_MAX_SIZE_MB sets the limit, unset keeps what is stored and 0 clears it (#637)", async () => {
      await initializeConfigFromEnv!();
      expect((await stored()).githubConfig.starredMaxSizeMb).toBeNull();

      process.env.STARRED_MAX_SIZE_MB = "500";
      await initializeConfigFromEnv!();
      expect((await stored()).githubConfig.starredMaxSizeMb).toBe(500);

      delete process.env.STARRED_MAX_SIZE_MB;
      await initializeConfigFromEnv!();
      expect((await stored()).githubConfig.starredMaxSizeMb).toBe(500);

      process.env.STARRED_MAX_SIZE_MB = "0";
      await initializeConfigFromEnv!();
      expect((await stored()).githubConfig.starredMaxSizeMb).toBeNull();
    });

    test("a STARRED_MAX_SIZE_MB that is not a number keeps the saved limit (#637)", async () => {
      process.env.STARRED_MAX_SIZE_MB = "500";
      await initializeConfigFromEnv!();
      expect((await stored()).githubConfig.starredMaxSizeMb).toBe(500);

      const warn = console.warn;
      const warnings: string[] = [];
      console.warn = (...args: unknown[]) => { warnings.push(args.map(String).join(" ")); };
      try {
        process.env.STARRED_MAX_SIZE_MB = "200MB";
        await initializeConfigFromEnv!();
      } finally {
        console.warn = warn;
      }
      expect((await stored()).githubConfig.starredMaxSizeMb).toBe(500);
      expect(warnings.some((line) => line.includes('STARRED_MAX_SIZE_MB="200MB"'))).toBe(true);

      process.env.STARRED_MAX_SIZE_MB = "";
      await initializeConfigFromEnv!();
      expect((await stored()).githubConfig.starredMaxSizeMb).toBeNull();
    });

    test("STARRED_REPOS_MODE accepts follow-strategy and ignores an unknown value (#551)", async () => {
      process.env.STARRED_REPOS_MODE = "follow-strategy";
      await initializeConfigFromEnv!();
      expect((await stored()).githubConfig.starredReposMode).toBe("follow-strategy");

      process.env.STARRED_REPOS_MODE = "sideways";
      await initializeConfigFromEnv!();
      expect((await stored()).githubConfig.starredReposMode).toBe("follow-strategy");
    });

    test("MIRROR_SECURITY_ADVISORIES turns the advisories and the metadata switch on, and unset keeps what is stored (#561)", async () => {
      await initializeConfigFromEnv!();
      expect((await stored()).giteaConfig.mirrorSecurityAdvisories).toBe(false);

      process.env.MIRROR_SECURITY_ADVISORIES = "true";
      await initializeConfigFromEnv!();
      expect((await stored()).giteaConfig).toMatchObject({ mirrorSecurityAdvisories: true, mirrorMetadata: true });

      delete process.env.MIRROR_SECURITY_ADVISORIES;
      await initializeConfigFromEnv!();
      expect((await stored()).giteaConfig.mirrorSecurityAdvisories).toBe(true);
    });

    test("MIRROR_DISCUSSIONS turns discussions and the metadata switch on, and unset keeps what is stored (#632)", async () => {
      await initializeConfigFromEnv!();
      expect((await stored()).giteaConfig.mirrorDiscussions).toBe(false);

      process.env.MIRROR_DISCUSSIONS = "true";
      await initializeConfigFromEnv!();
      expect((await stored()).giteaConfig).toMatchObject({ mirrorDiscussions: true, mirrorMetadata: true });

      delete process.env.MIRROR_DISCUSSIONS;
      await initializeConfigFromEnv!();
      expect((await stored()).giteaConfig.mirrorDiscussions).toBe(true);
    });

    test("the container image variables set their settings, and unset or unusable ones keep what is stored (#633)", async () => {
      await initializeConfigFromEnv!();
      expect((await stored()).giteaConfig).toMatchObject({
        mirrorContainerImages: false,
        containerImageLimit: 3,
        containerImageSkipTags: [],
        containerImageKeepTags: ["latest"],
        pruneOldContainerImageTags: false,
      });

      process.env.MIRROR_CONTAINER_IMAGES = "true";
      process.env.CONTAINER_IMAGE_LIMIT = "0";
      process.env.CONTAINER_IMAGE_SKIP_TAGS = "pr-*, /^v\\d{1,3}-rc/";
      process.env.CONTAINER_IMAGE_KEEP_TAGS = "latest, stable edge";
      process.env.PRUNE_OLD_CONTAINER_IMAGE_TAGS = "true";
      await initializeConfigFromEnv!();
      expect((await stored()).giteaConfig).toMatchObject({
        mirrorContainerImages: true,
        containerImageLimit: 0,
        containerImageSkipTags: ["pr-*", "/^v\\d{1,3}-rc/"],
        containerImageKeepTags: ["latest", "stable", "edge"],
        pruneOldContainerImageTags: true,
      });

      for (const key of [
        "MIRROR_CONTAINER_IMAGES",
        "CONTAINER_IMAGE_SKIP_TAGS",
        "CONTAINER_IMAGE_KEEP_TAGS",
        "PRUNE_OLD_CONTAINER_IMAGE_TAGS",
      ])
        delete process.env[key];
      process.env.CONTAINER_IMAGE_LIMIT = "lots";
      await initializeConfigFromEnv!();
      expect((await stored()).giteaConfig).toMatchObject({
        mirrorContainerImages: true,
        containerImageLimit: 0,
        containerImageSkipTags: ["pr-*", "/^v\\d{1,3}-rc/"],
        containerImageKeepTags: ["latest", "stable", "edge"],
      });
    });
  });

  describe("ENVIRONMENT_SEEDING (#541)", () => {
    beforeEach(async () => {
      sqlite.run("DELETE FROM sources");
      sqlite.run("DELETE FROM configs");
      sqlite.run("DELETE FROM users");
      sqlite.run("INSERT INTO users (id, email) VALUES ('user-1', 'one@example.com')");
      for (const key of TOUCHED) delete process.env[key];
      await createDefaultConfig!({ userId: "user-1" });
    });

    test("without a connection variable, nothing is copied by default", async () => {
      process.env.AUTO_IMPORT_REPOS = "false";

      await initializeConfigFromEnv!();

      expect((await stored()).scheduleConfig.autoImport).not.toBe(false);
    });

    test("true copies settings without a connection variable and keeps the stored connection", async () => {
      const before = await stored();
      process.env.ENVIRONMENT_SEEDING = "TRUE";
      process.env.AUTO_IMPORT_REPOS = "false";

      await initializeConfigFromEnv!();

      const row = await stored();
      expect(row.scheduleConfig.autoImport).toBe(false);
      expect(row.githubConfig.owner).toBe(before.githubConfig.owner);
      expect(row.githubConfig.token).toBe(before.githubConfig.token);
      expect(row.giteaConfig.url).toBe(before.giteaConfig.url);
      expect(row.giteaConfig.token).toBe(before.giteaConfig.token);
      expect(row.giteaConfig.defaultOwner).toBe(before.giteaConfig.defaultOwner);
      const sources = await db.select().from(schema.sources).where(eq(schema.sources.userId, "user-1"));
      expect(sources).toHaveLength(0);
    });

    test("false copies nothing, even with the connection variables set", async () => {
      Object.assign(process.env, CREDENTIALS);
      process.env.ENVIRONMENT_SEEDING = "false";
      process.env.AUTO_IMPORT_REPOS = "false";

      await initializeConfigFromEnv!();

      const row = await stored();
      expect(row.scheduleConfig.autoImport).not.toBe(false);
      expect(row.githubConfig.owner).not.toBe("octocat");
      expect(row.giteaConfig.defaultOwner).not.toBe("mirror");
    });

    test("any other value is ignored and the connection variables decide", async () => {
      process.env.ENVIRONMENT_SEEDING = "1";
      process.env.AUTO_IMPORT_REPOS = "false";

      await initializeConfigFromEnv!();
      expect((await stored()).scheduleConfig.autoImport).not.toBe(false);

      Object.assign(process.env, CREDENTIALS);
      await initializeConfigFromEnv!();
      expect((await stored()).scheduleConfig.autoImport).toBe(false);
    });
  });
  describe("apply only what changed since the last start", () => {
    beforeEach(() => {
      sqlite.run("DELETE FROM sources");
      sqlite.run("DELETE FROM configs");
      sqlite.run("DELETE FROM users");
      sqlite.run("INSERT INTO users (id, email) VALUES ('user-1', 'one@example.com')");
      for (const key of TOUCHED) delete process.env[key];
      Object.assign(process.env, CREDENTIALS);
    });

    /** What a user changes on the Configuration page, straight into the stored row. */
    async function changeOnConfigurationPage(change: (row: any) => Record<string, unknown>) {
      await db.update(schema.configs).set(change(await stored())).where(eq(schema.configs.userId, "user-1"));
    }

    test("a restart keeps a change made on the Configuration page", async () => {
      process.env.AUTO_IMPORT_REPOS = "false";
      await initializeConfigFromEnv!();
      expect((await stored()).scheduleConfig.autoImport).toBe(false);

      await changeOnConfigurationPage((row) => ({
        scheduleConfig: { ...row.scheduleConfig, autoImport: true },
        githubConfig: { ...row.githubConfig, token: "token-saved-on-the-page", owner: "someone-else" },
      }));
      await initializeConfigFromEnv!();

      const row = await stored();
      expect(row.scheduleConfig.autoImport).toBe(true);
      expect(row.githubConfig).toMatchObject({ token: "token-saved-on-the-page", owner: "someone-else" });
    });

    test("a variable whose value changed applies once", async () => {
      process.env.AUTO_IMPORT_REPOS = "false";
      process.env.GITEA_ORGANIZATION = "mirrors";
      await initializeConfigFromEnv!();
      await changeOnConfigurationPage((row) => ({
        scheduleConfig: { ...row.scheduleConfig, autoImport: true },
        githubConfig: { ...row.githubConfig, defaultOrg: "picked-on-the-page" },
      }));

      process.env.AUTO_IMPORT_REPOS = "FALSE";
      await initializeConfigFromEnv!();
      let row = await stored();
      expect(row.scheduleConfig.autoImport).toBe(false);
      expect(row.githubConfig.defaultOrg).toBe("picked-on-the-page");

      await changeOnConfigurationPage((row) => ({ scheduleConfig: { ...row.scheduleConfig, autoImport: true } }));
      await initializeConfigFromEnv!();
      row = await stored();
      expect(row.scheduleConfig.autoImport).toBe(true);
    });

    test("removing a variable changes nothing, and setting it again applies it", async () => {
      process.env.INCLUDE_ARCHIVED = "false";
      await initializeConfigFromEnv!();
      expect(Object.keys((await stored()).envApplied)).toContain("INCLUDE_ARCHIVED");

      delete process.env.INCLUDE_ARCHIVED;
      await initializeConfigFromEnv!();
      let row = await stored();
      expect(row.githubConfig.includeArchived).toBe(false);
      expect(Object.keys(row.envApplied)).not.toContain("INCLUDE_ARCHIVED");

      await changeOnConfigurationPage((row) => ({ githubConfig: { ...row.githubConfig, includeArchived: true } }));
      process.env.INCLUDE_ARCHIVED = "false";
      await initializeConfigFromEnv!();
      row = await stored();
      expect(row.githubConfig.includeArchived).toBe(false);
    });

    test("a configuration from before the record applies every set variable once", async () => {
      await createDefaultConfig!({ userId: "user-1" });
      expect((await stored()).envApplied).toBeNull();
      process.env.INCLUDE_ARCHIVED = "false";

      await initializeConfigFromEnv!();
      expect((await stored()).githubConfig.includeArchived).toBe(false);

      await changeOnConfigurationPage((row) => ({ githubConfig: { ...row.githubConfig, includeArchived: true } }));
      await initializeConfigFromEnv!();
      expect((await stored()).githubConfig.includeArchived).toBe(true);
    });

    test("stores a keyed fingerprint of each value, never the value or its plain SHA-256", async () => {
      await initializeConfigFromEnv!();
      const raw = sqlite.query("SELECT env_applied FROM configs WHERE user_id = 'user-1'").get() as { env_applied: string };
      expect(raw.env_applied).not.toContain("ghp_test");
      const applied = JSON.parse(raw.env_applied);
      expect(Object.keys(applied).sort()).toEqual(Object.keys(CREDENTIALS).sort());
      expect(applied.GITHUB_TOKEN).toMatch(/^[0-9a-f]{64}$/);
      expect(applied.GITHUB_TOKEN).not.toBe(new Bun.CryptoHasher("sha256").update("ghp_test").digest("hex"));
    });

    test("an unchanged interval leaves a schedule turned off on the page off, and a new one turns it on", async () => {
      process.env.GITEA_MIRROR_INTERVAL = "8h";
      await initializeConfigFromEnv!();
      expect((await stored()).scheduleConfig.enabled).toBe(true);

      await changeOnConfigurationPage((row) => ({ scheduleConfig: { ...row.scheduleConfig, enabled: false } }));
      await initializeConfigFromEnv!();
      expect((await stored()).scheduleConfig.enabled).toBe(false);

      process.env.GITEA_MIRROR_INTERVAL = "12h";
      await initializeConfigFromEnv!();
      expect((await stored()).scheduleConfig).toMatchObject({ enabled: true, interval: "12h" });
    });

    test("variables read together apply together when one of them changes", async () => {
      process.env.SCHEDULE_INTERVAL = "4h";
      process.env.GITEA_MIRROR_INTERVAL = "8h";
      await initializeConfigFromEnv!();
      expect((await stored()).scheduleConfig.interval).toBe("4h");

      // SCHEDULE_INTERVAL still wins over GITEA_MIRROR_INTERVAL, unchanged or not.
      process.env.GITEA_MIRROR_INTERVAL = "12h";
      await initializeConfigFromEnv!();
      expect((await stored()).scheduleConfig.interval).toBe("4h");

      process.env.GITEA_ORGANIZATION = "mirrors";
      await initializeConfigFromEnv!();
      await changeOnConfigurationPage((row) => ({ githubConfig: { ...row.githubConfig, mirrorStrategy: "flat-user" } }));
      process.env.PRESERVE_ORG_STRUCTURE = "false";
      await initializeConfigFromEnv!();
      expect((await stored()).githubConfig.mirrorStrategy).toBe("single-org");
    });

    test("a changed token recreates a deleted source with the stored username", async () => {
      await initializeConfigFromEnv!();
      sqlite.run("DELETE FROM sources");

      process.env.GITHUB_TOKEN = "ghp_rotated";
      await initializeConfigFromEnv!();

      const sources = await db.select().from(schema.sources).where(eq(schema.sources.userId, "user-1"));
      expect(sources).toHaveLength(1);
      expect(sources[0]).toMatchObject({ provider: "github", username: "octocat" });
    });

    test("SEEDED_VARIABLES lists every variable the parser reads", () => {
      const source = readFileSync(join(process.cwd(), "src/lib/env-config-loader.ts"), "utf8");
      const start = source.indexOf("function parseEnvConfig(");
      const body = source.slice(start, source.indexOf("\n}\n", start));
      const read = new Set<string>();
      for (const match of body.matchAll(/(?<![.\w])env\.([A-Z][A-Z0-9_]+)/g)) read.add(match[1]);
      for (const call of body.matchAll(/\b(?:envFlag(?:Any)?|envNonNegativeInt)\(([^)]*)\)/g)) {
        for (const name of call[1].matchAll(/["'`]([A-Z][A-Z0-9_]+)["'`]/g)) read.add(name[1]);
      }
      expect(read.size).toBeGreaterThan(80);
      const listed = SEEDED_VARIABLES!.filter((name) => !name.startsWith("PRE_SYNC_BACKUP_"));
      expect([...read].sort()).toEqual([...listed].sort());
    });
  });
}

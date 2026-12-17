/**
 * The name a move with "Use the source name" gives a mirror (#800): with
 * ADD_OWNER_TO_MIRROR_NAME on, the one a new mirror would get, source owner
 * included. The scan reads the real schema in an in-memory SQLite database
 * that replaces @/lib/db through mock.module, so the file runs in its own
 * process.
 */
import { beforeEach, describe, expect, mock, test } from "bun:test";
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

if (isolated) {
  applyMigrations();
  mock.module("@/lib/db", () => ({ ...schema, db }));
}

const { scanUserPlacement } = isolated
  ? await import("./mirror-placement-service")
  : ({} as typeof import("./mirror-placement-service"));

const config = (addOwnerToMirrorName: boolean) =>
  ({
    githubConfig: {
      owner: "me",
      addOwnerToMirrorName,
      starredDuplicateStrategy: "prefix",
      starredReposMode: "dedicated-org",
      starredReposOrg: "mirror",
    },
    giteaConfig: { url: "https://gitea.example.com", defaultOwner: "me" },
  }) as any;

describe.skipIf(!isolated)("the name a placement rename targets (#800)", () => {
  beforeEach(async () => {
    for (const table of ["repositories", "sources", "configs", "users"]) sqlite.run(`DELETE FROM ${table}`);
    sqlite.run(`INSERT INTO users (id, email) VALUES ('user-1', 'user-1@example.com')`);
    await db.insert(schema.configs).values({
      id: "config-1",
      userId: "user-1",
      name: "Default",
      isActive: true,
      githubConfig: config(true).githubConfig,
      giteaConfig: config(true).giteaConfig,
      scheduleConfig: {} as any,
      cleanupConfig: {} as any,
    });
    await db.insert(schema.sources).values({
      id: "src-1",
      userId: "user-1",
      name: "GitHub (me)",
      provider: "github",
      url: "https://github.com",
      username: "me",
    } as any);
    await db.insert(schema.repositories).values({
      id: "repo-widget",
      userId: "user-1",
      configId: "config-1",
      sourceId: "src-1",
      sourceProvider: "github",
      sourceUrl: "https://github.com",
      name: "widget",
      fullName: "OctoOrg/widget",
      normalizedFullName: "octoorg/widget",
      url: "https://github.com/OctoOrg/widget",
      cloneUrl: "https://github.com/OctoOrg/widget.git",
      owner: "OctoOrg",
      isStarred: true,
      defaultBranch: "main",
      status: "mirrored",
      mirroredLocation: "old/widget",
    } as any);
  });

  test("scanUserPlacement gives a starred repository in the starred organization the owner-added name", async () => {
    let scan = await scanUserPlacement("user-1", config(true));
    expect(scan.candidates.map((c) => `${c.target.owner}/${c.desiredName}`)).toEqual(["mirror/OctoOrg-widget"]);
    expect(scan.candidates[0].desiredName).toBe("OctoOrg-widget");

    scan = await scanUserPlacement("user-1", config(false));
    expect(scan.candidates[0].desiredName).toBe("widget");
  });

  test("a row that matches no source falls back to the configured owner", async () => {
    sqlite.run(`DELETE FROM repositories`);
    // No source has this id, provider and URL, so mirror creation refuses the
    // row; the scan takes the configured owner as the source account, so the
    // configured owner's own repository keeps its name.
    await db.insert(schema.repositories).values({
      id: "repo-own-widget",
      userId: "user-1",
      configId: "config-1",
      sourceId: null,
      sourceProvider: "github",
      sourceUrl: "https://github.example.com",
      name: "widget",
      fullName: "me/widget",
      normalizedFullName: "me/widget",
      url: "https://github.example.com/me/widget",
      cloneUrl: "https://github.example.com/me/widget.git",
      owner: "me",
      isStarred: true,
      defaultBranch: "main",
      status: "mirrored",
      mirroredLocation: "old/widget",
    } as any);

    const scan = await scanUserPlacement("user-1", config(true));
    expect(scan.candidates.map((c) => `${c.target.owner}/${c.desiredName}`)).toEqual(["mirror/widget"]);
  });
});

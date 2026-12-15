/**
 * Whether another row already records a mirror location (#800). Adopting an
 * existing mirror is refused when another repository of the same user
 * records that place. The check runs against the real schema in an in-memory
 * SQLite database that replaces @/lib/db through mock.module, so the file
 * runs in its own process.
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

const { isMirroredLocationClaimedInDb } = isolated
  ? await import("./gitea")
  : ({} as typeof import("./gitea"));

/** A widget row of the given user that records the given mirror location. */
async function insertWidget(id: string, userId: string, fullName: string, mirroredLocation: string) {
  const [owner, name] = fullName.split("/");
  await db.insert(schema.repositories).values({
    id,
    userId,
    configId: `config-${userId}`,
    sourceProvider: "github",
    sourceUrl: "https://github.com",
    name,
    fullName,
    normalizedFullName: fullName.toLowerCase(),
    url: `https://github.com/${fullName}`,
    cloneUrl: `https://github.com/${fullName}.git`,
    owner,
    defaultBranch: "main",
    status: "mirrored",
    mirroredLocation,
  } as any);
}

describe.skipIf(!isolated)("a mirror location another row records (#800)", () => {
  beforeEach(async () => {
    for (const table of ["repositories", "configs", "users"]) sqlite.run(`DELETE FROM ${table}`);
    for (const userId of ["user-1", "user-2"]) {
      sqlite.run(`INSERT INTO users (id, email) VALUES ('${userId}', '${userId}@example.com')`);
      await db.insert(schema.configs).values({
        id: `config-${userId}`,
        userId,
        name: "Default",
        isActive: true,
        githubConfig: { owner: "me" } as any,
        giteaConfig: { url: "https://gitea.example.com", defaultOwner: "me" } as any,
        scheduleConfig: {} as any,
        cleanupConfig: {} as any,
      });
    }
  });

  test("is claimed when another repository of the same user records it, in any case", async () => {
    await insertWidget("repo-fork", "user-1", "me/widget", "Mirror/OctoOrg-Widget");

    expect(
      await isMirroredLocationClaimedInDb({
        userId: "user-1",
        candidateLocation: "mirror/octoorg-widget",
        excludeFullName: "OctoOrg/widget",
      })
    ).toBe(true);
  });

  test("is not claimed by the repository's own row", async () => {
    await insertWidget("repo-widget", "user-1", "OctoOrg/widget", "Mirror/OctoOrg-Widget");

    expect(
      await isMirroredLocationClaimedInDb({
        userId: "user-1",
        candidateLocation: "mirror/octoorg-widget",
        excludeFullName: "OctoOrg/widget",
      })
    ).toBe(false);
  });

  test("is not claimed by a row of another user", async () => {
    await insertWidget("repo-other", "user-2", "me/widget", "Mirror/OctoOrg-Widget");

    expect(
      await isMirroredLocationClaimedInDb({
        userId: "user-1",
        candidateLocation: "mirror/octoorg-widget",
        excludeFullName: "OctoOrg/widget",
      })
    ).toBe(false);
  });
});

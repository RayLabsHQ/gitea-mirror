/**
 * Repositories of a blocked organization (#714) are held back from scheduled
 * passes and from the routes that mirror or sync picked repositories.
 *
 * Runs against the real schema in an in-memory SQLite database that replaces
 * @/lib/db through mock.module, so the file runs in its own process.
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

const BLOCKED =
  "acme on the source now belongs to a different account, and the organization's own account (id 1) no longer exists. " +
  "Nothing is imported for it. Remove it, or add the new account if you want it.";

if (isolated) {
  const folder = join(process.cwd(), "drizzle");
  const journal = JSON.parse(readFileSync(join(folder, "meta", "_journal.json"), "utf8")) as {
    entries: { tag: string }[];
  };
  for (const entry of journal.entries) {
    for (const statement of readFileSync(join(folder, `${entry.tag}.sql`), "utf8").split("--> statement-breakpoint")) {
      if (statement.trim()) sqlite.run(statement);
    }
  }
  sqlite.run("INSERT INTO users (id, email, username, name) VALUES ('u1', 'u1@example.com', 'u1', 'User')");
  sqlite.run(
    "INSERT INTO configs (id, user_id, name, is_active, github_config, gitea_config, schedule_config, cleanup_config) " +
      "VALUES ('cfg-1', 'u1', 'Default', 1, '{}', '{}', '{}', '{}')"
  );
  mock.module("@/lib/db", () => ({ ...schema, db }));
}

async function insertOrganization(name: string, status: typeof schema.organizations.$inferInsert["status"], errorMessage: string | null) {
  await db.insert(schema.organizations).values({
    id: `org-${name}`,
    userId: "u1",
    configId: "cfg-1",
    name,
    normalizedName: name.toLowerCase(),
    avatarUrl: "",
    status,
    errorMessage,
  });
}

const row = (fullName: string, organization: string | null) => ({ fullName, organization });

describe.skipIf(!isolated)("organization block", () => {
  beforeEach(async () => {
    await db.delete(schema.organizations);
    await insertOrganization("Acme", "failed", BLOCKED);
    // Failed for another reason: not a block, so its repositories still run.
    await insertOrganization("Other", "failed", "Failed to create organization Other: 500");
  });

  test("a scheduled pass drops only the blocked organization's repositories", async () => {
    const { withoutBlockedOrganizations } = await import("./organization-block");
    const rows = [row("acme/tool", "acme"), row("Other/app", "Other"), row("me/personal", null)];

    const kept = await withoutBlockedOrganizations(rows, "u1", "sync");

    expect(kept.map((r) => r.fullName)).toEqual(["Other/app", "me/personal"]);
  });

  test("picked repositories outside blocked organizations come back unchanged", async () => {
    const { holdBackBlockedRepositories } = await import("./organization-block");
    const rows = [row("Other/app", "Other"), row("me/personal", null)];

    expect(await holdBackBlockedRepositories(rows, "u1", "Sync")).toBe(rows);
  });

  test("a mixed pick keeps the repositories that may run", async () => {
    const { holdBackBlockedRepositories } = await import("./organization-block");

    const kept = await holdBackBlockedRepositories([row("Acme/tool", "Acme"), row("me/personal", null)], "u1", "Mirror");

    expect(Array.isArray(kept)).toBe(true);
    expect((kept as { fullName: string }[]).map((r) => r.fullName)).toEqual(["me/personal"]);
  });

  test("a pick of only blocked repositories answers 409 with the reason", async () => {
    const { holdBackBlockedRepositories } = await import("./organization-block");

    const result = await holdBackBlockedRepositories([row("acme/tool", "acme"), row("acme/lib", "acme")], "u1", "Retry");

    expect(result).toBeInstanceOf(Response);
    const response = result as Response;
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ success: false, error: BLOCKED, message: BLOCKED });
  });

  test("once the block clears the repositories run again", async () => {
    const { holdBackBlockedRepositories } = await import("./organization-block");
    await db.delete(schema.organizations);
    await insertOrganization("Acme", "mirrored", null);
    const rows = [row("acme/tool", "acme")];

    expect(await holdBackBlockedRepositories(rows, "u1", "Sync")).toBe(rows);
  });
});

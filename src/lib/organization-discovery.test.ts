/**
 * Organization re-discovery for both kinds of rows: an organization lists the
 * organization's repositories, and a user account added like one (#644)
 * lists the repositories it owns, which then belong to it the way an
 * organization's do.
 *
 * Runs against the real schema in an in-memory SQLite database that replaces
 * @/lib/db through mock.module, so the file runs in its own process.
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

const source = {
  id: "src-1",
  userId: "u1",
  name: "GitHub",
  provider: "github",
  url: "https://github.com",
  username: "me",
  token: "",
  enabled: true,
};

/** The listing calls the fake provider saw. */
const calls: string[] = [];

function listed(owner: string, name: string): GitRepo {
  return {
    name,
    fullName: `${owner}/${name}`,
    url: `https://github.com/${owner}/${name}`,
    cloneUrl: `https://github.com/${owner}/${name}.git`,
    owner,
    // GitHub names no organization for a user's repositories.
    organization: owner === "acme" ? "acme" : undefined,
    isPrivate: false,
    isForked: false,
    hasIssues: true,
    isStarred: false,
    isArchived: false,
    size: 1,
    hasLFS: false,
    hasSubmodules: false,
    defaultBranch: "main",
    visibility: "public",
    status: "imported",
    sourceProvider: "github",
    sourceUrl: "https://github.com",
    createdAt: new Date(),
    updatedAt: new Date(),
  } as GitRepo;
}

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

  // Copy the real exports before mocking: mock.module patches the namespace.
  const realProviders = { ...(await import("@/lib/source-providers")) };
  const realSources = { ...(await import("@/lib/sources")) };
  const realNotifications = { ...(await import("@/lib/notification-service")) };
  const realVisibility = { ...(await import("@/lib/source-visibility")) };
  mock.module("@/lib/db", () => ({ ...schema, db }));
  mock.module("@/lib/sources", () => ({ ...realSources, listSources: async () => [source] }));
  mock.module("@/lib/notification-service", () => ({
    ...realNotifications,
    triggerNewRepositoriesNotification: async () => undefined,
  }));
  mock.module("@/lib/source-visibility", () => ({
    ...realVisibility,
    reportListedRepositories: async () => undefined,
  }));
  mock.module("@/lib/source-providers", () => ({
    ...realProviders,
    createSourceProviderFromSource: () => ({
      listOrganizationRepositories: async (name: string) => {
        calls.push(`org:${name}`);
        return [listed("acme", "tool")];
      },
      listUserRepositories: async (name: string) => {
        calls.push(`user:${name}`);
        return [listed("octocat", "Hello-World"), listed("octocat", "Spoon-Knife")];
      },
    }),
  }));
}

async function insertOrganization(id: string, name: string, kind: "organization" | "user") {
  await db.insert(schema.organizations).values({
    id,
    userId: "u1",
    configId: "cfg-1",
    name,
    normalizedName: name.toLowerCase(),
    avatarUrl: "",
    kind,
    sourceId: "src-1",
    isIncluded: true,
    status: "imported",
  });
  const [row] = await db.select().from(schema.organizations).where(eq(schema.organizations.id, id));
  return row;
}

describe.skipIf(!isolated)("rediscoverRepositoriesForOrganization", () => {
  beforeEach(() => {
    sqlite.run("DELETE FROM repositories");
    sqlite.run("DELETE FROM organizations");
    calls.length = 0;
  });

  test("a user account lists the repositories it owns, and they belong to it (#644)", async () => {
    const { rediscoverRepositoriesForOrganization } = await import("./organization-discovery");
    const user = await insertOrganization("org-user", "octocat", "user");

    const result = await rediscoverRepositoriesForOrganization({
      config: { id: "cfg-1", userId: "u1", githubConfig: {} as any },
      userId: "u1",
      organization: user,
      phase: "test",
    });

    expect(calls).toEqual(["user:octocat"]);
    expect(result).toMatchObject({ ran: true, listed: 2, imported: 2 });
    const rows = await db.select().from(schema.repositories);
    expect(rows.map((row) => [row.fullName, row.organization, row.sourceId]).sort()).toEqual([
      ["octocat/Hello-World", "octocat", "src-1"],
      ["octocat/Spoon-Knife", "octocat", "src-1"],
    ]);
    const [stored] = await db.select().from(schema.organizations).where(eq(schema.organizations.id, "org-user"));
    expect(stored.repositoryCount).toBe(2);
  });

  test("an organization lists the organization's repositories", async () => {
    const { rediscoverRepositoriesForOrganization } = await import("./organization-discovery");
    const org = await insertOrganization("org-acme", "acme", "organization");

    await rediscoverRepositoriesForOrganization({
      config: { id: "cfg-1", userId: "u1", githubConfig: {} as any },
      userId: "u1",
      organization: org,
      phase: "test",
    });

    expect(calls).toEqual(["org:acme"]);
    const rows = await db.select().from(schema.repositories);
    expect(rows.map((row) => [row.fullName, row.organization])).toEqual([["acme/tool", "acme"]]);
  });
});

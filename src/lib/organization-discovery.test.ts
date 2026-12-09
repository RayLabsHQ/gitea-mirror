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

/** The listing and lookup calls the fake provider saw. */
const calls: string[] = [];
/** Activity Log entries written through createMirrorJob. */
const jobs: any[] = [];
/** Listings handed to reportListedRepositories. */
const reported: GitRepo[][] = [];

const defaultOrgListing = (_name: string): GitRepo[] => [listed("acme", "tool")];
const defaultUserListing = (_name: string): GitRepo[] => [
  listed("octocat", "Hello-World", { user: true }),
  listed("octocat", "Spoon-Knife", { user: true }),
];
/** Per-test answers of the fake provider. */
let orgListing = defaultOrgListing;
let userListing = defaultUserListing;
let accountsById: Record<string, { name: string; kind: "organization" | "user" } | null> = {};

function notFound(): Error {
  return Object.assign(new Error("Not Found"), { status: 404 });
}

function listed(
  owner: string,
  name: string,
  { ownerId, repoId, user = false }: { ownerId?: string; repoId?: string; user?: boolean } = {}
): GitRepo {
  return {
    name,
    fullName: `${owner}/${name}`,
    sourceRepoId: repoId ?? null,
    sourceOwnerId: ownerId ?? null,
    url: `https://github.com/${owner}/${name}`,
    cloneUrl: `https://github.com/${owner}/${name}.git`,
    owner,
    // GitHub names no organization for a user's repositories.
    organization: user ? undefined : owner,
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
  const realHelpers = { ...(await import("@/lib/helpers")) };
  mock.module("@/lib/db", () => ({ ...schema, db }));
  mock.module("@/lib/helpers", () => ({
    ...realHelpers,
    createMirrorJob: async (args: any) => {
      jobs.push(args);
      return "job";
    },
  }));
  mock.module("@/lib/sources", () => ({ ...realSources, listSources: async () => [source] }));
  mock.module("@/lib/notification-service", () => ({
    ...realNotifications,
    triggerNewRepositoriesNotification: async () => undefined,
  }));
  mock.module("@/lib/source-visibility", () => ({
    ...realVisibility,
    reportListedRepositories: async (_userId: string, _config: unknown, repos: GitRepo[]) => {
      reported.push(repos);
    },
  }));
  mock.module("@/lib/source-providers", () => ({
    ...realProviders,
    createSourceProviderFromSource: () => ({
      listOrganizationRepositories: async (name: string) => {
        calls.push(`org:${name}`);
        return orgListing(name);
      },
      listUserRepositories: async (name: string) => {
        calls.push(`user:${name}`);
        return userListing(name);
      },
      getAccountById: async (id: string) => {
        calls.push(`id:${id}`);
        return accountsById[id] ?? null;
      },
    }),
  }));
}

async function insertOrganization(
  id: string,
  name: string,
  kind: "organization" | "user",
  { sourceOrgId = null, repositoryCount = 0 }: { sourceOrgId?: string | null; repositoryCount?: number } = {}
) {
  await db.insert(schema.organizations).values({
    id,
    userId: "u1",
    configId: "cfg-1",
    name,
    normalizedName: name.toLowerCase(),
    avatarUrl: "",
    kind,
    sourceId: "src-1",
    sourceOrgId,
    repositoryCount,
    isIncluded: true,
    status: "imported",
  });
  return organization(id);
}

const config = { id: "cfg-1", userId: "u1", githubConfig: {} as any };

async function organization(id: string) {
  const [row] = await db.select().from(schema.organizations).where(eq(schema.organizations.id, id));
  return row;
}

async function insertRepository(id: string, owner: string, name: string, sourceRepoId: string | null) {
  await db.insert(schema.repositories).values({
    id,
    userId: "u1",
    configId: "cfg-1",
    name,
    fullName: `${owner}/${name}`,
    normalizedFullName: `${owner}/${name}`.toLowerCase(),
    url: `https://github.com/${owner}/${name}`,
    cloneUrl: `https://github.com/${owner}/${name}.git`,
    owner,
    organization: owner,
    defaultBranch: "main",
    status: "mirrored",
    sourceProvider: "github",
    sourceUrl: "https://github.com",
    sourceId: "src-1",
    sourceRepoId,
  });
}

describe.skipIf(!isolated)("rediscoverRepositoriesForOrganization", () => {
  beforeEach(() => {
    sqlite.run("DELETE FROM repositories");
    sqlite.run("DELETE FROM organizations");
    calls.length = 0;
    jobs.length = 0;
    reported.length = 0;
    orgListing = defaultOrgListing;
    userListing = defaultUserListing;
    accountsById = {};
  });

  test("a user account lists the repositories it owns, and they belong to it (#644)", async () => {
    const { rediscoverRepositoriesForOrganization } = await import("./organization-discovery");
    const user = await insertOrganization("org-user", "octocat", "user");

    const result = await rediscoverRepositoriesForOrganization({
      config,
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
      config,
      userId: "u1",
      organization: org,
      phase: "test",
    });

    expect(calls).toEqual(["org:acme"]);
    const rows = await db.select().from(schema.repositories);
    expect(rows.map((row) => [row.fullName, row.organization])).toEqual([["acme/tool", "acme"]]);
  });

  test("fills source_org_id from the first listing, with no extra request", async () => {
    const { rediscoverRepositoriesForOrganization } = await import("./organization-discovery");
    orgListing = () => [listed("acme", "tool", { ownerId: "42" })];
    const org = await insertOrganization("org-acme", "acme", "organization");

    await rediscoverRepositoriesForOrganization({ config, userId: "u1", organization: org, phase: "test" });

    expect(calls).toEqual(["org:acme"]);
    expect((await organization("org-acme")).sourceOrgId).toBe("42");
  });

  test("a matching owner id costs no extra request", async () => {
    const { rediscoverRepositoriesForOrganization } = await import("./organization-discovery");
    orgListing = () => [listed("acme", "tool", { ownerId: "42" })];
    const org = await insertOrganization("org-acme", "acme", "organization", { sourceOrgId: "42", repositoryCount: 1 });

    const result = await rediscoverRepositoriesForOrganization({ config, userId: "u1", organization: org, phase: "test" });

    expect(calls).toEqual(["org:acme"]);
    expect(result).toMatchObject({ ran: true, listed: 1, imported: 1 });
    expect(result.renamedTo).toBeUndefined();
    expect(jobs).toEqual([]);
  });

  test("a rename found by a different owner id moves the row and imports under the new name", async () => {
    const { rediscoverRepositoriesForOrganization } = await import("./organization-discovery");
    // Someone else has the name now; the organization's own account is acme-new.
    orgListing = (name) =>
      name === "acme"
        ? [listed("acme", "tool", { ownerId: "99", repoId: "900" })]
        : [listed("acme-new", "app", { ownerId: "42", repoId: "1" }), listed("acme-new", "fresh", { ownerId: "42", repoId: "3" })];
    accountsById = { "42": { name: "acme-new", kind: "organization" } };
    const org = await insertOrganization("org-acme", "acme", "organization", { sourceOrgId: "42", repositoryCount: 2 });
    await insertRepository("r-app", "acme", "app", "1");
    // A row the listing cannot match by id still moves with the organization.
    await insertRepository("r-old", "acme", "old", null);

    const result = await rediscoverRepositoriesForOrganization({ config, userId: "u1", organization: org, phase: "test" });

    expect(calls).toEqual(["org:acme", "id:42", "org:acme-new"]);
    expect(result).toMatchObject({ ran: true, listed: 2, imported: 1, renamedTo: "acme-new" });
    const stored = await organization("org-acme");
    expect([stored.name, stored.normalizedName, stored.sourceOrgId, stored.repositoryCount]).toEqual(["acme-new", "acme-new", "42", 2]);
    const rows = await db.select().from(schema.repositories);
    expect(rows.map((row) => [row.fullName, row.organization]).sort()).toEqual([
      ["acme-new/app", "acme-new"],
      ["acme-new/fresh", "acme-new"],
      ["acme/old", "acme-new"],
    ]);
    // The other account's listing is neither imported nor reported.
    expect(reported).toEqual([[expect.objectContaining({ fullName: "acme-new/app" }), expect.objectContaining({ fullName: "acme-new/fresh" })]]);
    const renameJobs = jobs.filter((job) => job.status === "warning" && job.organizationId === "org-acme");
    expect(renameJobs).toHaveLength(1);
    expect(renameJobs[0].message).toBe("acme is now acme-new on the source");
    expect(renameJobs[0].details).toContain("New repositories land under acme-new");
    expect(renameJobs[0].details).toContain("stay under acme until you move them with Review and move");
  });

  test("a rename found by a 404 moves the row", async () => {
    const { rediscoverRepositoriesForOrganization } = await import("./organization-discovery");
    orgListing = (name) => {
      if (name === "acme") throw notFound();
      return [listed("acme-new", "tool", { ownerId: "42", repoId: "1" })];
    };
    accountsById = { "42": { name: "acme-new", kind: "organization" } };
    const org = await insertOrganization("org-acme", "acme", "organization", { sourceOrgId: "42", repositoryCount: 1 });
    await insertRepository("r-tool", "acme", "tool", "1");

    const result = await rediscoverRepositoriesForOrganization({ config, userId: "u1", organization: org, phase: "test" });

    expect(calls).toEqual(["org:acme", "id:42", "org:acme-new"]);
    expect(result).toMatchObject({ imported: 0, renamedTo: "acme-new" });
    expect((await organization("org-acme")).name).toBe("acme-new");
    const rows = await db.select().from(schema.repositories);
    expect(rows.map((row) => [row.fullName, row.organization])).toEqual([["acme-new/tool", "acme-new"]]);
  });

  test("a 404 without a stored id fails as before", async () => {
    const { rediscoverRepositoriesForOrganization } = await import("./organization-discovery");
    orgListing = () => {
      throw notFound();
    };
    const org = await insertOrganization("org-acme", "acme", "organization");

    await expect(
      rediscoverRepositoriesForOrganization({ config, userId: "u1", organization: org, phase: "test" })
    ).rejects.toThrow("Not Found");
    expect(calls).toEqual(["org:acme"]);
  });

  test("a takeover of a deleted account imports nothing and is logged once", async () => {
    const { rediscoverRepositoriesForOrganization } = await import("./organization-discovery");
    orgListing = () => [listed("acme", "tool", { ownerId: "99", repoId: "900" })];
    await insertOrganization("org-acme", "acme", "organization", { sourceOrgId: "42", repositoryCount: 1 });

    for (let run = 0; run < 2; run++) {
      // The scheduler reads the row afresh on every tick.
      const org = await organization("org-acme");
      const result = await rediscoverRepositoriesForOrganization({ config, userId: "u1", organization: org, phase: "test" });
      expect(result).toMatchObject({ ran: true, imported: 0 });
      expect(result.blocked).toContain("now belongs to a different account");
    }

    expect(calls).toEqual(["org:acme", "id:42", "org:acme", "id:42"]);
    expect(await db.select().from(schema.repositories)).toEqual([]);
    expect(reported).toEqual([]);
    const stored = await organization("org-acme");
    expect(stored.status).toBe("failed");
    expect(stored.errorMessage).toContain("Nothing is imported for it.");
    expect(jobs).toHaveLength(1);
    expect(jobs[0]).toMatchObject({ status: "failed", organizationId: "org-acme", message: "Nothing imported for acme" });
  });

  test("a block clears once the organization lists as its own again", async () => {
    const { rediscoverRepositoriesForOrganization } = await import("./organization-discovery");
    orgListing = () => [listed("acme", "tool", { ownerId: "99" })];
    await insertOrganization("org-acme", "acme", "organization", { sourceOrgId: "42", repositoryCount: 1 });
    await rediscoverRepositoriesForOrganization({ config, userId: "u1", organization: await organization("org-acme"), phase: "test" });
    expect((await organization("org-acme")).status).toBe("failed");

    orgListing = () => [listed("acme", "tool", { ownerId: "42" })];
    await rediscoverRepositoriesForOrganization({ config, userId: "u1", organization: await organization("org-acme"), phase: "test" });

    const stored = await organization("org-acme");
    expect([stored.status, stored.errorMessage]).toEqual(["imported", null]);
  });

  test("a cleared block puts a mirrored organization back at mirrored", async () => {
    const { rediscoverRepositoriesForOrganization } = await import("./organization-discovery");
    orgListing = () => [listed("acme", "tool", { ownerId: "42" })];
    await insertOrganization("org-acme", "acme", "organization", { sourceOrgId: "42", repositoryCount: 1 });
    sqlite.run("UPDATE organizations SET status = 'failed', error_message = 'Gone. Nothing is imported for it.', last_mirrored = 1 WHERE id = 'org-acme'");

    await rediscoverRepositoriesForOrganization({ config, userId: "u1", organization: await organization("org-acme"), phase: "test" });

    const stored = await organization("org-acme");
    expect([stored.status, stored.errorMessage]).toEqual(["mirrored", null]);
  });

  test("a 404 for a deleted account blocks without claiming the name is free", async () => {
    const { rediscoverRepositoriesForOrganization } = await import("./organization-discovery");
    // GitHub answers 404 for an organization listing when a user holds the name, too.
    orgListing = () => {
      throw notFound();
    };
    const org = await insertOrganization("org-acme", "acme", "organization", { sourceOrgId: "42", repositoryCount: 1 });

    const result = await rediscoverRepositoriesForOrganization({ config, userId: "u1", organization: org, phase: "test" });

    expect(calls).toEqual(["org:acme", "id:42"]);
    expect(result.blocked).toContain("acme no longer lists as this organization on the source");
    expect(result.blocked).toContain("Nothing is imported for it.");
    expect((await organization("org-acme")).status).toBe("failed");
  });

  test("clearing a block leaves a manual sync's mirroring status alone", async () => {
    const { rediscoverRepositoriesForOrganization } = await import("./organization-discovery");
    orgListing = () => [listed("acme", "tool", { ownerId: "42" })];
    await insertOrganization("org-acme", "acme", "organization", { sourceOrgId: "42" });
    sqlite.run("UPDATE organizations SET status = 'mirroring', error_message = 'Gone. Nothing is imported for it.' WHERE id = 'org-acme'");

    await rediscoverRepositoriesForOrganization({ config, userId: "u1", organization: await organization("org-acme"), phase: "test" });

    expect((await organization("org-acme")).status).toBe("mirroring");
  });

  test("an empty listing of an organization with repositories costs one lookup", async () => {
    const { rediscoverRepositoriesForOrganization } = await import("./organization-discovery");
    orgListing = () => [];
    accountsById = { "42": { name: "Acme", kind: "organization" } };
    const org = await insertOrganization("org-acme", "acme", "organization", { sourceOrgId: "42", repositoryCount: 3 });

    const result = await rediscoverRepositoriesForOrganization({ config, userId: "u1", organization: org, phase: "test" });

    // The account still has the name: the organization is just empty now.
    expect(calls).toEqual(["org:acme", "id:42"]);
    expect(result).toMatchObject({ ran: true, listed: 0, imported: 0 });
    expect(result.renamedTo).toBeUndefined();
    const stored = await organization("org-acme");
    expect([stored.name, stored.status, stored.repositoryCount]).toEqual(["acme", "imported", 0]);
    expect(jobs).toEqual([]);
  });

  test("an empty listing under a name an account took renames the row", async () => {
    const { rediscoverRepositoriesForOrganization } = await import("./organization-discovery");
    orgListing = (name) => (name === "acme" ? [] : [listed("acme-new", "tool", { ownerId: "42" })]);
    accountsById = { "42": { name: "acme-new", kind: "organization" } };
    const org = await insertOrganization("org-acme", "acme", "organization", { sourceOrgId: "42" });
    // No count from an earlier listing, but a repository row under the name.
    await insertRepository("r-old", "acme", "old", null);

    const result = await rediscoverRepositoriesForOrganization({ config, userId: "u1", organization: org, phase: "test" });

    expect(calls).toEqual(["org:acme", "id:42", "org:acme-new"]);
    expect(result).toMatchObject({ imported: 1, renamedTo: "acme-new" });
    expect((await organization("org-acme")).name).toBe("acme-new");
  });

  test("an empty listing with nothing tracked makes no lookup", async () => {
    const { rediscoverRepositoriesForOrganization } = await import("./organization-discovery");
    orgListing = () => [];
    const org = await insertOrganization("org-acme", "acme", "organization", { sourceOrgId: "42" });

    await rediscoverRepositoriesForOrganization({ config, userId: "u1", organization: org, phase: "test" });

    expect(calls).toEqual(["org:acme"]);
  });

  test("the rename stops when another row already has the new name", async () => {
    const { rediscoverRepositoriesForOrganization } = await import("./organization-discovery");
    orgListing = () => [listed("acme", "tool", { ownerId: "99" })];
    accountsById = { "42": { name: "acme-new", kind: "organization" } };
    const org = await insertOrganization("org-acme", "acme", "organization", { sourceOrgId: "42", repositoryCount: 1 });
    await insertOrganization("org-new", "acme-new", "organization");

    const result = await rediscoverRepositoriesForOrganization({ config, userId: "u1", organization: org, phase: "test" });

    expect(calls).toEqual(["org:acme", "id:42"]);
    expect(result.blocked).toContain("already added as another organization");
    const stored = await organization("org-acme");
    expect([stored.name, stored.status]).toEqual(["acme", "failed"]);
    const other = await organization("org-new");
    expect([other.name, other.status]).toEqual(["acme-new", "imported"]);
    expect(await db.select().from(schema.repositories)).toEqual([]);
  });

  test("a user added like an organization follows a rename found by a 404", async () => {
    const { rediscoverRepositoriesForOrganization } = await import("./organization-discovery");
    userListing = (name) => {
      if (name === "octocat") throw notFound();
      return [listed("octo-new", "Hello-World", { ownerId: "7", user: true })];
    };
    accountsById = { "7": { name: "octo-new", kind: "user" } };
    const user = await insertOrganization("org-user", "octocat", "user", { sourceOrgId: "7", repositoryCount: 1 });

    const result = await rediscoverRepositoriesForOrganization({ config, userId: "u1", organization: user, phase: "test" });

    expect(calls).toEqual(["user:octocat", "id:7", "user:octo-new"]);
    expect(result).toMatchObject({ imported: 1, renamedTo: "octo-new" });
    const stored = await organization("org-user");
    expect([stored.name, stored.kind]).toEqual(["octo-new", "user"]);
    const rows = await db.select().from(schema.repositories);
    expect(rows.map((row) => [row.fullName, row.organization])).toEqual([["octo-new/Hello-World", "octo-new"]]);
    expect(jobs.find((job) => job.status === "warning")?.details).toContain("The user was renamed.");
  });
});

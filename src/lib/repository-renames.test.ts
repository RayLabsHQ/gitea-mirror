/**
 * A repository renamed or transferred on its source keeps its row: the
 * listing names it under the new name with the same source id, and the row
 * follows instead of a second row being added.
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
import { normalizeGitRepoToInsert, repositoryIdentityKeys } from "@/lib/repo-utils";
import type { GitRepo } from "@/types/Repository";
import { runsIsolated } from "@/tests/isolated";

const isolated = runsIsolated(import.meta.path);

const sqlite = new Database(":memory:");
const db = drizzle({ client: sqlite });

/** Activity entries the helper recorded. */
const jobs: any[] = [];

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
  const realHelpers = { ...(await import("@/lib/helpers")) };
  mock.module("@/lib/db", () => ({ ...schema, db }));
  mock.module("@/lib/helpers", () => ({
    ...realHelpers,
    createMirrorJob: async (args: any) => {
      jobs.push(args);
      return "job-1";
    },
  }));
}

function listed(fullName: string, sourceRepoId: string | null, extra: Partial<GitRepo> = {}): GitRepo {
  const [owner, name] = fullName.split("/");
  return {
    name,
    fullName,
    url: `https://github.com/${fullName}`,
    cloneUrl: `https://github.com/${fullName}.git`,
    owner,
    organization: owner === "acme" || owner === "other-org" ? owner : undefined,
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
    sourceRepoId,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...extra,
  } as GitRepo;
}

const insert = (repo: GitRepo) => normalizeGitRepoToInsert(repo, { userId: "u1", configId: "cfg-1", sourceId: "src-1" });

function track(fullName: string, sourceRepoId: string | null, columns: Record<string, unknown> = {}) {
  const row = { ...insert(listed(fullName, sourceRepoId)), id: `row-${fullName}`, ...columns };
  db.insert(schema.repositories).values(row as any).run();
  return row.id as string;
}

function rows() {
  return db.select().from(schema.repositories).all();
}

const knownKeys = () => repositoryIdentityKeys(rows());

describe.skipIf(!isolated)("selectNewRepositories", () => {
  beforeEach(() => {
    sqlite.run("DELETE FROM repositories");
    jobs.length = 0;
  });

  test("a renamed repository renames its row, which keeps its mirror and settings", async () => {
    const { selectNewRepositories } = await import("./repository-renames");
    const id = track("acme/old-name", "42", {
      status: "mirrored",
      mirroredLocation: "acme/old-name",
      destinationOrg: "archive",
      sourceMissingSince: new Date(),
    });
    const keys = knownKeys();

    const result = await selectNewRepositories([insert(listed("acme/new-name", "42"))], keys, { userId: "u1" });

    expect(result.renamed).toBe(1);
    expect(result.fresh).toEqual([]);
    expect(result.alreadyTracked.map((row) => row.fullName)).toEqual(["acme/new-name"]);
    const [row] = rows();
    expect(row).toMatchObject({
      id,
      name: "new-name",
      fullName: "acme/new-name",
      normalizedFullName: "acme/new-name",
      url: "https://github.com/acme/new-name",
      cloneUrl: "https://github.com/acme/new-name.git",
      status: "mirrored",
      mirroredLocation: "acme/old-name",
      destinationOrg: "archive",
      sourceMissingSince: null,
    });
    expect(keys).toEqual(knownKeys());
    expect(jobs).toHaveLength(1);
    expect(jobs[0]).toMatchObject({
      repositoryId: id,
      status: "warning",
      message: "acme/old-name is now acme/new-name on the source",
    });
    expect(jobs[0].details).toContain("still pulling from the old address");
  });

  test("a transfer moves the row to the new owner and organization", async () => {
    const { selectNewRepositories } = await import("./repository-renames");
    track("acme/tool", "7");

    await selectNewRepositories([insert(listed("other-org/tool", "7"))], knownKeys(), { userId: "u1" });

    expect(rows().map((row) => [row.fullName, row.owner, row.organization])).toEqual([
      ["other-org/tool", "other-org", "other-org"],
    ]);
    // Never mirrored: nothing on a destination to tell the user about.
    expect(jobs).toEqual([]);
  });

  test("a push destination is told only where its mirror stays", async () => {
    const { selectNewRepositories } = await import("./repository-renames");
    track("acme/old-name", "42", { mirroredLocation: "me/old-name", destinationProvider: "github" });

    await selectNewRepositories([insert(listed("acme/new-name", "42"))], knownKeys(), { userId: "u1" });

    expect(jobs[0].details).toContain("stays at me/old-name");
    expect(jobs[0].details).not.toContain("old address");
  });

  test("the same id on another host is another repository", async () => {
    const { selectNewRepositories } = await import("./repository-renames");
    track("acme/tool", "42");

    const result = await selectNewRepositories(
      [insert(listed("acme/other", "42", { sourceProvider: "gitlab", sourceUrl: "https://gitlab.com" }))],
      knownKeys(),
      { userId: "u1" }
    );

    expect(result.renamed).toBe(0);
    expect(result.fresh.map((row) => row.fullName)).toEqual(["acme/other"]);
    expect(rows().map((row) => row.fullName)).toEqual(["acme/tool"]);
  });

  test("a name another row tracks already is left alone", async () => {
    const { selectNewRepositories } = await import("./repository-renames");
    track("acme/old-name", "42");
    track("acme/new-name", "43");

    const result = await selectNewRepositories([insert(listed("acme/new-name", "42"))], knownKeys(), { userId: "u1" });

    expect(result.renamed).toBe(0);
    expect(rows().map((row) => row.fullName).sort()).toEqual(["acme/new-name", "acme/old-name"]);
  });

  test("a row renamed after the caller read the names counts as tracked", async () => {
    const { selectNewRepositories } = await import("./repository-renames");
    const stale = knownKeys();
    track("acme/new-name", "42");

    const result = await selectNewRepositories([insert(listed("acme/new-name", "42"))], stale, { userId: "u1" });

    expect(result.fresh).toEqual([]);
    expect(result.renamed).toBe(0);
  });

  test("new repositories and ones without an id are added as before", async () => {
    const { selectNewRepositories } = await import("./repository-renames");
    track("acme/tool", "42");

    const result = await selectNewRepositories(
      [insert(listed("acme/tool", "42")), insert(listed("acme/fresh", "50")), insert(listed("acme/plain", null))],
      knownKeys(),
      { userId: "u1" }
    );

    expect(result.renamed).toBe(0);
    expect(result.fresh.map((row) => row.fullName)).toEqual(["acme/fresh", "acme/plain"]);
    expect(result.alreadyTracked.map((row) => row.fullName)).toEqual(["acme/tool"]);
  });
});

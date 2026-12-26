/**
 * A repository waiting in more than one run is synced once (#781): a Sync
 * on a repository already queued in a bigger run, or the jobs a restart
 * left, which each held the same repositories.
 *
 * Runs against the real schema in an in-memory SQLite database that replaces
 * @/lib/db through mock.module, so the file runs in its own process.
 */
import { beforeEach, describe, expect, mock, test, vi } from "bun:test";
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

/** The repositories synced, in order, and what was queued during each sync. */
const synced: string[] = [];
const queuedDuring: string[][] = [];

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

  // Copy the real exports before mocking: mock.module patches the namespace.
  const realEvents = { ...(await import("@/lib/events")) };
  const realNotifications = { ...(await import("@/lib/notification-service")) };
  const realGitea = { ...(await import("@/lib/gitea")) };
  const queue = await import("@/lib/repository-queue");
  mock.module("@/lib/db", () => ({ ...schema, db }));
  mock.module("@/lib/events", () => ({ ...realEvents, publishEvent: async () => undefined }));
  mock.module("@/lib/notification-service", () => ({
    ...realNotifications,
    triggerJobNotification: async () => undefined,
  }));
  // The test preload replaces @/lib/helpers with a stub. vi.importActual
  // loads the real file, which then stands in for it.
  const realHelpers = { ...(await vi.importActual<typeof import("@/lib/helpers")>("@/lib/helpers")) };
  mock.module("@/lib/helpers", () => realHelpers);
  // A sync records when it finished, as the real one does.
  mock.module("@/lib/gitea", () => ({
    ...realGitea,
    syncGiteaRepo: async ({ repository }: { repository: { id: string; fullName: string } }) => {
      synced.push(repository.fullName);
      queuedDuring.push(queue.queuedRepositories("u1").map((entry) => entry.id));
      await db
        .update(schema.repositories)
        .set({ status: "synced", lastMirrored: new Date() })
        .where(eq(schema.repositories.id, repository.id));
      return { synced: true };
    },
  }));
}

const { initializeRecovery } = isolated
  ? await import("@/lib/recovery")
  : ({} as typeof import("@/lib/recovery"));
const { resetRepositoryQueueForTests } = isolated
  ? await import("@/lib/repository-queue")
  : ({} as typeof import("@/lib/repository-queue"));

const HOUR = 60 * 60 * 1000;

function repoRow(name: string, lastMirrored?: Date) {
  return {
    id: `repo-${name}`,
    userId: "u1",
    configId: "config-1",
    name,
    fullName: `acme/${name}`,
    normalizedFullName: `acme/${name}`,
    url: `https://github.com/acme/${name}`,
    cloneUrl: `https://github.com/acme/${name}.git`,
    owner: "acme",
    defaultBranch: "main",
    status: "synced",
    mirroredLocation: `mirror/${name}`,
    lastMirrored: lastMirrored ?? new Date(Date.now() - 2 * HOUR),
  } as any;
}

/** A sync job a restart cut short, asked for an hour ago. */
async function insertInterruptedJob(id: string, itemIds: string[], completedItemIds: string[] = []) {
  const queuedAt = new Date(Date.now() - HOUR);
  await db.insert(schema.mirrorJobs).values({
    id,
    userId: "u1",
    message: "Started sync job",
    status: "mirroring",
    jobType: "sync",
    inProgress: true,
    itemIds,
    completedItemIds,
    completedItems: completedItemIds.length,
    totalItems: itemIds.length,
    timestamp: queuedAt,
    startedAt: queuedAt,
    lastCheckpoint: new Date(Date.now() - 30 * 60 * 1000),
  });
}

beforeEach(async () => {
  if (!isolated) return;
  for (const table of ["mirror_jobs", "repositories", "configs"]) sqlite.run(`DELETE FROM ${table}`);
  synced.length = 0;
  queuedDuring.length = 0;
  resetRepositoryQueueForTests();
  await db.insert(schema.configs).values({
    id: "config-1",
    userId: "u1",
    name: "Default",
    isActive: true,
    githubConfig: { owner: "acme" } as any,
    giteaConfig: { url: "https://gitea.example.com", token: "t", defaultOwner: "mirror" } as any,
    scheduleConfig: { enabled: false } as any,
    cleanupConfig: { enabled: false } as any,
  });
});

describe.skipIf(!isolated)("repositories in more than one run (#781)", () => {
  test("two jobs a restart left with the same repository sync it once", async () => {
    await db.insert(schema.repositories).values([repoRow("shared"), repoRow("first"), repoRow("second")]);
    await insertInterruptedJob("job-a", ["repo-shared", "repo-first"]);
    await insertInterruptedJob("job-b", ["repo-shared", "repo-second"]);

    expect(await initializeRecovery({ skipIfRecentAttempt: false })).toBe(true);

    expect(synced.filter((name) => name === "acme/shared")).toHaveLength(1);
    expect([...synced].sort()).toEqual(["acme/first", "acme/second", "acme/shared"]);
    for (const id of ["job-a", "job-b"]) {
      const [job] = await db.select().from(schema.mirrorJobs).where(eq(schema.mirrorJobs.id, id));
      expect(job.inProgress).toBe(false);
      expect([...(job.completedItemIds ?? [])].sort()).toEqual([...(job.itemIds ?? [])].sort());
    }
  });

  test("the repositories of a job that waits show as queued while the others run", async () => {
    await db.insert(schema.repositories).values([repoRow("first"), repoRow("second"), repoRow("third")]);
    await insertInterruptedJob("job-a", ["repo-first"]);
    await insertInterruptedJob("job-b", ["repo-second"]);
    await insertInterruptedJob("job-c", ["repo-third"]);

    await initializeRecovery({ skipIfRecentAttempt: false });

    // Two jobs resume at a time (#867).
    expect(synced.at(-1)).toBe("acme/third");
    expect(queuedDuring[0]).toContain("repo-third");
  });

  test("recovery picks the queued ids ahead of database order and skips completed ids", async () => {
    const names = ["a", "b", "c", "d", "done"];
    await db.insert(schema.repositories).values(names.map(name => repoRow(name)));
    await insertInterruptedJob("job-a", ["repo-d", "repo-done", "repo-c", "repo-b", "repo-a"], ["repo-done"]);

    await initializeRecovery({ skipIfRecentAttempt: false });

    // Recovery starts three syncs together. Only a should still be waiting.
    expect(queuedDuring[0]).toEqual(["repo-a"]);
    expect(synced.at(-1)).toBe("acme/a");
    expect([...synced].sort()).toEqual(["acme/a", "acme/b", "acme/c", "acme/d"]);
  });

  test("a repository synced after the job asked for it is not synced again", async () => {
    await db
      .insert(schema.repositories)
      .values([repoRow("manual", new Date(Date.now() - 10 * 60 * 1000)), repoRow("left")]);
    await insertInterruptedJob("job-a", ["repo-manual", "repo-left"]);

    await initializeRecovery({ skipIfRecentAttempt: false });

    expect(synced).toEqual(["acme/left"]);
  });
});

/**
 * A source rate limit is a pause, not a failure (#660). Recovery resumed a
 * sync job into an exhausted GitHub budget, logged the stop twice at ERROR
 * with stack traces, marked the job failed and left the repository it was on
 * marked failed, while the scheduler handled the same stop quietly.
 *
 * Runs against the real schema in an in-memory SQLite database that replaces
 * @/lib/db through mock.module, so the file runs in its own process.
 */
import { afterEach, beforeEach, describe, expect, mock, spyOn, test, vi } from "bun:test";
import { Database } from "bun:sqlite";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { eq } from "drizzle-orm";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import * as schema from "@/lib/db/schema";
import { runsIsolated } from "@/tests/isolated";
import { statusAfterRateLimit } from "./rate-limit-pause";

const isolated = runsIsolated(import.meta.path);

const sqlite = new Database(":memory:");
const db = drizzle({ client: sqlite });

/** Repositories the mocked sync is asked for, in order. */
const synced: string[] = [];
/** The repository whose sync hits the rate limit. */
let limitedRepository = "";
const notifications: string[] = [];

function rateLimitRefusal() {
  return Object.assign(
    new Error("GitHub API rate limit exceeded; requests are paused until 12:47"),
    { status: 403 }
  );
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

  // Copy the real exports before mocking: mock.module patches the namespace.
  const realEvents = { ...(await import("@/lib/events")) };
  const realNotifications = { ...(await import("@/lib/notification-service")) };
  mock.module("@/lib/db", () => ({ ...schema, db }));
  mock.module("@/lib/events", () => ({ ...realEvents, publishEvent: async () => undefined }));
  mock.module("@/lib/notification-service", () => ({
    ...realNotifications,
    triggerJobNotification: async ({ status }: { status: string }) => {
      notifications.push(status);
    },
  }));
  // The test preload replaces @/lib/helpers with a stub; recovery and the
  // pause need the real job bookkeeping.
  const realHelpers = { ...(await vi.importActual<typeof import("@/lib/helpers")>("@/lib/helpers")) };
  mock.module("@/lib/helpers", () => realHelpers);

  // Stands in for the sync of one repository: claims the row, and on the
  // limited repository stops the way the real sync does.
  mock.module("@/lib/mirror-dispatch", () => ({
    mirrorRepositoryToDestination: async () => undefined,
    syncRepositoryOnDestination: async ({ config, repository }: any) => {
      synced.push(repository.name);
      await db.update(schema.repositories).set({ status: "syncing" }).where(eq(schema.repositories.id, repository.id));
      if (repository.name === limitedRepository) {
        const { recordRateLimitPause } = await import("./rate-limit-pause");
        const error = rateLimitRefusal();
        await recordRateLimitPause({ userId: config.userId, repository, action: "sync", error });
        throw error;
      }
      await db.update(schema.repositories).set({ status: "synced", errorMessage: null }).where(eq(schema.repositories.id, repository.id));
    },
  }));
}

async function insertRepository(id: string, status: string, errorMessage: string | null = null) {
  await db.insert(schema.repositories).values({
    id,
    userId: "u1",
    configId: "config-u1",
    name: id,
    fullName: `octo/${id}`,
    normalizedFullName: `octo/${id}`,
    url: `https://github.com/octo/${id}`,
    cloneUrl: `https://github.com/octo/${id}.git`,
    owner: "octo",
    defaultBranch: "main",
    status,
    errorMessage,
  } as any);
}

async function readRepository(id: string) {
  const [row] = await db.select().from(schema.repositories).where(eq(schema.repositories.id, id));
  return row;
}

async function jobsFor(repositoryId: string) {
  return db.select().from(schema.mirrorJobs).where(eq(schema.mirrorJobs.repositoryId, repositoryId));
}

describe("statusAfterRateLimit", () => {
  test("goes back to the status the repository had", () => {
    expect(statusAfterRateLimit("synced", "failed")).toBe("synced");
    expect(statusAfterRateLimit("imported", "failed")).toBe("imported");
    expect(statusAfterRateLimit("failed", "failed")).toBe("failed");
    expect(statusAfterRateLimit("archived", "failed")).toBe("archived");
    expect(statusAfterRateLimit("pending-approval", "failed")).toBe("pending-approval");
  });

  test("a run's own status, or none, falls back", () => {
    expect(statusAfterRateLimit("syncing", "failed")).toBe("failed");
    expect(statusAfterRateLimit("mirroring", "failed")).toBe("failed");
    expect(statusAfterRateLimit(undefined, "failed")).toBe("failed");
    expect(statusAfterRateLimit("nonsense", "imported")).toBe("imported");
  });
});

describe.skipIf(!isolated)("a rate limit stop (#660)", () => {
  let warn: ReturnType<typeof spyOn>;
  let error: ReturnType<typeof spyOn>;

  beforeEach(async () => {
    sqlite.run("DELETE FROM mirror_jobs");
    sqlite.run("DELETE FROM repositories");
    sqlite.run("DELETE FROM configs");
    await db.insert(schema.configs).values({
      id: "config-u1",
      userId: "u1",
      name: "Default",
      isActive: true,
      githubConfig: { owner: "octo" } as any,
      giteaConfig: { url: "https://gitea.example.com", defaultOwner: "mirror" } as any,
      scheduleConfig: { enabled: false } as any,
      cleanupConfig: {} as any,
    });
    synced.length = 0;
    notifications.length = 0;
    limitedRepository = "";
    warn = spyOn(console, "warn").mockImplementation(() => {});
    error = spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    warn.mockRestore();
    error.mockRestore();
  });

  test("puts the repository back, keeps its error, and records a warning", async () => {
    const { recordRateLimitPause } = await import("./rate-limit-pause");
    await insertRepository("was-failed", "syncing", "an older failure");

    await recordRateLimitPause({
      userId: "u1",
      repository: { id: "was-failed", name: "was-failed", status: "failed" },
      action: "sync",
      error: rateLimitRefusal(),
    });

    const row = await readRepository("was-failed");
    expect(row.status).toBe("failed");
    expect(row.errorMessage).toBe("an older failure");
    const [entry] = await jobsFor("was-failed");
    expect(entry).toMatchObject({ status: "warning", message: "Sync paused by the source rate limit: was-failed" });
    // A warning is not a failure, so no "Mirror Failed" notification.
    expect(notifications).not.toContain("failed");
    expect(warn).toHaveBeenCalledTimes(1);
    expect(error).not.toHaveBeenCalled();
  });

  test("a job stopped by it is closed as a warning, not failed, and not left for recovery", async () => {
    const { processWithResilience, RateLimitedBatchError } = await import("./utils/concurrency");

    await expect(
      processWithResilience(
        ["a", "b", "c"],
        async (item) => {
          if (item === "b") throw rateLimitRefusal();
          return item;
        },
        { userId: "u1", jobType: "sync", getItemId: (item) => item, getItemName: (item) => item, concurrencyLimit: 1, maxRetries: 2, retryDelay: 1 }
      )
    ).rejects.toBeInstanceOf(RateLimitedBatchError);

    const [job] = await db.select().from(schema.mirrorJobs);
    expect(job.status).toBe("warning");
    expect(job.inProgress).toBe(false);
    expect(job.completedAt).toBeInstanceOf(Date);
    expect(job.message).toStartWith("Stopped sync job at the source rate limit; the rest was left as it was:");
    expect(job.completedItemIds).toEqual(["a"]);
    expect(error).not.toHaveBeenCalled();
  });

  test("recovery resuming into it logs one warning, and the repositories end where they were", async () => {
    for (const id of ["r1", "r2", "r3"]) await insertRepository(id, "synced");
    limitedRepository = "r2";
    const twentyMinutesAgo = new Date(Date.now() - 20 * 60 * 1000);
    await db.insert(schema.mirrorJobs).values({
      id: "job-660",
      userId: "u1",
      message: "Scheduled sync",
      status: "mirroring",
      jobType: "sync",
      inProgress: true,
      itemIds: ["r1", "r2", "r3"],
      completedItemIds: [],
      completedItems: 0,
      totalItems: 3,
      startedAt: twentyMinutesAgo,
      lastCheckpoint: twentyMinutesAgo,
    });

    const { forceRecovery } = await import("./recovery");
    expect(await forceRecovery()).toBe(true);

    // Recovery runs three at a time, so all three started together.
    expect([...synced].sort()).toEqual(["r1", "r2", "r3"]);
    expect((await readRepository("r1")).status).toBe("synced");
    expect((await readRepository("r2")).status).toBe("synced");
    expect((await readRepository("r3")).status).toBe("synced");

    const [job] = await db.select().from(schema.mirrorJobs).where(eq(schema.mirrorJobs.id, "job-660"));
    expect(job.status).toBe("warning");
    expect(job.inProgress).toBe(false);

    expect(error).not.toHaveBeenCalled();
    const lines: string[] = warn.mock.calls.map((args: unknown[]) => String(args[0]));
    expect(lines.filter((line) => line.startsWith("Resuming job job-660 stopped at the source rate limit"))).toHaveLength(1);
    expect(lines).toContain("Recovery process completed. Success: 0, Failures: 0, Stopped at the rate limit: 1");
    expect(notifications).not.toContain("failed");
  });

  test("rows a restart left for the job no longer say it resumes them once the limit closes it", async () => {
    const ids = ["s1", "s2", "s3", "s4", "s5"];
    const twentyMinutesAgo = new Date(Date.now() - 20 * 60 * 1000);
    // Mid-sync when the process died: still marked syncing, from before this process.
    for (const id of ids) {
      await insertRepository(id, "syncing");
      await db.update(schema.repositories).set({ updatedAt: twentyMinutesAgo }).where(eq(schema.repositories.id, id));
    }
    limitedRepository = "s1";
    await db.insert(schema.mirrorJobs).values({
      id: "job-660-restart",
      userId: "u1",
      message: "Sync",
      status: "mirroring",
      jobType: "sync",
      inProgress: true,
      itemIds: ids,
      completedItemIds: [],
      completedItems: 0,
      totalItems: ids.length,
      startedAt: twentyMinutesAgo,
      lastCheckpoint: twentyMinutesAgo,
    });

    const { forceRecovery } = await import("./recovery");
    const { buildResumeStoppedByRateLimitMessage } = await import("./stuck-status-recovery");
    expect(await forceRecovery()).toBe(true);

    const [job] = await db.select().from(schema.mirrorJobs).where(eq(schema.mirrorJobs.id, "job-660-restart"));
    expect(job.status).toBe("warning");
    const done = new Set(job.completedItemIds ?? []);
    expect(done.has("s1")).toBe(false);
    for (const id of ids) {
      const row = await readRepository(id);
      expect(row.errorMessage ?? "").not.toContain("resumes on its own");
      if (!done.has(id)) {
        expect(row.status).toBe("failed");
        expect(row.errorMessage).toBe(buildResumeStoppedByRateLimitMessage("syncing"));
      }
    }
    expect(error).not.toHaveBeenCalled();
  });
});

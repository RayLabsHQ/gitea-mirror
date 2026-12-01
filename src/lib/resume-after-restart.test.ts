/**
 * Work a restart interrupts is picked up again (#620): scheduled runs record
 * a job that recovery resumes, the stuck-status reset tells rows that resume
 * apart from rows left for a retry, and a start keeps the next planned run.
 *
 * Runs against the real schema in an in-memory SQLite database that replaces
 * @/lib/db through mock.module, so the file runs in its own process.
 */
import { beforeEach, describe, expect, mock, test } from "bun:test";
import { Database } from "bun:sqlite";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { and, eq } from "drizzle-orm";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import * as schema from "@/lib/db/schema";
import { runsIsolated } from "@/tests/isolated";
import { buildInterruptedJobsCondition, MAX_RESUMES_WITHOUT_PROGRESS } from "@/lib/interrupted-job-detection";

const isolated = runsIsolated(import.meta.path);

const sqlite = new Database(":memory:");
const db = drizzle({ client: sqlite });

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
    triggerJobNotification: async () => undefined,
  }));
  // The test preload replaces @/lib/helpers with a stub. The query string
  // loads the real file as a separate module, which then stands in for it.
  const realHelpers = { ...(await import(`${join(process.cwd(), "src/lib/helpers.ts")}?real`)) };
  mock.module("@/lib/helpers", () => realHelpers);
}

const helpers: typeof import("@/lib/helpers") = isolated
  ? await import("@/lib/helpers")
  : ({} as typeof import("@/lib/helpers"));
const { startResumableRun } = isolated
  ? await import("@/lib/resumable-run")
  : ({} as typeof import("@/lib/resumable-run"));
const stuck = isolated
  ? await import("@/lib/stuck-status-recovery")
  : ({} as typeof import("@/lib/stuck-status-recovery"));
const { planScheduleAtBoot } = isolated
  ? await import("@/lib/scheduler-service")
  : ({} as typeof import("@/lib/scheduler-service"));
const shutdown = isolated
  ? await import("@/lib/shutdown-manager")
  : ({} as typeof import("@/lib/shutdown-manager"));

async function readJob(id: string) {
  const [row] = await db.select().from(schema.mirrorJobs).where(eq(schema.mirrorJobs.id, id));
  return row;
}

function repoRow(fullName: string, extra: Record<string, unknown> = {}) {
  const [owner, name] = fullName.split("/");
  return {
    id: `repo-${name}`,
    userId: "u1",
    configId: "config-1",
    name,
    fullName,
    normalizedFullName: fullName.toLowerCase(),
    url: `https://github.com/${fullName}`,
    cloneUrl: `https://github.com/${fullName}.git`,
    owner,
    defaultBranch: "main",
    status: "mirrored",
    ...extra,
  } as any;
}

async function insertConfig(scheduleConfig: Record<string, unknown>) {
  await db.insert(schema.configs).values({
    id: "config-1",
    userId: "u1",
    name: "Default",
    isActive: true,
    githubConfig: { owner: "acme" } as any,
    giteaConfig: { url: "https://gitea.example.com", defaultOwner: "mirror" } as any,
    scheduleConfig: scheduleConfig as any,
    cleanupConfig: { enabled: false } as any,
  });
}

async function readSchedule() {
  const [row] = await db.select().from(schema.configs).where(eq(schema.configs.id, "config-1"));
  return row.scheduleConfig as any;
}

beforeEach(() => {
  if (!isolated) return;
  for (const table of ["mirror_jobs", "repositories", "configs"]) sqlite.run(`DELETE FROM ${table}`);
});

describe.skipIf(!isolated)("a scheduled run records a job (#620)", () => {
  test("lists every item, marks the handled ones and closes the job", async () => {
    const run = await startResumableRun({
      userId: "u1",
      jobType: "sync",
      itemIds: ["a", "b", "c"],
      message: "Scheduled sync of 3 repositories",
    });
    expect(run.jobId).toBeTruthy();
    expect(shutdown.getShutdownStatus().activeJobs).toContain(run.jobId!);

    await run.done("a", "acme/a");
    await run.done("b", "acme/b");
    let row = await readJob(run.jobId!);
    expect(row.inProgress).toBe(true);
    expect(row.jobType).toBe("sync");
    expect(row.itemIds).toEqual(["a", "b", "c"]);
    expect(row.completedItemIds).toEqual(["a", "b"]);

    await run.finish(`Scheduled sync handled ${run.doneCount} of 3 repositories`);
    row = await readJob(run.jobId!);
    expect(row.inProgress).toBe(false);
    expect(row.completedAt).toBeTruthy();
    expect(row.message).toBe("Scheduled sync handled 2 of 3 repositories");
    expect(shutdown.getShutdownStatus().activeJobs).not.toContain(run.jobId!);
  });

  test("a run its process never finished is resumed with the items it had not reached", async () => {
    const run = await startResumableRun({
      userId: "u1",
      jobType: "sync",
      itemIds: ["a", "b", "c"],
      message: "Scheduled sync of 3 repositories",
    });
    await run.done("a", "acme/a");

    // The next process starts after the job's last write.
    const nextStart = new Date(Date.now() + 60_000);
    const [found] = await db
      .select()
      .from(schema.mirrorJobs)
      .where(and(eq(schema.mirrorJobs.id, run.jobId!), buildInterruptedJobsCondition(schema.mirrorJobs, nextStart, nextStart)));
    expect(found).toBeTruthy();

    const resumed = await helpers.resumeInterruptedJob(found);
    expect(resumed?.job.jobType).toBe("sync");
    expect(resumed?.remainingItemIds).toEqual(["b", "c"]);

    await run.finish("done");
  });

  test("goes on without a job when the database refuses one", async () => {
    sqlite.run("ALTER TABLE mirror_jobs RENAME TO mirror_jobs_off");
    try {
      const run = await startResumableRun({
        userId: "u1",
        jobType: "mirror",
        itemIds: ["a"],
        message: "Scheduled mirror of 1 new repositories",
      });
      expect(run.jobId).toBeNull();
      await run.done("a");
      expect(run.doneCount).toBe(1);
      await run.finish("done");
    } finally {
      sqlite.run("ALTER TABLE mirror_jobs_off RENAME TO mirror_jobs");
    }
  });
});

describe.skipIf(!isolated)("stuck statuses after a restart (#620)", () => {
  async function insertInterruptedJob(extra: Record<string, unknown> = {}) {
    await db.insert(schema.mirrorJobs).values({
      id: "job-1",
      userId: "u1",
      message: "Scheduled sync of 2 repositories",
      status: "mirroring",
      jobType: "sync",
      inProgress: true,
      itemIds: ["repo-done", "repo-next"],
      completedItemIds: ["repo-done"],
      completedItems: 1,
      totalItems: 2,
      startedAt: new Date(Date.now() - 20 * 60 * 1000),
      // Before this process started, so the job counts as interrupted.
      lastCheckpoint: new Date(Date.now() - 60 * 60 * 1000),
      ...extra,
    });
  }

  async function insertRepos() {
    await insertConfig({ enabled: false });
    const stale = new Date(Date.now() - 60 * 60 * 1000);
    await db.insert(schema.repositories).values([
      repoRow("acme/done", { status: "synced", updatedAt: stale }),
      repoRow("acme/next", { status: "syncing", updatedAt: stale }),
      repoRow("acme/alone", { status: "syncing", updatedAt: stale }),
    ]);
  }

  async function readRepo(id: string) {
    const [row] = await db.select().from(schema.repositories).where(eq(schema.repositories.id, id));
    return row;
  }

  async function activityFor(repositoryId: string) {
    return db.select().from(schema.mirrorJobs).where(eq(schema.mirrorJobs.repositoryId, repositoryId));
  }

  test("a row its job will resume is told so, a row without one is left for a retry", async () => {
    await insertRepos();
    await insertInterruptedJob();

    const result = await stuck.resetStuckMirrorStatuses({ cutoff: new Date() });

    expect(result).toEqual({ repositories: 1, organizations: 0, resuming: 1 });

    const next = await readRepo("repo-next");
    expect(next.status).toBe("failed");
    expect(next.errorMessage).toContain("resumes on its own");
    expect(await activityFor("repo-next")).toHaveLength(0);

    const alone = await readRepo("repo-alone");
    expect(alone.status).toBe("failed");
    expect(alone.errorMessage).toBe(stuck.buildStuckResetErrorMessage("syncing"));
    const entries = await activityFor("repo-alone");
    expect(entries).toHaveLength(1);
    expect(entries[0].status).toBe("failed");

    expect((await readRepo("repo-done")).status).toBe("synced");
  });

  test("a job that used up its resumes does not count, recovery fails it instead", async () => {
    await insertInterruptedJob({ resumeAttempts: MAX_RESUMES_WITHOUT_PROGRESS });
    expect([...(await stuck.findItemsAwaitingResume())]).toEqual([]);
  });

  test("a finished job does not count", async () => {
    await insertInterruptedJob({ inProgress: false, completedAt: new Date() });
    expect([...(await stuck.findItemsAwaitingResume())]).toEqual([]);
  });
});

describe.skipIf(!isolated)("a start keeps the next planned run (#620)", () => {
  test("an overdue run stays overdue, so the scheduler runs it right after start", async () => {
    const overdue = new Date(Date.now() - 3 * 60 * 60 * 1000);
    const lastRun = new Date(Date.now() - 11 * 60 * 60 * 1000);
    await insertConfig({ enabled: true, interval: "8h", nextRun: overdue, lastRun });
    const config = { id: "config-1", userId: "u1", scheduleConfig: await readSchedule() };

    const nextRun = await planScheduleAtBoot(config, new Date());

    expect(nextRun.getTime()).toBe(overdue.getTime());
    const stored = await readSchedule();
    expect(new Date(stored.nextRun).getTime()).toBe(overdue.getTime());
    // No run happened, so the last one keeps its time.
    expect(new Date(stored.lastRun).getTime()).toBe(lastRun.getTime());
  });

  test("a run planned within the period is kept as it is", async () => {
    const planned = new Date(Date.now() + 2 * 60 * 60 * 1000);
    await insertConfig({ enabled: true, interval: "8h", nextRun: planned });
    const config = { id: "config-1", userId: "u1", scheduleConfig: await readSchedule() };

    expect((await planScheduleAtBoot(config, new Date())).getTime()).toBe(planned.getTime());
  });

  test("a run planned under a longer schedule moves to the new, shorter one", async () => {
    const now = new Date();
    await insertConfig({ enabled: true, interval: "1h", nextRun: new Date(now.getTime() + 20 * 60 * 60 * 1000) });
    const config = { id: "config-1", userId: "u1", scheduleConfig: await readSchedule() };

    const nextRun = await planScheduleAtBoot(config, now);

    expect(nextRun.getTime()).toBe(now.getTime() + 60 * 60 * 1000);
    expect(new Date((await readSchedule()).nextRun).getTime()).toBe(nextRun.getTime());
  });

  test("without a planned run, the first one is a period from now, as before", async () => {
    const now = new Date();
    await insertConfig({ enabled: true, interval: "8h" });
    const config = { id: "config-1", userId: "u1", scheduleConfig: await readSchedule() };

    const nextRun = await planScheduleAtBoot(config, now);

    expect(nextRun.getTime()).toBe(now.getTime() + 8 * 60 * 60 * 1000);
    const stored = await readSchedule();
    expect(stored.enabled).toBe(true);
    expect(new Date(stored.nextRun).getTime()).toBe(nextRun.getTime());
  });
});

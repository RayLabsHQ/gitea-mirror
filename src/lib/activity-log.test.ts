/**
 * Runs in the Activity Log, from recording to reading: the real batch runner
 * and job helpers write to an in-memory database, and activity-log.ts reads
 * it back. mock.module is process-wide in bun, so this file runs in its own
 * process.
 */
import { describe, expect, mock, test } from "bun:test";
import { Database } from "bun:sqlite";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { vi } from "bun:test";
import * as schema from "@/lib/db/schema";
import { runsIsolated } from "@/tests/isolated";
import { parseActivityFilter, type ActivityFilterParams } from "./activity-filter";

const isolated = runsIsolated(import.meta.path);

describe.skipIf(!isolated)("runs in the Activity Log", async () => {
  const sqlite = new Database(":memory:");
  const db = drizzle({ client: sqlite });
  const folder = join(process.cwd(), "drizzle");
  const journal = JSON.parse(readFileSync(join(folder, "meta", "_journal.json"), "utf8")) as { entries: { tag: string }[] };
  for (const { tag } of journal.entries) {
    for (const statement of readFileSync(join(folder, `${tag}.sql`), "utf8").split("--> statement-breakpoint")) {
      if (statement.trim()) sqlite.run(statement);
    }
  }
  sqlite.run("INSERT INTO users (id, email, username, name) VALUES ('u', 'u@example.com', 'u', 'User')");
  sqlite.run("INSERT INTO configs (id, user_id, name, is_active, github_config, gitea_config, schedule_config, cleanup_config) VALUES ('c', 'u', 'Default', 1, '{}', '{}', '{}', '{}')");
  const repo = (id: string, owner = "acme") => {
    sqlite.run(
      "INSERT INTO repositories (id, user_id, config_id, name, full_name, normalized_full_name, url, clone_url, owner, default_branch) VALUES (?, 'u', 'c', ?, ?, ?, 'https://x', 'https://x', ?, 'main')",
      [id, id, `${owner}/${id}`, `${owner}/${id}`, owner],
    );
    return { id, name: id };
  };
  const repos = [repo("alpha"), repo("bravo"), repo("charlie"), repo("delta")];

  mock.module("@/lib/db", () => ({ ...schema, db }));
  const helpers = await vi.importActual<typeof import("@/lib/helpers")>("@/lib/helpers");
  mock.module("@/lib/helpers", () => helpers);
  const { createMirrorJob } = helpers;
  const { closeInterruptedRuns, withActivityRun, withActivityTrigger } = await import("./activity-run");
  const { recordImports } = await import("./import-activity");
  const { processWithResilience } = await import("./utils/concurrency");
  const { deleteEntriesOfDeletedRuns, entryConditions, listEntries, listRows, notInRunGoingOn, summarizeRows } =
    await import("./activity-log");

  const rows = async (params: ActivityFilterParams = {}) =>
    (await listRows("u", parseActivityFilter(params), { limit: 50 })).activities;
  const names = async (params: ActivityFilterParams = {}) =>
    (await rows(params)).map((row) => row.repositoryName ?? `run of ${row.run?.total}`).sort();

  const entry = (item: { id: string; name: string }, values: Partial<Parameters<typeof createMirrorJob>[0]>) =>
    createMirrorJob({ kind: "sync", userId: "u", repositoryId: item.id, repositoryName: item.name, message: item.name, status: "synced", ...values });

  // alpha pulls, bravo has no push, charlie fails, delta is held back.
  await withActivityTrigger("schedule", () =>
    processWithResilience(
      repos,
      async (item) => {
        await entry(item, { status: "syncing", message: `Started ${item.name}` });
        if (item.id === "bravo") await entry(item, { kind: "sync-no-push" });
        else if (item.id === "charlie") await entry(item, { status: "failed", details: "It failed. Error: no such token" });
        else if (item.id === "delta") await entry(item, { kind: "force-push", status: "pending-approval" });
        else {
          await entry(item, { kind: "snapshot", message: "Snapshot created for alpha" });
          await entry(item, {});
        }
      },
      { userId: "u", jobType: "sync", getItemId: (item) => item.id, getItemName: (item) => item.name },
    ),
  );
  const run = (await rows()).find((row) => row.run)!;

  test("a run is one row that counts its repositories", () => {
    expect(run).toMatchObject({ status: "failed", kind: "sync", trigger: "schedule", inProgress: false });
    expect(run.run).toMatchObject({
      total: 4, done: 4, failed: 1, failedNames: ["charlie"], pulled: 1, unchanged: 1, heldBack: 1, warnings: 0, mirrored: 0,
    });
  });

  test("a sync held back has its own row next to the run", async () => {
    expect(await names()).toEqual(["delta", "run of 4"]);
  });

  test("the run's entries carry its trigger and the repository's full name", async () => {
    const { activities } = await listEntries(entryConditions("u", parseActivityFilter({}), { runId: run.id }), { limit: 50 });
    expect(activities).toHaveLength(9);
    expect(activities.every((item) => item.trigger === "schedule")).toBe(true);
    expect(activities[0]!.repositoryFullName).toBe(`acme/${activities[0]!.repositoryName}`);
  });

  test("Problems counts the run once, and good runs are left out", async () => {
    await withActivityTrigger("user", () =>
      processWithResilience([repos[0]!], async (item) => void (await entry(item, {})), {
        userId: "u", jobType: "sync", getItemId: (item) => item.id, getItemName: (item) => item.name,
      }),
    );
    expect(await names({ problems: "1" })).toEqual(["delta", "run of 4"]);
    expect(await summarizeRows("u", parseActivityFilter({}))).toMatchObject({ matching: 3, problems: 2 });
  });

  test("a run of one repository goes by its name and says what happened to it", async () => {
    const single = (await rows()).find((row) => row.run?.total === 1)!;
    expect(single).toMatchObject({ repositoryId: "alpha", repositoryFullName: "acme/alpha", trigger: "user", status: "synced" });
    expect(single.run!.only).toMatchObject({ kind: "sync", status: "synced" });
  });

  test("a repository's name lists what happened to it, inside runs too, without the starts", async () => {
    const charlie = await rows({ name: "acme/charlie" });
    expect(charlie.map((row) => row.status)).toEqual(["failed"]);
    expect(await names({ name: "acme/alpha" })).toEqual(["alpha", "alpha", "alpha"]);
  });

  test("things runs do along the way are found by their kind, and a search finds the run around a match", async () => {
    expect(await names({ kind: "snapshot" })).toEqual(["alpha"]);
    expect(await names({ kind: "sync" })).toEqual(["alpha", "run of 4"]);
    expect(await names({ q: "such token" })).toEqual(["run of 4"]);
    expect(await names({ q: "100%" })).toEqual([]);
  });

  test("a name is found without its separators, with a typing error only when nothing has the words", async () => {
    const similar = async (q: string) => (await summarizeRows("u", parseActivityFilter({ q }))).similar;
    expect(await names({ q: "acmecharlie failed" })).toEqual(["run of 4"]);
    expect(await similar("acmecharlie failed")).toBe(false);
    expect(await names({ q: "chalrie" })).toEqual(["run of 4"]);
    expect(await similar("chalrie")).toBe(true);
    expect(await names({ q: "kubernetes" })).toEqual([]);
    expect(await similar("kubernetes")).toBe(false);
  });

  test("the second try decides", async () => {
    await processWithResilience(
      [repos[2]!, repos[1]!],
      async (item) => {
        await entry(item, { status: "failed" });
        await entry(item, {});
      },
      { userId: "u", jobType: "sync", getItemId: (item) => item.id, getItemName: (item) => item.name },
    );
    const again = (await rows()).find((row) => row.run?.total === 2)!;
    expect(again.status).toBe("synced");
    expect(again.run).toMatchObject({ failed: 0, pulled: 2 });
  });

  test("an import counts its organizations apart, and is found by their name", async () => {
    await recordImports({
      userId: "u",
      from: "GitHub",
      entries: [
        { repositoryId: "alpha", repositoryName: "alpha", message: "alpha", details: "" },
        { repositoryId: "bravo", repositoryName: "bravo", message: "bravo", details: "" },
        { organizationId: "o", organizationName: "initech", message: "initech", details: "" },
      ],
    });
    const row = (await rows()).find((candidate) => candidate.kind === "import")!;
    expect(row.run).toMatchObject({ total: 2, organizations: 1 });
    expect((await rows({ name: "initech" })).map((found) => found.organizationName)).toEqual(["initech"]);
  });

  test("a run going on without a job stays when the log is cleared, and a restart closes it", async () => {
    const heading = await createMirrorJob({
      kind: "sync", userId: "u", organizationId: "o", organizationName: "initech", message: "Started", status: "mirroring", startsRun: true,
    });
    const deletable = async () =>
      (await db.select({ id: schema.mirrorJobs.id }).from(schema.mirrorJobs).where(notInRunGoingOn("u"))).map(({ id }) => id);
    const problems = async () => (await summarizeRows("u", parseActivityFilter({}))).problems;
    const before = await problems();
    await withActivityRun(heading, async () => {
      const failed = await entry(repos[0]!, { status: "failed" });
      expect(await deletable()).not.toContain(heading);
      expect(await deletable()).not.toContain(failed);
      expect((await rows()).find((row) => row.id === heading)?.inProgress).toBe(true);
      expect(await problems()).toBe(before + 1);
      expect(await closeInterruptedRuns()).toBe(0);
    });
    expect(await deletable()).toContain(heading);
    // An entry that only says work started is no run.
    const started = await entry(repos[1]!, { status: "syncing" });
    expect(await closeInterruptedRuns()).toBe(1);
    expect((await rows()).find((row) => row.id === heading)).toMatchObject({ status: "failed", inProgress: false });
    expect((await rows()).find((row) => row.id === started)?.status).toBe("syncing");
  });

  test("a repository in a long pass says how far it is, only in the run doing it (#867)", async () => {
    const { trackPassProgress } = await import("./pass-progress");
    const heading = await createMirrorJob({ kind: "sync", userId: "u", message: "Started", status: "syncing", startsRun: true });
    await withActivityRun(heading, async () => {
      await entry(repos[0]!, { status: "syncing" });
      const pass = trackPassProgress("alpha", "pull-requests", 18273);
      pass.update(3200);
      const progress = { step: "pull-requests" as const, done: 3200, total: 18273 };
      const shown = async () => (await listEntries(entryConditions("u", parseActivityFilter({})), { limit: 50 })).activities.filter((found) => found.progress);
      expect((await shown()).map((found) => [found.batchId, found.progress])).toEqual([[heading, progress]]);
      expect((await rows()).find((row) => row.id === heading)?.progress).toEqual(progress);
      pass.stop();
      expect(await shown()).toEqual([]);
    });
    sqlite.run("DELETE FROM mirror_jobs WHERE id = ? OR batch_id = ?", [heading, heading]);
  });

  test("a run that is deleted takes its entries along, and nothing else", async () => {
    const before = sqlite.query("SELECT count(*) AS n FROM mirror_jobs").get() as { n: number };
    expect(await deleteEntriesOfDeletedRuns("u")).toBe(0);
    sqlite.run("DELETE FROM mirror_jobs WHERE id = ?", [run.id]);
    expect(await deleteEntriesOfDeletedRuns("u")).toBe(9);
    const after = sqlite.query("SELECT count(*) AS n FROM mirror_jobs").get() as { n: number };
    expect(after.n).toBe(before.n - 10);
  });
});

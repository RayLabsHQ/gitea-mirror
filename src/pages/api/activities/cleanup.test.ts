/**
 * POST /api/activities/cleanup clears the activity log but keeps the jobs
 * still running (#756): a running batch writes its progress to its row after
 * every repository, and recovery resumes it from that row after a restart.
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
  // The seed below only needs the two tables the route touches.
  sqlite.run("PRAGMA foreign_keys = OFF");
  mock.module("@/lib/auth-guards", () => ({
    requireAuthenticatedUserId: mock(async () => ({ userId: "user-1" })),
  }));
  mock.module("@/lib/db", () => ({ ...schema, db }));
}

const { POST } = isolated ? await import("./cleanup") : { POST: undefined as any };

function seedJob(id: string, { userId = "user-1", inProgress = false } = {}) {
  sqlite.run(
    `INSERT INTO mirror_jobs (id, user_id, status, message, job_type, in_progress) VALUES (?, ?, ?, ?, 'sync', ?)`,
    [id, userId, inProgress ? "mirroring" : "synced", `job ${id}`, inProgress ? 1 : 0]
  );
}

function seedEvent(id: string, userId = "user-1") {
  sqlite.run(`INSERT INTO events (id, user_id, channel, payload) VALUES (?, ?, 'mirror-status', '{}')`, [id, userId]);
}

const rows = (table: string) =>
  (sqlite.query(`SELECT id FROM ${table} ORDER BY id`).all() as { id: string }[]).map((row) => row.id);

beforeEach(() => {
  if (!isolated) return;
  sqlite.run("DELETE FROM mirror_jobs");
  sqlite.run("DELETE FROM events");
});

describe.skipIf(!isolated)("POST /api/activities/cleanup", () => {
  test("deletes finished jobs and events, and keeps the jobs still running (#756)", async () => {
    seedJob("done-1");
    seedJob("done-2");
    seedJob("running", { inProgress: true });
    seedJob("theirs", { userId: "user-2" });
    seedEvent("event-1");
    seedEvent("event-theirs", "user-2");

    const response = await POST({
      request: new Request("http://localhost/api/activities/cleanup", { method: "POST" }),
      locals: {},
    } as any);

    expect(response.status).toBe(200);
    expect((await response.json()).result).toEqual({ mirrorJobsDeleted: 2, eventsDeleted: 1 });
    expect(rows("mirror_jobs")).toEqual(["running", "theirs"]);
    const running = sqlite.query("SELECT status, in_progress FROM mirror_jobs WHERE id = 'running'").get();
    expect(running).toEqual({ status: "mirroring", in_progress: 1 });
    expect(rows("events")).toEqual(["event-theirs"]);
  });
});

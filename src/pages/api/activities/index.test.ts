/**
 * GET /api/activities: the feed must accept every status a mirror job can hold.
 *
 * "warning" is an activity-only status (see mirrorJobSchema) written when all
 * releases were filtered out of a repository. repoStatusEnum does not contain
 * it, and parsing with it turned the whole feed into a 500.
 *
 * The route runs real SQL, so it gets an in-memory database with the
 * migrations applied. mock.module is process-wide in bun, so this file runs
 * in its own process.
 */
import { describe, expect, mock, test } from "bun:test";
import { Database } from "bun:sqlite";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import * as schema from "@/lib/db/schema";
import { runsIsolated } from "@/tests/isolated";

const isolated = runsIsolated(import.meta.path);

describe.skipIf(!isolated)("activities route", async () => {
  const sqlite = new Database(":memory:");
  const db = drizzle({ client: sqlite });
  const folder = join(process.cwd(), "drizzle");
  const journal = JSON.parse(readFileSync(join(folder, "meta", "_journal.json"), "utf8")) as {
    entries: { tag: string }[];
  };
  for (const entry of journal.entries) {
    for (const statement of readFileSync(join(folder, `${entry.tag}.sql`), "utf8").split("--> statement-breakpoint")) {
      if (statement.trim()) sqlite.run(statement);
    }
  }
  sqlite.run("INSERT INTO users (id, email, username, name) VALUES ('user-1', 'u1@example.com', 'u1', 'User')");

  // Shaped like what the sync writes when the release filters empty a
  // destination (gitea.ts).
  await db.insert(schema.mirrorJobs).values([
    {
      id: "job-warning",
      userId: "user-1",
      repositoryId: "repo-1",
      repositoryName: "ollama",
      details:
        "12 releases deleted by the release filters; the destination now has none. Check the include/exclude tag patterns and the pre-release setting.",
      status: "warning",
      message: "All releases removed from mirrors/ollama",
      timestamp: new Date("2026-10-29T12:00:05.000Z"),
      jobType: "mirror",
    },
    {
      id: "job-mirrored",
      userId: "user-1",
      repositoryId: "repo-2",
      repositoryName: "other",
      status: "mirrored",
      message: "Successfully mirrored repository: other",
      timestamp: new Date("2026-10-29T11:00:02.000Z"),
      jobType: "mirror",
    },
  ]);

  mock.module("@/lib/db", () => ({ ...schema, db }));
  mock.module("@/lib/auth-guards", () => ({
    requireAuthenticatedUserId: async () => ({ userId: "user-1" }),
  }));

  const { GET } = await import("./index");

  test("activity feed returns warning jobs instead of failing", async () => {
    const response = await GET({
      request: new Request("http://localhost/api/activities"),
      locals: {},
    } as any);
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.success).toBe(true);
    expect(body.activities.map((entry: any) => entry.status)).toEqual(["warning", "mirrored"]);
    expect(body.activities[0].repositoryName).toBe("ollama");
    expect(body.activities[0].message).toBe("All releases removed from mirrors/ollama");
    expect(body.summary.latestStatusCounts).toEqual({ warning: 1, mirrored: 1 });
  });
});

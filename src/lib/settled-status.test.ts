/**
 * The status before a mirror or sync on its Activity Log entry (#835), from
 * the row to what the page reads. The real helpers write to an in-memory
 * database that replaces @/lib/db through mock.module, so the file runs in
 * its own process.
 */
import { afterAll, beforeEach, describe, expect, mock, test, vi } from "bun:test";
import { Database } from "bun:sqlite";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { eq } from "drizzle-orm";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as schema from "@/lib/db/schema";
import type { ActivityStatus, RepoStatus } from "@/types/Repository";
import { runsIsolated } from "@/tests/isolated";
import { parseActivityFilter } from "./activity-filter";

const isolated = runsIsolated(import.meta.path);

describe.skipIf(!isolated)("the status before a mirror or sync (#835)", async () => {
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
  // Nothing listens on this port, so real work on the destination fails.
  const destination = { provider: "gitea", url: "http://127.0.0.1:1", token: "t", defaultOwner: "me" };
  sqlite.run(
    "INSERT INTO configs (id, user_id, name, is_active, github_config, gitea_config, schedule_config, cleanup_config) VALUES ('c', 'u', 'Default', 1, '{}', ?, '{}', '{}')",
    [JSON.stringify(destination)],
  );

  // An approved sync takes a snapshot first; keep it out of data/.
  const backups = mkdtempSync(join(tmpdir(), "settled-status-"));
  process.env.PRE_SYNC_BACKUP_DIR = backups;
  afterAll(() => rmSync(backups, { recursive: true, force: true }));

  let readsFail = false;
  const settledDb = new Proxy(db, {
    get(target, name) {
      const value = Reflect.get(target, name);
      if (typeof value !== "function") return value;
      return (...args: any[]) => {
        // Only the read of the status asks for this column by name.
        if (name === "select" && readsFail && args[0]?.errorMessage) throw new Error("database is locked");
        return value.apply(target, args);
      };
    },
  });
  mock.module("@/lib/db", () => ({ ...schema, db: settledDb }));
  const helpers = await vi.importActual<typeof import("@/lib/helpers")>("@/lib/helpers");
  mock.module("@/lib/helpers", () => helpers);
  const { createMirrorJob } = helpers;
  const { createMirrorDispatcher, syncRepositoryOnDestination } = await import("./mirror-dispatch");
  const { settledRepositoryStatus } = await import("./settled-status");
  const { resetStuckMirrorStatuses } = await import("./stuck-status-recovery");
  const { recordRateLimitPause } = await import("./rate-limit-pause");
  const { entryConditions, listEntries } = await import("./activity-log");

  const setRow = (status: RepoStatus, errorMessage: string | null = null) =>
    db.update(schema.repositories).set({ status, errorMessage }).where(eq(schema.repositories.id, "r"));
  const readRow = async () => (await db.select().from(schema.repositories))[0]!;
  const config = async () => (await db.select().from(schema.configs))[0] as any;
  const entry = (values: Partial<Parameters<typeof createMirrorJob>[0]>) =>
    createMirrorJob({ kind: "sync", userId: "u", repositoryId: "r", repositoryName: "r", message: "m", status: "synced", ...values });

  /** What the log says, oldest first: "before > after", or the status alone. */
  const log = async () => {
    const { activities } = await listEntries(entryConditions("u", parseActivityFilter({})), { limit: 50 });
    return activities
      .filter((item) => item.repositoryId)
      .map((item) => (item.previousStatus ? `${item.previousStatus} > ${item.status}` : item.status))
      .reverse();
  };

  /** Run `work` as the sync or mirror of the repository, the way every caller does. */
  async function run(mode: "sync" | "mirror", work: () => Promise<unknown>, copy: Record<string, unknown> = {}) {
    const dispatcher = createMirrorDispatcher({
      push: work, giteaMirror: work, giteaOrgMirror: work, giteaSync: work, settledStatus: settledRepositoryStatus,
    });
    const repository = { ...(await readRow()), ...copy } as any;
    return mode === "sync"
      ? dispatcher.sync({ config: await config(), repository })
      : dispatcher.mirror({ config: await config(), octokit: null, repository });
  }

  /** The end of a sync, with what the real one writes on the row. */
  const end = async (row: RepoStatus, status: ActivityStatus, values: Partial<Parameters<typeof createMirrorJob>[0]> = {}) => {
    await setRow(row, status === "warning" || status === "failed" ? "something is wrong" : null);
    await entry({ status, ...values });
  };

  /** Wait for a route's background work. */
  async function until(done: () => Promise<boolean>) {
    const realTimeout = (globalThis as any).__originalSetTimeout as typeof setTimeout;
    for (let i = 0; i < 500 && !(await done()); i++) await new Promise((resolve) => realTimeout(resolve, 10));
  }

  beforeEach(() => {
    readsFail = false;
    sqlite.run("DELETE FROM mirror_jobs");
    sqlite.run("DELETE FROM repositories");
    sqlite.run(
      "INSERT INTO repositories (id, user_id, config_id, name, full_name, normalized_full_name, url, clone_url, owner, organization, default_branch) VALUES ('r', 'u', 'c', 'r', 'acme/r', 'acme/r', 'https://github.com/acme/r', 'https://github.com/acme/r.git', 'acme', 'acme', 'main')",
    );
  });

  test("a sync says it on the entry about its end, not on the start or on what happened on the way", async () => {
    await setRow("synced");
    await run("sync", async () => {
      await setRow("syncing");
      await entry({ status: "syncing" });
      await entry({ kind: "snapshot", status: "synced" });
      await entry({ status: "warning", message: "Gitea could not pull" });
      await end("synced", "synced");
      await entry({ kind: "source-change", status: "synced" });
    });
    expect(await log()).toEqual(["syncing", "synced", "warning", "synced > synced", "synced"]);
  });

  test("the row decides, whatever status the caller's copy has", async () => {
    await setRow("failed", "it broke");
    await run("mirror", () => end("mirrored", "mirrored", { kind: "mirror" }), { status: "imported" });
    expect(await log()).toEqual(["failed > mirrored"]);
  });

  test("a repository whose last run left parts out was at warning, as the pages show it", async () => {
    await setRow("synced", "Not copied: issues");
    await run("sync", () => end("synced", "synced", { kind: "sync-no-push" }));
    await run("sync", () => end("synced", "warning"));
    expect(await log()).toEqual(["warning > synced", "synced > warning"]);
  });

  test("a sync held back by a force push", async () => {
    await setRow("synced");
    await run("sync", () => end("pending-approval", "pending-approval", { kind: "force-push" }));
    expect(await log()).toEqual(["synced > pending-approval"]);
  });

  test("a row a crash left in the middle of its work says nothing about before", async () => {
    await setRow("syncing");
    await run("sync", () => end("synced", "synced"));
    expect(await log()).toEqual(["synced"]);
  });

  test("nor does a row that recovery handed back to its job, which was not a failure", async () => {
    await setRow("syncing");
    await resetStuckMirrorStatuses({ cutoff: new Date(Date.now() + 60_000), awaitingResume: new Set(["r"]) });
    expect((await readRow()).status).toBe("failed");
    await run("sync", () => end("synced", "synced"));
    expect(await log()).toEqual(["synced"]);
  });

  test("no change is claimed when the repository does not show the entry's status", async () => {
    // A repository at warning shows the pause's own status again.
    for (const left of [null, "Not copied: issues"]) {
      await setRow("synced", left);
      await run("sync", async () => {
        const repository = await readRow();
        await setRow("syncing", left);
        await recordRateLimitPause({ userId: "u", repository, action: "sync", error: new Error("rate limit") });
      });
    }
    await setRow("archived");
    await run("sync", () => end("archived", "synced"));
    expect(await log()).toEqual(["warning", "warning", "synced"]);
  });

  test("work outside a mirror or sync has no status before", async () => {
    await setRow("synced");
    await entry({});
    expect(await log()).toEqual(["synced"]);
  });

  test("a status that cannot be read does not stop the sync", async () => {
    const work = async () => {
      await end("synced", "synced");
      return "done";
    };
    await setRow("failed");
    readsFail = true;
    expect(await settledRepositoryStatus("r")).toBeUndefined();
    expect(await run("sync", work)).toBe("done");
    expect(await log()).toEqual(["synced"]);
  });

  test("the real sync, when it fails", async () => {
    await setRow("synced");
    await expect(syncRepositoryOnDestination({ config: await config(), repository: (await readRow()) as any })).rejects.toThrow();
    expect((await log()).at(-1)).toBe("synced > failed");
  });

  test("Mirror on an organization, which does not go through the dispatcher", async () => {
    const { mirrorGitHubOrgToGitea } = await import("./gitea");
    await setRow("mirrored", "Not copied: releases");
    await mirrorGitHubOrgToGitea({
      organization: { id: "o", name: "acme" } as any,
      octokit: null,
      config: { ...(await config()), githubConfig: { mirrorStrategy: "flat-user" } },
    }).catch(() => {});
    expect(await log()).toContain("warning > failed");
  });

  test("Retry, and an approved sync, which claims the row before the work", async () => {
    const call = async (route: string, body: unknown) => {
      const { POST } = await import(route);
      const request = new Request("http://localhost/api", { method: "POST", body: JSON.stringify(body) });
      const response: Response = await POST({ request, locals: { user: { id: "u" }, session: { userId: "u" } } });
      expect(response.status).toBe(200);
      // Retry tries more than once; its own entry says when it is through.
      await until(async () => {
        const going = await db.select().from(schema.mirrorJobs).where(eq(schema.mirrorJobs.inProgress, true));
        return going.length === 0 && (await log()).some((line) => line.endsWith("> failed"));
      });
    };
    await setRow("synced", "Not copied: issues");
    await call("@/pages/api/job/retry-repo", { repositoryIds: ["r"] });
    expect(await log()).toContain("warning > failed");

    sqlite.run("DELETE FROM mirror_jobs");
    await setRow("pending-approval", "Force-push detected");
    await call("@/pages/api/job/approve-sync", { repositoryIds: ["r"], action: "approve" });
    expect(await log()).toContain("pending-approval > failed");
  });
});

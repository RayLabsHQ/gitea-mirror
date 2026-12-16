import { describe, test, expect, mock, beforeEach } from "bun:test";
import { createHmac } from "node:crypto";
import { Database } from "bun:sqlite";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { eq } from "drizzle-orm";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import * as schema from "@/lib/db/schema";
import { encrypt } from "@/lib/utils/encryption";
import { runsIsolated } from "@/tests/isolated";

const isChild = runsIsolated(import.meta.path);

process.env.ENCRYPTION_SECRET ??= "github-webhook-test-encryption-secret-0123456789";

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

const syncCalls: string[] = [];
const backgroundTasks: Promise<unknown>[] = [];

function sign(body: string, key: string): string {
  return "sha256=" + createHmac("sha256", key).update(body, "utf8").digest("hex");
}

function makeRequest(
  body: string,
  { event = "push", signature }: { event?: string; signature?: string } = {}
): Request {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    "x-github-event": event,
  };
  if (signature !== undefined) {
    headers["x-hub-signature-256"] = signature;
  }
  return new Request("http://localhost/api/webhooks/github", {
    method: "POST",
    headers,
    body,
  });
}

if (isChild) {
  applyMigrations();

  mock.module("@/lib/db", () => ({
    ...schema,
    db,
  }));

  mock.module("@/lib/mirror-dispatch", () => ({
    syncRepositoryOnDestination: mock(async ({ repository }: { repository: { fullName: string } }) => {
      syncCalls.push(repository.fullName);
      return { synced: true };
    }),
  }));

  mock.module("@/lib/utils/background-task", () => ({
    runInBackground: (_label: string, fn: () => Promise<unknown>) => {
      backgroundTasks.push(fn());
    },
  }));

  mock.module("@/lib/utils/concurrency", () => ({
    processWithResilience: async <T, R>(items: T[], worker: (item: T) => Promise<R>) => {
      const results: R[] = [];
      for (const item of items) {
        results.push(await worker(item));
      }
      return results;
    },
  }));

  const { POST } = await import("./github");

  const TEST_WEBHOOK_KEY = "test-webhook-signing-key";

  beforeEach(async () => {
    syncCalls.length = 0;
    backgroundTasks.length = 0;
    delete process.env.GITHUB_WEBHOOK_SECRET;
    delete process.env.GITHUB_WEBHOOK_ENABLED;

    sqlite.run("DELETE FROM repositories");
    sqlite.run("DELETE FROM organizations");
    sqlite.run("DELETE FROM configs");
    sqlite.run("DELETE FROM users");

    const now = new Date();
    await db.insert(schema.users).values({
      id: "user-1",
      email: "admin@example.com",
      name: "Admin",
      createdAt: now,
      updatedAt: now,
    });

    await db.insert(schema.configs).values({
      id: "cfg-1",
      userId: "user-1",
      name: "Default",
      isActive: true,
      githubConfig: {
        owner: "acme",
        type: "personal",
        token: "",
        webhookEnabled: true,
        webhookSecret: encrypt(TEST_WEBHOOK_KEY),
      } as schema.Config["githubConfig"],
      giteaConfig: { url: "http://gitea:3000", username: "admin", token: "gt-token" } as schema.Config["giteaConfig"],
      scheduleConfig: { enabled: false, interval: 3600 },
      cleanupConfig: { deleteIfNotInGitHub: false },
      createdAt: now,
      updatedAt: now,
    });

    await db.insert(schema.repositories).values({
      id: "repo-1",
      userId: "user-1",
      configId: "cfg-1",
      name: "demo",
      fullName: "acme/demo",
      normalizedFullName: "acme/demo",
      url: "https://github.com/acme/demo",
      cloneUrl: "https://github.com/acme/demo.git",
      sourceProvider: "github",
      sourceUrl: "https://github.com",
      sourceRepoId: "123456",
      owner: "acme",
      organization: "acme",
      status: "mirrored",
      visibility: "private",
      defaultBranch: "main",
      createdAt: now,
      updatedAt: now,
    });
  });

  describe("POST /api/webhooks/github", () => {
    test("returns 404 when webhook is disabled even if secret is stored", async () => {
      await db
        .update(schema.configs)
        .set({
          githubConfig: {
            owner: "acme",
            type: "personal",
            token: "",
            webhookEnabled: false,
            webhookSecret: encrypt(TEST_WEBHOOK_KEY),
          } as schema.Config["githubConfig"],
        })
        .where(eq(schema.configs.id, "cfg-1"));

      const body = JSON.stringify({ repository: { id: 123456, full_name: "acme/demo" } });
      const res = await POST({
        request: makeRequest(body, { signature: sign(body, TEST_WEBHOOK_KEY) }),
      } as never);
      expect(res.status).toBe(404);
      expect(syncCalls).toEqual([]);
    });

    test("returns 404 when webhook is enabled but no secret is configured", async () => {
      await db
        .update(schema.configs)
        .set({
          githubConfig: {
            owner: "acme",
            type: "personal",
            token: "",
            webhookEnabled: true,
            webhookSecret: "",
          } as schema.Config["githubConfig"],
        })
        .where(eq(schema.configs.id, "cfg-1"));

      const body = JSON.stringify({ repository: { id: 123456, full_name: "acme/demo" } });
      const res = await POST({ request: makeRequest(body) } as never);
      expect(res.status).toBe(404);
    });

    test("returns 401 when signature is missing or invalid", async () => {
      const body = JSON.stringify({ repository: { id: 123456, full_name: "acme/demo" } });

      const missing = await POST({ request: makeRequest(body) } as never);
      expect(missing.status).toBe(401);

      const bad = await POST({
        request: makeRequest(body, { signature: sign(body, "wrong-key") }),
      } as never);
      expect(bad.status).toBe(401);
    });

    test("returns 200 on ping event", async () => {
      const body = JSON.stringify({ zen: "Keep it logically awesome." });
      const res = await POST({
        request: makeRequest(body, { event: "ping", signature: sign(body, TEST_WEBHOOK_KEY) }),
      } as never);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ ok: true, event: "ping" });
    });

    test("ignores non-push events", async () => {
      const body = JSON.stringify({ action: "created" });
      const res = await POST({
        request: makeRequest(body, { event: "star", signature: sign(body, TEST_WEBHOOK_KEY) }),
      } as never);
      expect(res.status).toBe(200);
      expect(syncCalls).toEqual([]);
    });

    test("queues sync on push matched by sourceRepoId even after rename", async () => {
      const body = JSON.stringify({
        repository: { id: 123456, full_name: "acme/demo-renamed" },
      });
      const res = await POST({
        request: makeRequest(body, { signature: sign(body, TEST_WEBHOOK_KEY) }),
      } as never);
      await Promise.all(backgroundTasks);

      expect(res.status).toBe(202);
      expect(await res.json()).toEqual({ ok: true, queued: ["acme/demo"] });
      expect(syncCalls).toEqual(["acme/demo"]);
    });

    test("queues sync on push matched by normalizedFullName when id differs", async () => {
      const body = JSON.stringify({
        repository: { id: 999999, full_name: "Acme/Demo" },
      });
      const res = await POST({
        request: makeRequest(body, { signature: sign(body, TEST_WEBHOOK_KEY) }),
      } as never);
      await Promise.all(backgroundTasks);

      expect(res.status).toBe(202);
      expect(await res.json()).toEqual({ ok: true, queued: ["acme/demo"] });
      expect(syncCalls).toEqual(["acme/demo"]);
    });

    test("ignores untracked repositories with 200", async () => {
      const body = JSON.stringify({
        repository: { id: 777777, full_name: "acme/unknown" },
      });
      const res = await POST({
        request: makeRequest(body, { signature: sign(body, TEST_WEBHOOK_KEY) }),
      } as never);
      await Promise.all(backgroundTasks);

      expect(res.status).toBe(200);
      expect(syncCalls).toEqual([]);
    });

    test("does not accept env-var secret when DB config has webhook disabled", async () => {
      await db
        .update(schema.configs)
        .set({
          githubConfig: {
            owner: "acme",
            type: "personal",
            token: "",
            webhookEnabled: false,
            webhookSecret: "",
          } as schema.Config["githubConfig"],
        })
        .where(eq(schema.configs.id, "cfg-1"));

      const envKey = "gh-webhook-env-key";
      process.env.GITHUB_WEBHOOK_SECRET = envKey;
      const body = JSON.stringify({ repository: { id: 123456, full_name: "acme/demo" } });
      const res = await POST({
        request: makeRequest(body, { signature: sign(body, envKey) }),
      } as never);

      expect(res.status).toBe(404);
      expect(syncCalls).toEqual([]);
    });

    test("ignores inactive config rows", async () => {
      await db
        .update(schema.configs)
        .set({ isActive: false })
        .where(eq(schema.configs.id, "cfg-1"));

      const body = JSON.stringify({ repository: { id: 123456, full_name: "acme/demo" } });
      const res = await POST({
        request: makeRequest(body, { signature: sign(body, TEST_WEBHOOK_KEY) }),
      } as never);

      expect(res.status).toBe(404);
      expect(syncCalls).toEqual([]);
    });

    test("returns 413 when payload exceeds size limit", async () => {
      const req = new Request("http://localhost/api/webhooks/github", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "content-length": String(6 * 1024 * 1024),
          "x-github-event": "push",
        },
        body: "{}",
      });
      const res = await POST({ request: req } as never);
      expect(res.status).toBe(413);
      expect(syncCalls).toEqual([]);
    });

    test("skips repositories in non-syncable states such as pending-approval or imported", async () => {
      for (const status of ["pending-approval", "imported", "archived", "ignored"]) {
        syncCalls.length = 0;
        await db
          .update(schema.repositories)
          .set({ status })
          .where(eq(schema.repositories.id, "repo-1"));

        const body = JSON.stringify({ repository: { id: 123456, full_name: "acme/demo" } });
        const res = await POST({
          request: makeRequest(body, { signature: sign(body, TEST_WEBHOOK_KEY) }),
        } as never);
        await Promise.all(backgroundTasks);

        expect(res.status).toBe(200);
        expect(syncCalls).toEqual([]);
      }
    });
  });
}

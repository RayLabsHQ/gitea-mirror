import { describe, test, expect, mock, beforeEach } from "bun:test";
import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Config } from "@/lib/db/schema";
import { runsIsolated } from "@/tests/isolated";

const isChild = runsIsolated(import.meta.path);

const SECRET = "test-webhook-secret";

function sign(body: string, secret = SECRET): string {
  return "sha256=" + createHmac("sha256", secret).update(body, "utf8").digest("hex");
}

function pushBody(repository: Record<string, unknown> = {}): string {
  return JSON.stringify({
    ref: "refs/heads/main",
    repository: { id: 123456, full_name: "acme/demo", html_url: "https://github.com/acme/demo", ...repository },
  });
}

function request(
  body: BodyInit,
  { event = "push", signature, contentType = "application/json" }: { event?: string; signature?: string | null; contentType?: string } = {}
): Request {
  const headers: Record<string, string> = { "content-type": contentType, "x-github-event": event };
  const signed = signature === undefined && typeof body === "string" ? sign(body) : signature;
  if (signed) headers["x-hub-signature-256"] = signed;
  return new Request("http://localhost/api/webhooks/github", { method: "POST", headers, body, duplex: "half" } as RequestInit);
}

// Set up only in the child process, so the mocks never reach other files.
const syncs: { fullName: string; steps: string[] | null }[] = [];
const background: Promise<unknown>[] = [];
let syncImpl: () => Promise<unknown> = async () => ({ synced: true });
let db: any;
let sqlite: any;
let schema: typeof import("@/lib/db/schema");
let eq: typeof import("drizzle-orm").eq;
let IN_FLIGHT_SKIP: typeof import("@/lib/utils/in-flight-skip").IN_FLIGHT_SKIP;
let POST: typeof import("./github").POST;

if (isChild) {
  const { Database } = await import("bun:sqlite");
  const { drizzle } = await import("drizzle-orm/bun-sqlite");
  ({ eq } = await import("drizzle-orm"));
  schema = await import("@/lib/db/schema");
  ({ IN_FLIGHT_SKIP } = await import("@/lib/utils/in-flight-skip"));

  sqlite = new Database(":memory:");
  db = drizzle({ client: sqlite });
  const folder = join(process.cwd(), "drizzle");
  const journal = JSON.parse(readFileSync(join(folder, "meta", "_journal.json"), "utf8")) as { entries: { tag: string }[] };
  for (const entry of journal.entries) {
    for (const statement of readFileSync(join(folder, `${entry.tag}.sql`), "utf8").split("--> statement-breakpoint")) {
      if (statement.trim()) sqlite.run(statement);
    }
  }

  mock.module("@/lib/db", () => ({ ...schema, db }));
  mock.module("@/lib/mirror-dispatch", () => ({
    syncRepositoryOnDestination: async ({ repository, plan }: { repository: { fullName: string }; plan?: { steps: Set<string> } }) => {
      syncs.push({ fullName: repository.fullName, steps: plan ? [...plan.steps] : null });
      return syncImpl();
    },
  }));
  mock.module("@/lib/utils/background-task", () => ({
    runInBackground: (_label: string, task: () => Promise<unknown>) => {
      background.push(task());
    },
  }));

  ({ POST } = await import("./github"));
}

describe.skipIf(!isChild)("POST /api/webhooks/github", () => {
  const post = (req: Request) => POST({ request: req } as never);
  const settle = async () => {
    while (background.length) await background.shift();
  };

  async function addRepository(values: Record<string, unknown> = {}) {
    const now = new Date();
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
      status: "synced",
      visibility: "private",
      defaultBranch: "main",
      createdAt: now,
      updatedAt: now,
      ...values,
    });
  }

  beforeEach(async () => {
    process.env.GITHUB_WEBHOOK_SECRET = SECRET;
    syncs.length = 0;
    background.length = 0;
    syncImpl = async () => ({ synced: true });
    for (const table of ["repositories", "organizations", "configs", "users"]) sqlite.run(`DELETE FROM ${table}`);
    const now = new Date();
    await db.insert(schema.users).values({ id: "user-1", email: "a@example.com", name: "A", createdAt: now, updatedAt: now });
    await db.insert(schema.configs).values({
      id: "cfg-1",
      userId: "user-1",
      name: "Default",
      isActive: true,
      githubConfig: { owner: "acme", type: "personal", token: "" } as unknown as Config["githubConfig"],
      giteaConfig: { url: "http://gitea:3000", username: "admin", token: "gt-token" } as unknown as Config["giteaConfig"],
      scheduleConfig: { enabled: false, interval: 3600 },
      cleanupConfig: { deleteIfNotInGitHub: false },
      createdAt: now,
      updatedAt: now,
    });
    await addRepository();
  });

  test("answers 404 while GITHUB_WEBHOOK_SECRET is not set", async () => {
    delete process.env.GITHUB_WEBHOOK_SECRET;
    const res = await post(request(pushBody()));
    expect(res.status).toBe(404);
  });

  test("refuses anything but JSON, the ping included", async () => {
    const body = `payload=${encodeURIComponent(pushBody())}`;
    for (const event of ["ping", "push"]) {
      const res = await post(request(body, { event, contentType: "application/x-www-form-urlencoded" }));
      expect(res.status).toBe(415);
    }
  });

  test("answers 401 to a missing or wrong signature", async () => {
    expect((await post(request(pushBody(), { signature: null }))).status).toBe(401);
    expect((await post(request(pushBody(), { signature: sign(pushBody(), "other") }))).status).toBe(401);
    expect(syncs).toEqual([]);
  });

  test("stops reading a body over 25 MB, also without a declared length", async () => {
    let sent = 0;
    const chunk = new Uint8Array(1024 * 1024);
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sent > 30) return controller.close();
        sent++;
        controller.enqueue(chunk);
      },
    });
    const res = await post(request(stream, { signature: "sha256=00" }));
    expect(res.status).toBe(413);
    expect(sent).toBeLessThan(30);
  });

  test("answers the ping", async () => {
    const body = JSON.stringify({ zen: "Keep it simple." });
    expect((await post(request(body, { event: "ping" }))).status).toBe(200);
  });

  test("a push syncs the code of the repository, without naming it in the answer", async () => {
    const res = await post(request(pushBody()));
    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({ ok: true, queued: 1 });
    await settle();
    expect(syncs).toEqual([{ fullName: "acme/demo", steps: ["code"] }]);
  });

  test("a failed repository syncs in full, as on the schedule", async () => {
    await db.update(schema.repositories).set({ status: "failed" }).where(eq(schema.repositories.id, "repo-1"));
    await post(request(pushBody()));
    await settle();
    expect(syncs).toEqual([{ fullName: "acme/demo", steps: null }]);
  });

  test("matches by id after a rename", async () => {
    const res = await post(request(pushBody({ full_name: "acme/renamed", html_url: "https://github.com/acme/renamed" })));
    expect(await res.json()).toEqual({ ok: true, queued: 1 });
  });

  test("does not match another repository that took the name", async () => {
    const res = await post(request(pushBody({ id: 999999 })));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, queued: 0 });
  });

  test("falls back to the name only for rows without an id", async () => {
    await db.update(schema.repositories).set({ sourceRepoId: null }).where(eq(schema.repositories.id, "repo-1"));
    const res = await post(request(pushBody({ id: 999999, full_name: "Acme/Demo" })));
    expect(await res.json()).toEqual({ ok: true, queued: 1 });
  });

  test("keeps GitHub Enterprise and github.com apart", async () => {
    const res = await post(request(pushBody({ html_url: "https://ghe.example.com/acme/demo" })));
    expect(await res.json()).toEqual({ ok: true, queued: 0 });
  });

  test("leaves repositories alone that the schedule leaves alone", async () => {
    for (const status of ["pending-approval", "ignored", "archived", "imported"]) {
      await db.update(schema.repositories).set({ status }).where(eq(schema.repositories.id, "repo-1"));
      expect(await (await post(request(pushBody()))).json()).toEqual({ ok: true, queued: 0 });
    }
  });

  test("pushes during a sync add one more sync after it", async () => {
    let release!: () => void;
    let started!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const running = new Promise<void>((resolve) => (started = resolve));
    syncImpl = async () => {
      if (syncs.length === 1) {
        started();
        await held;
      }
      return { synced: true };
    };
    await post(request(pushBody()));
    await running;
    await post(request(pushBody()));
    await post(request(pushBody()));
    expect(syncs.length).toBe(1);
    release();
    await settle();
    expect(syncs.length).toBe(2);
  });

  test("a repository another run is syncing is synced again once that run ends", async () => {
    syncImpl = async () => (syncs.length === 1 ? IN_FLIGHT_SKIP : { synced: true });
    await post(request(pushBody()));
    await settle();
    expect(syncs.length).toBe(2);
  });
});

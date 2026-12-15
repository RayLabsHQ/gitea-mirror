/**
 * Turning off the destination's own mirror schedule (#731). The interval
 * rules are plain functions; updating existing mirrors runs against the
 * real schema in an in-memory SQLite database that replaces @/lib/db
 * through mock.module, so the file runs in its own process.
 */
import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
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
  delete process.env.PRE_SYNC_BACKUP_STRATEGY;
  delete process.env.PRE_SYNC_BACKUP_ENABLED;
  applyMigrations();
  const realSources = { ...(await import("@/lib/sources")) };
  mock.module("@/lib/db", () => ({ ...schema, db }));
  mock.module("@/lib/sources", () => ({
    ...realSources,
    listSources: async () => [
      { id: "src-pat", provider: "github", url: "https://github.com", token: null },
      { id: "src-app", provider: "github", url: "https://github.com", token: null },
    ],
    isGitHubAppSource: (source: { id: string }) => source.id === "src-app",
  }));
}

const { destinationMirrorInterval, destinationScheduleOff, applyDestinationMirrorInterval, applyDestinationMirrorIntervalAfterChange } =
  isolated ? await import("./destination-schedule") : ({} as typeof import("./destination-schedule"));

const on = {
  giteaConfig: { mirrorInterval: "4h", backupStrategy: "on-force-push" as const, disableMirrorInterval: true },
  scheduleConfig: { enabled: true },
};

describe.skipIf(!isolated)("the interval a mirror gets (#731)", () => {
  test("is the configured one, or 8h, until the switch is on", () => {
    expect(destinationMirrorInterval({ giteaConfig: { mirrorInterval: "4h" }, scheduleConfig: { enabled: true } })).toBe("4h");
    expect(destinationMirrorInterval({})).toBe("8h");
    expect(destinationMirrorInterval(on)).toBe("0h");
    expect(destinationScheduleOff(on)).toBe(true);
  });

  test("keeps the destination's schedule while automatic syncing or protection is off", () => {
    expect(destinationMirrorInterval({ ...on, scheduleConfig: { enabled: false } })).toBe("4h");
    expect(destinationMirrorInterval({ ...on, giteaConfig: { ...on.giteaConfig, backupStrategy: "disabled" } })).toBe("4h");
    // A configuration from before backupStrategy, with protection turned off.
    expect(
      destinationMirrorInterval({
        ...on,
        giteaConfig: { mirrorInterval: "4h", backupStrategy: undefined, backupBeforeSync: false, disableMirrorInterval: true },
      })
    ).toBe("4h");
  });

  test("is always 0h for a GitHub App source, whose token Gitea Mirror replaces each sync", () => {
    expect(destinationMirrorInterval({ giteaConfig: { mirrorInterval: "4h" } }, true)).toBe("0h");
  });
});

describe.skipIf(!isolated)("updating existing mirrors (#731)", () => {
  const patches: Array<{ url: string; body: unknown; auth: string | null }> = [];
  const realFetch = globalThis.fetch;
  let failFor = "";

  const repo = (name: string, extra: Record<string, unknown> = {}) => ({
    id: `repo-${name}`,
    userId: "user-1",
    configId: "config-1",
    sourceId: "src-pat",
    sourceProvider: "github",
    sourceUrl: "https://github.com",
    name,
    fullName: `acme/${name}`,
    normalizedFullName: `acme/${name}`,
    url: `https://github.com/acme/${name}`,
    cloneUrl: `https://github.com/acme/${name}.git`,
    owner: "acme",
    defaultBranch: "main",
    status: "mirrored",
    mirroredLocation: `mirror/${name}`,
    ...extra,
  });

  const giteaBase = () => ({
    url: "https://gitea.example.com/",
    // The preload replaces config-encryption with a pass-through.
    token: "gitea-token",
    defaultOwner: "mirror",
    mirrorInterval: "4h",
    backupStrategy: "on-force-push",
  });

  async function saveConfig(giteaConfig: Record<string, unknown>, scheduleEnabled: boolean) {
    await db
      .update(schema.configs)
      .set({ giteaConfig: { ...giteaBase(), ...giteaConfig } as any, scheduleConfig: { enabled: scheduleEnabled } as any });
  }

  beforeEach(async () => {
    for (const table of ["repositories", "configs", "users"]) sqlite.run(`DELETE FROM ${table}`);
    sqlite.run(`INSERT INTO users (id, email) VALUES ('user-1', 'user-1@example.com')`);
    await db.insert(schema.configs).values({
      id: "config-1",
      userId: "user-1",
      name: "Default",
      isActive: true,
      githubConfig: { owner: "acme" } as any,
      giteaConfig: giteaBase() as any,
      scheduleConfig: { enabled: false } as any,
      cleanupConfig: {} as any,
    });
    await db.insert(schema.repositories).values([
      repo("tool"),
      repo("held", { status: "pending-approval" }),
      repo("broken", { status: "failed" }),
      repo("app", { sourceId: "src-app" }),
      repo("archived", { isArchived: true }),
      repo("gone", { status: "archived" }),
      repo("ignored", { status: "ignored" }),
      repo("new", { status: "imported", mirroredLocation: "" }),
    ] as any);
    patches.length = 0;
    failFor = "";
    globalThis.fetch = (async (input: any, init?: any) => {
      const url = String(input);
      patches.push({ url, body: JSON.parse(init?.body ?? "null"), auth: new Headers(init?.headers).get("authorization") });
      if (failFor && url.endsWith(failFor)) return new Response("{}", { status: 500 });
      return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
    }) as typeof fetch;
  });

  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  const patched = () => patches.map((p) => `${p.url.replace("https://gitea.example.com/api/v1/repos/", "")} ${JSON.stringify(p.body)}`).sort();

  test("turns off the schedule of every mirror the scheduler syncs or holds, but not GitHub App or cleanup-archived ones", async () => {
    await saveConfig({ disableMirrorInterval: true }, true);
    expect(await applyDestinationMirrorInterval("user-1")).toEqual({ updated: 4, failed: 0 });
    expect(patched()).toEqual([
      'mirror/archived {"mirror_interval":"0h"}',
      'mirror/broken {"mirror_interval":"0h"}',
      'mirror/held {"mirror_interval":"0h"}',
      'mirror/tool {"mirror_interval":"0h"}',
    ]);
    expect([...new Set(patches.map((p) => p.auth))]).toEqual(["token gitea-token"]);
  });

  test("gives the schedule back once automatic syncing is off, and counts what failed", async () => {
    await saveConfig({ disableMirrorInterval: true }, false);
    failFor = "mirror/broken";
    const logged: string[] = [];
    const log = console.log;
    console.log = (line: string) => logged.push(line);
    try {
      expect(await applyDestinationMirrorInterval("user-1")).toEqual({ updated: 3, failed: 1 });
    } finally {
      console.log = log;
    }
    expect(patched()).toContain('mirror/tool {"mirror_interval":"4h"}');
    expect(logged).toEqual([
      "[Mirror interval] 3 mirrors set their own schedule to 4h; 1 could not be changed and get it at their next sync",
    ]);
  });

  test("does nothing for a push destination", async () => {
    await saveConfig({ provider: "github", disableMirrorInterval: true }, true);
    expect(await applyDestinationMirrorInterval("user-1")).toEqual({ updated: 0, failed: 0 });
    expect(patches).toEqual([]);
  });

  test("after a change, runs only when the interval mirrors should have changed", async () => {
    await saveConfig({ disableMirrorInterval: true }, false);
    const before = { giteaConfig: { mirrorInterval: "4h", disableMirrorInterval: true }, scheduleConfig: { enabled: true } };
    const after = { giteaConfig: { mirrorInterval: "4h", disableMirrorInterval: true }, scheduleConfig: { enabled: false } };

    applyDestinationMirrorIntervalAfterChange("user-1", before, before);
    await Bun.sleep(0);
    expect(patches).toEqual([]);

    const log = console.log;
    console.log = () => {};
    try {
      applyDestinationMirrorIntervalAfterChange("user-1", before, after);
      for (let i = 0; i < 50 && patches.length < 4; i++) await Bun.sleep(1);
    } finally {
      console.log = log;
    }
    expect(patched()).toEqual([
      'mirror/archived {"mirror_interval":"4h"}',
      'mirror/broken {"mirror_interval":"4h"}',
      'mirror/held {"mirror_interval":"4h"}',
      'mirror/tool {"mirror_interval":"4h"}',
    ]);
  });
});

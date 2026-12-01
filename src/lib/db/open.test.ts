import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import path from "path";
import { openDatabase } from "./open";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function scratchDb(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "gm-busy-"));
  dirs.push(dir);
  const file = path.join(dir, "test.db");
  const setup = new Database(file);
  setup.run("CREATE TABLE t (v TEXT)");
  setup.close();
  return file;
}

// Another process holds an exclusive lock for holdMs, the way a sqlite3
// backup or db:studio holds one. Resolves once the lock is taken.
async function holdLock(file: string, holdMs: number) {
  const child = Bun.spawn(
    [
      process.execPath,
      "-e",
      `const { Database } = require("bun:sqlite");
       const d = new Database(${JSON.stringify(file)});
       d.run("BEGIN EXCLUSIVE");
       console.log("locked");
       Bun.sleepSync(${holdMs});
       d.run("COMMIT");`,
    ],
    { stdout: "pipe", stderr: "inherit" }
  );
  const reader = child.stdout.getReader();
  const { value } = await reader.read();
  expect(new TextDecoder().decode(value)).toContain("locked");
  reader.releaseLock();
  return child;
}

describe("openDatabase", () => {
  test("waits for a lock held by another process instead of failing", async () => {
    const file = scratchDb();
    const db = openDatabase(file);
    const child = await holdLock(file, 400);

    const started = performance.now();
    db.run("INSERT INTO t (v) VALUES ('after the lock')");
    expect(performance.now() - started).toBeGreaterThan(100);
    expect(db.query("SELECT count(*) AS n FROM t").get()).toEqual({ n: 1 });

    await child.exited;
    db.close();
  });

  test("a connection without the timeout fails at once, which is what it fixes", async () => {
    const file = scratchDb();
    const db = new Database(file);
    const child = await holdLock(file, 400);

    expect(() => db.run("INSERT INTO t (v) VALUES ('x')")).toThrow(/locked/);

    await child.exited;
    db.close();
  });
});

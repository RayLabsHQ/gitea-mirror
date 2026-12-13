import { describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  backupBeforeVersionChange,
  decodeVersion,
  encodeVersion,
  recordDatabaseVersion,
} from "./version-backup";

function setup(journalWhen = 100) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gm-db-backup-"));
  const migrationsFolder = path.join(dir, "drizzle");
  fs.mkdirSync(path.join(migrationsFolder, "meta"), { recursive: true });
  fs.writeFileSync(
    path.join(migrationsFolder, "meta", "_journal.json"),
    JSON.stringify({ entries: [{ when: 50 }, { when: journalWhen }] })
  );
  const dbPath = path.join(dir, "gitea-mirror.db");
  const sqlite = new Database(dbPath);
  return { dir, dbPath, migrationsFolder, sqlite };
}

function migrated(sqlite: Database, lastApplied = 100) {
  sqlite.run("CREATE TABLE __drizzle_migrations (id INTEGER PRIMARY KEY, hash TEXT, created_at NUMERIC)");
  sqlite.run(`INSERT INTO __drizzle_migrations (hash, created_at) VALUES ('h', ${lastApplied})`);
  sqlite.run("CREATE TABLE configs (id TEXT)");
  sqlite.run("INSERT INTO configs VALUES ('kept')");
}

const copies = (dir: string) => fs.readdirSync(path.join(dir, "database-backups")).sort();

describe("database copies before a version change", () => {
  it("encodes versions into user_version and back", () => {
    expect(encodeVersion("3.78.4")).toBe(3078004);
    expect(encodeVersion("v3.79.0-rc.1")).toBe(3079000);
    expect(encodeVersion("unknown")).toBeNull();
    expect(decodeVersion(3078004)).toBe("3.78.4");
    expect(decodeVersion(0)).toBeNull();
  });

  it("copies nothing from a new, empty database", () => {
    const { dbPath, migrationsFolder, sqlite } = setup();
    expect(backupBeforeVersionChange(sqlite, { dbPath, version: "3.79.0", migrationsFolder })).toBeNull();
  });

  it("copies once per version, named after the version that left the data", () => {
    const { dir, dbPath, migrationsFolder, sqlite } = setup();
    migrated(sqlite);
    recordDatabaseVersion(sqlite, "3.78.4");

    const file = backupBeforeVersionChange(sqlite, { dbPath, version: "3.79.0", migrationsFolder })!;
    expect(path.basename(file)).toStartWith("gitea-mirror-v3.78.4-");
    const copy = new Database(file, { readonly: true });
    expect(copy.query("SELECT id FROM configs").all()).toEqual([{ id: "kept" }]);
    expect((copy.query("PRAGMA user_version").get() as { user_version: number }).user_version).toBe(3078004);
    copy.close();

    recordDatabaseVersion(sqlite, "3.79.0");
    expect(backupBeforeVersionChange(sqlite, { dbPath, version: "3.79.0", migrationsFolder })).toBeNull();
    expect(copies(dir)).toHaveLength(1);
  });

  it("copies a database no version has marked yet, and one with migrations to run", () => {
    const { dir, dbPath, migrationsFolder, sqlite } = setup(200);
    migrated(sqlite, 100);
    const first = backupBeforeVersionChange(sqlite, { dbPath, version: "3.79.0", migrationsFolder })!;
    expect(path.basename(first)).toStartWith("gitea-mirror-before-v3.79.0-");

    recordDatabaseVersion(sqlite, "3.79.0");
    const second = backupBeforeVersionChange(sqlite, { dbPath, version: "3.79.0", migrationsFolder })!;
    expect(path.basename(second)).toStartWith("gitea-mirror-v3.79.0-");
    expect(copies(dir)).toHaveLength(2);
  });

  it("keeps the newest copies and leaves other files alone", () => {
    const { dir, dbPath, migrationsFolder, sqlite } = setup();
    migrated(sqlite);
    fs.mkdirSync(path.join(dir, "database-backups"));
    fs.writeFileSync(path.join(dir, "database-backups", "mine.db"), "");
    const versions = ["3.78.0", "3.78.1", "3.78.2", "3.78.3", "3.78.4"];
    versions.forEach((version, i) => {
      recordDatabaseVersion(sqlite, version);
      backupBeforeVersionChange(sqlite, {
        dbPath,
        version: versions[i + 1] ?? "3.79.0",
        migrationsFolder,
        now: new Date(Date.UTC(2026, 11, 13, 0, 0, i)),
      });
    });
    expect(copies(dir).map((name) => name.replace(/-\d{8}T\d{6}Z\.db$/, ""))).toEqual([
      "gitea-mirror-v3.78.2",
      "gitea-mirror-v3.78.3",
      "gitea-mirror-v3.78.4",
      "mine.db",
    ]);
  });
});

/**
 * A copy of the database before a new version, or new migrations, touch it.
 *
 * The version that last ran on a database is kept in SQLite's user_version
 * header, so it travels with the file and with every copy of it. When the
 * app starts on another version, or has migrations to apply, it first saves
 * the database as that version left it, in database-backups/ next to it,
 * named after that version, and keeps the newest few. Going back is then:
 * stop, put the copy named after the version you return to in place of the
 * database, and start that version.
 *
 * Kept apart from ./index, which tests replace with mock.module.
 */
import type { Database } from "bun:sqlite";
import fs from "node:fs";
import path from "node:path";

export const DATABASE_BACKUP_DIR = "database-backups";
export const DATABASE_BACKUPS_KEPT = 3;

const BACKUP_FILE = /^gitea-mirror-.+\.db$/;

/** 3.78.4 as 3078004, which fits the 32 bits of user_version. */
export function encodeVersion(version: string | null | undefined): number | null {
  const match = /^v?(\d+)\.(\d+)\.(\d+)/.exec(version ?? "");
  if (!match) return null;
  const [major, minor, patch] = match.slice(1).map(Number);
  if (minor > 999 || patch > 999 || major > 2000) return null;
  return major * 1_000_000 + minor * 1_000 + patch;
}

export function decodeVersion(value: number): string | null {
  if (!Number.isInteger(value) || value <= 0) return null;
  return `${Math.floor(value / 1_000_000)}.${Math.floor(value / 1_000) % 1_000}.${value % 1_000}`;
}

function storedVersion(sqlite: Database): number {
  const row = sqlite.query("PRAGMA user_version").get() as { user_version?: number } | null;
  return Number(row?.user_version ?? 0);
}

function hasTables(sqlite: Database): boolean {
  const row = sqlite
    .query("SELECT count(*) AS n FROM sqlite_master WHERE type = 'table'")
    .get() as { n: number };
  return Number(row.n) > 0;
}

/** Whether the migrations folder holds a migration the database has not run. */
function hasPendingMigrations(sqlite: Database, migrationsFolder: string): boolean {
  let latest = 0;
  try {
    const journal = JSON.parse(
      fs.readFileSync(path.join(migrationsFolder, "meta", "_journal.json"), "utf8")
    ) as { entries?: { when?: number }[] };
    latest = Math.max(0, ...(journal.entries ?? []).map((entry) => Number(entry.when) || 0));
  } catch {
    return false;
  }
  const table = sqlite
    .query("SELECT name FROM sqlite_master WHERE type = 'table' AND name = '__drizzle_migrations'")
    .get();
  if (!table) return true;
  const row = sqlite.query("SELECT max(created_at) AS last FROM __drizzle_migrations").get() as {
    last: number | null;
  };
  return latest > Number(row?.last ?? 0);
}

function stamp(now: Date): string {
  return now.toISOString().replace(/\.\d+Z$/, "Z").replace(/[-:]/g, "");
}

function formatSize(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

/** Deletes all but the newest copies. Returns the names it removed. */
function pruneBackups(dir: string, keep: number): string[] {
  const files = fs
    .readdirSync(dir)
    .filter((name) => BACKUP_FILE.test(name))
    .map((name) => ({ name, time: fs.statSync(path.join(dir, name)).mtimeMs }))
    .sort((a, b) => b.time - a.time || b.name.localeCompare(a.name));
  const removed: string[] = [];
  for (const file of files.slice(keep)) {
    fs.rmSync(path.join(dir, file.name), { force: true });
    removed.push(file.name);
  }
  return removed;
}

/**
 * Saves a copy of the database when the running version differs from the one
 * that last ran on it, or migrations are about to change it. Returns the
 * copy's path, or null when none was needed. Throws when the copy failed.
 */
export function backupBeforeVersionChange(
  sqlite: Database,
  options: {
    dbPath: string;
    version: string | null;
    migrationsFolder: string;
    keep?: number;
    now?: Date;
  }
): string | null {
  const current = encodeVersion(options.version);
  if (current === null || !hasTables(sqlite)) return null;

  const stored = storedVersion(sqlite);
  const versionChanged = stored !== current;
  if (!versionChanged && !hasPendingMigrations(sqlite, options.migrationsFolder)) return null;

  const previous = decodeVersion(stored);
  const running = decodeVersion(current)!;
  const label = previous ? `v${previous}` : `before-v${running}`;
  const dir = path.join(path.dirname(options.dbPath), DATABASE_BACKUP_DIR);
  fs.mkdirSync(dir, { recursive: true });

  const base = `gitea-mirror-${label}-${stamp(options.now ?? new Date())}`;
  let file = path.join(dir, `${base}.db`);
  for (let n = 2; fs.existsSync(file); n++) file = path.join(dir, `${base}-${n}.db`);

  // A consistent copy even while another connection has the file open.
  sqlite.prepare("VACUUM INTO ?").run(file);
  try {
    fs.chmodSync(file, 0o600);
  } catch {
    // Some volumes do not take modes; the copy is still there.
  }

  const reason = !versionChanged
    ? `before applying new migrations to v${running}`
    : !previous
      ? `before starting v${running} on it`
      : stored > current
        ? `before going from v${previous} back to v${running}`
        : `before updating from v${previous} to v${running}`;
  console.log(
    `Saved a copy of the database ${reason}: ${path.join(DATABASE_BACKUP_DIR, path.basename(file))} (${formatSize(fs.statSync(file).size)})`
  );

  for (const name of pruneBackups(dir, options.keep ?? DATABASE_BACKUPS_KEPT)) {
    console.debug(`Removed the older database copy ${path.join(DATABASE_BACKUP_DIR, name)}`);
  }
  return file;
}

/** Records the running version as the one that last ran on the database. */
export function recordDatabaseVersion(sqlite: Database, version: string | null): void {
  const current = encodeVersion(version);
  if (current === null) return;
  sqlite.run(`PRAGMA user_version = ${current}`);
}

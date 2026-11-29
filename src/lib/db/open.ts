import { Database } from "bun:sqlite";

/**
 * How long a statement waits for a lock held by another connection before it
 * fails with SQLITE_BUSY. The database uses the default rollback journal, so a
 * reader outside the app, such as the documented `sqlite3 ... ".backup ..."`
 * command or `bun run db:studio`, blocks the app's writes while it reads.
 * Without a timeout those writes failed at once and took mirror jobs and
 * events with them.
 */
export const BUSY_TIMEOUT_MS = 5000;

export function openDatabase(dbPath: string): Database {
  const sqlite = new Database(dbPath);
  sqlite.run(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
  return sqlite;
}

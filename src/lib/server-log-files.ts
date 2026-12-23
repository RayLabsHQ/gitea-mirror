/**
 * Keeps the lines of the Server log tab across restarts (#828), in
 * server-log/ next to the database.
 *
 * Every line is appended as it is written, so a crash or a kill loses none,
 * and nothing is ever rewritten: when a file is full a new one starts and the
 * oldest is deleted. Together they hold about what the tab shows. The lines
 * come from server-log.ts with their secrets already taken out.
 *
 * Only the server calls this. The startup scripts run in processes of their
 * own and keep their lines to the console.
 */

import fs from "node:fs";
import path from "node:path";
import { appVersion } from "./app-version";
import { resolveDbPath } from "./db/path";
import { SERVER_LOG_MAX_LINES, saveServerLogTo, type ServerLogLine } from "./server-log";

export const SERVER_LOG_DIR = "server-log";
const MAX_FILE_BYTES = 1024 * 1024;
const MAX_FILE_LINES = 1000;
/** The full ones hold every line the tab can show; one more is being written. */
export const SERVER_LOG_FILES = SERVER_LOG_MAX_LINES / MAX_FILE_LINES + 1;

/** Named after the number of its first line, so names sort by age. */
const FILE_NAME = /^\d{12}\.jsonl$/;

function filesIn(dir: string): string[] {
  return fs.readdirSync(dir).filter((name) => FILE_NAME.test(name)).sort();
}

/** One saved line, or null for one a crash or a full disk cut short. */
function parseLine(json: string): ServerLogLine | null {
  try {
    const line = JSON.parse(json) as ServerLogLine;
    return Number.isInteger(line.seq) && typeof line.at === "number" && typeof line.text === "string" ? line : null;
  } catch {
    return null;
  }
}

function readLines(dir: string): ServerLogLine[] {
  const lines: ServerLogLine[] = [];
  for (const name of filesIn(dir)) {
    for (const json of fs.readFileSync(path.join(dir, name), "utf8").split("\n")) {
      const line = json ? parseLine(json) : null;
      // Numbers only go up; the page asks for lines by them.
      if (line && line.seq > (lines.at(-1)?.seq ?? 0)) lines.push(line);
    }
  }
  return lines.slice(-SERVER_LOG_MAX_LINES);
}

function writer(dir: string) {
  let file: { fd: number; bytes: number; lines: number } | null = null;
  let continued = false;

  /**
   * The newest file of the run before, while it has room. A file per start
   * would push out the history of an app that keeps restarting.
   */
  const lastFile = (): typeof file => {
    if (continued) return null;
    continued = true;
    const name = filesIn(dir).at(-1);
    if (!name) return null;
    const saved = fs.readFileSync(path.join(dir, name), "utf8");
    const bytes = Buffer.byteLength(saved);
    const lines = saved.split("\n").length - 1;
    if (bytes >= MAX_FILE_BYTES || lines >= MAX_FILE_LINES) return null;
    const fd = fs.openSync(path.join(dir, name), "a", 0o600);
    // End a line that a crash cut short, so the next one starts on its own.
    if (saved && !saved.endsWith("\n")) fs.writeSync(fd, "\n");
    return { fd, bytes, lines };
  };

  const close = () => {
    if (file) fs.closeSync(file.fd);
    file = null;
  };
  return {
    append(line: ServerLogLine): void {
      if (!file) {
        fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
        file = lastFile();
      }
      if (!file) {
        const fd = fs.openSync(path.join(dir, `${String(line.seq).padStart(12, "0")}.jsonl`), "a", 0o600);
        file = { fd, bytes: 0, lines: 0 };
        for (const old of filesIn(dir).slice(0, -SERVER_LOG_FILES)) fs.rmSync(path.join(dir, old), { force: true });
      }
      file.bytes += fs.writeSync(file.fd, `${JSON.stringify(line)}\n`);
      file.lines += 1;
      if (file.bytes >= MAX_FILE_BYTES || file.lines >= MAX_FILE_LINES) close();
    },
    clear(): void {
      close();
      if (!fs.existsSync(dir)) return;
      for (const name of filesIn(dir)) fs.rmSync(path.join(dir, name), { force: true });
    },
  };
}

/** Bring back the lines of earlier runs and save the ones from here on. Once per process; never throws. */
export function keepServerLogOnDisk(dir = path.join(path.dirname(resolveDbPath()), SERVER_LOG_DIR)): void {
  saveServerLogTo(() => {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    return { earlier: readLines(dir), version: appVersion(), ...writer(dir) };
  });
}

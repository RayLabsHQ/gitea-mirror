import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { clearServerLog, readServerLog, recordServerLog, resetServerLogForTests, SERVER_LOG_MAX_LINES } from "./server-log";
import { keepServerLogOnDisk, SERVER_LOG_FILES } from "./server-log-files";

let dir: string;
beforeEach(() => {
  dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "server-log-")), "server-log");
  resetServerLogForTests();
});
afterEach(() => {
  resetServerLogForTests();
  fs.rmSync(path.dirname(dir), { recursive: true, force: true });
});

const lines = () => readServerLog({ limit: SERVER_LOG_MAX_LINES }).lines;
const restart = () => {
  resetServerLogForTests();
  recordServerLog("info", ["starting"]);
  keepServerLogOnDisk(dir);
};

test("lines come back after a restart, behind a line that says the app started", () => {
  restart();
  recordServerLog("warn", ["before"]);
  // As a kill in the middle of a write leaves it.
  fs.appendFileSync(path.join(dir, fs.readdirSync(dir)[0]!), '{"seq":4,"at":1,"te');
  restart();
  recordServerLog("info", ["after"]);
  expect(lines().map(({ started, text }) => (started ? "started" : text))).toEqual([
    "started", "starting", "before", "started", "starting", "after",
  ]);
  expect(lines().map(({ seq }) => seq)).toEqual([1, 2, 3, 4, 5, 6]);
});

test("an app that keeps restarting does not push out its history", () => {
  restart();
  recordServerLog("error", ["the first crash"]);
  for (let i = 0; i < SERVER_LOG_FILES * 3; i++) restart();
  expect(lines().map(({ text }) => text)).toContain("the first crash");
});

test("old files go once the newest lines are in newer ones", () => {
  restart();
  for (let i = 0; i < SERVER_LOG_MAX_LINES * 2; i++) recordServerLog("info", [`line ${i}`]);
  expect(fs.readdirSync(dir).length).toBeLessThanOrEqual(SERVER_LOG_FILES);
  restart();
  expect(lines()).toHaveLength(SERVER_LOG_MAX_LINES);
  expect(lines()[SERVER_LOG_MAX_LINES - 3]?.text).toBe(`line ${SERVER_LOG_MAX_LINES * 2 - 1}`);
});

test("clearing empties the files too", () => {
  const log = spyOn(console, "log").mockImplementation(() => {});
  try {
    restart();
    recordServerLog("info", ["gone"]);
    clearServerLog("User 1");
    expect(lines()).toEqual([]);
    restart();
    expect(lines().map(({ text }) => text)).not.toContain("gone");
  } finally {
    log.mockRestore();
  }
});

test("a folder that cannot be written is said once, and the log goes on in memory", () => {
  fs.writeFileSync(dir, "");
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  try {
    restart();
    recordServerLog("info", ["still here"]);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(lines().at(-1)?.text).toBe("still here");
  } finally {
    warn.mockRestore();
  }
});

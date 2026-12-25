/**
 * How much the server writes to its log (#603).
 *
 * LOG_LEVEL picks `debug`, `info`, `warn` or `error`. Left unset (or `auto`)
 * the log shows everything for the first day after the first account was
 * created, while setup is going on, and `info` after that, so an install
 * nobody tunes does not fill its log with per-request and per-item detail.
 *
 * The level filters the console itself: `console.debug` is detail,
 * `console.log` and `console.info` say what happened, then `console.warn` and
 * `console.error`. The rest of the code keeps calling the console as before.
 * Every line that is written starts with the time and its level:
 *
 *   2026-11-28T17:58:36.123Z INFO  [Scheduler] Starting scheduler service
 *
 * The time is UTC, or local to TZ when it is set (see log-time.ts).
 *
 * LOG_LEVEL is read from the environment when the process starts and never
 * stored, so environment seeding does not apply to it. The Server log tab can
 * pick another level while the server runs (#717); that is not stored either,
 * so the next start goes by LOG_LEVEL again.
 */

import { formatLogTime, logTimeZoneProblem } from "./log-time";
import { withAccountNames } from "./log-accounts";
import { repositoryTag } from "./log-context";
import { recordServerLog } from "./server-log";

export type LogLevel = "debug" | "info" | "warn" | "error";
export type LogMode = LogLevel | "auto";

const RANK: Record<LogLevel, number> = { debug: 0, info: 1, warn: 2, error: 3 };

/** The level each console method writes at. */
const METHOD_LEVEL = {
  debug: "debug",
  log: "info",
  info: "info",
  warn: "warn",
  error: "error",
} as const satisfies Record<string, LogLevel>;

export type ConsoleMethod = keyof typeof METHOD_LEVEL;

/** How long auto mode shows everything after the first account was created. */
export const AUTO_DETAIL_MS = 24 * 60 * 60 * 1000;

/** How often auto mode looks again while there is no account yet. */
const NO_ACCOUNT_RECHECK_MS = 10 * 60 * 1000;

/** The level as it shows in a line, padded so messages line up. */
const LEVEL_LABEL: Record<LogLevel, string> = { debug: "DEBUG", info: "INFO ", warn: "WARN ", error: "ERROR" };

/** Terminal colors for the label: dim, green, yellow, red. */
const LEVEL_COLOR: Record<LogLevel, string> = {
  debug: "\x1b[2m",
  info: "\x1b[32m",
  warn: "\x1b[33m",
  error: "\x1b[31m",
};
const COLOR_RESET = "\x1b[0m";

/** A line that already starts with a timestamp, as Better Auth's do. */
const ALREADY_STAMPED = /^(?:\x1b\[\d+m)*\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d/;

/** The UTC stamp such a line starts with, after any color codes. */
const UTC_STAMP = /^((?:\x1b\[\d+m)*)(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z)/;

/**
 * Whether the level label is colored. FORCE_COLOR and NO_COLOR are the usual
 * switches; without them, only when the log goes to a terminal, since a file
 * or a viewer that does not know colors would show the raw codes.
 */
export function colorEnabled(env: Record<string, string | undefined>, isTerminal: boolean): boolean {
  const force = env.FORCE_COLOR;
  if (force) return force !== "0" && force.toLowerCase() !== "false";
  if (env.NO_COLOR) return false;
  return isTerminal;
}

/** What goes in front of a line: when it was written and how serious it is. */
export function linePrefix(level: LogLevel, at: Date, color: boolean): string {
  const label = LEVEL_LABEL[level];
  return `${formatLogTime(at)} ${color ? `${LEVEL_COLOR[level]}${label}${COLOR_RESET}` : label}`;
}

/** Read LOG_LEVEL. Unset or `auto` means auto; anything unknown is returned as `invalid`. */
export function parseLogLevel(raw: string | undefined): { mode: LogMode; invalid?: string } {
  const value = raw?.trim().toLowerCase();
  if (!value || value === "auto") return { mode: "auto" };
  if (value === "warning") return { mode: "warn" };
  if (value in RANK) return { mode: value as LogLevel };
  return { mode: "auto", invalid: raw };
}

/** The level auto mode uses at `now`: everything until a day after setup, then info. */
export function autoLevel(setupAt: Date | null, now: Date): LogLevel {
  if (!setupAt) return "debug";
  return now.getTime() < setupAt.getTime() + AUTO_DETAIL_MS ? "debug" : "info";
}

/** Whether a console method writes at the given level. */
export function writesAt(method: ConsoleMethod, level: LogLevel): boolean {
  return RANK[METHOD_LEVEL[method]] >= RANK[level];
}

/**
 * Wrap a console's methods so each one only writes when `currentLevel()`
 * allows it. The level is read on every call, so it can change later. With
 * `prefix`, every line written starts with it, followed by the repository
 * the line is about when it is written during a repository's work (#652). A
 * line that comes with its own UTC stamp keeps it, rewritten by `restamp`
 * when given, so one log does not mix two time zones. `record` gets every
 * line that is written, without prefix. Account ids in the text become the
 * accounts' names (#868).
 */
export function filterConsole(
  target: Pick<Console, ConsoleMethod>,
  currentLevel: () => LogLevel,
  prefix?: (level: LogLevel) => string,
  restamp?: (stamp: string) => string,
  record?: (level: LogLevel, args: unknown[]) => void
): void {
  for (const method of Object.keys(METHOD_LEVEL) as ConsoleMethod[]) {
    const original = target[method].bind(target);
    const level = METHOD_LEVEL[method];
    target[method] = (...written: unknown[]) => {
      if (!writesAt(method, currentLevel())) return;
      const args = written.map((arg) => (typeof arg === "string" ? withAccountNames(arg) : arg));
      record?.(level, args);
      if (!prefix || args.length === 0) return original(...args);

      const [first, ...rest] = args;
      if (typeof first !== "string") {
        const tag = repositoryTag(args.map(String).join(" ")).trimEnd();
        return original(tag ? `${prefix(level)} ${tag}` : prefix(level), ...args);
      }

      // Blank lines a message starts with stay above its prefix.
      const text = first.replace(/^\n+/, "");
      const blankLines = first.slice(0, first.length - text.length);
      if (text === "") return original(...args);
      if (ALREADY_STAMPED.test(text)) {
        const stamp = restamp ? UTC_STAMP.exec(text) : null;
        if (!stamp) return original(...args);
        const [whole, colors, utc] = stamp;
        return original(`${blankLines}${colors}${restamp!(utc)}${text.slice(whole.length)}`, ...rest);
      }
      original(`${blankLines}${prefix(level)} ${repositoryTag(text)}${text}`, ...rest);
    };
  }
}

interface LogState {
  installed: boolean;
  /** What LOG_LEVEL asked for when the process started. */
  mode: LogMode;
  /** The level LOG_LEVEL gives now: auto mode moves it from debug to info. */
  startupLevel: LogLevel;
  /** The level picked in the app, until the process ends. */
  chosen: LogLevel | null;
  /** The level the console is filtered at. */
  level: LogLevel;
  autoStarted: boolean;
}

// The server entry, the middleware and the startup scripts can each carry
// their own copy of this module, so the state lives on globalThis and the
// console is only wrapped once per process.
const STATE_KEY = Symbol.for("gitea-mirror.log-level");

function state(): LogState {
  const holder = globalThis as unknown as Record<symbol, LogState | undefined>;
  holder[STATE_KEY] ??= {
    installed: false,
    mode: "auto",
    startupLevel: "debug",
    chosen: null,
    level: "debug",
    autoStarted: false,
  };
  return holder[STATE_KEY]!;
}

/** The level the console is filtered at right now. */
export function currentLogLevel(): LogLevel {
  return state().level;
}

/**
 * Filter this process's console by LOG_LEVEL. Auto mode starts at debug and
 * moves to info once `startAutoLogLevel` learns the day after setup is over.
 */
export function installLogLevel(rawLevel: string | undefined = process.env.LOG_LEVEL): void {
  const current = state();
  if (current.installed) return;
  current.installed = true;

  const { mode, invalid } = parseLogLevel(rawLevel);
  current.mode = mode;
  current.startupLevel = mode === "auto" ? "debug" : mode;
  current.level = current.chosen ?? current.startupLevel;
  const color = colorEnabled(process.env, Boolean(process.stdout?.isTTY));
  filterConsole(
    console,
    () => state().level,
    (level) => linePrefix(level, new Date(), color),
    (stamp) => formatLogTime(new Date(stamp)),
    recordServerLog
  );

  if (invalid !== undefined) {
    console.warn(`[Logs] Unknown LOG_LEVEL "${invalid}", using auto. Use debug, info, warn or error.`);
  }
  const zoneProblem = logTimeZoneProblem();
  if (zoneProblem) console.warn(`[Logs] ${zoneProblem}`);
}

/**
 * Auto mode: look up when the first account was created and move to info a
 * day after that. Before there is an account it looks again every 10
 * minutes. Does nothing when LOG_LEVEL is set, and runs once per process.
 */
export function startAutoLogLevel(
  loadSetupTime: () => Promise<Date | null>,
  options: { now?: () => Date; setTimer?: (run: () => void, ms: number) => void } = {}
): void {
  const current = state();
  if (current.mode !== "auto" || current.autoStarted) return;
  current.autoStarted = true;

  const now = options.now ?? (() => new Date());
  const setTimer =
    options.setTimer ??
    ((run: () => void, ms: number) => {
      const timer = setTimeout(run, ms);
      (timer as { unref?: () => void }).unref?.();
    });
  let announced = false;

  const check = async (): Promise<void> => {
    let setupAt: Date | null;
    try {
      setupAt = await loadSetupTime();
    } catch {
      setTimer(() => void check(), NO_ACCOUNT_RECHECK_MS);
      return;
    }

    if (autoLevel(setupAt, now()) === "info") {
      current.startupLevel = "info";
      // A level picked in the app stays until the server restarts.
      if (current.chosen) return;
      current.level = "info";
      console.log(
        "[Logs] Showing less detail: full detail is only on for the first day after setup. Set LOG_LEVEL=debug to see everything, or warn or error for less."
      );
      return;
    }

    if (!setupAt) {
      setTimer(() => void check(), NO_ACCOUNT_RECHECK_MS);
      return;
    }

    const until = setupAt.getTime() + AUTO_DETAIL_MS;
    if (!announced) {
      announced = true;
      console.log(
        `[Logs] Showing full detail until ${formatLogTime(new Date(until))}, a day after setup, then less. Set LOG_LEVEL to choose a level.`
      );
    }
    setTimer(() => void check(), Math.max(1000, until - now().getTime()));
  };

  void check();
}

export interface LogLevelStatus {
  /** The level the log is written at now. */
  level: LogLevel;
  /** The level picked in the app, or null when LOG_LEVEL decides. */
  chosen: LogLevel | null;
  /** What LOG_LEVEL asked for, and the level that gives now. */
  startup: { mode: LogMode; level: LogLevel };
}

export function logLevelStatus(): LogLevelStatus {
  const current = state();
  return {
    level: current.level,
    chosen: current.chosen,
    startup: { mode: current.mode, level: current.startupLevel },
  };
}

/**
 * Write the log at `level` until the server restarts, or at what LOG_LEVEL
 * gives again with null (#717). Nothing is stored. The change is logged while
 * the more detailed of the two levels applies, so it shows at either one.
 */
export function chooseLogLevel(level: LogLevel | null, changedBy: string): LogLevelStatus {
  const current = state();
  const before = current.level;
  const after = level ?? current.startupLevel;
  const setting = () => {
    current.chosen = level;
    current.level = after;
  };
  const message = level
    ? `[Logs] ${changedBy} set the log level to ${level} until the server restarts.`
    : `[Logs] ${changedBy} set the log level back to LOG_LEVEL (${current.mode === "auto" ? `auto, ${after} now` : after}).`;
  const moreDetail = RANK[after] < RANK[before];
  if (moreDetail) setting();
  const shownAt = moreDetail ? after : before;
  if (writesAt("log", shownAt)) console.log(message);
  else console.warn(message);
  if (!moreDetail) setting();
  return logLevelStatus();
}

/** Clears the shared state. Tests only. */
export function resetLogLevelForTests(): void {
  delete (globalThis as unknown as Record<symbol, unknown>)[STATE_KEY];
}

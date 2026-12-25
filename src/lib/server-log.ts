/**
 * The newest lines of the server log, for the Activity Log's Server log tab.
 * They are read from memory; server-log-files.ts also saves them, so they are
 * still there after a restart (#828).
 *
 * Docker, systemd and a terminal each keep the log somewhere else, and people
 * who are asked for it often cannot get at any of them. The console filter in
 * log-level.ts puts every line it writes in here as well, so the tab shows
 * the same lines at the same level.
 *
 * Lines go to a browser from here and from there into bug reports, so secrets
 * are taken out before a line is kept.
 */

import { format, stripVTControlCharacters } from "node:util";
import { withAccountNames } from "./log-accounts";
import { currentLogRepository } from "./log-context";
import type { LogLevel } from "./log-level";

export interface ServerLogLine {
  /** Counts up, across restarts too. */
  seq: number;
  /** Milliseconds since the epoch. */
  at: number;
  level: LogLevel;
  /** The repository whose work wrote the line. */
  repository?: string;
  text: string;
  /** The app started here: the version that did. */
  started?: string;
}

/** Where lines are saved, and the ones saved there before. */
export interface ServerLogStore {
  earlier: ServerLogLine[];
  version: string;
  append(line: ServerLogLine): void;
  clear(): void;
}

export interface ServerLogPage {
  /** When this process started keeping lines, or the log was last cleared: a page that sees it change reads again. */
  startedAt: number;
  /** Oldest first. */
  lines: ServerLogLine[];
  /** Older lines than these are still kept. */
  hasOlder: boolean;
}

export const SERVER_LOG_MAX_LINES = 5000;
const MAX_CHARS = 4 * 1024 * 1024;
const MAX_LINE_CHARS = 8000;
/** Shorter values are too likely to be ordinary words. */
const MIN_SECRET_CHARS = 8;
const MAX_KNOWN_SECRETS = 500;

interface LogBuffer {
  startedAt: number;
  lines: ServerLogLine[];
  chars: number;
  nextSeq: number;
  secrets: Set<string>;
  /** Null when the lines cannot be saved, undefined before that was tried. */
  store?: ServerLogStore | null;
}

// The server entry, the middleware and the startup scripts can each carry a
// copy of this module; they must share one buffer.
const STORE_KEY = Symbol.for("gitea-mirror.server-log");

function buffer(): LogBuffer {
  const holder = globalThis as unknown as Record<symbol, LogBuffer | undefined>;
  return (holder[STORE_KEY] ??= {
    startedAt: Date.now(),
    lines: [],
    chars: 0,
    nextSeq: 1,
    secrets: new Set(
      Object.entries(process.env)
        .filter(([name, value]) => /TOKEN|SECRET|PASSWORD|API_?KEY/i.test(name) && (value?.length ?? 0) >= MIN_SECRET_CHARS)
        .map(([, value]) => value!),
    ),
  });
}

/** A value that must never show in a line, such as a token that was just decrypted. */
export function rememberSecret(value: string): void {
  if (value.length < MIN_SECRET_CHARS) return;
  const { secrets } = buffer();
  if (secrets.has(value)) return;
  // Rotated tokens pile up over months; the oldest are no longer in use.
  if (secrets.size >= MAX_KNOWN_SECRETS) secrets.delete(secrets.values().next().value!);
  secrets.add(value);
}

/** What secrets look like when it is not known which ones there are. */
const SECRET_SHAPES: ReadonlyArray<[RegExp, string]> = [
  [/-----BEGIN [^-\n]{0,40}PRIVATE KEY-----[\s\S]*?(?:-----END [^-\n]{0,40}PRIVATE KEY-----|$)/g, "***"],
  // https://user:password@host
  [/(:\/\/)[^\s/@"'<>]+@/g, "$1***@"],
  // The link that sets a new password, which only the console may show in full:
  // an API key that can read this log must not be enough to take over an account.
  [/(\/reset-password\/)[^\s/?#"'<>]+/gi, "$1***"],
  // GitHub, GitLab, this app's API keys, and signed tokens
  [/\b(?:gh[oprsu]_\w{16,}|github_pat_\w{16,}|gl[a-z]{2,6}-[\w-]{16,}|gm_\w{16,}|eyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]*)/g, "***"],
  [/\b(Bearer|Basic|token)(\s+)[\w.~+/=-]{20,}/gi, "$1$2***"],
  // Whole headers: the scheme or the first cookie would end the match further down.
  [/\b(authorization["']?\s{0,3}[:=]\s{0,3}["']?(?:(?:Bearer|Basic|token)\s{1,3})?)[^\s"',]+/gi, "$1***"],
  [/\b(cookie["']?\s{0,3}:\s{0,3})(?:"[^"]*"|'[^']*'|[^\s=;]{1,200}=[^\n]*)/gi, "$1***"],
  // password=hunter2: short ones count too. After a colon it can be a sentence.
  [/\b([\w-]{0,40}(?:password|passwd|secret)["']?=)[^\s"',;&)}\]]+/gi, "$1***"],
  // token=..., "password": "..."
  [/\b([\w-]{0,40}(?:token|password|passwd|secret|api_?key|authorization|cookie)["']?\s{0,3}[:=]\s{0,3})(?:"[^"]*"|'[^']*'|[^\s"',;&)}\]]{12,})/gi, "$1***"],
  [/([?&;](?:access_token|token|key|sig|signature|code|password|X-Amz-[\w-]+)=)[^\s&"'<>]+/gi, "$1***"],
];

export function withoutSecrets(text: string): string {
  let clean = text;
  for (const secret of buffer().secrets) {
    if (clean.includes(secret)) clean = clean.replaceAll(secret, "***");
  }
  for (const [shape, replacement] of SECRET_SHAPES) clean = clean.replace(shape, replacement);
  return clean;
}

/** The first `chars` of a text, without the word that ends up incomplete. */
function cut(text: string, chars: number): string {
  if (text.length <= chars) return text;
  let end = chars;
  while (end > 0 && !/\s/.test(text[end - 1]!)) end--;
  return text.slice(0, end);
}

/** A stamp and level a library wrote itself, as Better Auth does. */
const OWN_STAMP = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\S*\s+(?:(?:DEBUG|INFO|WARN|ERROR|SUCCESS)\s+)?/;

/** Keep what a console call writes. Never throws: a log line must not break the work it is about. */
export function recordServerLog(level: LogLevel, args: unknown[]): void {
  try {
    // Ids inside errors and objects are only text here (#868).
    const whole = withAccountNames(stripVTControlCharacters(format(...args))).trim().replace(OWN_STAMP, "");
    if (!whole) return;
    // Cut before looking for secrets, so a huge line costs no more than a long
    // one, but well past what is kept: a secret the cut goes through, which
    // nothing recognizes any more, is in the part that is left out.
    const clean = withoutSecrets(cut(whole, MAX_LINE_CHARS * 2));
    const text = clean.length > MAX_LINE_CHARS ? `${cut(clean, MAX_LINE_CHARS)}...` : clean;
    const log = buffer();
    const repository = currentLogRepository();
    const line: ServerLogLine = { seq: log.nextSeq++, at: Date.now(), level, ...(repository ? { repository } : {}), text };
    log.lines.push(line);
    log.chars += text.length;
    dropOldest(log);
    save(log, [line]);
  } catch {
    // The console still has the line.
  }
}

function dropOldest(log: LogBuffer): void {
  let drop = Math.max(0, log.lines.length - SERVER_LOG_MAX_LINES);
  for (let i = 0; i < drop; i++) log.chars -= log.lines[i]!.text.length;
  while (log.chars > MAX_CHARS && drop < log.lines.length - 1) log.chars -= log.lines[drop++]!.text.length;
  if (drop > 0) log.lines.splice(0, drop);
}

/** After one line that cannot be saved, on a full disk for example, the rest stay in memory only. */
function save(log: LogBuffer, lines: ServerLogLine[]): void {
  if (!log.store) return;
  try {
    for (const line of lines) log.store.append(line);
  } catch (error) {
    stopSaving(log, error);
  }
}

function stopSaving(log: LogBuffer, error: unknown): void {
  log.store = null;
  console.warn(
    `[Logs] Could not save the server log, so its lines will be gone after a restart: ${error instanceof Error ? error.message : String(error)}`
  );
}

/**
 * Put the lines of earlier runs in front of the ones written so far, with a
 * line between them that says the app started, and save every line from here
 * on. Does something once per process, and never throws.
 */
export function saveServerLogTo(open: () => ServerLogStore): void {
  const log = buffer();
  if (log.store !== undefined) return;
  try {
    const store = open();
    const last = store.earlier.at(-1)?.seq ?? 0;
    const started: ServerLogLine = {
      seq: last + 1,
      at: log.startedAt,
      level: "info",
      text: `Gitea Mirror v${store.version} started`,
      started: store.version,
    };
    const current = [started, ...log.lines.map((line) => ({ ...line, seq: line.seq + last + 1 }))];
    log.nextSeq += last + 1;
    log.lines = [...store.earlier, ...current];
    log.chars = log.lines.reduce((sum, { text }) => sum + text.length, 0);
    dropOldest(log);
    log.store = store;
    save(log, current);
  } catch (error) {
    stopSaving(log, error);
  }
}

/** Forget every line, the saved ones too. */
export function clearServerLog(clearedBy: string): void {
  const log = buffer();
  log.store?.clear();
  log.lines = [];
  log.chars = 0;
  log.startedAt = Date.now();
  console.log(`[Logs] ${clearedBy} cleared the server log.`);
}

/**
 * Lines after `after`, or the newest ones, or the newest before `before`: at
 * most `limit`, oldest first. New lines are read from the oldest on, so a
 * reader that fell behind catches up without a gap.
 */
export function readServerLog({ after, before, limit }: { after?: number; before?: number; limit: number }): ServerLogPage {
  const { lines, startedAt } = buffer();
  if (after !== undefined) {
    const newer = lines.filter((line) => line.seq > after).slice(0, limit);
    return { startedAt, lines: newer, hasOlder: false };
  }
  const older = before === undefined ? lines : lines.filter((line) => line.seq < before);
  return { startedAt, lines: older.slice(-limit), hasOlder: older.length > limit };
}

/** Clears the shared buffer. Tests only. */
export function resetServerLogForTests(): void {
  delete (globalThis as unknown as Record<symbol, unknown>)[STORE_KEY];
}

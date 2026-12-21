/**
 * The newest lines of the server log, kept in memory for the Activity Log's
 * Server log tab.
 *
 * Docker, systemd and a terminal each keep the log somewhere else, and people
 * who are asked for it often cannot get at any of them. The console filter in
 * log-level.ts puts every line it writes in here as well, so the tab shows
 * the same lines at the same level. Nothing is stored: a restart starts over.
 *
 * Lines go to a browser from here and from there into bug reports, so secrets
 * are taken out before a line is kept.
 */

import { format, stripVTControlCharacters } from "node:util";
import { currentLogRepository } from "./log-context";
import type { LogLevel } from "./log-level";

export interface ServerLogLine {
  /** Counts up from 1 since the start. */
  seq: number;
  /** Milliseconds since the epoch. */
  at: number;
  level: LogLevel;
  /** The repository whose work wrote the line. */
  repository?: string;
  text: string;
}

export interface ServerLogPage {
  /** When this process started keeping lines. */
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
    const whole = stripVTControlCharacters(format(...args)).trim().replace(OWN_STAMP, "");
    if (!whole) return;
    // Cut before looking for secrets, so a huge line costs no more than a long
    // one, but well past what is kept: a secret the cut goes through, which
    // nothing recognizes any more, is in the part that is left out.
    const clean = withoutSecrets(cut(whole, MAX_LINE_CHARS * 2));
    const text = clean.length > MAX_LINE_CHARS ? `${cut(clean, MAX_LINE_CHARS)}...` : clean;
    const log = buffer();
    const repository = currentLogRepository();
    log.lines.push({ seq: log.nextSeq++, at: Date.now(), level, ...(repository ? { repository } : {}), text });
    log.chars += text.length;
    let drop = Math.max(0, log.lines.length - SERVER_LOG_MAX_LINES);
    for (let i = 0; i < drop; i++) log.chars -= log.lines[i]!.text.length;
    while (log.chars > MAX_CHARS && drop < log.lines.length - 1) log.chars -= log.lines[drop++]!.text.length;
    if (drop > 0) log.lines.splice(0, drop);
  } catch {
    // The console still has the line.
  }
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

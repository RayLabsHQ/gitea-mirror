/**
 * Account names for the log (#868).
 *
 * Many lines say which account they are about, and the code only has its id.
 * The console filter in log-level.ts and the server log put the name in its
 * place as a line is written, so new lines get it without doing anything. The
 * names are read when the database opens and again with every signed-in
 * request, which covers new accounts and changed names.
 *
 * People share logs, so an email address is never used as the name.
 */

// The server entry, the middleware and the startup scripts can each carry a
// copy of this module; they must share one map.
const NAMES_KEY = Symbol.for("gitea-mirror.log-accounts");

function names(): Map<string, string> {
  const holder = globalThis as unknown as Record<symbol, Map<string, string> | undefined>;
  return (holder[NAMES_KEY] ??= new Map());
}

const MAX_NAME_CHARS = 60;
/** Ids are long random strings. A short one could be part of an ordinary word. */
const MIN_ID_CHARS = 16;
/** As a name it could pass for another account, or for a token. */
const LOOKS_LIKE_AN_ID = /[\w-]{21,}/;

/** A name as one line of plain text, or undefined when it cannot stand for the account. */
function usableName(raw: string | null | undefined): string | undefined {
  // Names come from whoever has the account: no line breaks, terminal codes
  // or invisible characters, which could make one line look like another.
  // Without % signs, which the console reads as placeholders like %s.
  const name = raw?.replace(/[\p{C}\p{Zl}\p{Zp}%]+/gu, " ").replace(/\s+/g, " ").trim();
  if (!name || name.includes("@") || LOOKS_LIKE_AN_ID.test(name)) return undefined;
  return name.length > MAX_NAME_CHARS ? `${name.slice(0, MAX_NAME_CHARS)}...` : name;
}

export interface LogAccount {
  id: string;
  name?: string | null;
  username?: string | null;
}

/** Without a usable name or username, lines keep the id. */
export function rememberLogAccount({ id, name, username }: LogAccount): void {
  if (id.length < MIN_ID_CHARS) return;
  const shown = usableName(name) ?? usableName(username);
  if (shown) names().set(id, shown);
  else names().delete(id);
}

/** What the log calls an account: its name, or its id without one. */
export function logAccountName(id: string): string {
  return names().get(id) ?? id;
}

/** A name from outside, such as a header, when it can be shown. */
export function logSafeName(raw: string | null | undefined): string {
  return usableName(raw) ?? "(an email address or id, not shown)";
}

/** `text` with the ids of known accounts replaced by their names. */
export function withAccountNames(text: string): string {
  let named = text;
  for (const [id, name] of names()) {
    if (named.includes(id)) named = named.replaceAll(id, () => name);
  }
  return named;
}

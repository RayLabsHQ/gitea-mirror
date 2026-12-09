/**
 * Shared constants and helpers for API keys (issue #314).
 *
 * Dependency free so React components can import it. The Better Auth
 * plugin wiring lives in auth.ts (server) and auth-client.ts (browser).
 */

/** Every key starts with this so it is recognisable in logs and scanners. */
export const API_KEY_PREFIX = "gm_";

/** Request header that carries a key. */
export const API_KEY_HEADER = "x-api-key";

/** Length of the random part. The session hook rejects anything shorter. */
export const API_KEY_LENGTH = 64;

/** Characters kept in the database for display, prefix included. */
export const API_KEY_START_LENGTH = 10;

/** Name length limit enforced by the plugin. */
export const API_KEY_NAME_MAX_LENGTH = 32;

export type ApiKeyExpiryOption = "never" | "30d" | "90d" | "1y";

const DAY_SECONDS = 60 * 60 * 24;

/** The choices in the create dialog; the dialog labels them by value. */
export const API_KEY_EXPIRY_OPTIONS: ReadonlyArray<{
  value: ApiKeyExpiryOption;
  seconds: number | null;
}> = [
  { value: "never", seconds: null },
  { value: "30d", seconds: 30 * DAY_SECONDS },
  { value: "90d", seconds: 90 * DAY_SECONDS },
  { value: "1y", seconds: 365 * DAY_SECONDS },
];

/** Seconds for the create call, or undefined for a key that never expires. */
export function expiryOptionToSeconds(option: ApiKeyExpiryOption): number | undefined {
  const match = API_KEY_EXPIRY_OPTIONS.find((candidate) => candidate.value === option);
  return match?.seconds ?? undefined;
}

function toDate(value: Date | string | number | null | undefined): Date | null {
  if (value == null) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

/** True once the expiry date has passed. A key without one never expires. */
export function isKeyExpired(
  expiresAt: Date | string | number | null | undefined,
  now: Date = new Date()
): boolean {
  const date = toDate(expiresAt);
  return date !== null && date.getTime() <= now.getTime();
}

/** An expiry date relative to now; the key list words it in the interface language. */
export type KeyExpiry =
  | { kind: "never" }
  | { kind: "unknown" }
  | { kind: "expired" }
  | { kind: "withinDay" }
  | { kind: "inDays"; days: number };

export function keyExpiry(
  expiresAt: Date | string | number | null | undefined,
  now: Date = new Date()
): KeyExpiry {
  if (expiresAt == null) return { kind: "never" };
  const date = toDate(expiresAt);
  if (!date) return { kind: "unknown" };
  const diffMs = date.getTime() - now.getTime();
  if (diffMs <= 0) return { kind: "expired" };
  const days = Math.ceil(diffMs / (DAY_SECONDS * 1000));
  if (days <= 1) return { kind: "withinDay" };
  return { kind: "inDays", days };
}

/** Display form of a key: the stored starting characters and a mask. */
export function maskKeyStart(start: string | null | undefined): string {
  const shown = start && start.trim() ? start.trim() : API_KEY_PREFIX;
  return `${shown}${"•".repeat(8)}`;
}

/**
 * What a key may do. A read only key may call GET endpoints and nothing
 * else, so it can be handed to a dashboard or an AI assistant that should
 * look but not change anything. The level lives in the key's metadata as
 * `access`; keys without it, including every key made before this option,
 * have full access.
 */
export type ApiKeyAccess = "full" | "read";

/** The choices in the create dialog; the dialog labels them by value. */
export const API_KEY_ACCESS_OPTIONS: ReadonlyArray<ApiKeyAccess> = ["full", "read"];

/** Metadata for the create call, or undefined for a full access key. */
export function accessToKeyMetadata(access: ApiKeyAccess): { access: "read" } | undefined {
  return access === "read" ? { access: "read" } : undefined;
}

/**
 * Access level from a key's stored metadata. The plugin returns it parsed,
 * the database holds JSON text, and old rows may be stringified twice.
 */
export function keyAccessFromMetadata(metadata: unknown): ApiKeyAccess {
  let value = metadata;
  for (let depth = 0; depth < 2 && typeof value === "string"; depth++) {
    try {
      value = JSON.parse(value);
    } catch {
      return "full";
    }
  }
  return value && typeof value === "object" && (value as { access?: unknown }).access === "read"
    ? "read"
    : "full";
}

/**
 * Trim a proposed key name and report whether the plugin will accept it:
 * `empty`, or `tooLong` past API_KEY_NAME_MAX_LENGTH. The dialog words it.
 */
export function normalizeKeyName(name: string): { value: string; error: "empty" | "tooLong" | null } {
  const value = name.trim();
  if (!value) return { value, error: "empty" };
  if (value.length > API_KEY_NAME_MAX_LENGTH) return { value, error: "tooLong" };
  return { value, error: null };
}

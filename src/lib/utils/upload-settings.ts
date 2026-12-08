/**
 * Defaults and cleanup for copying GitHub uploads (#682), shared by the
 * schema, the settings page, the environment loader and the copy itself.
 */

/** GitHub's own limit for a file attached to an issue or comment. */
export const DEFAULT_UPLOAD_MAX_SIZE_MB = 25;

/** Above this the number is more likely a typo than a wish. */
export const MAX_UPLOAD_MAX_SIZE_MB = 2048;

/** A whole number of MB from 1 to MAX_UPLOAD_MAX_SIZE_MB, or undefined. */
export function normalizeUploadMaxSizeMb(value: unknown): number | undefined {
  const number = typeof value === "string" && value.trim() !== "" ? Number(value) : value;
  if (typeof number !== "number" || !Number.isInteger(number) || number < 1) return undefined;
  return Math.min(number, MAX_UPLOAD_MAX_SIZE_MB);
}

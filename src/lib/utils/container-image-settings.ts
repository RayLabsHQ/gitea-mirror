/**
 * Defaults and cleanup for the container image settings (#633), shared by the
 * schema, the settings page, the environment loader and the copy itself.
 */

/** How many of the newest images are copied when nothing else is set. */
export const DEFAULT_CONTAINER_IMAGE_LIMIT = 3;
/** Tags copied whatever the limit, unless the user clears the list. */
export const DEFAULT_CONTAINER_IMAGE_KEEP_TAGS = ["latest"];
/** A larger number is more likely a typo than a wish to copy hundreds of builds. */
export const MAX_CONTAINER_IMAGE_LIMIT = 100;

/** The tag grammar of the OCI distribution spec. */
const TAG = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$/;

/** A whole number from 0 to MAX_CONTAINER_IMAGE_LIMIT, or undefined. 0 copies only the keep tags. */
export function normalizeContainerImageLimit(value: unknown): number | undefined {
  const number = typeof value === "string" && value.trim() !== "" ? Number(value) : value;
  if (typeof number !== "number" || !Number.isInteger(number) || number < 0) return undefined;
  return Math.min(number, MAX_CONTAINER_IMAGE_LIMIT);
}

/**
 * A list of tag names, with anything that cannot be a tag dropped and
 * duplicates removed. An empty list is a real value: no tags kept. Anything
 * that is not a list gives undefined.
 */
export function normalizeContainerImageTags(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const tags: string[] = [];
  for (const entry of value) {
    if (typeof entry !== "string") continue;
    const tag = entry.trim();
    if (TAG.test(tag) && !tags.includes(tag)) tags.push(tag);
  }
  return tags;
}

/** Splits a typed list of tag names on commas and spaces. */
export function splitContainerImageTags(text: string): string[] {
  return text.split(/[\s,]+/).map((tag) => tag.trim()).filter(Boolean);
}

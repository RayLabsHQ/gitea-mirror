/**
 * Size limit for starred repositories (#637).
 *
 * Starring a large project (a browser, a kernel, a game engine) is rarely a
 * request to back it up, and a few of them can fill a small host. With a
 * limit set, starred repositories above it are not imported and are left out
 * of auto-mirroring and "Mirror All". A repository can still be mirrored by
 * hand.
 *
 * The limit is in decimal MB, a million bytes (#791). Sources report sizes in
 * KB of 1024 bytes (GitHub's REST `size` and GraphQL `diskUsage`), which is
 * the packed size of the git data: an approximation, good enough to keep out
 * the obviously huge ones. A size of 0 means empty or unknown, and is never
 * above a limit.
 */

/** A limit of 1 MB or more, or null for no limit. Fractions are dropped. */
export function normalizeStarredMaxSizeMb(value: unknown): number | null {
  const parsed =
    typeof value === "string" ? (value.trim() === "" ? Number.NaN : Number(value.trim())) : value;
  if (typeof parsed !== "number" || !Number.isFinite(parsed)) return null;
  const whole = Math.floor(parsed);
  return whole >= 1 ? whole : null;
}

/** The normalized limit stored in a GitHub (source) config, or null. */
export function starredMaxSizeMbOf(
  githubConfig: { starredMaxSizeMb?: unknown } | null | undefined
): number | null {
  return normalizeStarredMaxSizeMb(githubConfig?.starredMaxSizeMb);
}

/** Whether a repository's reported size (KB of 1024 bytes) is above a limit in MB. */
export function exceedsStarredSizeLimit(
  repo: { size?: number | null },
  maxSizeMb: number | null
): boolean {
  if (maxSizeMb === null) return false;
  const sizeKb = repo.size ?? 0;
  return Number.isFinite(sizeKb) && sizeKb * 1024 > maxSizeMb * 1_000_000;
}

/**
 * Splits a starred listing into the repositories within the limit and the
 * ones above it. Without a limit every repository is kept.
 */
export function partitionStarredBySizeLimit<T extends { size?: number | null }>(
  repos: T[],
  maxSizeMb: number | null
): { kept: T[]; tooLarge: T[] } {
  if (maxSizeMb === null) return { kept: repos, tooLarge: [] };
  const kept: T[] = [];
  const tooLarge: T[] = [];
  for (const repo of repos) {
    (exceedsStarredSizeLimit(repo, maxSizeMb) ? tooLarge : kept).push(repo);
  }
  return { kept, tooLarge };
}

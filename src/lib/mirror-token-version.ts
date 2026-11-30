/**
 * Which token a pull mirror pulls with, compared with its source's current
 * one (GHSA-xwcj-2r6m-pxrh).
 *
 * Gitea and Forgejo keep the token a pull mirror was created with in the
 * mirror's remote and pull with it on their own schedule. When the user
 * replaces a source's token, a mirror created before keeps the old one until
 * this app replaces it, which Gitea 1.27 and later allow
 * (`source-token-handover.ts`). A token is identified by when it was saved:
 * `sources.tokenChangedAt`, or the source's creation for a token never
 * replaced. A mirror records the version it was given in
 * `repositories.mirrorTokenSetAt`. Adding a source records its token as
 * replaced too: mirrors it takes over from a deleted source, or finds on the
 * destination already, were made with some other token.
 */

type Stamp = Date | number | string | null | undefined;

function millis(value: Stamp): number | null {
  if (value === null || value === undefined) return null;
  const at = new Date(value).getTime();
  return Number.isFinite(at) ? at : null;
}

/** The version of a source's current token: when it was last replaced, or when the source was added. */
export function sourceTokenVersion(source: { tokenChangedAt?: Stamp; createdAt?: Stamp }): Date {
  return new Date(millis(source.tokenChangedAt) ?? millis(source.createdAt) ?? Date.now());
}

/**
 * Whether a pull mirror may still pull with a token its source has since
 * replaced. False while no replacement has been recorded; true for a mirror
 * with no recorded version once one has (it was created before the column
 * existed, so before the replacement).
 */
export function mirrorHoldsReplacedToken(
  repository: { mirrorTokenSetAt?: Stamp },
  source: { tokenChangedAt?: Stamp } | null | undefined
): boolean {
  const replacedAt = millis(source?.tokenChangedAt);
  if (replacedAt === null) return false;
  const held = millis(repository.mirrorTokenSetAt);
  return held === null || held < replacedAt;
}

/**
 * Whether a pull mirror should be given the source's current token where the
 * destination allows it: one that holds a replaced token, and one with no
 * recorded version, made before this was tracked (its token may have been
 * replaced before then). Only the first counts for privacy
 * (`mirrorHoldsReplacedToken`); giving a mirror the token it already holds
 * changes nothing.
 */
export function mirrorNeedsCurrentToken(
  repository: { mirrorTokenSetAt?: Stamp },
  source: { tokenChangedAt?: Stamp } | null | undefined
): boolean {
  return millis(repository.mirrorTokenSetAt) === null || mirrorHoldsReplacedToken(repository, source);
}

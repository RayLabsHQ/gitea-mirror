/**
 * An organization whose name now belongs to another account, with its own
 * account gone, is blocked: nothing is imported, synced or mirrored for it
 * (#714). The reason is stored in the row's errorMessage, and every reason
 * ends with NOTHING_IMPORTED.
 */

/**
 * Ends every block reason. It is the match key isBlockReason looks for in
 * stored rows, so its wording must not change.
 */
export const NOTHING_IMPORTED = 'Nothing is imported for it.';

/** Whether an organization's stored errorMessage is a block reason. */
export function isBlockReason(message: string | null | undefined): boolean {
  return !!message?.includes(NOTHING_IMPORTED);
}

/**
 * Drop the rows of blocked organizations from a scheduled pass. Mirroring or
 * syncing them would pull from their stored clone URLs, which now point at
 * another account's repositories of the same name.
 */
export async function withoutBlockedOrganizations<T extends { organization?: string | null }>(
  rows: T[],
  userId: string,
  pass: string
): Promise<T[]> {
  if (rows.length === 0) return rows;
  let blocked: Set<string>;
  try {
    const { db, organizations } = await import('@/lib/db');
    const { eq } = await import('drizzle-orm');
    const orgs = await db
      .select({ normalizedName: organizations.normalizedName, errorMessage: organizations.errorMessage })
      .from(organizations)
      .where(eq(organizations.userId, userId));
    blocked = new Set(orgs.filter(org => isBlockReason(org.errorMessage)).map(org => org.normalizedName));
  } catch (error) {
    console.warn(`[Scheduler] Could not read blocked organizations for user ${userId}:`, error);
    return rows;
  }
  if (blocked.size === 0) return rows;
  const kept = rows.filter(row => !row.organization || !blocked.has(row.organization.toLowerCase()));
  if (kept.length < rows.length) {
    console.log(`[Scheduler] Held back ${rows.length - kept.length} repositories of blocked organizations from the ${pass} pass`);
  }
  return kept;
}

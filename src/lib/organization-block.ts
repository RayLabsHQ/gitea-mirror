/**
 * An organization whose name now belongs to another account, with its own
 * account gone, is blocked: nothing is imported, synced or mirrored for it
 * (#714). The reason is stored in the row's errorMessage, and every reason
 * ends with NOTHING_IMPORTED. Scheduled passes and the routes that mirror or
 * sync picked repositories leave its repositories out.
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

type OrganizationRow = { organization?: string | null };

/**
 * Split rows into the ones of blocked organizations and the rest, with the
 * reasons of the organizations that held rows back. When the organizations
 * can't be read nothing is held back, as before #714.
 */
async function splitBlocked<T extends OrganizationRow>(
  rows: T[],
  userId: string,
  logPrefix: string
): Promise<{ kept: T[]; reasons: string[] }> {
  if (rows.length === 0) return { kept: rows, reasons: [] };
  let blocked: Map<string, string>;
  try {
    const { db, organizations } = await import('@/lib/db');
    const { eq } = await import('drizzle-orm');
    const orgs = await db
      .select({ normalizedName: organizations.normalizedName, errorMessage: organizations.errorMessage })
      .from(organizations)
      .where(eq(organizations.userId, userId));
    blocked = new Map(
      orgs.flatMap(org => (isBlockReason(org.errorMessage) ? [[org.normalizedName, org.errorMessage!] as const] : []))
    );
  } catch (error) {
    console.warn(`${logPrefix} Could not read blocked organizations for user ${userId}:`, error);
    return { kept: rows, reasons: [] };
  }
  if (blocked.size === 0) return { kept: rows, reasons: [] };
  const reasons = new Set<string>();
  const kept = rows.filter(row => {
    const reason = row.organization ? blocked.get(row.organization.toLowerCase()) : undefined;
    if (reason) reasons.add(reason);
    return !reason;
  });
  return { kept, reasons: [...reasons] };
}

/**
 * Drop the rows of blocked organizations from a scheduled pass. Mirroring or
 * syncing them would pull from their stored clone URLs, which now point at
 * another account's repositories of the same name.
 */
export async function withoutBlockedOrganizations<T extends OrganizationRow>(
  rows: T[],
  userId: string,
  pass: string
): Promise<T[]> {
  const { kept } = await splitBlocked(rows, userId, '[Scheduler]');
  if (kept.length < rows.length) {
    console.log(`[Scheduler] Held back ${rows.length - kept.length} repositories of blocked organizations from the ${pass} pass`);
  }
  return kept;
}

/** Why the organization of one repository is blocked, or null when it is not. */
export async function blockedOrganizationReason(row: OrganizationRow, userId: string): Promise<string | null> {
  const { reasons } = await splitBlocked([row], userId, '[Webhook]');
  return reasons[0] ?? null;
}

/**
 * The same hold-back for the repositories a person picked (Mirror, Sync,
 * Retry, Approve sync, Sync all). Returns the rows to work on, or a 409
 * naming the reasons when every picked repository belongs to a blocked
 * organization.
 */
export async function holdBackBlockedRepositories<T extends OrganizationRow>(
  rows: T[],
  userId: string,
  action: string
): Promise<T[] | Response> {
  const { kept, reasons } = await splitBlocked(rows, userId, '[Organizations]');
  if (kept.length === rows.length) return rows;
  console.log(`[Organizations] Held back ${rows.length - kept.length} repositories of blocked organizations from ${action} for user ${userId}`);
  if (kept.length > 0) return kept;
  const error = reasons.join(' ');
  // Routes answer with error or message; the page reads one or the other.
  return new Response(JSON.stringify({ success: false, error, message: error }), {
    status: 409,
    headers: { 'Content-Type': 'application/json' },
  });
}

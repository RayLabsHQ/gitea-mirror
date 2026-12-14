/**
 * The attachment totals on the Storage page (#776), kept current by the syncs
 * so Refresh sizes does not list every issue and comment of every mirror each
 * time (#785): each copy of an upload adds itself, and a sweep that lists all
 * of a mirror's issues and comments, its first one, counts them over.
 *
 * Writes are best effort: a total that could not be written is a little off
 * until the next count, and never fails a sync.
 */

export interface AttachmentTotals {
  count: number;
  bytes: number;
}

type WithAttachments = { assets?: Array<{ size?: unknown }> | null };

function sizeOf(asset: { size?: unknown }): number {
  return typeof asset.size === "number" && Number.isFinite(asset.size) && asset.size > 0 ? asset.size : 0;
}

/** Count and total size of the files attached to the listed issues and comments. */
export function countAttachments(items: Iterable<WithAttachments>): AttachmentTotals {
  let count = 0;
  let bytes = 0;
  for (const item of items) {
    for (const asset of item.assets ?? []) {
      count += 1;
      bytes += sizeOf(asset);
    }
  }
  return { count, bytes };
}

function warnNotRecorded(what: string, error: unknown): void {
  console.debug(`[Storage] Could not record ${what}: ${error instanceof Error ? error.message : String(error)}`);
}

/** One more copy on the mirror, for a repository whose attachments were measured. */
export async function addAttachmentCopy(repositoryId: string | null | undefined, bytes: number): Promise<void> {
  if (!repositoryId) return;
  const size = Number.isFinite(bytes) && bytes > 0 ? Math.round(bytes) : 0;
  try {
    const { db, repositories } = await import("@/lib/db");
    const { and, eq, isNotNull, sql } = await import("drizzle-orm");
    await db
      .update(repositories)
      .set({
        issueAttachmentsSize: sql`${repositories.issueAttachmentsSize} + ${size}`,
        issueAttachmentsCount: sql`coalesce(${repositories.issueAttachmentsCount}, 0) + 1`,
      })
      .where(and(eq(repositories.id, repositoryId), isNotNull(repositories.issueAttachmentsSize)));
  } catch (error) {
    warnNotRecorded("a copied attachment", error);
  }
}

/** The totals a listing of all the mirror's issues and comments counted. */
export async function setAttachmentTotals(repositoryId: string | null | undefined, totals: AttachmentTotals): Promise<void> {
  if (!repositoryId) return;
  try {
    const { db, repositories } = await import("@/lib/db");
    const { eq } = await import("drizzle-orm");
    await db
      .update(repositories)
      .set({ issueAttachmentsSize: totals.bytes, issueAttachmentsCount: totals.count, storageCheckedAt: new Date() })
      .where(eq(repositories.id, repositoryId));
  } catch (error) {
    warnNotRecorded("the attachment totals", error);
  }
}

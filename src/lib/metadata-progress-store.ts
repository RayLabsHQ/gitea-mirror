/**
 * Write the progress of an unfinished issues or pull request pass as soon
 * as it is known (#449 follow-up). A rate limit ends the sync with a throw,
 * before the usual metadata write at the end of it, so without this the
 * next run would start the pass over from the first item.
 */

import { eq } from "drizzle-orm";
import { db, repositories } from "./db";
import {
  serializeRepositoryMetadataState,
  type MetadataPassProgress,
  type MetadataPassProgressByKind,
  type MetadataSyncCursor,
  type RepositoryMetadataState,
} from "./metadata-state";

export async function persistMetadataPassProgress(
  repositoryId: string | null | undefined,
  metadataState: RepositoryMetadataState,
  kind: keyof MetadataPassProgressByKind,
  progress: MetadataPassProgress | undefined,
  cursor?: MetadataSyncCursor
): Promise<void> {
  // Written together: a restart between the two would start the pass over (#867).
  if (cursor) metadataState.syncCursors[kind] = cursor;
  if (progress) {
    metadataState.passProgress[kind] = progress;
  } else {
    delete metadataState.passProgress[kind];
  }
  if (!repositoryId) return;

  try {
    await db
      .update(repositories)
      .set({ metadata: serializeRepositoryMetadataState(metadataState) })
      .where(eq(repositories.id, repositoryId));
  } catch (error) {
    // The in-memory state still carries it for the write at the end of a
    // sync that does not throw; only a rate limited run loses it.
    console.warn(
      `[Metadata] Could not save ${kind} pass progress: ${
        error instanceof Error ? error.message : String(error)
      }`
    );
  }
}

/** How often a running pass saves what it finished. */
const PASS_PROGRESS_SAVE_MS = 60 * 1000;

/**
 * Save an unfinished pass while it runs, not only when a rate limit stops it
 * (#867). With tens of thousands of issues a pass takes many hours, and a
 * restart used to send it back to the first one. Returns what stops it.
 */
export function savePassProgressRegularly(save: () => Promise<void>, hasNew: () => boolean): () => void {
  const timer = setInterval(() => {
    if (hasNew()) save().catch((error: unknown) => console.warn("[Metadata] Could not save the pass progress:", error));
  }, PASS_PROGRESS_SAVE_MS);
  timer.unref?.();
  return () => clearInterval(timer);
}

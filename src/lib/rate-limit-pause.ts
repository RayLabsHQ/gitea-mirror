/**
 * What a mirror or sync of one repository does when the source's rate limit
 * stops it (#660).
 *
 * A rate limit is not the repository's fault: the run stops instead of sending
 * requests the source would refuse, and the work can go on after the reset.
 * So the repository goes back to the status it had before the run claimed it,
 * and the activity log gets a warning instead of a failure. A warning sends no
 * "Mirror Failed" notification either.
 *
 * Every path that mirrors or syncs a repository ends up here, so scheduled
 * runs, recovery and the Mirror and Sync buttons all leave the same state.
 */
import { eq } from "drizzle-orm";
import { db, repositories } from "@/lib/db";
import { createMirrorJob } from "@/lib/helpers";
import { repoStatusEnum, type RepoStatus } from "@/types/Repository";

/** A run's own statuses, which never describe where a repository was. */
const IN_FLIGHT_STATUSES = new Set<string>(["mirroring", "syncing", "deleting"]);

/**
 * The status to put back: the one the repository had when the run started,
 * unless that was itself a run's status, as when a caller claimed the row
 * before calling in. Then `fallback`.
 */
export function statusAfterRateLimit(
  previous: string | null | undefined,
  fallback: RepoStatus
): RepoStatus {
  const parsed = repoStatusEnum.safeParse(previous);
  if (!parsed.success || IN_FLIGHT_STATUSES.has(parsed.data)) return fallback;
  return parsed.data;
}

export async function recordRateLimitPause({
  userId,
  repository,
  action,
  error,
  fallbackStatus = "failed",
  extraUpdate = {},
}: {
  userId: string | undefined;
  repository: { id?: string; name: string; status?: string | null };
  action: "mirror" | "sync";
  error: unknown;
  fallbackStatus?: RepoStatus;
  /** More columns to write with the status, such as a cleared location. */
  extraUpdate?: Record<string, unknown>;
}): Promise<void> {
  const reason = error instanceof Error ? error.message : String(error);
  const status = statusAfterRateLimit(repository.status, fallbackStatus);
  const label = action === "mirror" ? "Mirror" : "Sync";

  console.warn(
    `[${label}] ${label} of ${repository.name} paused by the source rate limit, left as "${status}": ${reason}`
  );

  if (!repository.id) return;

  await db
    .update(repositories)
    .set({ status, updatedAt: new Date(), ...extraUpdate })
    .where(eq(repositories.id, repository.id));

  if (userId) {
    await createMirrorJob({
      kind: action,
      userId,
      repositoryId: repository.id,
      repositoryName: repository.name,
      message: `${label} paused by the source rate limit: ${repository.name}`,
      details: reason,
      status: "warning",
      paused: true,
    });
  }
}

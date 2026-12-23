/**
 * The status a repository shows while no run works on it, for the Activity
 * Log's "Failed -> Synced" (#835). Read from the row each time: the copy a
 * batch works from can be hours old, and callers put their own status on it.
 */
import { eq } from "drizzle-orm";
import { db, repositories } from "@/lib/db";
import { BUSY_STATUSES, displayStatus } from "@/lib/repository-status-filter";
import { interruptedWorkOf } from "@/lib/resume-note";
import { activityStatusEnum, type ActivityStatus } from "@/types/Repository";

/**
 * Undefined while a run has the repository, when a restart cut that run short
 * and its job resumes, or when the row cannot be read: the entry then says
 * nothing, and the sync goes on.
 */
export async function settledRepositoryStatus(repositoryId: string | undefined): Promise<ActivityStatus | undefined> {
  if (!repositoryId) return undefined;
  try {
    const [row] = await db
      .select({ status: repositories.status, errorMessage: repositories.errorMessage })
      .from(repositories)
      .where(eq(repositories.id, repositoryId))
      .limit(1);
    if (!row || BUSY_STATUSES.has(row.status)) return undefined;
    // Not a real failure: the restart left "failed" only for the job to claim.
    if (row.status === "failed" && interruptedWorkOf(row.errorMessage)) return undefined;
    return activityStatusEnum.safeParse(displayStatus(row)).data;
  } catch (error) {
    console.debug(
      `Could not read the status of repository ${repositoryId} for the Activity Log: ${
        error instanceof Error ? error.message : String(error)
      }`
    );
    return undefined;
  }
}

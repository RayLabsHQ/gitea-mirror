/**
 * Syncs started by a push on GitHub (POST /api/webhooks/github).
 *
 * A push only changes the code, so these sync the code: the force-push check,
 * the snapshot and asking the destination to pull. Issues, releases and the
 * rest come with the schedule, whose change detection (#740) sees what moved.
 * Failed and pending repositories sync in full, as they do on the schedule.
 *
 * One run per repository at a time. A push that arrives while the repository
 * syncs, from an earlier push, the schedule or a manual sync, adds one more
 * sync after that run ends, however many pushes arrive in the meantime: the
 * run in progress may have fetched before the push landed.
 */
import { desc, eq } from "drizzle-orm";
import { db, configs, repositories } from "@/lib/db";
import type { SyncPlan } from "@/lib/change-detection";
import { syncRepositoryOnDestination } from "@/lib/mirror-dispatch";
import { blockedOrganizationReason } from "@/lib/organization-block";
import { isRateLimitError } from "@/lib/rate-limit-gate";
import { runInBackground } from "@/lib/utils/background-task";
import { IN_FLIGHT_SKIP, wasSkippedAsInFlight } from "@/lib/utils/in-flight-skip";
import type { Repository } from "@/lib/db/schema";
import { repoStatusEnum, repositoryVisibilityEnum } from "@/types/Repository";

/** The statuses a push syncs: the ones the schedule syncs. */
export const PUSH_SYNC_STATUSES = ["mirrored", "synced", "failed", "pending"] as const;
/** Another run is working on the repository. */
export const BUSY_STATUSES = ["syncing", "mirroring"] as const;

/** How often a push waiting for another run checks whether it ended. */
const BUSY_RECHECK_MS = 30_000;
/** A claim older than this is stale and gets taken over (repo-status-claim.ts). */
const BUSY_GIVE_UP_MS = 2 * 60 * 60 * 1000;

const CODE_ONLY: SyncPlan = { steps: new Set(["code"]) };

/** Repositories with a push sync running or waiting, and whether another push came in since it started. */
const queued = new Map<string, { again: boolean }>();

/**
 * Sync a repository after a push, in the background. Returns false when a
 * sync for it was already running or waiting: that one runs once more instead.
 */
export function requestPushSync(repositoryId: string): boolean {
  const entry = queued.get(repositoryId);
  if (entry) {
    entry.again = true;
    return false;
  }
  const fresh = { again: false };
  queued.set(repositoryId, fresh);
  runInBackground("Webhook", async () => {
    try {
      await drain(repositoryId, fresh);
    } finally {
      queued.delete(repositoryId);
    }
  });
  return true;
}

async function drain(repositoryId: string, entry: { again: boolean }): Promise<void> {
  let waitedMs = 0;
  do {
    entry.again = false;
    const outcome = await syncOnce(repositoryId);
    if (outcome.kind !== "busy") {
      waitedMs = 0;
      continue;
    }
    if (waitedMs >= BUSY_GIVE_UP_MS) {
      console.warn(
        `[Webhook] ${outcome.name} has been syncing for over two hours; the push is left to the next scheduled sync.`
      );
      return;
    }
    if (waitedMs === 0) {
      console.log(`[Webhook] ${outcome.name} is already syncing; it syncs again when that run ends.`);
    }
    entry.again = true;
    await new Promise((resolve) => setTimeout(resolve, BUSY_RECHECK_MS));
    waitedMs += BUSY_RECHECK_MS;
  } while (entry.again);
}

type SyncOutcome = { kind: "done" } | { kind: "busy"; name: string };

async function syncOnce(repositoryId: string): Promise<SyncOutcome> {
  // Read again on every run: the status, location and options may have
  // changed since the push came in.
  const [row] = await db.select().from(repositories).where(eq(repositories.id, repositoryId)).limit(1);
  if (!row) return { kind: "done" };
  if ((BUSY_STATUSES as readonly string[]).includes(row.status)) return { kind: "busy", name: row.fullName };
  if (!(PUSH_SYNC_STATUSES as readonly string[]).includes(row.status)) {
    console.debug(`[Webhook] Not syncing ${row.fullName} after a push: its status is ${row.status}.`);
    return { kind: "done" };
  }

  const [config] = await db
    .select()
    .from(configs)
    .where(eq(configs.userId, row.userId))
    .orderBy(desc(configs.isActive), desc(configs.updatedAt))
    .limit(1);
  if (!config?.giteaConfig?.url || !config.giteaConfig.token) {
    console.warn(`[Webhook] Not syncing ${row.fullName} after a push: no destination is set up.`);
    return { kind: "done" };
  }

  const blocked = await blockedOrganizationReason(row, row.userId);
  if (blocked) {
    console.log(`[Webhook] Not syncing ${row.fullName} after a push: ${blocked}`);
    return { kind: "done" };
  }

  const repository: Repository = {
    ...(row as unknown as Repository),
    status: repoStatusEnum.parse(row.status),
    organization: row.organization ?? undefined,
    lastMirrored: row.lastMirrored ?? undefined,
    errorMessage: row.errorMessage ?? undefined,
    mirroredLocation: row.mirroredLocation || "",
    forkedFrom: row.forkedFrom ?? undefined,
    visibility: repositoryVisibilityEnum.parse(row.visibility),
  };
  const full = row.status === "failed" || row.status === "pending";

  try {
    const outcome = await syncRepositoryOnDestination(
      full ? { config, repository } : { config, repository, plan: CODE_ONLY }
    );
    if (outcome === IN_FLIGHT_SKIP) return { kind: "busy", name: row.fullName };
    if (!wasSkippedAsInFlight(outcome)) {
      console.debug(`[Webhook] Synced ${row.fullName} after a push${full ? " (in full)" : ""}.`);
    }
  } catch (error) {
    // A rate limit is not the repository's fault: the sync put the row back
    // and logged it (#660), and the schedule picks it up after the reset.
    if (isRateLimitError(error)) return { kind: "done" };
    console.error(`[Webhook] Failed to sync ${row.fullName} after a push:`, error);
    await db
      .update(repositories)
      .set({
        status: "failed",
        errorMessage: error instanceof Error ? error.message : "Unknown error",
        updatedAt: new Date(),
      })
      .where(eq(repositories.id, row.id));
  }
  return { kind: "done" };
}

import type { MirrorSyncRequestState } from "./metadata-state";

/**
 * How long a mirror sync request may wait before it counts as stalled.
 * A healthy Gitea runs a queued pull within seconds; this leaves room for
 * a long queue after a large import or a slow fetch of a big repository.
 */
export const MIRROR_SYNC_STALL_THRESHOLD_MS = 60 * 60 * 1000;

export interface MirrorSyncAssessment {
  /** What to store after this sync's request; undefined clears the record. */
  next?: MirrorSyncRequestState;
  /** Set when a request has waited past the threshold and was not reported yet. */
  stalled?: {
    requestedAt: string;
    mirrorUpdated: string;
    waitedMs: number;
  };
}

/**
 * Compare Gitea's `mirror_updated` with the value read before the last
 * request (#493). Gitea moves it on every mirror run it processes, failed
 * runs included, so an unchanged value means the request never ran. Both
 * values come from Gitea's clock, which keeps clock skew between the two
 * hosts out of the comparison.
 *
 * A request that is still waiting is kept as is, so repeated syncs do not
 * reset its age, and it is reported once.
 */
export function assessMirrorSyncRequest({
  previous,
  mirrorUpdated,
  reportsLastSync = false,
  now = new Date(),
}: {
  previous?: MirrorSyncRequestState;
  /** `mirror_updated` from the repository GET that came before this request. */
  mirrorUpdated?: string | null;
  /** The same GET had `mirror_last_sync_at`. */
  reportsLastSync?: boolean;
  now?: Date;
}): MirrorSyncAssessment {
  if (typeof mirrorUpdated !== "string" || !Number.isFinite(Date.parse(mirrorUpdated))) {
    return {};
  }

  const waiting =
    previous !== undefined &&
    Date.parse(mirrorUpdated) <= Date.parse(previous.mirrorUpdatedBefore);

  if (!waiting) {
    return {
      next: {
        requestedAt: now.toISOString(),
        mirrorUpdatedBefore: mirrorUpdated,
        ...(reportsLastSync ? { reportsLastSync } : {}),
      },
    };
  }

  const waitedMs = now.getTime() - Date.parse(previous.requestedAt);
  if (previous.warnedAt || waitedMs < MIRROR_SYNC_STALL_THRESHOLD_MS) {
    return { next: previous };
  }

  return {
    next: { ...previous, warnedAt: now.toISOString() },
    stalled: { requestedAt: previous.requestedAt, mirrorUpdated, waitedMs },
  };
}

/** 1970, which Gitea reports until a pull works. */
const NO_PULL_YET = new Date(0).toISOString();

/**
 * Whether Gitea's last pull failed. Gitea 1.27 and later set
 * `mirror_last_sync_at` to the same moment as `mirror_updated` when a pull
 * works, and move only `mirror_updated` when it fails. Undefined where the
 * field is missing (Forgejo, older Gitea).
 */
export function lastPullFailed(repo: { mirror_updated?: string; mirror_last_sync_at?: string }): boolean | undefined {
  const ranAt = Date.parse(repo.mirror_updated ?? "");
  const workedAt = Date.parse(repo.mirror_last_sync_at ?? "");
  if (!Number.isFinite(ranAt) || !Number.isFinite(workedAt)) return undefined;
  return workedAt < ranAt;
}

export interface PullFailureAssessment {
  /** What to store: the last pull that worked before the reported failure; undefined when none is reported. */
  reported?: string;
  /** Set when the last pull failed and that was not reported yet. */
  failed?: {
    /** The last pull that worked, null when none is recorded. */
    lastSuccess: string | null;
  };
}

/**
 * Whether to report a failed pull. A failure is known by the last pull that
 * worked, so one that comes after a recovery nobody saw is reported again.
 *
 * `mirror_last_sync_at` is 1970 until the first pull that works, also right
 * after the mirror is created or Gitea is updated to 1.27. Then a failure only
 * counts when a pull asked for on such a Gitea is known to have run.
 */
export function assessMirrorPull({
  reported,
  previous,
  repo,
}: {
  /** From the last sync's assessment. */
  reported?: string;
  previous?: MirrorSyncRequestState;
  /** The repository GET that came before this sync's request. */
  repo: { mirror_updated?: string; mirror_last_sync_at?: string };
}): PullFailureAssessment {
  if (!lastPullFailed(repo)) return {};
  const workedAt = Date.parse(repo.mirror_last_sync_at!);
  const everWorked = workedAt > 0;
  const requestRan =
    previous?.reportsLastSync === true &&
    Date.parse(repo.mirror_updated!) > Date.parse(previous.mirrorUpdatedBefore);
  const key = everWorked ? new Date(workedAt).toISOString() : NO_PULL_YET;

  if (reported === key) return { reported };
  if (!everWorked && !requestRan) return {};
  return { reported: key, failed: { lastSuccess: everWorked ? repo.mirror_last_sync_at! : null } };
}

/** What to check, shared by the activity row and the notification. */
export const FAILED_PULL_HINT =
  "Common causes are an expired or replaced source token, a source that is gone, or an address Gitea's [migrations] settings do not allow." +
  " Gitea's log has the error, and usually Site Administration > System Notices too.";

/** "45 minutes", "3 hours", "6 days": rounded down, for alert text. */
export function formatWaitedTime(ms: number): string {
  const minutes = Math.max(1, Math.floor(ms / 60_000));
  if (minutes < 60) return `${minutes} minute${minutes === 1 ? "" : "s"}`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return `${hours} hour${hours === 1 ? "" : "s"}`;
  const days = Math.floor(hours / 24);
  return `${days} days`;
}

/** Where to look in Gitea or Forgejo, shared by the activity row and the notification. */
export const STUCK_MIRROR_QUEUE_HINT =
  "Gitea accepts sync requests before running them, so this usually means its mirror queue is stuck." +
  ' In Gitea, open Site Administration > Monitoring > Queues > mirror; "Remove all" clears a stuck queue.';

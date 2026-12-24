/**
 * What an Activity Log entry is about. Stored in `mirror_jobs.kind`, so the
 * page can name and filter entries in the reader's language; the message
 * beside it stays as it was written, in English.
 */
export const ACTIVITY_KINDS = [
  /** A sync, or a run of them. */
  "sync",
  /** A scheduled sync that found no push, so nothing was pulled (#740). */
  "sync-no-push",
  /** The first copy of a repository, or a run of them. */
  "mirror",
  "retry",
  "import",
  "snapshot",
  "restore",
  /** A force push held a sync back, or somebody answered it. */
  "force-push",
  /** A GitHub Projects board was copied, updated or closed (#824). */
  "project-board",
  /** A mirror moved on the destination. */
  "move",
  /** The source renamed the repository or changed who can see it. */
  "source-change",
  /** An organization on the destination was found or created. */
  "organization",
  /** Work a restart cut short, or repositories taken out of the queue. */
  "reset",
] as const;

export type ActivityKind = (typeof ACTIVITY_KINDS)[number];

/** What the page's kind filter offers, and the kinds each choice covers. */
export const ACTIVITY_KIND_GROUPS = {
  sync: ["sync", "sync-no-push", "retry", "project-board"],
  mirror: ["mirror"],
  import: ["import"],
  snapshot: ["snapshot", "restore"],
  "force-push": ["force-push"],
  change: ["move", "source-change", "organization", "reset"],
} as const satisfies Record<string, readonly ActivityKind[]>;

export type ActivityKindGroup = keyof typeof ACTIVITY_KIND_GROUPS;

/** Who or what started the work. */
export const ACTIVITY_TRIGGERS = ["schedule", "user", "webhook"] as const;
export type ActivityTrigger = (typeof ACTIVITY_TRIGGERS)[number];

/** Statuses the Problems view shows: something failed or needs a look. */
export const PROBLEM_STATUSES = ["failed", "warning", "pending-approval"] as const;

export function isProblemStatus(status: string): boolean {
  return (PROBLEM_STATUSES as readonly string[]).includes(status);
}

/** Statuses that say work started. A later entry says how it ended. */
export const STARTED_STATUSES = ["syncing", "mirroring"] as const;

/**
 * Kinds of entries that can say how a repository's mirror or sync ended, a
 * sync held back by a force push among them. The others happen on the way.
 */
export const OUTCOME_KINDS: ReadonlySet<ActivityKind> = new Set(["sync", "sync-no-push", "mirror", "force-push"]);

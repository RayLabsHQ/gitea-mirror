import type { MirrorJob } from "@/lib/db/schema";
import type { PassProgress } from "@/lib/pass-progress";
import { z } from "zod";

export const activityLogLevelEnum = z.enum(["info", "warning", "error", ""]);

/** One Activity Log entry. The item id lists stay out: they can hold
 *  hundreds of ids per job, and nothing shows them. */
export type ActivityEntry = Omit<MirrorJob, "itemIds" | "completedItemIds"> & {
  /** owner/name, while the repository is still in the app. */
  repositoryFullName?: string;
  /** The repository's status now, which can differ from what the entry says. */
  repositoryStatus?: string;
  /** How far its issues or pull requests are, while they are being copied. */
  progress?: PassProgress;
};

/** What the repositories in a run came to, counted from their own entries. */
export interface ActivityRunSummary {
  /** Repositories in the run. */
  total: number;
  /** The total is only what it has got to: an organization's run finds its repositories on the way. */
  totalOpen?: true;
  /** Organizations an import added, on top of the repositories. */
  organizations?: number;
  /** Repositories that are done, whatever came of them. */
  done: number;
  failed: number;
  /** Names of the first few that failed. */
  failedNames: string[];
  /** Repositories that worked, with something to look at. */
  warnings: number;
  /** Syncs that asked the destination to pull. */
  pulled: number;
  /** Syncs without a new push, so without a pull. */
  unchanged: number;
  /** Left out of the run: the source had nothing new since their last sync. */
  skipped?: number;
  mirrored: number;
  /** Held back by a force push; each has its own row too. */
  heldBack: number;
  /** For a run of one repository, what its last entry says. */
  only?: Pick<ActivityEntry, "status" | "kind" | "message" | "details">;
}

/** One row of the page: a run with its repositories inside, or a single entry. */
export type ActivityRow = ActivityEntry & {
  run?: ActivityRunSummary;
  /** A restart stopped it, and it goes on when a job before it is done. */
  waiting?: true;
};

/** What the page's first page of rows also carries, for the filters asked for. */
export interface ActivityRowsSummary {
  matching: number;
  /** Nothing in the log has the searched words, so these are about the closest names. */
  similar: boolean;
  problems: number;
  /** Repositories and organizations the log mentions. */
  names: string[];
  /** Whether this account may read the server log. */
  canReadServerLog: boolean;
}

export interface ActivityRowsResponse {
  success: boolean;
  message: string;
  activities: ActivityRow[];
  nextCursor: string | null;
  summary?: ActivityRowsSummary;
}

/** What the first page of the Activity Log also carries. Counted over the
 *  whole log, so the chips and the status filter do not change with paging. */
export interface ActivitySummary {
  /** Every entry. */
  total: number;
  /** Entries that match the filters asked for. */
  matching: number;
  /** Nothing in the log has the searched words, so these are about the closest names. */
  similar: boolean;
  /** Entries per status. */
  statusCounts: Record<string, number>;
  /** Repositories and organizations per current status. */
  latestStatusCounts: Record<string, number>;
  /** Every repository and organization name in the log. */
  names: string[];
}

export interface ActivityApiResponse {
  success: boolean;
  message: string;
  activities: ActivityEntry[];
  /** Pass as `before` for the next page; null on the last one. */
  nextCursor: string | null;
  summary?: ActivitySummary;
}

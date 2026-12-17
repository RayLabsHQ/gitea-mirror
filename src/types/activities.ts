import type { MirrorJob } from "@/lib/db/schema";
import { z } from "zod";

export const activityLogLevelEnum = z.enum(["info", "warning", "error", ""]);

/** One Activity Log entry. The item id lists stay out: they can hold
 *  hundreds of ids per job, and nothing shows them. */
export type ActivityEntry = Omit<MirrorJob, "itemIds" | "completedItemIds">;

/** What the first page of the Activity Log also carries. Counted over the
 *  whole log, so the chips and the status filter do not change with paging. */
export interface ActivitySummary {
  /** Every entry. */
  total: number;
  /** Entries that match the filters asked for. */
  matching: number;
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

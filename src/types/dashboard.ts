import type { Repository } from "@/lib/db/schema";
import type { Organization } from "@/lib/db/schema";
import type { SourceProviderKind } from "@/lib/source-providers/kinds";
import type { ActivityRow } from "@/types/activities";

/**
 * The most repositories and activities the dashboard API returns. The
 * dashboard shows as many as fit on the screen, up to this.
 */
export const DASHBOARD_LIST_LIMIT = 50;

export interface DashboardApiSuccessResponse {
  success: true;
  message: string;
  repoCount: number;
  orgCount: number;
  /** Repositories with a mirror, also while it is syncing. Failed ones are counted on their own. */
  mirroredCount: number;
  failedCount: number;
  ignoredCount: number;
  /** Where the repositories come from, the most first. */
  sources: { provider: SourceProviderKind; repositories: number }[];
  /** Bytes on the destination, as far as they were measured. */
  storage: {
    destinationSize: number;
    releaseAssetsSize: number;
    containerImagesSize: number;
    issueAttachmentsSize: number;
  };
  repositories: Repository[];
  organizations: Organization[];
  activities: ActivityRow[];
  lastSync: Date | null;
  /** When the schedule runs next; null while it is off. */
  nextSync: Date | null;
}

export interface DashboardApiErrorResponse {
  success: false;
  error: string;
  message?: string;
}

export type DashboardApiResponse =
  | DashboardApiSuccessResponse
  | DashboardApiErrorResponse;

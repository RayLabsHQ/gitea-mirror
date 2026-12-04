import type { z } from "zod";
import type { mirrorOverridesSchema } from "@/lib/db/schema";

/** What a watch stores per repository: the same override map an organization has. */
export type WatchedUserMirrorOverrides = z.infer<typeof mirrorOverridesSchema>;

/**
 * A watched account as the API returns it. Dates arrive as ISO strings, so the
 * UI types them as strings rather than reusing the schema's Date columns.
 */
export interface WatchedUserRecord {
  id: string;
  userId: string;
  configId: string;
  login: string;
  normalizedLogin: string;
  sourceAccountId: string | null;
  avatarUrl: string;
  profileUrl: string;
  sourceId: string | null;
  enabled: boolean;
  /** null inherits the scheduler's own interval. */
  discoveryInterval: string | null;
  lastDiscoveredAt: string | null;
  errorMessage: string | null;
  repositoryCount: number;
  mirroredRepositoryCount: number;
  destinationOrg: string | null;
  mirrorOverrides: WatchedUserMirrorOverrides | null;
  /** null inherits scheduleConfig.autoMirror. */
  autoMirror: boolean | null;
  createdAt: string;
  updatedAt: string;
}

/** What one discovery pass did, mirrored from WatchedUserDiscoveryResult. */
export interface WatchedUserDiscoverySummary {
  ran: boolean;
  listed: number;
  imported: number;
  alreadyTracked: number;
  renamed: number;
}

export interface WatchedUsersApiResponse {
  success: boolean;
  watchedUsers?: WatchedUserRecord[];
  error?: string;
}

export interface AddWatchedUserRequest {
  /** Account name or a profile URL; the server accepts both. */
  user: string;
  /** null or omitted reads through the primary source. */
  sourceId?: string | null;
  discoveryInterval?: string | null;
  autoMirror?: boolean | null;
  destinationOrg?: string | null;
  mirrorOverrides?: WatchedUserMirrorOverrides | null;
}

export interface AddWatchedUserApiResponse {
  success: boolean;
  watchedUser?: WatchedUserRecord;
  discovery?: WatchedUserDiscoverySummary;
  error?: string;
}

/** Only the fields to change are sent, so the rest of the row is left alone. */
export interface UpdateWatchedUserRequest {
  enabled?: boolean;
  discoveryInterval?: string | null;
  autoMirror?: boolean | null;
  destinationOrg?: string | null;
  mirrorOverrides?: WatchedUserMirrorOverrides | null;
  sourceId?: string | null;
}

/** What the settings dialog produces: an update, plus the name when adding. */
export interface WatchedUserFormRequest extends UpdateWatchedUserRequest {
  user?: string;
}

export interface WatchedUserMutationResponse {
  success: boolean;
  watchedUser?: WatchedUserRecord;
  error?: string;
}

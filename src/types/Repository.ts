import type { Repository } from "@/lib/db/schema";
import type { SourceProviderKind } from "@/lib/source-providers/kinds";
import { z } from "zod";

export const repoStatusEnum = z.enum([
  "imported",
  "mirroring",
  "mirrored",
  "failed",
  "skipped",
  "ignored",  // User explicitly wants to ignore this repository
  "deleting",
  "deleted",
  "syncing",
  "synced",
  "archived",
  "pending-approval", // Blocked by force-push detection, needs manual approval
]);

export type RepoStatus = z.infer<typeof repoStatusEnum>;

// Activity entries carry every repository status plus "warning", an alert
// (e.g. release filters emptied a destination) that a repository never has.
export const activityStatusEnum = z.enum([...repoStatusEnum.options, "warning"]);

export type ActivityStatus = z.infer<typeof activityStatusEnum>;

export const repositoryVisibilityEnum = z.enum([
  "public",
  "private",
  "internal",
]);

export type RepositoryVisibility = z.infer<typeof repositoryVisibilityEnum>;

export interface RepositoryApiSuccessResponse {
  success: true;
  message: string;
  repositories: Repository[];
  /**
   * Organization name -> the destination that organization overrides to, for
   * the organizations that set one. A repository inherits it unless it has its
   * own destinationOrg, the precedence getGiteaRepoOwnerAsync applies, so the
   * list needs it to name a repository's real default (#416).
   */
  organizationDestinations?: Record<string, string>;
  /**
   * Repository id -> the destination owner/org the mirror will actually use.
   * Resolved with the same precedence as the mirror path, so the repositories
   * page can filter by destination rather than by source organization.
   */
  destinationOwners?: Record<string, string>;
}

export interface RepositoryApiErrorResponse {
  success: false;
  error: string;
  message?: string;
}

export type RepositoryApiResponse =
  | RepositoryApiSuccessResponse
  | RepositoryApiErrorResponse;

export interface GitRepo {
  name: string;
  fullName: string;
  url: string;
  cloneUrl: string;

  owner: string;
  organization?: string;
  mirroredLocation?: string;
  /** Host the repository came from. Absent means GitHub. */
  sourceProvider?: SourceProviderKind;
  sourceUrl?: string;
  /**
   * The repository's id on its source host (GitHub, GitLab and Gitea number
   * them), as text. Unlike the name it survives a rename or a transfer.
   * Absent for plain git hosts.
   */
  sourceRepoId?: string | null;
  /**
   * The id of the account that owns the repository on its source host, as
   * text. GitHub only. It lets an organization row notice that its name now
   * belongs to another account (#714). Repositories do not store it.
   */
  sourceOwnerId?: string | null;
  /** Source row this repository belongs to; dangling (or null) after the source was removed. */
  sourceId?: string | null;
  destinationOrg?: string | null;

  isPrivate: boolean;
  isForked: boolean;
  forkedFrom?: string;

  hasIssues: boolean;
  isStarred: boolean;
  isArchived: boolean;

  size: number;
  hasLFS: boolean;
  hasSubmodules: boolean;

  language?: string | null;
  description?: string | null;
  defaultBranch: string;
  visibility: RepositoryVisibility;

  status: RepoStatus;
  isDisabled?: boolean;
  lastMirrored?: Date;
  /** When a scheduled sync last found nothing to sync (#875). */
  lastChecked?: Date | null;
  errorMessage?: string;

  importedAt: Date;
  createdAt: Date;
  updatedAt: Date;
  /**
   * When the source last got a push, as its listing says: GitHub and Gitee
   * `pushed_at`, GitLab `last_activity_at`, Gitea and Forgejo `updated_at`.
   * Scheduled syncs skip repositories it has not moved for (#740). Not
   * stored; absent when the source does not say.
   */
  sourcePushedAt?: Date;
}

export interface AddRepositoriesApiRequest {
  userId: string;
  repo: string;
  owner: string;
  force?: boolean;
  destinationOrg?: string;
  /** Host of the pasted URL, when one was pasted. Must match the configured source. */
  host?: string;
  /** Path segments of the pasted URL, resolved per source on the server. */
  path?: string[];
}

export interface AddRepositoriesApiResponse {
  success: boolean;
  message: string;
  repository?: Repository;
  error?: string;
}

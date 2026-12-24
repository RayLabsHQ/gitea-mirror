import {
  type Config as ConfigType,
  type IssueStateFilter,
  type ReleaseType,
} from "@/lib/db/schema";

export type GiteaOrgVisibility = "public" | "private" | "limited";
export type MirrorStrategy = "preserve" | "single-org" | "flat-user" | "mixed";
export type StarredReposMode = "dedicated-org" | "preserve-owner" | "follow-strategy";
export type BackupStrategy = "disabled" | "always" | "on-force-push" | "block-on-force-push";
/** Branches force-push protection watches: every one, or only the default (#657). */
export type BackupWatchBranches = "all" | "default";
export type ScheduleMode = "interval" | "clock";
/**
 * Which host repositories are pulled from. "gitea" also covers Forgejo;
 * "git" is any host that serves a repository over http(s).
 */
export type SourceProvider = "github" | "gitlab" | "gitea" | "gitee" | "git";
/**
 * Which host repositories are mirrored into. Gitea and Forgejo are pull
 * mirrors; GitHub and GitLab are push targets served by the push engine.
 */
export type DestinationProvider = "gitea" | "forgejo" | "github" | "gitlab";

export interface GiteaConfig {
  /** Defaults to "gitea" when absent. */
  provider?: DestinationProvider;
  url: string;
  externalUrl?: string;
  username: string;
  /** Write-only: always empty from the API; an empty value on save keeps the saved token. */
  token: string;
  /** The API's answer to whether a token is saved. */
  hasToken?: boolean;
  organization: string;
  visibility: GiteaOrgVisibility;
  starredReposOrg: string;
  starredReposMode?: StarredReposMode;
  preserveOrgStructure: boolean;
  mirrorStrategy?: MirrorStrategy; // New field for the strategy
  /** Preserve only: the source account's own repositories go to an organization with its name (#752). */
  ownReposInOrg?: boolean;
  personalReposOrg?: string; // Override destination for personal repos
  issueConcurrency?: number;
  pullRequestConcurrency?: number;
  backupStrategy?: BackupStrategy;
  backupWatchBranches?: BackupWatchBranches;
  backupBeforeSync?: boolean; // Deprecated: kept for backward compat, use backupStrategy
  backupRetentionCount?: number;
  backupRetentionDays?: number;
  backupDirectory?: string;
  blockSyncOnBackupFailure?: boolean;
  /** Turn off the destination's own pulls while protection and automatic sync are on (#731). */
  disableMirrorInterval?: boolean;
}

export interface ScheduleConfig {
  enabled: boolean;
  interval: number | string;
  intervalExpression?: string;
  scheduleMode?: ScheduleMode;
  clockFrequencyHours?: number;
  startTime?: string;
  timezone?: string;
  autoImport?: boolean;
  autoMirror?: boolean;
  /** Skip repositories that did not change on the source (#740). On unless false. */
  syncOnlyChanged?: boolean;
  /** How often every repository gets a full sync anyway. */
  lastRun?: Date;
  nextRun?: Date;
}

export interface DatabaseCleanupConfig {
  enabled: boolean;
  retentionDays: number; // Actually stores seconds, but keeping the name for compatibility
  deleteIfNotInGitHub: boolean;
  orphanedRepoAction: "skip" | "archive" | "delete";
  /** Days a source must stay gone before the action is applied (#549). */
  orphanedRepoGraceDays?: number;
  dryRun: boolean;
  deleteFromGitea?: boolean;
  protectedRepos?: string[];
  batchSize?: number;
  pauseBetweenDeletes?: number;
  lastRun?: Date;
  nextRun?: Date;
}

export type DuplicateNameStrategy = "suffix" | "prefix" | "owner-org";

export interface GitHubConfig {
  /** Defaults to "github" when absent. */
  provider?: SourceProvider;
  /** Instance base URL for GitLab and Gitea sources. */
  url?: string;
  username: string;
  /** Write-only: always empty from the API; an empty value on save keeps the saved token. */
  token: string;
  /** The API's answer to whether a token is saved. */
  hasToken?: boolean;
  privateRepositories: boolean;
  includeCollaboratorRepos?: boolean;
  /** Import repositories archived on the source (INCLUDE_ARCHIVED). */
  includeArchived?: boolean;
  includeOrganizations?: string[];
  mirrorStarred: boolean;
  starredLists?: string[];
  /** Skip starred repositories above this many MB on import and auto-mirror; null means no limit (#637). */
  starredMaxSizeMb?: number | null;
  starredDuplicateStrategy?: DuplicateNameStrategy;
  /** Add the source owner to mirror names in a shared owner (ADD_OWNER_TO_MIRROR_NAME). */
  addOwnerToMirrorName?: boolean;
  starredReposMode?: StarredReposMode;
}

export interface MirrorOptions {
  mirrorReleases: boolean;
  releaseLimit?: number;  // Limit number of releases to mirror (default: 10)
  releaseAssetLimit?: number | null;  // Upload assets only for the newest N releases; null or absent means all, 0 means none
  prereleaseLimit?: number | null;  // At most N of the mirrored releases may be pre-releases; null or absent means no separate limit, 0 means none
  prereleaseAssetLimit?: number | null;  // At most N of the releases that get assets may be pre-releases; null or absent means no separate limit, 0 means none
  pruneOldReleaseAssets?: boolean;  // Also delete attachments already on releases past releaseAssetLimit (default: false)
  releaseType?: ReleaseType;  // "all" | "stable": which releases are mirror candidates before the limit applies
  releaseIncludeTags?: string[];  // Glob or /regex/ tag patterns; when set, only matching tags are mirror candidates
  releaseExcludeTags?: string[];  // Glob or /regex/ tag patterns; matching tags are skipped, and exclude wins over include
  mirrorContainerImages?: boolean;  // Copy the repository's GitHub container images into the destination's registry (#633)
  containerImageLimit?: number;  // How many of the newest images to copy; 0 copies only the keep tags
  containerImageSkipTags?: string[];  // Glob or /regex/ patterns for tags never copied, unless kept
  containerImageKeepTags?: string[];  // Tag names always copied, wherever they are
  pruneOldContainerImageTags?: boolean;  // Also delete copied tags these rules no longer pick, if the source has them with the same image (#745, default: false)
  mirrorLFS: boolean;  // Mirror Git LFS objects
  mirrorMetadata: boolean;
  metadataComponents: {
    issues: boolean;
    pullRequests: boolean;
    labels: boolean;
    milestones: boolean;
    /** Published GitHub security advisories, mirrored as issues (#561). */
    securityAdvisories?: boolean;
    /** GitHub discussions, mirrored as issues (#632). */
    discussions?: boolean;
    /** GitHub Projects boards, on Gitea 28 and later (#824). */
    projectBoards?: boolean;
    wiki: boolean;
  };
  /** Which source issues are listed: all, open only, or closed only. */
  issueState: IssueStateFilter;
  /** Copy comments along with each issue. */
  issueComments: boolean;
  /** Keep images, videos and attachment links in issue bodies and comments; off removes them. */
  issueMedia: boolean;
  /** Copy comments, reviews and review comments along with each pull request (#630). */
  pullRequestComments?: boolean;
  /** Attach copies of GitHub uploads to the mirrored issues and comments, and link those (#682). */
  uploads?: boolean;
  /** Uploads larger than this many MB keep their GitHub link. */
  uploadMaxSizeMb?: number;
}

export interface AdvancedOptions {
  skipForks: boolean;
  starredCodeOnly: boolean;
  autoMirrorStarred?: boolean;
  skipPersonalRepos?: boolean;
}

/**
 * Whether the source and destination may still be changed freely. Once
 * repositories have been imported the source is locked, and once anything
 * has been mirrored the destination is locked; a change then needs the
 * matching confirm flag on the save request.
 */
export interface ConfigLockState {
  source: { locked: boolean; repositoryCount: number };
  destination: { locked: boolean; mirroredCount: number };
  /**
   * Per-source lock state for multi-source: one entry per distinct
   * repositories.source_id, plus a null entry for repositories whose source
   * row is gone or was never linked (those count toward no source's lock).
   * Absent when the counts could not be read. `source` above keeps
   * reflecting the TOTAL repository count for backward compatibility.
   */
  sources?: Array<{ sourceId: string | null; locked: boolean; repositoryCount: number }>;
}

export interface SourceApiRecord {
  id: string;
  name: string;
  provider: SourceProvider;
  url: string;
  username: string;
  /** A token is saved. Tokens themselves are never returned. */
  hasToken: boolean;
  authType?: "pat" | "app";
  appId?: string;
  installationId?: string;
  enabled: boolean;
  repositoryCount: number;
  locked: boolean;
}

export interface SaveConfigApiRequest {
  userId: string;
  githubConfig: GitHubConfig;
  giteaConfig: GiteaConfig;
  scheduleConfig: ScheduleConfig;
  cleanupConfig: DatabaseCleanupConfig;
  notificationConfig?: NotificationConfig;
  mirrorOptions?: MirrorOptions;
  advancedOptions?: AdvancedOptions;
  /** Required to change a locked source (provider or instance URL). */
  confirmSourceChange?: boolean;
  /** Required to change a locked destination (Gitea server URL). */
  confirmDestinationChange?: boolean;
}

export interface SaveConfigApiResponse {
  success: boolean;
  message: string;
}

// Notification secrets are write-only: the API sends them empty with
// hasToken or hasSecret set, an empty value on save keeps the saved one and
// null removes it.

export interface NtfyConfig {
  url: string;
  topic: string;
  token?: string | null;
  hasToken?: boolean;
  priority: "min" | "low" | "default" | "high" | "urgent";
}

export interface AppriseConfig {
  url: string;
  token: string;
  hasToken?: boolean;
  tag?: string;
}

export interface GotifyConfig {
  url: string;
  token: string;
  hasToken?: boolean;
  priority: number;
}

export interface WebhookConfig {
  url: string;
  secret?: string | null;
  hasSecret?: boolean;
}

export interface NotificationConfig {
  enabled: boolean;
  provider: "ntfy" | "apprise" | "gotify" | "webhook";
  notifyOnSyncError: boolean;
  notifyOnSyncSuccess: boolean;
  /** Master switch for the discovery alerts below. */
  notifyOnNewRepo: boolean;
  notifyOnNewOwnRepo: boolean;
  notifyOnNewOrgRepo: boolean;
  notifyOnNewStarredRepo: boolean;
  /** Repository cleanup archived or removed a repository whose source is gone (#554). */
  notifyOnCleanup?: boolean;
  ntfy?: NtfyConfig;
  apprise?: AppriseConfig;
  gotify?: GotifyConfig;
  webhook?: WebhookConfig;
}

export interface Config extends ConfigType {}

export interface ConfigApiRequest {
  userId: string;
}

export interface ConfigApiResponse {
  id: string;
  userId: string;
  name: string;
  isActive: boolean;
  githubConfig: GitHubConfig;
  giteaConfig: GiteaConfig;
  scheduleConfig: ScheduleConfig;
  cleanupConfig: DatabaseCleanupConfig;
  notificationConfig?: NotificationConfig;
  mirrorOptions?: MirrorOptions;
  advancedOptions?: AdvancedOptions;
  include: string[];
  exclude: string[];
  createdAt: Date;
  updatedAt: Date;
  locks?: ConfigLockState;
  sources?: SourceApiRecord[];
  /** Whether GITHUB_WEBHOOK_SECRET is set, which turns on sync on push. */
  pushSync?: { enabled: boolean };
  error?: string;
}

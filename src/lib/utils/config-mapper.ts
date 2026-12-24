/**
 * Maps between UI config structure and database schema structure
 */

import type { 
  GitHubConfig, 
  GiteaConfig,
  MirrorOptions, 
  AdvancedOptions 
} from "@/types/config";
import {
  normalizeSourceProviderKind,
  normalizeSourceUrl,
} from "@/lib/source-providers/kinds";
import { normalizeDestinationProviderKind } from "@/lib/destination-kinds";
import { z } from "zod";
import { githubConfigSchema, giteaConfigSchema, scheduleConfigSchema, cleanupConfigSchema } from "@/lib/db/schema";
import { parseInterval } from "@/lib/utils/duration-parser";
import { normalizeStarredReposMode } from "@/lib/utils/starred-destination";
import { normalizeStarredMaxSizeMb } from "@/lib/utils/starred-size-limit";
import {
  DEFAULT_ISSUE_STATE,
  normalizeIssueState,
  normalizePrereleaseAssetLimit,
  normalizePrereleaseLimit,
  normalizeReleaseAssetLimit,
  normalizeReleaseTagPatterns,
  normalizeReleaseType,
  DEFAULT_RELEASE_TYPE,
} from "@/lib/utils/mirror-overrides";
import { buildClockCronExpression, enforceMinimumSchedule, normalizeTimezone, parseClockCronExpression } from "@/lib/utils/schedule-utils";
import { nextCleanupRun } from "@/lib/utils/cleanup-schedule";
import {
  DEFAULT_CONTAINER_IMAGE_KEEP_TAGS,
  DEFAULT_CONTAINER_IMAGE_LIMIT,
  normalizeContainerImageLimit,
  normalizeContainerImageTags,
} from "@/lib/utils/container-image-settings";
import { DEFAULT_UPLOAD_MAX_SIZE_MB, normalizeUploadMaxSizeMb } from "@/lib/utils/upload-settings";

// Use the actual database schema types
type DbGitHubConfig = z.infer<typeof githubConfigSchema>;
type DbGiteaConfig = z.infer<typeof giteaConfigSchema>;
type DbScheduleConfig = z.infer<typeof scheduleConfigSchema>;
type DbCleanupConfig = z.infer<typeof cleanupConfigSchema>;

function normalizeStarredLists(lists: string[] | undefined): string[] {
  if (!Array.isArray(lists)) return [];
  const deduped = new Set<string>();
  for (const list of lists) {
    const trimmed = list.trim();
    if (!trimmed) continue;
    deduped.add(trimmed);
  }
  return [...deduped];
}

// Trim, drop blanks, and de-duplicate case-insensitively while preserving the
// first-seen casing of each organization name.
function normalizeOrgList(orgs: string[] | undefined): string[] {
  if (!Array.isArray(orgs)) return [];
  const seen = new Set<string>();
  const result: string[] = [];
  for (const org of orgs) {
    if (typeof org !== "string") continue;
    const trimmed = org.trim();
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(trimmed);
  }
  return result;
}

/**
 * Maps UI config structure to database schema structure
 *
 * `existing` is the stored DB config (if any). Fields the Configuration form
 * doesn't expose (mirrorInterval, topics, templates, ...) are preserved from it
 * so a UI save can't silently reset values configured via environment variables
 * (e.g. GITEA_MIRROR_INTERVAL, see issue #338).
 */
export function mapUiToDbConfig(
  githubConfig: GitHubConfig,
  giteaConfig: GiteaConfig,
  mirrorOptions: MirrorOptions,
  advancedOptions: AdvancedOptions,
  existing?: {
    githubConfig?: Partial<DbGitHubConfig>;
    giteaConfig?: Partial<DbGiteaConfig>;
  }
): { githubConfig: DbGitHubConfig; giteaConfig: DbGiteaConfig } {
  // The source host. GitHub keeps no per-config URL: GHES routing comes
  // from GH_API_URL. Other hosts store their normalized instance URL.
  const sourceProvider = normalizeSourceProviderKind(
    githubConfig.provider ?? existing?.githubConfig?.provider
  );
  const rawSourceUrl = githubConfig.url ?? existing?.githubConfig?.url ?? "";
  const sourceUrl =
    sourceProvider === "github" || !rawSourceUrl.trim()
      ? undefined
      : normalizeSourceUrl(rawSourceUrl, sourceProvider);

  // Map GitHub config to match database schema fields
  const dbGithubConfig: DbGitHubConfig = {
    // Map username to owner field
    owner: githubConfig.username,
    provider: sourceProvider,
    url: sourceUrl,
    type: existing?.githubConfig?.type || "personal", // Not in UI; preserve stored value
    token: githubConfig.token || "",

    // Map checkbox fields with proper names
    includeStarred: githubConfig.mirrorStarred,
    includePrivate: githubConfig.privateRepositories,
    includeCollaboratorRepos: githubConfig.includeCollaboratorRepos ?? true,
    includeForks: !advancedOptions.skipForks, // Note: UI has skipForks, DB has includeForks
    skipForks: advancedOptions.skipForks, // Add skipForks field
    includeArchived: githubConfig.includeArchived ?? existing?.githubConfig?.includeArchived ?? true,
    includePublic: existing?.githubConfig?.includePublic ?? true, // Not in UI (INCLUDE_PUBLIC); preserve stored value
    
    // Organization related fields — opt-in allowlist (empty = all org repos)
    includeOrganizations: normalizeOrgList(githubConfig.includeOrganizations),
    
    // Starred repos organization
    starredReposOrg: giteaConfig.starredReposOrg,
    starredReposMode: normalizeStarredReposMode(giteaConfig.starredReposMode),
    starredLists: normalizeStarredLists(githubConfig.starredLists),
    starredMaxSizeMb: normalizeStarredMaxSizeMb(githubConfig.starredMaxSizeMb),
    starredDuplicateStrategy: githubConfig.starredDuplicateStrategy ?? "suffix",
    addOwnerToMirrorName:
      githubConfig.addOwnerToMirrorName ?? existing?.githubConfig?.addOwnerToMirrorName ?? false,
    
    // Mirror strategy
    mirrorStrategy: giteaConfig.mirrorStrategy || "preserve",
    ownReposInOrg: giteaConfig.ownReposInOrg ?? existing?.githubConfig?.ownReposInOrg ?? false,
    defaultOrg: giteaConfig.organization,
    
    // Advanced options
    starredCodeOnly: advancedOptions.starredCodeOnly,
    autoMirrorStarred: advancedOptions.autoMirrorStarred ?? false,
    skipPersonalRepos: advancedOptions.skipPersonalRepos ?? false,
  };

  // Map Gitea config to match database schema
  const dbGiteaConfig: DbGiteaConfig = {
    url: giteaConfig.url,
    provider: normalizeDestinationProviderKind(
      giteaConfig.provider ?? existing?.giteaConfig?.provider
    ),
    externalUrl: giteaConfig.externalUrl?.trim() || undefined,
    token: giteaConfig.token,
    defaultOwner: giteaConfig.username, // Map username to defaultOwner
    organization: giteaConfig.organization, // Add organization field
    preserveOrgStructure: giteaConfig.mirrorStrategy === "preserve" || giteaConfig.mirrorStrategy === "mixed", // Add preserveOrgStructure field
    
    // Mirror interval — not in UI; preserve the stored value so a save doesn't
    // reset an env-configured GITEA_MIRROR_INTERVAL back to the default (#338)
    mirrorInterval: existing?.giteaConfig?.mirrorInterval || "8h",
    lfs: mirrorOptions.mirrorLFS || false, // LFS mirroring option
    wiki: mirrorOptions.mirrorMetadata && mirrorOptions.metadataComponents.wiki,

    // Visibility settings
    visibility: giteaConfig.visibility || "default",
    preserveVisibility: existing?.giteaConfig?.preserveVisibility ?? false, // Not in UI; preserve stored value

    // Organization creation — not in UI; preserve stored value
    createOrg: existing?.giteaConfig?.createOrg ?? true,

    // Template settings (not in UI yet) — preserve stored values
    templateOwner: existing?.giteaConfig?.templateOwner,
    templateRepo: existing?.giteaConfig?.templateRepo,

    // Topics — not in UI; preserve stored values
    addTopics: existing?.giteaConfig?.addTopics ?? true,
    topicPrefix: existing?.giteaConfig?.topicPrefix,

    // Fork strategy — skipForks is the only UI control; keep an env-configured
    // "full-copy" instead of downgrading it, but reset a stale "skip" once the
    // user unchecks skipForks.
    forkStrategy: advancedOptions.skipForks
      ? "skip"
      : existing?.giteaConfig?.forkStrategy && existing.giteaConfig.forkStrategy !== "skip"
        ? existing.giteaConfig.forkStrategy
        : "reference",
    
    // Mirror options from UI
    issueConcurrency: giteaConfig.issueConcurrency ?? 3,
    pullRequestConcurrency: giteaConfig.pullRequestConcurrency ?? 5,
    mirrorReleases: mirrorOptions.mirrorReleases,
    releaseLimit: mirrorOptions.releaseLimit || 10,
    // null is a real value here ("assets for every mirrored release"), so
    // it is stored as such rather than dropped.
    releaseAssetLimit: normalizeReleaseAssetLimit(mirrorOptions.releaseAssetLimit) ?? null,
    // Same for the pre-release limit: null means no separate limit.
    prereleaseLimit: normalizePrereleaseLimit(mirrorOptions.prereleaseLimit) ?? null,
    // And the pre-release asset limit (#588): null means no separate limit.
    prereleaseAssetLimit: normalizePrereleaseAssetLimit(mirrorOptions.prereleaseAssetLimit) ?? null,
    // Opt-in pruning: only ever a plain boolean, so an absent switch stores the
    // safe default (never delete what the destination already has).
    pruneOldReleaseAssets: mirrorOptions.pruneOldReleaseAssets === true,
    // An unusable value falls back to "all" rather than storing a filter that
    // would hide releases from the user.
    releaseType: normalizeReleaseType(mirrorOptions.releaseType) ?? DEFAULT_RELEASE_TYPE,
    // Junk entries are dropped one by one rather than rejected wholesale, so a
    // stray comma in the input cannot discard the rest of the list.
    releaseIncludeTags: normalizeReleaseTagPatterns(mirrorOptions.releaseIncludeTags) ?? [],
    releaseExcludeTags: normalizeReleaseTagPatterns(mirrorOptions.releaseExcludeTags) ?? [],
    mirrorContainerImages: mirrorOptions.mirrorContainerImages === true,
    containerImageLimit:
      normalizeContainerImageLimit(mirrorOptions.containerImageLimit) ?? DEFAULT_CONTAINER_IMAGE_LIMIT,
    containerImageSkipTags: normalizeReleaseTagPatterns(mirrorOptions.containerImageSkipTags) ?? [],
    containerImageKeepTags:
      normalizeContainerImageTags(mirrorOptions.containerImageKeepTags) ?? DEFAULT_CONTAINER_IMAGE_KEEP_TAGS,
    pruneOldContainerImageTags: mirrorOptions.pruneOldContainerImageTags === true,
    mirrorMetadata: mirrorOptions.mirrorMetadata,
    mirrorIssues: mirrorOptions.mirrorMetadata && mirrorOptions.metadataComponents.issues,
    mirrorIssueState: normalizeIssueState(mirrorOptions.issueState) ?? DEFAULT_ISSUE_STATE,
    mirrorIssueComments: mirrorOptions.issueComments,
    mirrorIssueMedia: mirrorOptions.issueMedia,
    mirrorPullRequests: mirrorOptions.mirrorMetadata && mirrorOptions.metadataComponents.pullRequests,
    mirrorPullRequestComments: mirrorOptions.pullRequestComments ?? true,
    mirrorLabels: mirrorOptions.mirrorMetadata && mirrorOptions.metadataComponents.labels,
    mirrorMilestones: mirrorOptions.mirrorMetadata && mirrorOptions.metadataComponents.milestones,
    mirrorSecurityAdvisories: mirrorOptions.mirrorMetadata && (mirrorOptions.metadataComponents.securityAdvisories ?? false),
    mirrorDiscussions: mirrorOptions.mirrorMetadata && (mirrorOptions.metadataComponents.discussions ?? false),
    mirrorProjectBoards: mirrorOptions.mirrorMetadata && (mirrorOptions.metadataComponents.projectBoards ?? false),
    // Plain, not tied to the metadata switch: an organization or repository
    // can turn issues on by itself, and its uploads follow this setting.
    mirrorUploads: mirrorOptions.uploads === true,
    uploadMaxSizeMb: normalizeUploadMaxSizeMb(mirrorOptions.uploadMaxSizeMb) ?? DEFAULT_UPLOAD_MAX_SIZE_MB,
    backupStrategy: giteaConfig.backupStrategy || "on-force-push",
    backupWatchBranches: giteaConfig.backupWatchBranches === "default" ? "default" : "all",
    backupBeforeSync: giteaConfig.backupBeforeSync ?? true,
    backupRetentionCount: giteaConfig.backupRetentionCount ?? 5,
    backupRetentionDays: giteaConfig.backupRetentionDays ?? 30,
    backupDirectory: giteaConfig.backupDirectory?.trim() || undefined,
    blockSyncOnBackupFailure: giteaConfig.blockSyncOnBackupFailure ?? true,
    disableMirrorInterval: giteaConfig.disableMirrorInterval ?? existing?.giteaConfig?.disableMirrorInterval ?? false,
  };

  return {
    githubConfig: dbGithubConfig,
    giteaConfig: dbGiteaConfig,
  };
}

/**
 * Maps database schema structure to UI config structure
 */
export function mapDbToUiConfig(dbConfig: any): {
  githubConfig: GitHubConfig;
  giteaConfig: GiteaConfig;
  mirrorOptions: MirrorOptions;
  advancedOptions: AdvancedOptions;
} {
  // Map from database GitHub config to UI fields
  const githubConfig: GitHubConfig = {
    provider: normalizeSourceProviderKind(dbConfig.githubConfig?.provider),
    url: dbConfig.githubConfig?.url || "",
    username: dbConfig.githubConfig?.owner || "", // Map owner to username
    token: dbConfig.githubConfig?.token || "",
    privateRepositories: dbConfig.githubConfig?.includePrivate ?? true, // Map includePrivate to privateRepositories
    includeCollaboratorRepos: dbConfig.githubConfig?.includeCollaboratorRepos ?? true,
    includeArchived: dbConfig.githubConfig?.includeArchived ?? true,
    includeOrganizations: normalizeOrgList(dbConfig.githubConfig?.includeOrganizations),
    mirrorStarred: dbConfig.githubConfig?.includeStarred || false, // Map includeStarred to mirrorStarred
    starredLists: normalizeStarredLists(dbConfig.githubConfig?.starredLists),
    starredMaxSizeMb: normalizeStarredMaxSizeMb(dbConfig.githubConfig?.starredMaxSizeMb),
    starredDuplicateStrategy: dbConfig.githubConfig?.starredDuplicateStrategy ?? "suffix",
    addOwnerToMirrorName: dbConfig.githubConfig?.addOwnerToMirrorName ?? false,
  };

  // Map from database Gitea config to UI fields
  const giteaConfig: GiteaConfig = {
    provider: normalizeDestinationProviderKind(dbConfig.giteaConfig?.provider),
    url: dbConfig.giteaConfig?.url || "",
    externalUrl: dbConfig.giteaConfig?.externalUrl || "",
    username: dbConfig.giteaConfig?.defaultOwner || "", // Map defaultOwner to username
    token: dbConfig.giteaConfig?.token || "",
    organization: dbConfig.githubConfig?.defaultOrg || "github-mirrors", // Get from GitHub config
    visibility: dbConfig.giteaConfig?.visibility === "default" ? "public" : dbConfig.giteaConfig?.visibility || "public",
    starredReposOrg: dbConfig.githubConfig?.starredReposOrg || "starred", // Get from GitHub config
    starredReposMode: normalizeStarredReposMode(dbConfig.githubConfig?.starredReposMode), // Get from GitHub config
    preserveOrgStructure: dbConfig.giteaConfig?.preserveVisibility || false, // Map preserveVisibility
    mirrorStrategy: dbConfig.githubConfig?.mirrorStrategy || "preserve", // Get from GitHub config
    ownReposInOrg: dbConfig.githubConfig?.ownReposInOrg ?? false,
    personalReposOrg: undefined, // Not stored in current schema
    issueConcurrency: dbConfig.giteaConfig?.issueConcurrency ?? 3,
    pullRequestConcurrency: dbConfig.giteaConfig?.pullRequestConcurrency ?? 5,
    backupStrategy: dbConfig.giteaConfig?.backupStrategy ||
      // Respect legacy backupBeforeSync: false → "disabled" mapping on round-trip
      (dbConfig.giteaConfig?.backupBeforeSync === false ? "disabled" : "on-force-push"),
    backupWatchBranches: dbConfig.giteaConfig?.backupWatchBranches === "default" ? "default" : "all",
    backupBeforeSync: dbConfig.giteaConfig?.backupBeforeSync ?? true,
    backupRetentionCount: dbConfig.giteaConfig?.backupRetentionCount ?? 5,
    backupRetentionDays: dbConfig.giteaConfig?.backupRetentionDays ?? 30,
    backupDirectory: dbConfig.giteaConfig?.backupDirectory || "data/repo-backups",
    blockSyncOnBackupFailure: dbConfig.giteaConfig?.blockSyncOnBackupFailure ?? true,
    disableMirrorInterval: dbConfig.giteaConfig?.disableMirrorInterval ?? false,
  };

  // Map mirror options from various database fields
  const mirrorOptions: MirrorOptions = {
    mirrorReleases: dbConfig.giteaConfig?.mirrorReleases || false,
    releaseLimit: dbConfig.giteaConfig?.releaseLimit || 10,
    releaseAssetLimit: normalizeReleaseAssetLimit(dbConfig.giteaConfig?.releaseAssetLimit) ?? null,
    prereleaseLimit: normalizePrereleaseLimit(dbConfig.giteaConfig?.prereleaseLimit) ?? null,
    prereleaseAssetLimit: normalizePrereleaseAssetLimit(dbConfig.giteaConfig?.prereleaseAssetLimit) ?? null,
    pruneOldReleaseAssets: dbConfig.giteaConfig?.pruneOldReleaseAssets === true,
    releaseType: normalizeReleaseType(dbConfig.giteaConfig?.releaseType) ?? DEFAULT_RELEASE_TYPE,
    releaseIncludeTags: normalizeReleaseTagPatterns(dbConfig.giteaConfig?.releaseIncludeTags) ?? [],
    releaseExcludeTags: normalizeReleaseTagPatterns(dbConfig.giteaConfig?.releaseExcludeTags) ?? [],
    mirrorContainerImages: dbConfig.giteaConfig?.mirrorContainerImages === true,
    containerImageLimit:
      normalizeContainerImageLimit(dbConfig.giteaConfig?.containerImageLimit) ?? DEFAULT_CONTAINER_IMAGE_LIMIT,
    containerImageSkipTags: normalizeReleaseTagPatterns(dbConfig.giteaConfig?.containerImageSkipTags) ?? [],
    containerImageKeepTags:
      normalizeContainerImageTags(dbConfig.giteaConfig?.containerImageKeepTags) ?? DEFAULT_CONTAINER_IMAGE_KEEP_TAGS,
    pruneOldContainerImageTags: dbConfig.giteaConfig?.pruneOldContainerImageTags === true,
    mirrorLFS: dbConfig.giteaConfig?.lfs || false,
    mirrorMetadata: dbConfig.giteaConfig?.mirrorMetadata || false,
    metadataComponents: {
      issues: dbConfig.giteaConfig?.mirrorIssues || false,
      pullRequests: dbConfig.giteaConfig?.mirrorPullRequests || false,
      labels: dbConfig.giteaConfig?.mirrorLabels || false,
      milestones: dbConfig.giteaConfig?.mirrorMilestones || false,
      securityAdvisories: dbConfig.giteaConfig?.mirrorSecurityAdvisories || false,
      discussions: dbConfig.giteaConfig?.mirrorDiscussions || false,
      projectBoards: dbConfig.giteaConfig?.mirrorProjectBoards || false,
      wiki: dbConfig.giteaConfig?.wiki || false,
    },
    issueState:
      normalizeIssueState(dbConfig.giteaConfig?.mirrorIssueState) ?? DEFAULT_ISSUE_STATE,
    issueComments: dbConfig.giteaConfig?.mirrorIssueComments ?? true,
    issueMedia: dbConfig.giteaConfig?.mirrorIssueMedia ?? true,
    pullRequestComments: dbConfig.giteaConfig?.mirrorPullRequestComments ?? true,
    uploads: dbConfig.giteaConfig?.mirrorUploads === true,
    uploadMaxSizeMb:
      normalizeUploadMaxSizeMb(dbConfig.giteaConfig?.uploadMaxSizeMb) ?? DEFAULT_UPLOAD_MAX_SIZE_MB,
  };

  // Map advanced options
  const advancedOptions: AdvancedOptions = {
    skipForks: !(dbConfig.githubConfig?.includeForks ?? true), // Invert includeForks to get skipForks
    // Support both old (skipStarredIssues) and new (starredCodeOnly) field names for backward compatibility
    starredCodeOnly: dbConfig.githubConfig?.starredCodeOnly ?? (dbConfig.githubConfig as any)?.skipStarredIssues ?? false,
    autoMirrorStarred: dbConfig.githubConfig?.autoMirrorStarred ?? false,
    skipPersonalRepos: dbConfig.githubConfig?.skipPersonalRepos ?? false,
  };

  return {
    githubConfig,
    giteaConfig,
    mirrorOptions,
    advancedOptions,
  };
}

/**
 * Maps UI schedule config to database schema
 */
export function mapUiScheduleToDb(uiSchedule: any, existing?: DbScheduleConfig): DbScheduleConfig {
  // Preserve existing schedule config and only update fields controlled by the UI
  const base: DbScheduleConfig = existing
    ? { ...(existing as unknown as DbScheduleConfig) }
    : (scheduleConfigSchema.parse({}) as unknown as DbScheduleConfig);

  const baseInterval = typeof base.interval === "string"
    ? base.interval
    : String(base.interval ?? 86400);

  const timezone = normalizeTimezone(
    typeof uiSchedule.timezone === "string"
      ? uiSchedule.timezone
      : base.timezone || "UTC"
  );

  let intervalExpression = baseInterval;

  if (uiSchedule.scheduleMode === "clock") {
    const cronExpression = buildClockCronExpression(
      uiSchedule.startTime || "22:00",
      Number(uiSchedule.clockFrequencyHours || 24)
    );
    if (cronExpression) {
      intervalExpression = cronExpression;
    }
  } else if (typeof uiSchedule.intervalExpression === "string" && uiSchedule.intervalExpression.trim().length > 0) {
    intervalExpression = uiSchedule.intervalExpression.trim();
  } else if (typeof uiSchedule.interval === "number" && Number.isFinite(uiSchedule.interval) && uiSchedule.interval > 0) {
    intervalExpression = String(Math.floor(uiSchedule.interval));
  } else if (typeof uiSchedule.interval === "string" && uiSchedule.interval.trim().length > 0) {
    intervalExpression = uiSchedule.interval.trim();
  }

  // Scheduled syncs run at most once an hour (#740).
  intervalExpression = String(enforceMinimumSchedule(intervalExpression).schedule);

  const scheduleChanged = baseInterval !== intervalExpression || normalizeTimezone(base.timezone || "UTC") !== timezone;

  return {
    ...base,
    enabled: !!uiSchedule.enabled,
    interval: intervalExpression,
    timezone,
    autoImport: typeof uiSchedule.autoImport === "boolean" ? uiSchedule.autoImport : base.autoImport,
    autoMirror: typeof uiSchedule.autoMirror === "boolean" ? uiSchedule.autoMirror : base.autoMirror,
    syncOnlyChanged:
      typeof uiSchedule.syncOnlyChanged === "boolean" ? uiSchedule.syncOnlyChanged : base.syncOnlyChanged,
    nextRun: scheduleChanged ? undefined : base.nextRun,
  } as DbScheduleConfig;
}

/**
 * Maps database schedule config to UI format
 */
export function mapDbScheduleToUi(dbSchedule: DbScheduleConfig): any {
  // Handle null/undefined schedule config
  if (!dbSchedule) {
    return {
      enabled: false,
      interval: 86400, // Default to daily (24 hours)
      intervalExpression: "86400",
      scheduleMode: "interval",
      clockFrequencyHours: 24,
      startTime: "22:00",
      timezone: "UTC",
      autoImport: true,
      autoMirror: false,
      syncOnlyChanged: true,
      lastRun: null,
      nextRun: null,
    };
  }

  // What the scheduler runs: at most once an hour (#740).
  const storedInterval = typeof dbSchedule.interval === "string"
    ? dbSchedule.interval
    : String(dbSchedule.interval ?? 86400);
  const intervalExpression = String(
    enforceMinimumSchedule(storedInterval).schedule
  );
  const parsedClockSchedule = parseClockCronExpression(intervalExpression);

  // Parse interval supporting numbers (seconds), duration strings, and cron
  let intervalSeconds = 86400; // Default to daily (24 hours)
  try {
    const ms = parseInterval(
      intervalExpression === storedInterval && typeof dbSchedule.interval === 'number'
        ? dbSchedule.interval
        : intervalExpression
    );
    intervalSeconds = Math.max(1, Math.floor(ms / 1000));
  } catch {
    // Fallback to default if unparsable
    intervalSeconds = 86400;
  }

  return {
    enabled: dbSchedule.enabled || false,
    interval: intervalSeconds,
    intervalExpression,
    scheduleMode: parsedClockSchedule ? "clock" : "interval",
    clockFrequencyHours: parsedClockSchedule?.frequencyHours ?? 24,
    startTime: parsedClockSchedule?.startTime ?? "22:00",
    timezone: normalizeTimezone(dbSchedule.timezone || "UTC"),
    // The scheduler imports unless this is exactly false, so unset reads as on.
    autoImport: dbSchedule.autoImport !== false,
    autoMirror: dbSchedule.autoMirror ?? false,
    // On unless turned off (#740).
    syncOnlyChanged: dbSchedule.syncOnlyChanged !== false,
    lastRun: dbSchedule.lastRun || null,
    nextRun: dbSchedule.nextRun || null,
  };
}

/**
 * Maps UI cleanup config to database schema
 */
/**
 * Maps the UI cleanup settings to the stored shape. The last and next run are
 * owned by the server: the last run comes from the stored row, and the next run
 * is worked out from the stored one and the new settings (#548), so a page left
 * open across a run cannot write back stale times.
 */
export function mapUiCleanupToDb(
  uiCleanup: any,
  existing?: Partial<DbCleanupConfig> | null,
  now: Date = new Date()
): DbCleanupConfig {
  const parsedRetention =
    typeof uiCleanup.retentionDays === "string"
      ? parseInt(uiCleanup.retentionDays, 10)
      : uiCleanup.retentionDays;
  const retentionSeconds = Number.isFinite(parsedRetention)
    ? parsedRetention
    : 604800;

  return {
    enabled: Boolean(uiCleanup.enabled),
    retentionDays: retentionSeconds,
    deleteFromGitea: uiCleanup.deleteFromGitea ?? false,
    deleteIfNotInGitHub: uiCleanup.deleteIfNotInGitHub ?? true,
    protectedRepos: uiCleanup.protectedRepos ?? [],
    dryRun: uiCleanup.dryRun ?? false,
    orphanedRepoAction: (uiCleanup.orphanedRepoAction as DbCleanupConfig["orphanedRepoAction"]) || "archive",
    orphanedRepoGraceDays: normalizeGraceDays(uiCleanup.orphanedRepoGraceDays),
    batchSize: uiCleanup.batchSize ?? 10,
    pauseBetweenDeletes: uiCleanup.pauseBetweenDeletes ?? 2000,
    lastRun: existing ? existing.lastRun ?? null : uiCleanup.lastRun ?? null,
    nextRun:
      nextCleanupRun({
        enabled: Boolean(uiCleanup.enabled),
        retentionSeconds,
        previous: existing ?? undefined,
        now,
      }) ?? null,
  } as DbCleanupConfig;
}

/** Whole days, never negative; anything unusable means no wait. */
function normalizeGraceDays(value: unknown): number {
  const days = typeof value === "string" ? parseInt(value, 10) : Number(value);
  return Number.isFinite(days) && days > 0 ? Math.floor(days) : 0;
}

/**
 * Maps database cleanup config to UI format
 */
export function mapDbCleanupToUi(dbCleanup: DbCleanupConfig): any {
  // Handle null/undefined cleanup config
  if (!dbCleanup) {
    return {
      enabled: false,
      retentionDays: 604800, // Default to 7 days in seconds
      lastRun: null,
      nextRun: null,
    };
  }

  return {
    enabled: dbCleanup.enabled ?? false,
    retentionDays: dbCleanup.retentionDays ?? 604800,
    deleteFromGitea: dbCleanup.deleteFromGitea ?? false,
    deleteIfNotInGitHub: dbCleanup.deleteIfNotInGitHub ?? true,
    protectedRepos: dbCleanup.protectedRepos ?? [],
    dryRun: dbCleanup.dryRun ?? false,
    orphanedRepoAction: dbCleanup.orphanedRepoAction ?? "archive",
    orphanedRepoGraceDays: normalizeGraceDays(dbCleanup.orphanedRepoGraceDays),
    batchSize: dbCleanup.batchSize ?? 10,
    pauseBetweenDeletes: dbCleanup.pauseBetweenDeletes ?? 2000,
    lastRun: dbCleanup.lastRun ?? null,
    nextRun: dbCleanup.nextRun ?? null,
  };
}

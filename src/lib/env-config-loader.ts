/**
 * Environment variable configuration loader.
 *
 * Copies the seeded variables into the first user's configuration. The
 * database is the source of truth: a variable is written on the first start
 * that has it and after that only when its value changes, so a setting changed
 * on the Configuration page survives a restart, and editing a variable and
 * restarting still applies it, once. configs.env_applied keeps a keyed
 * fingerprint (HMAC-SHA256 under the encryption key) of each value last
 * applied, never the value.
 */

import { db, configs, users, repositories } from '@/lib/db';
import { eq, and, sql } from 'drizzle-orm';
import { v4 as uuidv4 } from 'uuid';
import { encrypt, fingerprint } from '@/lib/utils/encryption';
import { isSourceProviderKind, type SourceProviderKind } from '@/lib/source-providers/kinds';
import { DESTINATION_PROVIDER_DEFAULT_URLS, isDestinationProviderKind, type DestinationProviderKind } from '@/lib/destination-kinds';
import { hasDestinationChanged, hasSourceChanged, loadConfigLocks } from '@/lib/config-locks';
import type { SourceUpdateInput } from '@/lib/sources';
import { applyDestinationMirrorIntervalAfterChange } from '@/lib/destination-schedule';
import { BACKUP_SEEDED_VARIABLES, backupDefaultsFromEnv, backupOverridesFromEnv, storedBackupStrategy } from '@/lib/utils/backup-defaults';
import { normalizeStarredMaxSizeMb } from '@/lib/utils/starred-size-limit';
import { normalizePrereleaseAssetLimit, normalizePrereleaseLimit, normalizeReleaseAssetLimit, normalizeReleaseTagPatterns, normalizeReleaseType, splitReleaseTagEntries } from '@/lib/utils/mirror-overrides';
import {
  DEFAULT_CONTAINER_IMAGE_KEEP_TAGS,
  DEFAULT_CONTAINER_IMAGE_LIMIT,
  normalizeContainerImageLimit,
  normalizeContainerImageTags,
  splitContainerImageTags,
} from '@/lib/utils/container-image-settings';
import { DEFAULT_UPLOAD_MAX_SIZE_MB, normalizeUploadMaxSizeMb } from '@/lib/utils/upload-settings';
import { STARRED_REPOS_MODES } from '@/lib/utils/starred-destination';

interface EnvConfig {
  github: {
    provider?: SourceProviderKind;
    url?: string;
    username?: string;
    token?: string;
    type?: 'personal' | 'organization';
    includePrivate?: boolean;
    includePublic?: boolean;
    includeCollaboratorRepos?: boolean;
    mirrorStarred?: boolean;
    skipForks?: boolean;
    includeArchived?: boolean;
    mirrorOrganizations?: boolean;
    includeOrganizations?: string[];
    preserveOrgStructure?: boolean;
    onlyMirrorOrgs?: boolean;
    starredCodeOnly?: boolean;
    autoMirrorStarred?: boolean;
    starredReposOrg?: string;
    starredReposMode?: 'dedicated-org' | 'preserve-owner' | 'follow-strategy';
    starredDuplicateStrategy?: 'suffix' | 'prefix' | 'owner-org';
    starredLists?: string[];
    starredMaxSizeMb?: number | null;
    mirrorStrategy?: 'preserve' | 'single-org' | 'flat-user' | 'mixed';
    ownReposInOrg?: boolean;
    webhookEnabled?: boolean;
    webhookSecret?: string;
  };
  gitea: {
    provider?: DestinationProviderKind;
    url?: string;
    externalUrl?: string;
    username?: string;
    token?: string;
    organization?: string;
    visibility?: 'public' | 'private' | 'limited' | 'default';
    mirrorInterval?: string;
    lfs?: boolean;
    createOrg?: boolean;
    templateOwner?: string;
    templateRepo?: string;
    addTopics?: boolean;
    topicPrefix?: string;
    preserveVisibility?: boolean;
    forkStrategy?: 'skip' | 'reference' | 'full-copy';
  };
  mirror: {
    mirrorIssues?: boolean;
    mirrorWiki?: boolean;
    mirrorReleases?: boolean;
    mirrorPullRequests?: boolean;
    mirrorLabels?: boolean;
    mirrorMilestones?: boolean;
    mirrorSecurityAdvisories?: boolean;
    mirrorDiscussions?: boolean;
    mirrorMetadata?: boolean;
    releaseLimit?: number;
    releaseAssetLimit?: number;
    prereleaseLimit?: number;
    prereleaseAssetLimit?: number;
    pruneOldReleaseAssets?: boolean;
    releaseType?: string;
    releaseIncludeTags?: string[];
    releaseExcludeTags?: string[];
    mirrorContainerImages?: boolean;
    containerImageLimit?: string;
    containerImageSkipTags?: string[];
    containerImageKeepTags?: string[];
    pruneOldContainerImageTags?: boolean;
    mirrorUploads?: boolean;
    uploadMaxSizeMb?: string;
    issueConcurrency?: number;
    pullRequestConcurrency?: number;
  };
  schedule: {
    enabled?: boolean;
    interval?: string;
    concurrent?: boolean;
    batchSize?: number;
    pauseBetweenBatches?: number;
    retryAttempts?: number;
    retryDelay?: number;
    timeout?: number;
    autoRetry?: boolean;
    cleanupBeforeMirror?: boolean;
    notifyOnFailure?: boolean;
    notifyOnSuccess?: boolean;
    logLevel?: 'error' | 'warn' | 'info' | 'debug';
    timezone?: string;
    onlyMirrorUpdated?: boolean;
    updateInterval?: number;
    syncOnlyChanged?: boolean;
    skipRecentlyMirrored?: boolean;
    recentThreshold?: number;
    autoImport?: boolean;
    autoMirror?: boolean;
  };
  cleanup: {
    enabled?: boolean;
    retentionDays?: number;
    deleteFromGitea?: boolean;
    deleteIfNotInGitHub?: boolean;
    protectedRepos?: string[];
    dryRun?: boolean;
    orphanedRepoAction?: 'skip' | 'archive' | 'delete';
    orphanedRepoGraceDays?: number;
    batchSize?: number;
    pauseBetweenDeletes?: number;
  };
}

/**
 * A true/false variable. Unset or empty is undefined, so the value stored from
 * the Configuration page is kept; "true" (any case) is true and anything else
 * is false. Unset used to read as false and was saved over the stored value on
 * every start, so setting a token through the environment turned topics, issue
 * mirroring, scheduling and more back off at each restart.
 */
function envFlag(name: string, env: NodeJS.ProcessEnv = process.env): boolean | undefined {
  const raw = env[name]?.trim();
  if (!raw) return undefined;
  return raw.toLowerCase() === 'true';
}

/** A whole number of zero or more. Unset, empty or unusable is undefined, with a warning for the latter. */
function envNonNegativeInt(name: string, env: NodeJS.ProcessEnv = process.env): number | undefined {
  const raw = env[name]?.trim();
  if (!raw) return undefined;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 0) {
    console.warn(`[ENV Config Loader] Ignoring ${name}=${raw}: expected a whole number of 0 or more`);
    return undefined;
  }
  return value;
}

/** True when any of the variables is "true", undefined when none is set. */
function envFlagAny(env: NodeJS.ProcessEnv, ...names: string[]): boolean | undefined {
  const values = names.map((name) => envFlag(name, env));
  if (values.includes(true)) return true;
  return values.includes(false) ? false : undefined;
}

/**
 * ENVIRONMENT_SEEDING decides whether the environment is copied into the
 * database at all (#541). "true" copies it even when no connection variable
 * is set, so tokens can stay on the Configuration page while settings such as
 * AUTO_IMPORT_REPOS come from the environment. "false" never copies it.
 * Unset keeps the old rule (see hasConnectionVariable). Any other value is treated as
 * unset with a warning, so a typo such as "1" cannot switch seeding off.
 */
function environmentSeeding(): boolean | undefined {
  const raw = process.env.ENVIRONMENT_SEEDING?.trim();
  if (!raw) return undefined;
  const value = raw.toLowerCase();
  if (value === 'true') return true;
  if (value === 'false') return false;
  console.warn(
    `[ENV Config Loader] Ignoring ENVIRONMENT_SEEDING="${raw}": use true or false`
  );
  return undefined;
}

/**
 * Parse environment variables into configuration object
 */
/**
 * STARRED_MAX_SIZE_MB (#637). Unset keeps the saved limit, and so does a
 * value that is not a number, with a warning, so a typo such as "500MB" does
 * not quietly remove it. Empty, 0 or anything below 1 clears the limit.
 */
function parseStarredMaxSizeEnv(raw: string | undefined): number | null | undefined {
  if (raw === undefined) return undefined;
  const value = raw.trim();
  if (value === '') return null;
  if (!Number.isFinite(Number(value))) {
    console.warn(`STARRED_MAX_SIZE_MB="${raw}" is not a number of MB; the saved size limit is kept`);
    return undefined;
  }
  return normalizeStarredMaxSizeMb(value);
}

function parseEnvConfig(env: NodeJS.ProcessEnv = process.env): EnvConfig {
  // Parse protected repos from comma-separated string
  const protectedRepos = env.CLEANUP_PROTECTED_REPOS 
    ? env.CLEANUP_PROTECTED_REPOS.split(',').map(r => r.trim()).filter(Boolean)
    : undefined;
  const includeOrganizations = env.INCLUDE_ORGANIZATIONS
    ? env.INCLUDE_ORGANIZATIONS.split(',').map((org) => org.trim()).filter(Boolean)
    : undefined;
  const starredLists = env.MIRROR_STARRED_LISTS
    ? env.MIRROR_STARRED_LISTS.split(',').map((list) => list.trim()).filter(Boolean)
    : undefined;
  // Release tag patterns are comma separated, but a comma inside the slash
  // form belongs to the regular expression (^v\d{1,3}\.\d+$), so the split
  // skips commas inside /.../ - the same rules the dialog applies.
  const releaseIncludeTags = env.RELEASE_INCLUDE_TAGS
    ? splitReleaseTagEntries(env.RELEASE_INCLUDE_TAGS)
    : undefined;
  const releaseExcludeTags = env.RELEASE_EXCLUDE_TAGS
    ? splitReleaseTagEntries(env.RELEASE_EXCLUDE_TAGS)
    : undefined;
  // Skip rules use the release tag pattern syntax; keep tags are plain names.
  const containerImageSkipTags = env.CONTAINER_IMAGE_SKIP_TAGS
    ? splitReleaseTagEntries(env.CONTAINER_IMAGE_SKIP_TAGS)
    : undefined;
  const containerImageKeepTags = env.CONTAINER_IMAGE_KEEP_TAGS
    ? splitContainerImageTags(env.CONTAINER_IMAGE_KEEP_TAGS)
    : undefined;

  return {
    github: {
      // SOURCE_PROVIDER picks GitHub, GitLab, Gitea/Forgejo, Gitee or Git URL; SOURCE_URL is
      // the instance base URL for all but GitHub. Username and token still come
      // from GITHUB_USERNAME and GITHUB_TOKEN whatever the provider.
      provider: isSourceProviderKind(env.SOURCE_PROVIDER)
        ? env.SOURCE_PROVIDER
        : undefined,
      url: env.SOURCE_URL,
      username: env.GITHUB_USERNAME,
      token: env.GITHUB_TOKEN,
      type: env.GITHUB_TYPE as 'personal' | 'organization',
      includePrivate: envFlag('INCLUDE_PRIVATE', env),
      includePublic: envFlag('INCLUDE_PUBLIC', env),
      includeCollaboratorRepos: envFlag('INCLUDE_COLLABORATOR_REPOS', env),
      mirrorStarred: envFlag('MIRROR_STARRED', env),
      skipForks: envFlag('SKIP_FORKS', env),
      includeArchived: envFlag('INCLUDE_ARCHIVED', env),
      mirrorOrganizations: envFlag('MIRROR_ORGANIZATIONS', env),
      includeOrganizations,
      preserveOrgStructure: envFlag('PRESERVE_ORG_STRUCTURE', env),
      onlyMirrorOrgs: envFlag('ONLY_MIRROR_ORGS', env),
      starredCodeOnly: envFlag('SKIP_STARRED_ISSUES', env),
      autoMirrorStarred: envFlag('AUTO_MIRROR_STARRED', env),
      starredReposOrg: env.STARRED_REPOS_ORG,
      // An unknown value is ignored rather than stored, so it cannot break the saved settings.
      starredReposMode: (STARRED_REPOS_MODES as readonly string[]).includes(env.STARRED_REPOS_MODE ?? '')
        ? (env.STARRED_REPOS_MODE as 'dedicated-org' | 'preserve-owner' | 'follow-strategy')
        : undefined,
      starredDuplicateStrategy: env.STARRED_DUPLICATE_STRATEGY as 'suffix' | 'prefix' | 'owner-org',
      starredLists,
      starredMaxSizeMb: parseStarredMaxSizeEnv(env.STARRED_MAX_SIZE_MB),
      mirrorStrategy: env.MIRROR_STRATEGY as 'preserve' | 'single-org' | 'flat-user' | 'mixed',
      ownReposInOrg: envFlag('OWN_REPOS_IN_ORG', env),
      webhookEnabled: envFlag('GITHUB_WEBHOOK_ENABLED', env),
      webhookSecret: env.GITHUB_WEBHOOK_SECRET,
    },
    gitea: {
      // DESTINATION_PROVIDER picks Gitea or Forgejo (pull mirrors, same API),
      // or GitHub or GitLab (push targets served by the push engine).
      provider: isDestinationProviderKind(env.DESTINATION_PROVIDER)
        ? env.DESTINATION_PROVIDER
        : undefined,
      url: env.GITEA_URL,
      externalUrl: env.GITEA_EXTERNAL_URL,
      username: env.GITEA_USERNAME,
      token: env.GITEA_TOKEN,
      organization: env.GITEA_ORGANIZATION,
      visibility: env.GITEA_ORG_VISIBILITY as 'public' | 'private' | 'limited' | 'default',
      mirrorInterval: env.GITEA_MIRROR_INTERVAL,
      lfs: envFlag('GITEA_LFS', env),
      createOrg: envFlag('GITEA_CREATE_ORG', env),
      templateOwner: env.GITEA_TEMPLATE_OWNER,
      templateRepo: env.GITEA_TEMPLATE_REPO,
      addTopics: envFlag('GITEA_ADD_TOPICS', env),
      topicPrefix: env.GITEA_TOPIC_PREFIX,
      preserveVisibility: envFlag('GITEA_PRESERVE_VISIBILITY', env),
      forkStrategy: env.GITEA_FORK_STRATEGY as 'skip' | 'reference' | 'full-copy',
    },
    mirror: {
      mirrorIssues: envFlag('MIRROR_ISSUES', env),
      mirrorWiki: envFlag('MIRROR_WIKI', env),
      mirrorReleases: envFlag('MIRROR_RELEASES', env),
      mirrorPullRequests: envFlag('MIRROR_PULL_REQUESTS', env),
      mirrorLabels: envFlag('MIRROR_LABELS', env),
      mirrorMilestones: envFlag('MIRROR_MILESTONES', env),
      mirrorSecurityAdvisories: envFlag('MIRROR_SECURITY_ADVISORIES', env),
      mirrorDiscussions: envFlag('MIRROR_DISCUSSIONS', env),
      mirrorMetadata: envFlag('MIRROR_METADATA', env),
      releaseLimit: env.RELEASE_LIMIT ? parseInt(env.RELEASE_LIMIT, 10) : undefined,
      releaseAssetLimit: env.RELEASE_ASSET_LIMIT ? parseInt(env.RELEASE_ASSET_LIMIT, 10) : undefined,
      prereleaseLimit: env.RELEASE_PRERELEASE_LIMIT ? parseInt(env.RELEASE_PRERELEASE_LIMIT, 10) : undefined,
      prereleaseAssetLimit: env.RELEASE_PRERELEASE_ASSET_LIMIT ? parseInt(env.RELEASE_PRERELEASE_ASSET_LIMIT, 10) : undefined,
      pruneOldReleaseAssets: envFlag('PRUNE_OLD_RELEASE_ASSETS', env),
      releaseType: env.RELEASE_TYPE,
      releaseIncludeTags,
      releaseExcludeTags,
      mirrorContainerImages: envFlag('MIRROR_CONTAINER_IMAGES', env),
      containerImageLimit: env.CONTAINER_IMAGE_LIMIT,
      containerImageSkipTags,
      containerImageKeepTags,
      pruneOldContainerImageTags: envFlag('PRUNE_OLD_CONTAINER_IMAGE_TAGS', env),
      mirrorUploads: envFlag('MIRROR_UPLOADS', env),
      uploadMaxSizeMb: env.UPLOAD_MAX_SIZE_MB,
      issueConcurrency: env.MIRROR_ISSUE_CONCURRENCY ? parseInt(env.MIRROR_ISSUE_CONCURRENCY, 10) : undefined,
      pullRequestConcurrency: env.MIRROR_PULL_REQUEST_CONCURRENCY ? parseInt(env.MIRROR_PULL_REQUEST_CONCURRENCY, 10) : undefined,
    },
    schedule: {
      // Any interval variable switches the schedule on, as it always has, even
      // next to SCHEDULE_ENABLED=false. With none of them set, the stored
      // value stays.
      enabled:
        env.GITEA_MIRROR_INTERVAL || env.SCHEDULE_INTERVAL || env.DELAY
          ? true
          : envFlag('SCHEDULE_ENABLED', env),
      interval: env.SCHEDULE_INTERVAL || env.GITEA_MIRROR_INTERVAL || env.DELAY, // Support GITEA_MIRROR_INTERVAL, SCHEDULE_INTERVAL, and old DELAY
      concurrent: envFlag('SCHEDULE_CONCURRENT', env),
      batchSize: env.SCHEDULE_BATCH_SIZE ? parseInt(env.SCHEDULE_BATCH_SIZE, 10) : undefined,
      pauseBetweenBatches: env.SCHEDULE_PAUSE_BETWEEN_BATCHES ? parseInt(env.SCHEDULE_PAUSE_BETWEEN_BATCHES, 10) : undefined,
      retryAttempts: env.SCHEDULE_RETRY_ATTEMPTS ? parseInt(env.SCHEDULE_RETRY_ATTEMPTS, 10) : undefined,
      retryDelay: env.SCHEDULE_RETRY_DELAY ? parseInt(env.SCHEDULE_RETRY_DELAY, 10) : undefined,
      timeout: env.SCHEDULE_TIMEOUT ? parseInt(env.SCHEDULE_TIMEOUT, 10) : undefined,
      autoRetry: envFlag('SCHEDULE_AUTO_RETRY', env),
      cleanupBeforeMirror: envFlag('SCHEDULE_CLEANUP_BEFORE_MIRROR', env),
      notifyOnFailure: envFlag('SCHEDULE_NOTIFY_ON_FAILURE', env),
      notifyOnSuccess: envFlag('SCHEDULE_NOTIFY_ON_SUCCESS', env),
      logLevel: env.SCHEDULE_LOG_LEVEL as 'error' | 'warn' | 'info' | 'debug',
      timezone: env.SCHEDULE_TIMEZONE,
      onlyMirrorUpdated: envFlag('SCHEDULE_ONLY_MIRROR_UPDATED', env),
      updateInterval: env.SCHEDULE_UPDATE_INTERVAL ? parseInt(env.SCHEDULE_UPDATE_INTERVAL, 10) : undefined,
      // On by default: only an explicit "false" turns it off (#740).
      syncOnlyChanged: env.SCHEDULE_SYNC_ONLY_CHANGED?.trim()
        ? env.SCHEDULE_SYNC_ONLY_CHANGED.trim().toLowerCase() !== 'false'
        : undefined,
      skipRecentlyMirrored: envFlag('SCHEDULE_SKIP_RECENTLY_MIRRORED', env),
      recentThreshold: env.SCHEDULE_RECENT_THRESHOLD ? parseInt(env.SCHEDULE_RECENT_THRESHOLD, 10) : undefined,
      // On by default: only an explicit "false" turns it off, and unset keeps
      // what is stored.
      autoImport: env.AUTO_IMPORT_REPOS?.trim() ? env.AUTO_IMPORT_REPOS.trim().toLowerCase() !== 'false' : undefined,
      autoMirror: envFlag('AUTO_MIRROR_REPOS', env),
    },
    cleanup: {
      // CLEANUP_DELETE_IF_NOT_IN_GITHUB=true switches cleanup on too.
      enabled: envFlagAny(env, 'CLEANUP_ENABLED', 'CLEANUP_DELETE_IF_NOT_IN_GITHUB'),
      retentionDays: env.CLEANUP_RETENTION_DAYS ? parseInt(env.CLEANUP_RETENTION_DAYS, 10) : undefined,
      deleteFromGitea: envFlag('CLEANUP_DELETE_FROM_GITEA', env),
      deleteIfNotInGitHub: envFlag('CLEANUP_DELETE_IF_NOT_IN_GITHUB', env),
      protectedRepos,
      dryRun: envFlag('CLEANUP_DRY_RUN', env),
      orphanedRepoAction: env.CLEANUP_ORPHANED_REPO_ACTION as 'skip' | 'archive' | 'delete',
      orphanedRepoGraceDays: envNonNegativeInt('CLEANUP_ORPHANED_REPO_GRACE_DAYS', env),
      batchSize: env.CLEANUP_BATCH_SIZE ? parseInt(env.CLEANUP_BATCH_SIZE, 10) : undefined,
      pauseBetweenDeletes: env.CLEANUP_PAUSE_BETWEEN_DELETES ? parseInt(env.CLEANUP_PAUSE_BETWEEN_DELETES, 10) : undefined,
    },
  };
}

/**
 * Check if environment configuration is available
 */
/**
 * PRIVATE_REPOSITORIES and PUBLIC_REPOSITORIES were stored but never applied,
 * and docker-compose.yml set PRIVATE_REPOSITORIES=false, so honoring them now
 * would stop private repositories for everyone with a copy of that file. They
 * stay ignored; INCLUDE_PRIVATE and INCLUDE_PUBLIC do what they promised.
 */
function noteRetiredSelectionVariables(): void {
  const retired = [
    { name: 'PRIVATE_REPOSITORIES', raw: process.env.PRIVATE_REPOSITORIES?.trim(), kind: 'private', replacement: 'INCLUDE_PRIVATE', ui: ' or turn off Private repositories on the Configuration page' },
    { name: 'PUBLIC_REPOSITORIES', raw: process.env.PUBLIC_REPOSITORIES?.trim(), kind: 'public', replacement: 'INCLUDE_PUBLIC', ui: '' },
  ];
  for (const { name, raw, kind, replacement, ui } of retired) {
    // Only a value that would have left repositories out is worth a line.
    if (!raw || raw.toLowerCase() === 'true') continue;
    console.log(
      `[ENV Config Loader] ${name}=${raw} is ignored: it never had an effect. Remove it; to leave ${kind} repositories out, set ${replacement}=false${ui}.`
    );
  }
}

/**
 * Every variable parseEnvConfig copies into the configuration, plus the
 * PRE_SYNC_BACKUP_* ones. A list rather than whatever a parse happens to read,
 * because fallbacks such as GITEA_MIRROR_INTERVAL || SCHEDULE_INTERVAL || DELAY
 * leave later names unread. env-config-loader.test.ts keeps it in step with
 * the parser.
 */
export const SEEDED_VARIABLES: readonly string[] = [
  'AUTO_IMPORT_REPOS', 'AUTO_MIRROR_REPOS', 'AUTO_MIRROR_STARRED', 'CLEANUP_BATCH_SIZE',
  'CLEANUP_DELETE_FROM_GITEA', 'CLEANUP_DELETE_IF_NOT_IN_GITHUB', 'CLEANUP_DRY_RUN',
  'CLEANUP_ENABLED', 'CLEANUP_ORPHANED_REPO_ACTION', 'CLEANUP_ORPHANED_REPO_GRACE_DAYS',
  'CLEANUP_PAUSE_BETWEEN_DELETES', 'CLEANUP_PROTECTED_REPOS', 'CLEANUP_RETENTION_DAYS',
  'CONTAINER_IMAGE_KEEP_TAGS', 'CONTAINER_IMAGE_LIMIT', 'CONTAINER_IMAGE_SKIP_TAGS', 'DELAY',
  'DESTINATION_PROVIDER', 'GITEA_ADD_TOPICS', 'GITEA_CREATE_ORG', 'GITEA_EXTERNAL_URL',
  'GITEA_FORK_STRATEGY', 'GITEA_LFS', 'GITEA_MIRROR_INTERVAL', 'GITEA_ORGANIZATION',
  'GITEA_ORG_VISIBILITY', 'GITEA_PRESERVE_VISIBILITY', 'GITEA_TEMPLATE_OWNER',
  'GITEA_TEMPLATE_REPO', 'GITEA_TOKEN', 'GITEA_TOPIC_PREFIX', 'GITEA_URL', 'GITEA_USERNAME',
  'GITHUB_TOKEN', 'GITHUB_TYPE', 'GITHUB_USERNAME', 'GITHUB_WEBHOOK_ENABLED',
  'GITHUB_WEBHOOK_SECRET', 'INCLUDE_ARCHIVED',
  'INCLUDE_COLLABORATOR_REPOS', 'INCLUDE_ORGANIZATIONS', 'INCLUDE_PRIVATE', 'INCLUDE_PUBLIC',
  'MIRROR_CONTAINER_IMAGES', 'MIRROR_DISCUSSIONS', 'MIRROR_ISSUES', 'MIRROR_ISSUE_CONCURRENCY',
  'MIRROR_LABELS', 'MIRROR_METADATA', 'MIRROR_MILESTONES', 'MIRROR_ORGANIZATIONS',
  'MIRROR_PULL_REQUESTS', 'MIRROR_PULL_REQUEST_CONCURRENCY', 'MIRROR_RELEASES',
  'MIRROR_SECURITY_ADVISORIES', 'MIRROR_STARRED', 'MIRROR_STARRED_LISTS', 'MIRROR_STRATEGY',
  'MIRROR_UPLOADS', 'MIRROR_WIKI', 'ONLY_MIRROR_ORGS', 'OWN_REPOS_IN_ORG', 'PRESERVE_ORG_STRUCTURE',
  'PRUNE_OLD_CONTAINER_IMAGE_TAGS', 'PRUNE_OLD_RELEASE_ASSETS', 'RELEASE_ASSET_LIMIT', 'RELEASE_EXCLUDE_TAGS',
  'RELEASE_INCLUDE_TAGS', 'RELEASE_LIMIT', 'RELEASE_PRERELEASE_ASSET_LIMIT',
  'RELEASE_PRERELEASE_LIMIT', 'RELEASE_TYPE', 'SCHEDULE_AUTO_RETRY', 'SCHEDULE_BATCH_SIZE',
  'SCHEDULE_CLEANUP_BEFORE_MIRROR', 'SCHEDULE_CONCURRENT', 'SCHEDULE_ENABLED',
  'SCHEDULE_INTERVAL',
  'SCHEDULE_LOG_LEVEL', 'SCHEDULE_NOTIFY_ON_FAILURE', 'SCHEDULE_NOTIFY_ON_SUCCESS',
  'SCHEDULE_ONLY_MIRROR_UPDATED', 'SCHEDULE_PAUSE_BETWEEN_BATCHES', 'SCHEDULE_RECENT_THRESHOLD',
  'SCHEDULE_RETRY_ATTEMPTS', 'SCHEDULE_RETRY_DELAY', 'SCHEDULE_SKIP_RECENTLY_MIRRORED',
  'SCHEDULE_SYNC_ONLY_CHANGED',
  'SCHEDULE_TIMEOUT', 'SCHEDULE_TIMEZONE', 'SCHEDULE_UPDATE_INTERVAL', 'SKIP_FORKS',
  'SKIP_STARRED_ISSUES', 'SOURCE_PROVIDER', 'SOURCE_URL', 'STARRED_DUPLICATE_STRATEGY',
  'STARRED_MAX_SIZE_MB', 'STARRED_REPOS_MODE', 'STARRED_REPOS_ORG', 'UPLOAD_MAX_SIZE_MB',
  ...BACKUP_SEEDED_VARIABLES,
];

/**
 * Variables read together, where one decides how another is used: the first
 * interval set wins and any of them turns the schedule on, PRESERVE_ORG_STRUCTURE
 * needs GITEA_ORGANIZATION to pick single-org, and so on. When one of a group
 * changes, the whole group applies again, so the result is what the set
 * variables say together and not what the changed one says alone.
 */
const SEEDED_GROUPS: readonly (readonly string[])[] = [
  ['SCHEDULE_INTERVAL', 'GITEA_MIRROR_INTERVAL', 'DELAY', 'SCHEDULE_ENABLED'],
  ['MIRROR_STRATEGY', 'PRESERVE_ORG_STRUCTURE', 'GITEA_ORGANIZATION'],
  ['CLEANUP_ENABLED', 'CLEANUP_DELETE_IF_NOT_IN_GITHUB'],
  ['PRE_SYNC_BACKUP_STRATEGY', 'PRE_SYNC_BACKUP_ENABLED'],
  ['GITHUB_WEBHOOK_ENABLED', 'GITHUB_WEBHOOK_SECRET'],
];

export interface SeededEnvironment {
  /** The environment with every seeded variable that was already applied removed. */
  view: NodeJS.ProcessEnv;
  /** Seeded variables set now whose value was not applied before, in list order. */
  changed: string[];
  /** The fingerprint of every seeded variable set now: the next env_applied. */
  fingerprints: Record<string, string>;
}

/**
 * Splits the seeded variables into the ones to apply and the ones already
 * applied. `applied` is the stored env_applied, null for a configuration that
 * never recorded one: then every set variable is applied, as every start did
 * before, except the PRE_SYNC_BACKUP_* ones, which never replaced a stored
 * value and so only start being applied when they change.
 */
export function seededEnvironment(
  applied: Record<string, string> | null | undefined,
  { hasConfig = true, env = process.env }: { hasConfig?: boolean; env?: NodeJS.ProcessEnv } = {}
): SeededEnvironment {
  const view: NodeJS.ProcessEnv = { ...env };
  const changed: string[] = [];
  const fingerprints: Record<string, string> = {};
  const backup = new Set<string>(BACKUP_SEEDED_VARIABLES);
  for (const name of SEEDED_VARIABLES) {
    const raw = env[name];
    if (raw === undefined) continue;
    const print = fingerprint(raw);
    fingerprints[name] = print;
    const alreadyApplied = applied ? applied[name] === print : hasConfig && backup.has(name);
    if (alreadyApplied) delete view[name];
    else changed.push(name);
  }
  for (const group of SEEDED_GROUPS) {
    if (!group.some((name) => changed.includes(name))) continue;
    for (const name of group) {
      if (env[name] !== undefined) view[name] = env[name];
    }
  }
  return { view, changed, fingerprints };
}

/** One of the five connection variables that turn seeding on without ENVIRONMENT_SEEDING. */
function hasConnectionVariable(): boolean {
  return !!(
    process.env.GITHUB_USERNAME ||
    process.env.GITHUB_TOKEN ||
    process.env.GITEA_URL ||
    process.env.GITEA_USERNAME ||
    process.env.GITEA_TOKEN
  );
}

/**
 * Initialize configuration from environment variables
 * This function runs on application startup and populates the database
 * with configuration from environment variables if available
 */
export async function initializeConfigFromEnv(): Promise<void> {
  try {
    const seeding = environmentSeeding();
    noteRetiredSelectionVariables();

    if (seeding === false) {
      console.log('[ENV Config Loader] ENVIRONMENT_SEEDING=false, skipping initialization');
      return;
    }

    // Without ENVIRONMENT_SEEDING=true, a connection variable has to be set.
    if (seeding !== true && !hasConnectionVariable()) {
      console.log('[ENV Config Loader] No environment configuration found, skipping initialization');
      return;
    }

    // Get the first user (admin user) — deterministic order so we always pick the
    // same row across restarts even if multiple users exist.
    const firstUser = await db
      .select()
      .from(users)
      .orderBy(sql`${users.createdAt} ASC`)
      .limit(1);

    if (firstUser.length === 0) {
      console.log('[ENV Config Loader] No users found, skipping configuration initialization');
      return;
    }

    const userId = firstUser[0].id;

    // Check if config already exists for this user — prefer the active config and
    // fall back to most-recently-updated so we never write env values into a stale
    // inactive stub while the populated active row sits untouched (see issue #271).
    const existingConfig = await db
      .select()
      .from(configs)
      .where(eq(configs.userId, userId))
      .orderBy(sql`${configs.isActive} DESC`, sql`${configs.updatedAt} DESC`)
      .limit(1);

    // Only the variables whose value changed since they were last applied are
    // written. The rest are left out of the parse, so whatever the
    // Configuration page stored for them stays.
    const applied = existingConfig[0]?.envApplied ?? null;
    const seeded = seededEnvironment(applied, { hasConfig: existingConfig.length > 0 });
    if (existingConfig[0] && seeded.changed.length === 0) {
      // A variable removed since: forget it, so setting it again applies.
      if (JSON.stringify(applied ?? {}) !== JSON.stringify(seeded.fingerprints)) {
        await db.update(configs).set({ envApplied: seeded.fingerprints }).where(eq(configs.id, existingConfig[0].id));
      }
      console.log('[ENV Config Loader] No environment variable changed since it was last applied, keeping the stored configuration');
      return;
    }
    console.log(`[ENV Config Loader] Applying environment variables: ${seeded.changed.join(', ')}`);
    const envConfig = parseEnvConfig(seeded.view);
    const envApplied = { ...seeded.fingerprints };

    // A source with imported repositories, or a destination with mirrors, is
    // locked: an environment variable that disagrees is ignored with a
    // warning rather than switching hosts underneath existing mirrors. The
    // Configuration page can still change them, with confirmation. An ignored
    // variable is not recorded as applied, so the warning repeats until the
    // variable or the Configuration page changes.
    const keepPrevious = (name: string) => {
      if (applied?.[name]) envApplied[name] = applied[name];
      else delete envApplied[name];
    };
    if (existingConfig[0]) {
      const stored = existingConfig[0];
      const locks = await loadConfigLocks(userId);
      const incomingSource = {
        provider: envConfig.github.provider ?? stored.githubConfig?.provider,
        url: envConfig.github.url ?? stored.githubConfig?.url,
      };
      if (locks.source.locked && hasSourceChanged(stored.githubConfig, incomingSource)) {
        console.warn(
          `[ENV Config Loader] Ignoring SOURCE_PROVIDER/SOURCE_URL: the source is locked because ${locks.source.repositoryCount} repositories were imported from it. Change it on the Configuration page.`
        );
        envConfig.github.provider = undefined;
        envConfig.github.url = undefined;
        keepPrevious('SOURCE_PROVIDER');
        keepPrevious('SOURCE_URL');
      }
      if (locks.destination.locked && hasDestinationChanged(stored.giteaConfig?.url, envConfig.gitea.url)) {
        console.warn(
          `[ENV Config Loader] Ignoring GITEA_URL: the destination is locked because ${locks.destination.mirroredCount} repositories are mirrored to it. Change it on the Configuration page.`
        );
        envConfig.gitea.url = undefined;
        keepPrevious('GITEA_URL');
      }
    }

    // MIRROR_STRATEGY wins, then PRESERVE_ORG_STRUCTURE when it is set. With
    // neither, the stored strategy stays, so a choice made on the
    // Configuration page survives a restart. A first start with nothing
    // stored keeps the old rule: an organization means single-org.
    type MirrorStrategy = 'preserve' | 'single-org' | 'flat-user' | 'mixed';
    const storedStrategy = existingConfig?.[0]?.githubConfig?.mirrorStrategy as MirrorStrategy | undefined;
    let mirrorStrategy: MirrorStrategy;
    if (envConfig.github.mirrorStrategy) {
      mirrorStrategy = envConfig.github.mirrorStrategy;
    } else if (envConfig.github.preserveOrgStructure === true) {
      mirrorStrategy = 'preserve';
    } else if (envConfig.github.preserveOrgStructure === false && envConfig.gitea.organization) {
      mirrorStrategy = 'single-org';
    } else if (storedStrategy) {
      mirrorStrategy = storedStrategy;
    } else {
      mirrorStrategy = envConfig.gitea.organization ? 'single-org' : 'preserve';
    }

    // Build GitHub config
    const githubConfig = {
      owner: envConfig.github.username || existingConfig?.[0]?.githubConfig?.owner || '',
      type: envConfig.github.type || existingConfig?.[0]?.githubConfig?.type || 'personal',
      provider: envConfig.github.provider || existingConfig?.[0]?.githubConfig?.provider || 'github',
      url: envConfig.github.url || existingConfig?.[0]?.githubConfig?.url || undefined,
      token: envConfig.github.token ? encrypt(envConfig.github.token) : existingConfig?.[0]?.githubConfig?.token || '',
      includeStarred: envConfig.github.mirrorStarred ?? existingConfig?.[0]?.githubConfig?.includeStarred ?? false,
      includeForks: !(envConfig.github.skipForks ?? existingConfig?.[0]?.githubConfig?.skipForks ?? false),
      skipForks: envConfig.github.skipForks ?? existingConfig?.[0]?.githubConfig?.skipForks ?? false,
      includeArchived: envConfig.github.includeArchived ?? existingConfig?.[0]?.githubConfig?.includeArchived ?? true,
      includePrivate: envConfig.github.includePrivate ?? existingConfig?.[0]?.githubConfig?.includePrivate ?? true,
      includePublic: envConfig.github.includePublic ?? existingConfig?.[0]?.githubConfig?.includePublic ?? true,
      includeCollaboratorRepos: envConfig.github.includeCollaboratorRepos ?? existingConfig?.[0]?.githubConfig?.includeCollaboratorRepos ?? true,
      // Opt-in org allowlist from INCLUDE_ORGANIZATIONS (comma-separated). Falls
      // back to existing config so the UI-managed list isn't clobbered on restart.
      includeOrganizations: envConfig.github.includeOrganizations ?? existingConfig?.[0]?.githubConfig?.includeOrganizations ?? [],
      starredReposOrg: envConfig.github.starredReposOrg || existingConfig?.[0]?.githubConfig?.starredReposOrg || 'starred',
      starredReposMode: envConfig.github.starredReposMode || existingConfig?.[0]?.githubConfig?.starredReposMode || 'dedicated-org',
      starredDuplicateStrategy: envConfig.github.starredDuplicateStrategy || existingConfig?.[0]?.githubConfig?.starredDuplicateStrategy || 'suffix',
      mirrorStrategy,
      ownReposInOrg: envConfig.github.ownReposInOrg ?? existingConfig?.[0]?.githubConfig?.ownReposInOrg ?? false,
      defaultOrg: envConfig.gitea.organization || existingConfig?.[0]?.githubConfig?.defaultOrg || 'github-mirrors',
      starredCodeOnly: envConfig.github.starredCodeOnly ?? existingConfig?.[0]?.githubConfig?.starredCodeOnly ?? false,
      autoMirrorStarred: envConfig.github.autoMirrorStarred ?? existingConfig?.[0]?.githubConfig?.autoMirrorStarred ?? false,
      starredLists: envConfig.github.starredLists ?? existingConfig?.[0]?.githubConfig?.starredLists ?? [],
      starredMaxSizeMb: envConfig.github.starredMaxSizeMb !== undefined
        ? envConfig.github.starredMaxSizeMb
        : normalizeStarredMaxSizeMb(existingConfig?.[0]?.githubConfig?.starredMaxSizeMb),
      // ONLY_MIRROR_ORGS=true maps to skipPersonalRepos: true
      skipPersonalRepos: envConfig.github.onlyMirrorOrgs ?? existingConfig?.[0]?.githubConfig?.skipPersonalRepos ?? false,
      // Setting GITHUB_WEBHOOK_SECRET without GITHUB_WEBHOOK_ENABLED=false enables the receiver.
      webhookEnabled:
        envConfig.github.webhookEnabled ??
        existingConfig?.[0]?.githubConfig?.webhookEnabled ??
        Boolean(envConfig.github.webhookSecret),
      webhookSecret: envConfig.github.webhookSecret
        ? encrypt(envConfig.github.webhookSecret)
        : existingConfig?.[0]?.githubConfig?.webhookSecret || '',
    };

    // Build Gitea config
    const storedGitea = existingConfig?.[0]?.giteaConfig;
    const backupDefaults = backupDefaultsFromEnv();
    const backupOverrides = backupOverridesFromEnv(seeded.view);
    const backupStrategy = backupOverrides.backupStrategy ?? storedBackupStrategy(storedGitea) ?? backupDefaults.backupStrategy;
    const giteaConfig = {
      url:
        envConfig.gitea.url ||
        existingConfig?.[0]?.giteaConfig?.url ||
        // GitHub and GitLab targets default to their public instance.
        DESTINATION_PROVIDER_DEFAULT_URLS[envConfig.gitea.provider || existingConfig?.[0]?.giteaConfig?.provider || 'gitea'] ||
        '',
      provider: envConfig.gitea.provider || existingConfig?.[0]?.giteaConfig?.provider || 'gitea',
      externalUrl: envConfig.gitea.externalUrl || existingConfig?.[0]?.giteaConfig?.externalUrl || undefined,
      token: envConfig.gitea.token ? encrypt(envConfig.gitea.token) : existingConfig?.[0]?.giteaConfig?.token || '',
      defaultOwner: envConfig.gitea.username || existingConfig?.[0]?.giteaConfig?.defaultOwner || '',
      organization: envConfig.gitea.organization || existingConfig?.[0]?.giteaConfig?.organization || undefined,
      preserveOrgStructure: mirrorStrategy === 'preserve' || mirrorStrategy === 'mixed',
      mirrorInterval: envConfig.gitea.mirrorInterval || existingConfig?.[0]?.giteaConfig?.mirrorInterval || '8h',
      lfs: envConfig.gitea.lfs ?? existingConfig?.[0]?.giteaConfig?.lfs ?? false,
      wiki: envConfig.mirror.mirrorWiki ?? existingConfig?.[0]?.giteaConfig?.wiki ?? false,
      visibility: envConfig.gitea.visibility || existingConfig?.[0]?.giteaConfig?.visibility || 'public',
      createOrg: envConfig.gitea.createOrg ?? existingConfig?.[0]?.giteaConfig?.createOrg ?? true,
      templateOwner: envConfig.gitea.templateOwner || existingConfig?.[0]?.giteaConfig?.templateOwner || undefined,
      templateRepo: envConfig.gitea.templateRepo || existingConfig?.[0]?.giteaConfig?.templateRepo || undefined,
      addTopics: envConfig.gitea.addTopics ?? existingConfig?.[0]?.giteaConfig?.addTopics ?? true,
      topicPrefix: envConfig.gitea.topicPrefix || existingConfig?.[0]?.giteaConfig?.topicPrefix || undefined,
      preserveVisibility: envConfig.gitea.preserveVisibility ?? existingConfig?.[0]?.giteaConfig?.preserveVisibility ?? false,
      forkStrategy: envConfig.gitea.forkStrategy || existingConfig?.[0]?.giteaConfig?.forkStrategy || 'reference',
      // Mirror metadata options
      mirrorReleases: envConfig.mirror.mirrorReleases ?? existingConfig?.[0]?.giteaConfig?.mirrorReleases ?? false,
      releaseLimit: envConfig.mirror.releaseLimit ?? existingConfig?.[0]?.giteaConfig?.releaseLimit ?? 10,
      // 0 is a real value (notes only); unset means assets for every mirrored release.
      releaseAssetLimit:
        normalizeReleaseAssetLimit(envConfig.mirror.releaseAssetLimit) ??
        existingConfig?.[0]?.giteaConfig?.releaseAssetLimit ??
        null,
      // 0 is a real value (no pre-releases); unset means no separate limit.
      prereleaseLimit:
        normalizePrereleaseLimit(envConfig.mirror.prereleaseLimit) ??
        existingConfig?.[0]?.giteaConfig?.prereleaseLimit ??
        null,
      // 0 is a real value (no pre-release gets assets); unset means no separate limit.
      prereleaseAssetLimit:
        normalizePrereleaseAssetLimit(envConfig.mirror.prereleaseAssetLimit) ??
        existingConfig?.[0]?.giteaConfig?.prereleaseAssetLimit ??
        null,
      // Unset env var keeps what the UI stored, like every switch here.
      pruneOldReleaseAssets:
        envConfig.mirror.pruneOldReleaseAssets ??
        existingConfig?.[0]?.giteaConfig?.pruneOldReleaseAssets ??
        false,
      // all | stable. An unusable value (a typo in the env var)
      // falls through to the stored value rather than storing a filter.
      releaseType:
        normalizeReleaseType(envConfig.mirror.releaseType) ??
        existingConfig?.[0]?.giteaConfig?.releaseType ??
        'all',
      // Comma separated glob patterns (or the /regex/ form). An unset or unusable
      // variable keeps what the UI stored, matching how RELEASE_TYPE behaves.
      releaseIncludeTags:
        normalizeReleaseTagPatterns(envConfig.mirror.releaseIncludeTags) ??
        existingConfig?.[0]?.giteaConfig?.releaseIncludeTags ??
        [],
      releaseExcludeTags:
        normalizeReleaseTagPatterns(envConfig.mirror.releaseExcludeTags) ??
        existingConfig?.[0]?.giteaConfig?.releaseExcludeTags ??
        [],
      // Container images (#633). An unset or unusable variable keeps what the
      // UI stored.
      mirrorContainerImages:
        envConfig.mirror.mirrorContainerImages ?? existingConfig?.[0]?.giteaConfig?.mirrorContainerImages ?? false,
      containerImageLimit:
        normalizeContainerImageLimit(envConfig.mirror.containerImageLimit) ??
        existingConfig?.[0]?.giteaConfig?.containerImageLimit ??
        DEFAULT_CONTAINER_IMAGE_LIMIT,
      containerImageSkipTags:
        normalizeReleaseTagPatterns(envConfig.mirror.containerImageSkipTags) ??
        existingConfig?.[0]?.giteaConfig?.containerImageSkipTags ??
        [],
      containerImageKeepTags:
        (envConfig.mirror.containerImageKeepTags?.length
          ? normalizeContainerImageTags(envConfig.mirror.containerImageKeepTags)
          : undefined) ??
        existingConfig?.[0]?.giteaConfig?.containerImageKeepTags ??
        DEFAULT_CONTAINER_IMAGE_KEEP_TAGS,
      pruneOldContainerImageTags:
        envConfig.mirror.pruneOldContainerImageTags ??
        existingConfig?.[0]?.giteaConfig?.pruneOldContainerImageTags ??
        false,
      // Uploads to issues and the like (#682). An unset or unusable variable
      // keeps what the UI stored.
      mirrorUploads: envConfig.mirror.mirrorUploads ?? existingConfig?.[0]?.giteaConfig?.mirrorUploads ?? false,
      uploadMaxSizeMb:
        normalizeUploadMaxSizeMb(envConfig.mirror.uploadMaxSizeMb) ??
        existingConfig?.[0]?.giteaConfig?.uploadMaxSizeMb ??
        DEFAULT_UPLOAD_MAX_SIZE_MB,
      issueConcurrency: envConfig.mirror.issueConcurrency && envConfig.mirror.issueConcurrency > 0
        ? envConfig.mirror.issueConcurrency
        : existingConfig?.[0]?.giteaConfig?.issueConcurrency ?? 3,
      pullRequestConcurrency: envConfig.mirror.pullRequestConcurrency && envConfig.mirror.pullRequestConcurrency > 0
        ? envConfig.mirror.pullRequestConcurrency
        : existingConfig?.[0]?.giteaConfig?.pullRequestConcurrency ?? 5,
      // Turning on any metadata kind turns on the metadata switch too.
      mirrorMetadata:
        envConfig.mirror.mirrorMetadata ??
        ([envConfig.mirror.mirrorIssues, envConfig.mirror.mirrorPullRequests, envConfig.mirror.mirrorLabels, envConfig.mirror.mirrorMilestones, envConfig.mirror.mirrorSecurityAdvisories, envConfig.mirror.mirrorDiscussions].includes(true)
          ? true
          : undefined) ??
        existingConfig?.[0]?.giteaConfig?.mirrorMetadata ??
        false,
      mirrorIssues: envConfig.mirror.mirrorIssues ?? existingConfig?.[0]?.giteaConfig?.mirrorIssues ?? false,
      // No env vars for these; keep what the UI stored across restarts.
      mirrorIssueState: existingConfig?.[0]?.giteaConfig?.mirrorIssueState ?? 'all',
      mirrorIssueComments: existingConfig?.[0]?.giteaConfig?.mirrorIssueComments ?? true,
      mirrorIssueMedia: existingConfig?.[0]?.giteaConfig?.mirrorIssueMedia ?? true,
      mirrorPullRequests: envConfig.mirror.mirrorPullRequests ?? existingConfig?.[0]?.giteaConfig?.mirrorPullRequests ?? false,
      mirrorPullRequestComments: existingConfig?.[0]?.giteaConfig?.mirrorPullRequestComments ?? true,
      mirrorLabels: envConfig.mirror.mirrorLabels ?? existingConfig?.[0]?.giteaConfig?.mirrorLabels ?? false,
      mirrorMilestones: envConfig.mirror.mirrorMilestones ?? existingConfig?.[0]?.giteaConfig?.mirrorMilestones ?? false,
      mirrorSecurityAdvisories: envConfig.mirror.mirrorSecurityAdvisories ?? existingConfig?.[0]?.giteaConfig?.mirrorSecurityAdvisories ?? false,
      mirrorDiscussions: envConfig.mirror.mirrorDiscussions ?? existingConfig?.[0]?.giteaConfig?.mirrorDiscussions ?? false,
      // Backup options: a PRE_SYNC_BACKUP_* variable that changed, then what is
      // stored, then the variables as starting values (#503).
      backupStrategy,
      backupWatchBranches: backupOverrides.backupWatchBranches ?? storedGitea?.backupWatchBranches ?? backupDefaults.backupWatchBranches,
      backupBeforeSync: backupOverrides.backupBeforeSync ?? storedGitea?.backupBeforeSync ?? backupStrategy !== 'disabled',
      backupRetentionCount: backupOverrides.backupRetentionCount ?? storedGitea?.backupRetentionCount ?? backupDefaults.backupRetentionCount,
      backupRetentionDays: backupOverrides.backupRetentionDays ?? storedGitea?.backupRetentionDays ?? backupDefaults.backupRetentionDays,
      backupDirectory: backupOverrides.backupDirectory || storedGitea?.backupDirectory || backupDefaults.backupDirectory,
      blockSyncOnBackupFailure: existingConfig?.[0]?.giteaConfig?.blockSyncOnBackupFailure ?? true,
      disableMirrorInterval: existingConfig?.[0]?.giteaConfig?.disableMirrorInterval ?? false,
    };

    // Build schedule config with support for interval as string or number
    // Daily at 22:00 when nothing says otherwise, as for a config made in the app.
    const scheduleInterval = envConfig.schedule.interval || (existingConfig?.[0]?.scheduleConfig?.interval ?? '0 22 * * *');
    const scheduleConfig = {
      enabled: envConfig.schedule.enabled ?? existingConfig?.[0]?.scheduleConfig?.enabled ?? false,
      interval: scheduleInterval,
      concurrent: envConfig.schedule.concurrent ?? existingConfig?.[0]?.scheduleConfig?.concurrent ?? false,
      batchSize: envConfig.schedule.batchSize ?? existingConfig?.[0]?.scheduleConfig?.batchSize ?? 10,
      pauseBetweenBatches: envConfig.schedule.pauseBetweenBatches ?? existingConfig?.[0]?.scheduleConfig?.pauseBetweenBatches ?? 5000,
      retryAttempts: envConfig.schedule.retryAttempts ?? existingConfig?.[0]?.scheduleConfig?.retryAttempts ?? 3,
      retryDelay: envConfig.schedule.retryDelay ?? existingConfig?.[0]?.scheduleConfig?.retryDelay ?? 60000,
      timeout: envConfig.schedule.timeout ?? existingConfig?.[0]?.scheduleConfig?.timeout ?? 3600000,
      autoRetry: envConfig.schedule.autoRetry ?? existingConfig?.[0]?.scheduleConfig?.autoRetry ?? true,
      cleanupBeforeMirror: envConfig.schedule.cleanupBeforeMirror ?? existingConfig?.[0]?.scheduleConfig?.cleanupBeforeMirror ?? false,
      notifyOnFailure: envConfig.schedule.notifyOnFailure ?? existingConfig?.[0]?.scheduleConfig?.notifyOnFailure ?? true,
      notifyOnSuccess: envConfig.schedule.notifyOnSuccess ?? existingConfig?.[0]?.scheduleConfig?.notifyOnSuccess ?? false,
      logLevel: envConfig.schedule.logLevel || existingConfig?.[0]?.scheduleConfig?.logLevel || 'info',
      timezone: envConfig.schedule.timezone || existingConfig?.[0]?.scheduleConfig?.timezone || 'UTC',
      onlyMirrorUpdated: envConfig.schedule.onlyMirrorUpdated ?? existingConfig?.[0]?.scheduleConfig?.onlyMirrorUpdated ?? false,
      updateInterval: envConfig.schedule.updateInterval ?? existingConfig?.[0]?.scheduleConfig?.updateInterval ?? 86400000,
      syncOnlyChanged: envConfig.schedule.syncOnlyChanged ?? existingConfig?.[0]?.scheduleConfig?.syncOnlyChanged ?? true,
      skipRecentlyMirrored: envConfig.schedule.skipRecentlyMirrored ?? existingConfig?.[0]?.scheduleConfig?.skipRecentlyMirrored ?? true,
      recentThreshold: envConfig.schedule.recentThreshold ?? existingConfig?.[0]?.scheduleConfig?.recentThreshold ?? 3600000,
      autoImport: envConfig.schedule.autoImport ?? existingConfig?.[0]?.scheduleConfig?.autoImport ?? true,
      autoMirror: envConfig.schedule.autoMirror ?? existingConfig?.[0]?.scheduleConfig?.autoMirror ?? false,
      lastRun: existingConfig?.[0]?.scheduleConfig?.lastRun || undefined,
      nextRun: existingConfig?.[0]?.scheduleConfig?.nextRun || undefined,
    };

    // Build cleanup config
    const cleanupConfig = {
      enabled: envConfig.cleanup.enabled ?? existingConfig?.[0]?.cleanupConfig?.enabled ?? false,
      retentionDays: envConfig.cleanup.retentionDays ? envConfig.cleanup.retentionDays * 86400 : existingConfig?.[0]?.cleanupConfig?.retentionDays ?? 604800, // Convert days to seconds
      deleteFromGitea: envConfig.cleanup.deleteFromGitea ?? existingConfig?.[0]?.cleanupConfig?.deleteFromGitea ?? false,
      deleteIfNotInGitHub: envConfig.cleanup.deleteIfNotInGitHub ?? existingConfig?.[0]?.cleanupConfig?.deleteIfNotInGitHub ?? true,
      protectedRepos: envConfig.cleanup.protectedRepos ?? existingConfig?.[0]?.cleanupConfig?.protectedRepos ?? [],
      dryRun: envConfig.cleanup.dryRun ?? existingConfig?.[0]?.cleanupConfig?.dryRun ?? true,
      orphanedRepoAction: envConfig.cleanup.orphanedRepoAction || existingConfig?.[0]?.cleanupConfig?.orphanedRepoAction || 'archive',
      orphanedRepoGraceDays: envConfig.cleanup.orphanedRepoGraceDays ?? existingConfig?.[0]?.cleanupConfig?.orphanedRepoGraceDays ?? 0,
      batchSize: envConfig.cleanup.batchSize ?? existingConfig?.[0]?.cleanupConfig?.batchSize ?? 10,
      pauseBetweenDeletes: envConfig.cleanup.pauseBetweenDeletes ?? existingConfig?.[0]?.cleanupConfig?.pauseBetweenDeletes ?? 2000,
      lastRun: existingConfig?.[0]?.cleanupConfig?.lastRun || undefined,
      nextRun: existingConfig?.[0]?.cleanupConfig?.nextRun || undefined,
    };

    let configId: string;
    if (existingConfig.length > 0) {
      // Update existing config
      configId = existingConfig[0].id;
      await db
        .update(configs)
        .set({
          githubConfig,
          giteaConfig,
          scheduleConfig,
          cleanupConfig,
          updatedAt: new Date(),
        })
        .where(eq(configs.id, existingConfig[0].id));
    } else {
      // Create new config
      console.log('[ENV Config Loader] Creating new configuration from environment variables');
      configId = uuidv4();
      await db.insert(configs).values({
        id: configId,
        userId,
        name: 'Environment Configuration',
        isActive: true,
        githubConfig,
        giteaConfig,
        include: [],
        exclude: [],
        scheduleConfig,
        cleanupConfig,
        createdAt: new Date(),
        updatedAt: new Date(),
      });
    }

    await syncFirstSourceFromEnv(userId, envConfig, githubConfig);

    // SCHEDULE_ENABLED or PRE_SYNC_BACKUP_STRATEGY can turn the destination's
    // own schedule back on or off for existing mirrors (#731).
    applyDestinationMirrorIntervalAfterChange(userId, existingConfig[0] ?? null, { giteaConfig, scheduleConfig });

    // Recorded last, so a start that fails partway applies the same
    // variables again next time.
    await db.update(configs).set({ envApplied }).where(eq(configs.id, configId));

    console.log('[ENV Config Loader] Configuration initialized successfully from environment variables');
  } catch (error) {
    console.error('[ENV Config Loader] Failed to initialize configuration from environment:', error);
    // Don't throw - this is a non-critical initialization
  }
}

/**
 * Keep the user's first (primary) source row in sync with the environment
 * connection variables. The sources table is authoritative for connections;
 * createSource/updateSource mirror the primary source back into the config's
 * githubConfig connection fields (write-through). Never clears values the
 * env did not set.
 */
async function syncFirstSourceFromEnv(
  userId: string,
  envConfig: EnvConfig,
  written: { provider?: string; url?: string; owner?: string }
): Promise<void> {
  try {
    const { createSource, listSources, updateSource } = await import('@/lib/sources');
    const existingSources = await listSources(userId);

    if (existingSources.length === 0) {
      // Only mint a source row when the environment actually carries a
      // connection; preference-only envs must not create an empty source.
      // A connection variable that did not change is not in envConfig, so
      // the rest comes from the configuration just written.
      if (envConfig.github.token || envConfig.github.username) {
        await createSource(userId, {
          provider: envConfig.github.provider ?? (isSourceProviderKind(written.provider) ? written.provider : 'github'),
          url: envConfig.github.url ?? written.url,
          username: envConfig.github.username ?? written.owner ?? '',
          token: envConfig.github.token ?? '',
        });
        console.log('[ENV Config Loader] Created the primary source from environment variables');
      }
      return;
    }

    const primary = existingSources[0];

    const updates: SourceUpdateInput = {};
    if (envConfig.github.provider !== undefined) {
      updates.provider = envConfig.github.provider;
    }
    if (envConfig.github.url !== undefined) {
      updates.url = envConfig.github.url;
    }
    if (envConfig.github.username !== undefined) {
      updates.username = envConfig.github.username;
    }
    if (envConfig.github.token) {
      updates.token = envConfig.github.token;
    }

    // A source with imported repositories is locked: environment variables
    // cannot switch its host, mirroring the githubConfig check above.
    const sourceRepoCount = await countRepositoriesForSource(userId, primary.id);
    const incomingSource = {
      provider: envConfig.github.provider ?? primary.provider,
      url: envConfig.github.url ?? primary.url,
    };
    const lockedHostChange =
      sourceRepoCount > 0 &&
      (updates.provider !== undefined || updates.url !== undefined) &&
      hasSourceChanged({ provider: primary.provider, url: primary.url }, incomingSource);
    if (lockedHostChange) {
      console.warn(
        `[ENV Config Loader] Ignoring SOURCE_PROVIDER/SOURCE_URL: the source "${primary.name}" is locked because ${sourceRepoCount} repositories were imported from it. Change it on the Configuration page.`
      );
      delete updates.provider;
      delete updates.url;
    }

    await updateSource(userId, primary.id, updates);
  } catch (error) {
    console.error('[ENV Config Loader] Failed to sync the primary source from environment variables:', error);
  }
}

async function countRepositoriesForSource(userId: string, sourceId: string): Promise<number> {
  const [row] = await db
    .select({ count: sql<number>`count(*)` })
    .from(repositories)
    .where(and(eq(repositories.userId, userId), eq(repositories.sourceId, sourceId)));
  return Number(row?.count ?? 0);
}

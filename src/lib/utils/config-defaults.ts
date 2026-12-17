import { db, configs } from "@/lib/db";
import { eq, sql } from "drizzle-orm";
import { v4 as uuidv4 } from "uuid";
import { encrypt } from "@/lib/utils/encryption";
import { getNextScheduledRun, normalizeTimezone } from "@/lib/utils/schedule-utils";
import { backupDefaultsFromEnv } from "@/lib/utils/backup-defaults";

export interface DefaultConfigOptions {
  userId: string;
  envOverrides?: {
    githubToken?: string;
    githubUsername?: string;
    giteaUrl?: string;
    giteaExternalUrl?: string;
    giteaToken?: string;
    giteaUsername?: string;
    scheduleEnabled?: boolean;
    scheduleInterval?: number | string;
    cleanupEnabled?: boolean;
    cleanupRetentionDays?: number;
  };
}

/**
 * Creates a default configuration for a new user with sensible defaults
 * Environment variables can override these defaults
 */
export async function createDefaultConfig({ userId, envOverrides = {} }: DefaultConfigOptions) {
  // Check if config already exists — prefer active and most-recently-updated
  // to avoid returning a stale inactive stub when multiple rows exist (see issue #271).
  const existingConfig = await db
    .select()
    .from(configs)
    .where(eq(configs.userId, userId))
    .orderBy(sql`${configs.isActive} DESC`, sql`${configs.updatedAt} DESC`)
    .limit(1);

  if (existingConfig.length > 0) {
    return existingConfig[0];
  }

  // Read environment variables for overrides
  const githubToken = envOverrides.githubToken || process.env.GITHUB_TOKEN || "";
  const githubUsername = envOverrides.githubUsername || process.env.GITHUB_USERNAME || "";
  const giteaUrl = envOverrides.giteaUrl || process.env.GITEA_URL || "";
  const giteaExternalUrl =
    envOverrides.giteaExternalUrl || process.env.GITEA_EXTERNAL_URL || "";
  const giteaToken = envOverrides.giteaToken || process.env.GITEA_TOKEN || "";
  const giteaUsername = envOverrides.giteaUsername || process.env.GITEA_USERNAME || "";
  
  // Schedule config from env. Off unless the environment turns it on, with
  // the same rule as env-config-loader: SCHEDULE_ENABLED=true or any interval
  // variable. A fresh install used to start enabled on a plain 24h interval
  // counted from first login, which the settings card (clock mode only)
  // showed as "22:00 daily" (#427). Enabling from the card stores the clock
  // schedule and the browser timezone, so the card and the scheduler agree.
  const envInterval = process.env.SCHEDULE_INTERVAL || process.env.GITEA_MIRROR_INTERVAL;
  const scheduleEnabled = envOverrides.scheduleEnabled ??
    (process.env.SCHEDULE_ENABLED === "true" || !!envInterval);
  const scheduleInterval = envOverrides.scheduleInterval ??
    (envInterval || "0 22 * * *"); // Default: daily at 22:00 in scheduleTimezone
  const scheduleTimezone = normalizeTimezone(process.env.SCHEDULE_TIMEZONE || "UTC");
  let scheduleNextRun: Date | null = null;
  if (scheduleEnabled) {
    try {
      scheduleNextRun = getNextScheduledRun(scheduleInterval, new Date(), scheduleTimezone);
    } catch {
      scheduleNextRun = new Date(Date.now() + 86400 * 1000);
    }
  }
  
  const backupDefaults = backupDefaultsFromEnv();

  // Cleanup config from env - default to ENABLED
  const cleanupEnabled = envOverrides.cleanupEnabled ?? 
    (process.env.CLEANUP_ENABLED === "false" ? false : true); // Default: ENABLED
  const cleanupRetentionDays = envOverrides.cleanupRetentionDays ?? 
    (process.env.CLEANUP_RETENTION_DAYS ? parseInt(process.env.CLEANUP_RETENTION_DAYS, 10) * 86400 : 604800); // Default: 7 days

  // Create default configuration
  const configId = uuidv4();
  const defaultConfig = {
    id: configId,
    userId,
    name: "Default Configuration",
    isActive: true,
    githubConfig: {
      owner: githubUsername,
      type: "personal",
      provider: "github",
      token: githubToken ? encrypt(githubToken) : "",
      includeStarred: false,
      includeForks: true,
      includeArchived: true,
      includePrivate: true,
      includePublic: true,
      includeOrganizations: [],
      starredReposOrg: "starred",
      starredReposMode: "dedicated-org",
      starredLists: [],
      mirrorStrategy: "preserve",
      defaultOrg: "github-mirrors",
    },
    giteaConfig: {
      url: giteaUrl,
      provider: "gitea",
      externalUrl: giteaExternalUrl || undefined,
      token: giteaToken ? encrypt(giteaToken) : "",
      defaultOwner: giteaUsername,
      mirrorInterval: "8h",
      lfs: false,
      wiki: false,
      visibility: "public",
      createOrg: true,
      addTopics: true,
      preserveVisibility: false,
      forkStrategy: "reference",
      issueConcurrency: 3,
      pullRequestConcurrency: 5,
      // Seeded from PRE_SYNC_BACKUP_* (#503); the stored values win from here on.
      backupStrategy: backupDefaults.backupStrategy,
      backupWatchBranches: backupDefaults.backupWatchBranches,
      backupBeforeSync: backupDefaults.backupBeforeSync, // Deprecated: kept for backward compat
      backupRetentionCount: backupDefaults.backupRetentionCount,
      backupRetentionDays: backupDefaults.backupRetentionDays,
      backupDirectory: backupDefaults.backupDirectory ?? "data/repo-backups",
      blockSyncOnBackupFailure: true,
    },
    include: [],
    exclude: [],
    scheduleConfig: {
      enabled: scheduleEnabled,
      interval: String(scheduleInterval),
      timezone: scheduleTimezone,
      concurrent: false,
      batchSize: 5, // Reduced from 10 to be more conservative with GitHub API limits
      lastRun: null,
      nextRun: scheduleNextRun,
    },
    cleanupConfig: {
      enabled: cleanupEnabled,
      retentionDays: cleanupRetentionDays,
      deleteFromGitea: false,
      deleteIfNotInGitHub: true,
      protectedRepos: [],
      dryRun: false,
      orphanedRepoAction: "archive",
      orphanedRepoGraceDays: 0,
      batchSize: 10,
      pauseBetweenDeletes: 2000,
      lastRun: null,
      nextRun: cleanupEnabled ? new Date(Date.now() + getCleanupInterval(cleanupRetentionDays) * 1000) : null,
    },
    createdAt: new Date(),
    updatedAt: new Date(),
  };

  // Insert the default config. The JSON columns are typed with every
  // setting, but a new config stores only the ones above.
  await db.insert(configs).values(defaultConfig as unknown as typeof configs.$inferInsert);

  return defaultConfig;
}

/**
 * Calculate cleanup interval based on retention period
 */
function getCleanupInterval(retentionSeconds: number): number {
  const days = retentionSeconds / 86400;
  if (days <= 1) return 21600; // 6 hours
  if (days <= 3) return 43200; // 12 hours
  if (days <= 7) return 86400; // 24 hours
  if (days <= 30) return 172800; // 48 hours
  return 604800; // 1 week
}

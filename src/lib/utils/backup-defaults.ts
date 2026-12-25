import type { BackupStrategy, BackupWatchBranches } from "@/types/config";

/**
 * Backup settings from the PRE_SYNC_BACKUP_* variables.
 *
 * They seed a new configuration's backup fields, so the variables decide the
 * starting values. After that the stored value is the one used, and the
 * environment loader writes a variable again only when its value changes, like
 * every other seeded variable (backupOverridesFromEnv). Kept apart from
 * repo-backup.ts, which tests replace with mock.module, so the config code
 * that imports this always gets the real one.
 */

const BACKUP_STRATEGIES = new Set<string>([
  "disabled",
  "always",
  "on-force-push",
  "block-on-force-push",
]);

const TRUE_VALUES = new Set(["1", "true", "yes", "on"]);

export function isBackupStrategy(value: unknown): value is BackupStrategy {
  return typeof value === "string" && BACKUP_STRATEGIES.has(value);
}

function positiveInt(value: string | undefined, fallback: number): number {
  const parsed = Number.parseInt(value ?? "", 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

/** PRE_SYNC_BACKUP_RETENTION_DAYS: 0 turns the age limit off, like on the Configuration page. */
export function backupRetentionDaysFromEnv(env: NodeJS.ProcessEnv = process.env): number {
  const parsed = Number.parseInt(env.PRE_SYNC_BACKUP_RETENTION_DAYS ?? "", 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : 30;
}

/**
 * The strategy a stored configuration asks for: its backupStrategy, or else the
 * deprecated backupBeforeSync. That maps true to "on-force-push", not
 * "always", because mappers default it to true and "always" made every legacy
 * config bundle on every sync. Undefined when neither is stored.
 */
export function storedBackupStrategy(
  giteaConfig: { backupStrategy?: unknown; backupBeforeSync?: unknown } | null | undefined
): BackupStrategy | undefined {
  if (isBackupStrategy(giteaConfig?.backupStrategy)) {
    return giteaConfig.backupStrategy;
  }
  const legacy = giteaConfig?.backupBeforeSync;
  if (legacy !== undefined) {
    return legacy ? "on-force-push" : "disabled";
  }
  return undefined;
}

/**
 * PRE_SYNC_BACKUP_STRATEGY, then the legacy PRE_SYNC_BACKUP_ENABLED, where any
 * true value means "always". Undefined when neither is set to something usable.
 */
export function backupStrategyFromEnv(env: NodeJS.ProcessEnv = process.env): BackupStrategy | undefined {
  const strategy = env.PRE_SYNC_BACKUP_STRATEGY?.trim().toLowerCase();
  if (isBackupStrategy(strategy)) {
    return strategy;
  }
  const enabled = env.PRE_SYNC_BACKUP_ENABLED;
  if (enabled !== undefined) {
    return TRUE_VALUES.has(enabled.trim().toLowerCase()) ? "always" : "disabled";
  }
  return undefined;
}

/** PRE_SYNC_BACKUP_BRANCHES: "default" watches only the default branch (#657). */
export function backupWatchBranchesFromEnv(env: NodeJS.ProcessEnv = process.env): BackupWatchBranches {
  return env.PRE_SYNC_BACKUP_BRANCHES?.trim().toLowerCase() === "default" ? "default" : "all";
}

export interface BackupDefaults {
  backupStrategy: BackupStrategy;
  backupWatchBranches: BackupWatchBranches;
  /** Deprecated field, kept in step with the strategy for older readers. */
  backupBeforeSync: boolean;
  backupRetentionCount: number;
  backupRetentionDays: number;
  /** Undefined when PRE_SYNC_BACKUP_DIR is not set. */
  backupDirectory?: string;
}

/** The backup fields a configuration starts with. */
export function backupDefaultsFromEnv(): BackupDefaults {
  const backupStrategy = backupStrategyFromEnv() ?? "on-force-push";
  return {
    backupStrategy,
    backupWatchBranches: backupWatchBranchesFromEnv(),
    backupBeforeSync: backupStrategy !== "disabled",
    backupRetentionCount: positiveInt(process.env.PRE_SYNC_BACKUP_KEEP_COUNT, 5),
    backupRetentionDays: backupRetentionDaysFromEnv(),
    backupDirectory: process.env.PRE_SYNC_BACKUP_DIR?.trim() || undefined,
  };
}

/** The PRE_SYNC_BACKUP_* variables the environment loader copies into the configuration. */
export const BACKUP_SEEDED_VARIABLES = [
  "PRE_SYNC_BACKUP_STRATEGY",
  "PRE_SYNC_BACKUP_ENABLED",
  "PRE_SYNC_BACKUP_BRANCHES",
  "PRE_SYNC_BACKUP_KEEP_COUNT",
  "PRE_SYNC_BACKUP_RETENTION_DAYS",
  "PRE_SYNC_BACKUP_DIR",
] as const;

/**
 * Only the backup fields whose variables `env` sets. The loader passes the
 * variables that changed since they were last applied, so these replace the
 * stored values and an unchanged one leaves the stored value alone.
 */
export function backupOverridesFromEnv(env: NodeJS.ProcessEnv): Partial<BackupDefaults> {
  const overrides: Partial<BackupDefaults> = {};
  const strategy = backupStrategyFromEnv(env);
  if (strategy) {
    overrides.backupStrategy = strategy;
    overrides.backupBeforeSync = strategy !== "disabled";
  }
  if (env.PRE_SYNC_BACKUP_BRANCHES?.trim()) overrides.backupWatchBranches = backupWatchBranchesFromEnv(env);
  if (env.PRE_SYNC_BACKUP_KEEP_COUNT?.trim()) overrides.backupRetentionCount = positiveInt(env.PRE_SYNC_BACKUP_KEEP_COUNT, 5);
  if (env.PRE_SYNC_BACKUP_RETENTION_DAYS?.trim()) overrides.backupRetentionDays = backupRetentionDaysFromEnv(env);
  if (env.PRE_SYNC_BACKUP_DIR?.trim()) overrides.backupDirectory = env.PRE_SYNC_BACKUP_DIR.trim();
  return overrides;
}

import { mkdir, mkdtemp, readdir, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { Config, BackupStrategy } from "@/types/config";
import { decryptConfigTokens } from "./utils/config-encryption";
import { backupRetentionDaysFromEnv, backupStrategyFromEnv, storedBackupStrategy } from "./utils/backup-defaults";
import { splitLocation } from "./destination-transfer";

const TRUE_VALUES = new Set(["1", "true", "yes", "on"]);

function parseBoolean(value: string | undefined, fallback: boolean): boolean {
  if (value === undefined) return fallback;
  return TRUE_VALUES.has(value.trim().toLowerCase());
}

function parsePositiveInt(value: string | undefined, fallback: number): number {
  if (!value) return fallback;
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return fallback;
  }
  return parsed;
}

export function sanitizePathSegment(input: string): string {
  return input.replace(/[^a-zA-Z0-9._-]/g, "_");
}

function buildTimestamp(): string {
  // Example: 2026-02-25T18-34-22-123Z
  return new Date().toISOString().replace(/[:.]/g, "-");
}

function buildAuthenticatedCloneUrl(cloneUrl: string, token: string): string {
  const parsed = new URL(cloneUrl);
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return cloneUrl;
  }

  parsed.username = process.env.PRE_SYNC_BACKUP_GIT_USERNAME || "oauth2";
  parsed.password = token;
  return parsed.toString();
}

function maskToken(text: string, token: string): string {
  if (!token) return text;
  return text.split(token).join("***");
}

async function runGit(args: string[], tokenToMask: string): Promise<string> {
  const proc = Bun.spawn({
    cmd: ["git", ...args],
    stdout: "pipe",
    stderr: "pipe",
  });

  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);

  if (exitCode !== 0) {
    const details = [stdout, stderr].filter(Boolean).join("\n").trim();
    const safeDetails = maskToken(details, tokenToMask);
    throw new Error(`git command failed: ${safeDetails || "unknown git error"}`);
  }
  return stdout;
}

async function enforceRetention(
  repoBackupDir: string,
  keepCount: number,
  retentionDays: number = 0,
): Promise<void> {
  const entries = await readdir(repoBackupDir);
  const bundleFiles = entries
    .filter((name) => name.endsWith(".bundle"))
    .map((name) => path.join(repoBackupDir, name));

  if (bundleFiles.length === 0) return;

  const filesWithMtime = await Promise.all(
    bundleFiles.map(async (filePath) => ({
      filePath,
      mtimeMs: (await stat(filePath)).mtimeMs,
    }))
  );

  filesWithMtime.sort((a, b) => b.mtimeMs - a.mtimeMs);

  const toDelete = new Set<string>();

  // Count-based retention: keep only the N most recent
  if (filesWithMtime.length > keepCount) {
    for (const entry of filesWithMtime.slice(keepCount)) {
      toDelete.add(entry.filePath);
    }
  }

  // Time-based retention: delete bundles older than retentionDays
  if (retentionDays > 0) {
    const cutoffMs = Date.now() - retentionDays * 86_400_000;
    for (const entry of filesWithMtime) {
      if (entry.mtimeMs < cutoffMs) {
        toDelete.add(entry.filePath);
      }
    }
    // Always keep at least 1 bundle even if it's old
    if (toDelete.size === filesWithMtime.length && filesWithMtime.length > 0) {
      toDelete.delete(filesWithMtime[0].filePath);
    }
  }

  if (toDelete.size > 0) {
    // Each snapshot's info file goes with it (#810).
    await Promise.all(
      [...toDelete].flatMap((fp) => [rm(fp, { force: true }), rm(snapshotInfoPath(fp), { force: true })])
    );
  }
}

export function isPreSyncBackupEnabled(): boolean {
  return parseBoolean(process.env.PRE_SYNC_BACKUP_ENABLED, true);
}

export function shouldCreatePreSyncBackup(config: Partial<Config>): boolean {
  const configSetting = config.giteaConfig?.backupBeforeSync;
  const fallback = isPreSyncBackupEnabled();
  return configSetting === undefined ? fallback : Boolean(configSetting);
}

export function shouldBlockSyncOnBackupFailure(config: Partial<Config>): boolean {
  const configSetting = config.giteaConfig?.blockSyncOnBackupFailure;
  return configSetting === undefined ? true : Boolean(configSetting);
}

// ---- Backup strategy resolver ----

/**
 * Resolve the effective backup strategy from config, falling back through:
 *   1. `backupStrategy` field (new)
 *   2. `backupBeforeSync` boolean (deprecated, backward compat)
 *   3. `PRE_SYNC_BACKUP_STRATEGY` env var
 *   4. `PRE_SYNC_BACKUP_ENABLED` env var (legacy)
 *   5. Default: `"on-force-push"`
 */
export function resolveBackupStrategy(config: Partial<Config>): BackupStrategy {
  return storedBackupStrategy(config.giteaConfig) ?? backupStrategyFromEnv() ?? "on-force-push";
}

/**
 * Determine whether a backup should be created for the given strategy and
 * force-push detection result.
 */
export function shouldBackupForStrategy(
  strategy: BackupStrategy,
  forcePushDetected: boolean,
): boolean {
  switch (strategy) {
    case "disabled":
      return false;
    case "always":
      return true;
    case "on-force-push":
    case "block-on-force-push":
      return forcePushDetected;
    default:
      return false;
  }
}

/**
 * Determine whether sync should be blocked (requires manual approval).
 * Only `block-on-force-push` with an actual detection blocks sync.
 */
export function shouldBlockSyncForStrategy(
  strategy: BackupStrategy,
  forcePushDetected: boolean,
): boolean {
  return strategy === "block-on-force-push" && forcePushDetected;
}

/**
 * Returns true when the strategy requires running force-push detection
 * before deciding on backup / block behavior.
 */
export function strategyNeedsDetection(strategy: BackupStrategy): boolean {
  return strategy === "on-force-push" || strategy === "block-on-force-push";
}

/** Where one account's snapshots live: a folder per destination owner, then per repository. */
/** How many snapshots a repository keeps. */
export function snapshotRetentionCount(config: Partial<Config>): number {
  return Math.max(
    1,
    Number.isFinite(config.giteaConfig?.backupRetentionCount)
      ? Number(config.giteaConfig?.backupRetentionCount)
      : parsePositiveInt(process.env.PRE_SYNC_BACKUP_KEEP_COUNT, 5)
  );
}

/** How old a snapshot can get, in days; 0 keeps them whatever their age. */
export function snapshotRetentionDays(config: Partial<Config>): number {
  return Math.max(
    0,
    Number.isFinite(config.giteaConfig?.backupRetentionDays)
      ? Number(config.giteaConfig?.backupRetentionDays)
      : backupRetentionDaysFromEnv()
  );
}

export function snapshotUserRoot(config: Partial<Config>): string {
  return path.join(resolveBackupRoot(config), sanitizePathSegment(config.userId || "unknown-user"));
}

function resolveBackupRoot(config: Partial<Config>): string {
  const backupRoot =
    config.giteaConfig?.backupDirectory?.trim() ||
    process.env.PRE_SYNC_BACKUP_DIR?.trim() ||
    path.join(process.cwd(), "data", "repo-backups");

  // Ensure backupRoot is absolute - relative paths break git bundle creation
  // because git runs with -C mirrorClonePath and interprets relative paths from there.
  // Always use path.resolve() which guarantees an absolute path, rather than a
  // conditional check that can miss edge cases (e.g., NixOS systemd services).
  return path.resolve(backupRoot);
}

export function resolveBackupPaths({
  config,
  owner,
  repoName,
}: {
  config: Partial<Config>;
  owner: string;
  repoName: string;
}): { backupRoot: string; repoBackupDir: string } {
  const backupRoot = resolveBackupRoot(config);
  const repoBackupDir = path.join(
    snapshotUserRoot(config),
    sanitizePathSegment(owner),
    sanitizePathSegment(repoName)
  );

  return { backupRoot, repoBackupDir };
}

/** Why a snapshot was taken, shown in the snapshot list (#810). */
export type SnapshotReason = "force-push" | "before-sync" | "approval";

/**
 * What a snapshot's info file records next to the bundle (#810). The folder a
 * bundle sits in is named after where the mirror was, which another
 * repository can take over later, so the info file says which repository the
 * snapshot belongs to, and which branch was the default: a bundle only holds
 * the commit HEAD pointed at, which several branches can share.
 */
export interface SnapshotInfo {
  version: 1;
  repositoryId: string | null;
  /** The source repository, as owner/name. */
  repositoryName: string | null;
  /** Where the mirror was on the destination. */
  owner: string;
  name: string;
  defaultBranch: string | null;
  reason: SnapshotReason | null;
  createdAt: string;
}

export function snapshotInfoPath(bundlePath: string): string {
  return `${bundlePath}.json`;
}

/**
 * The mirror a snapshot before a sync clones: where the row recorded it, which
 * can differ from the strategy owner and the source name (#800), else there.
 */
export function snapshotTarget(
  repo: { name: string; mirroredLocation?: string | null },
  strategyOwner: string
): { owner: string; name: string } {
  return splitLocation(repo.mirroredLocation) ?? { owner: strategyOwner, name: repo.name };
}

/**
 * Clone the mirror and write it to a bundle. An empty mirror has no history to
 * protect and git refuses to bundle it, so there bundlePath is null.
 */
export async function createPreSyncBundleBackup({
  config,
  owner,
  repoName,
  cloneUrl,
  force,
  repository,
  reason,
}: {
  config: Partial<Config>;
  owner: string;
  repoName: string;
  cloneUrl: string;
  /** When true, skip the legacy shouldCreatePreSyncBackup check.
   *  Used by the strategy-driven path which has already decided to backup. */
  force?: boolean;
  /** The repository the snapshot belongs to, recorded in its info file. */
  repository?: { id?: string | null; fullName?: string | null };
  reason?: SnapshotReason;
}): Promise<{ bundlePath: string | null }> {
  if (!force && !shouldCreatePreSyncBackup(config)) {
    throw new Error("Pre-sync backup is disabled.");
  }

  if (!config.giteaConfig?.token) {
    throw new Error("Gitea token is required for pre-sync backup.");
  }

  const decryptedConfig = decryptConfigTokens(config as Config);
  const giteaToken = decryptedConfig.giteaConfig?.token;
  if (!giteaToken) {
    throw new Error("Decrypted Gitea token is required for pre-sync backup.");
  }

  const { repoBackupDir } = resolveBackupPaths({ config, owner, repoName });
  const retention = snapshotRetentionCount(config);
  const retentionDays = snapshotRetentionDays(config);

  await mkdir(repoBackupDir, { recursive: true });

  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "gitea-mirror-backup-"));
  const mirrorClonePath = path.join(tmpDir, "repo.git");
  // path.resolve guarantees an absolute path, critical because git -C changes
  // the working directory and would misinterpret a relative bundlePath
  const bundlePath = path.resolve(repoBackupDir, `${buildTimestamp()}.bundle`);

  try {
    const authCloneUrl = buildAuthenticatedCloneUrl(cloneUrl, giteaToken);

    await runGit(["clone", "--mirror", "--", authCloneUrl, mirrorClonePath], giteaToken);
    const refs = await runGit(["-C", mirrorClonePath, "for-each-ref", "--count=1"], giteaToken);
    if (!refs.trim()) return { bundlePath: null };
    await runGit(["-C", mirrorClonePath, "bundle", "create", bundlePath, "--all"], giteaToken);

    // The info file is a convenience: a snapshot without one can still be
    // restored, so a failure here never fails the snapshot.
    try {
      // The full ref: --short answers "heads/main" when a tag is also called main.
      const head = await runGit(["-C", mirrorClonePath, "symbolic-ref", "HEAD"], giteaToken).catch(() => "");
      const defaultBranch = head.trim().replace(/^refs\/heads\//, "");
      const info: SnapshotInfo = {
        version: 1,
        repositoryId: repository?.id ?? null,
        repositoryName: repository?.fullName ?? null,
        owner,
        name: repoName,
        defaultBranch: defaultBranch || null,
        reason: reason ?? null,
        createdAt: new Date().toISOString(),
      };
      await writeFile(snapshotInfoPath(bundlePath), `${JSON.stringify(info, null, 2)}\n`);
    } catch (error) {
      console.warn(`Could not write the info file for ${bundlePath}: ${error instanceof Error ? error.message : String(error)}`);
    }

    await enforceRetention(repoBackupDir, retention, retentionDays);
    return { bundlePath };
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
}

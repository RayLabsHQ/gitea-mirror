import { and, eq, inArray, ne } from "drizzle-orm";
import { configs, db, repositories } from "@/lib/db";
import type { Config } from "@/types/config";
// destination-kinds, not destination-connection: that one loads the push
// engine, and config writers import this module.
import { isPushDestinationKind, normalizeDestinationProviderKind } from "./destination-kinds";
import { httpPatch } from "./http-client";
import { backupStrategyFromEnv, storedBackupStrategy } from "./utils/backup-defaults";
import { findSourceForRepository, isGitHubAppSource, listSources } from "./sources";
import { processInParallel } from "./utils/concurrency";
import { decryptConfigTokens } from "./utils/config-encryption";

/** What decides a mirror's interval, as stored or as about to be. */
export type ScheduleSettings = {
  giteaConfig?: Partial<
    Pick<Config["giteaConfig"], "provider" | "mirrorInterval" | "backupStrategy" | "backupBeforeSync" | "disableMirrorInterval">
  > | null;
  scheduleConfig?: { enabled?: boolean } | null;
};

/**
 * Whether Gitea or Forgejo should leave its mirrors alone and pull only when
 * Gitea Mirror syncs them (#731): the switch under force-push protection is
 * on, protection is on, and Gitea Mirror syncs on a schedule, so every pull
 * is checked for rewritten history first. Without the schedule nothing
 * would pull, so the switch then does nothing.
 */
export function destinationScheduleOff(config: ScheduleSettings): boolean {
  return (
    config.giteaConfig?.disableMirrorInterval === true &&
    config.scheduleConfig?.enabled === true &&
    // As resolveBackupStrategy reads it; repo-backup.ts is mocked in tests.
    (storedBackupStrategy(config.giteaConfig) ?? backupStrategyFromEnv() ?? "on-force-push") !== "disabled"
  );
}

/**
 * The mirror_interval a Gitea or Forgejo mirror is given. "0h" turns off the
 * destination's own pulling: for GitHub App sources, whose token Gitea
 * Mirror replaces before each sync, and when destinationScheduleOff says so.
 */
export function destinationMirrorInterval(config: ScheduleSettings, usesGitHubApp = false): string {
  if (usesGitHubApp || destinationScheduleOff(config)) return "0h";
  return config.giteaConfig?.mirrorInterval || "8h";
}

/** Statuses of repositories that have a mirror on the destination which the scheduler syncs, or holds. */
const MIRROR_STATUSES = ["mirrored", "synced", "failed", "pending", "pending-approval"] as const;
const PATCH_CONCURRENCY = 5;

/**
 * Gives every existing mirror the interval the user's saved configuration
 * asks for. Syncs set it too, but a change that stops the scheduled syncs,
 * such as turning automatic sync off, would otherwise leave mirrors that
 * nothing pulls.
 */
export async function applyDestinationMirrorInterval(userId: string): Promise<{ updated: number; failed: number }> {
  const result = { updated: 0, failed: 0 };
  const [row] = await db
    .select()
    .from(configs)
    .where(and(eq(configs.userId, userId), eq(configs.isActive, true)))
    .limit(1);
  const config = row as unknown as Config | undefined;
  if (!config?.giteaConfig?.url || isPushDestinationKind(normalizeDestinationProviderKind(config.giteaConfig.provider))) return result;
  const giteaToken = decryptConfigTokens(config).giteaConfig?.token;
  if (!giteaToken) return result;

  const rows = await db
    .select({
      sourceId: repositories.sourceId,
      sourceProvider: repositories.sourceProvider,
      sourceUrl: repositories.sourceUrl,
      mirroredLocation: repositories.mirroredLocation,
    })
    .from(repositories)
    .where(
      and(
        eq(repositories.userId, userId),
        inArray(repositories.status, [...MIRROR_STATUSES]),
        eq(repositories.isArchived, false),
        ne(repositories.mirroredLocation, "")
      )
    );
  if (rows.length === 0) return result;

  const sources = await listSources(userId);
  const interval = destinationMirrorInterval(config);
  const baseUrl = config.giteaConfig.url.replace(/\/+$/, "");
  await processInParallel(
    rows,
    async (row) => {
      const [owner, name, ...rest] = (row.mirroredLocation ?? "").split("/");
      // GitHub App mirrors keep "0h" whatever the setting.
      const source = findSourceForRepository(row, sources);
      if (!owner || !name || rest.length > 0 || (source && isGitHubAppSource(source))) return;
      try {
        await httpPatch(
          `${baseUrl}/api/v1/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`,
          { mirror_interval: interval },
          { Authorization: `token ${giteaToken}` }
        );
        result.updated += 1;
      } catch (error) {
        result.failed += 1;
        console.debug(
          `[Mirror interval] Could not set ${owner}/${name} to ${interval}: ${error instanceof Error ? error.message : String(error)}`
        );
      }
    },
    PATCH_CONCURRENCY
  );

  const what = interval === "0h" ? "turned off their own schedule" : `set their own schedule to ${interval}`;
  console.log(
    `[Mirror interval] ${result.updated} mirror${result.updated === 1 ? "" : "s"} ${what}` +
      (result.failed > 0 ? `; ${result.failed} could not be changed and get it at their next sync` : "")
  );
  return result;
}

/**
 * After a configuration change, updates the existing mirrors in the
 * background when the interval they should have changed. Never throws.
 */
export function applyDestinationMirrorIntervalAfterChange(
  userId: string,
  before: ScheduleSettings | null | undefined,
  after: ScheduleSettings
): void {
  if (destinationMirrorInterval(before ?? {}) === destinationMirrorInterval(after)) return;
  void applyDestinationMirrorInterval(userId).catch((error) => {
    console.warn(
      `[Mirror interval] Could not update existing mirrors: ${error instanceof Error ? error.message : String(error)}`
    );
  });
}

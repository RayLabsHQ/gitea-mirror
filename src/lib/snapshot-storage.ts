/**
 * What an account's snapshots take on Gitea Mirror's own disk, and removing
 * the ones past the retention settings once a day (#880).
 */
import { and, eq } from "drizzle-orm";
import { configs, db, repositories } from "@/lib/db";
import type { Config } from "@/types/config";
import { isPushDestinationKind } from "./destination-kinds";
import { splitLocation } from "./destination-transfer";
import { resolveBackupStrategy, snapshotRetentionCount, snapshotRetentionDays } from "./repo-backup";
import { measureSnapshots, pruneSnapshots, snapshotOwnerLookup, type SnapshotTotals } from "./snapshots";
import { formatBytes } from "./utils/format-bytes";

/** Null when the account has none, or they could not be read: the page then leaves them out. */
export async function accountSnapshotTotals(userId: string): Promise<SnapshotTotals | null> {
  try {
    const [config] = await db
      .select()
      .from(configs)
      .where(and(eq(configs.userId, userId), eq(configs.isActive, true)))
      .limit(1);
    if (!config || isPushDestinationKind(config.giteaConfig?.provider)) return null;
    const totals = await measureSnapshots(config as unknown as Partial<Config>);
    return totals.count > 0 ? totals : null;
  } catch (error) {
    console.debug(`Could not measure the snapshots: ${error instanceof Error ? error.message : String(error)}`);
    return null;
  }
}

// The cleanup service looks in every hour. A little under a day, so a check
// that comes a few seconds early does not wait for the next hour.
const PRUNE_EVERY_MS = 23.5 * 60 * 60 * 1000;
let lastPrune = 0;

/**
 * Apply **Snapshot retention count** and **days** to every account, at most
 * once a day. Accounts with protection turned off keep what they have: the
 * settings are not on their page.
 */
export async function pruneSnapshotsDaily(accounts: Array<typeof configs.$inferSelect>): Promise<void> {
  if (Date.now() - lastPrune < PRUNE_EVERY_MS) return;
  lastPrune = Date.now();
  for (const account of accounts) {
    const config = account as unknown as Partial<Config>;
    if (isPushDestinationKind(account.giteaConfig?.provider) || resolveBackupStrategy(config) === "disabled") continue;
    try {
      const rows = await db
        .select({ id: repositories.id, mirroredLocation: repositories.mirroredLocation })
        .from(repositories)
        .where(eq(repositories.userId, account.userId));
      const ownerOf = snapshotOwnerLookup(rows.map((row) => ({ id: row.id, location: splitLocation(row.mirroredLocation) })));
      const { deletedIds, freed } = await pruneSnapshots(config, ownerOf, {
        count: snapshotRetentionCount(config),
        days: snapshotRetentionDays(config),
      });
      if (deletedIds.length > 0) {
        console.log(`Deleted ${deletedIds.length} snapshot(s) past the retention settings, ${formatBytes(freed)} freed`);
      }
    } catch (error) {
      console.warn(`Could not delete old snapshots: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}

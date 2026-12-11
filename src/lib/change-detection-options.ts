/**
 * The options key of change detection (#740) for one repository: its
 * resolved mirror options plus the destination settings a sync acts on. The
 * sync records it with the steps it ran; a scheduled run that computes a
 * different one syncs everything. Kept apart from change-detection.ts, which
 * the metadata state loads, so that module stays free of these imports.
 */
import type { Config } from "@/types/config";
import { changeDetectionOptionsKey } from "@/lib/change-detection";
import { destinationMirrorInterval } from "@/lib/destination-schedule";
import { resolveBackupStrategy } from "@/lib/repo-backup";
import { repositoryContainerImageSelection, type ResolvedMirrorOptions } from "@/lib/utils/mirror-overrides";

export function syncOptionsKey({
  config,
  options,
  location,
  mirrorOverrides,
}: {
  config: Partial<Config>;
  options: ResolvedMirrorOptions;
  /** Where the mirror is, owner/name. */
  location: string | null | undefined;
  /**
   * The repository's own Mirror options. Its Image names and Only these
   * images (#743) are not resolved options but change what is copied; they
   * add nothing to the key while unset, so other keys stay as they were.
   */
  mirrorOverrides?: unknown;
}): string {
  const gitea = config.giteaConfig;
  return changeDetectionOptionsKey({
    options: { ...options, containerImageSelection: repositoryContainerImageSelection(mirrorOverrides) },
    destination: {
      provider: gitea?.provider ?? null,
      url: (gitea?.url ?? "").replace(/\/+$/, "").toLowerCase(),
      location: (location ?? "").toLowerCase(),
      backupStrategy: resolveBackupStrategy(config),
      backupWatchBranches: gitea?.backupWatchBranches ?? null,
      blockSyncOnBackupFailure: gitea?.blockSyncOnBackupFailure ?? null,
      mirrorInterval: destinationMirrorInterval(config),
    },
  });
}

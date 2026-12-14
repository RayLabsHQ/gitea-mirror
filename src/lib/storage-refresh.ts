/**
 * Refresh sizes: measure every mirror on the destination now instead of
 * waiting for each one's next sync (#479 follow-up). It only reads the
 * destination and never contacts the source:
 *
 * - one listing per destination owner carries every repository's `size`;
 * - a repository missing from its owner's listing gets the single GET, which
 *   follows a rename or transfer the way a sync does;
 * - repositories that mirror releases get their release listing read;
 * - for owners with a mirror that copies container images, one listing of
 *   the owner's container packages, and the files of the versions that
 *   belong to each such mirror (#679);
 * - repositories that copy uploads and were never measured get their issues
 *   and comments listed, for the files attached to them (#776). After that
 *   their syncs keep the totals current (attachment-totals.ts), so a run does
 *   not list them again (#785).
 *
 * Started from the size limit for copies, a run also removes the copies of
 * uploads larger than the limit, putting their original links back (#777).
 * That reads the source only to check each original link still serves the
 * same file.
 *
 * Runs in the background, one run per user at a time. Progress lives in memory
 * and the storage overview reports it. Its lines, the debug line of each
 * request included, start with [Storage], so they are not taken for a sync's.
 */

import { eq, sql } from "drizzle-orm";
import { db, configs, repositories } from "./db";
import type { Repository } from "./db/schema";
import type { Config } from "@/types/config";
import { HttpError, httpGet } from "./http-client";
import { decryptConfigTokens } from "./utils/config-encryption";
import { isPushDestinationKind, normalizeDestinationProviderKind } from "./destination-kinds";
import { getGiteaRepoOwnerAsync } from "./gitea";
import { resolveMirrorOptionsForRepository } from "./utils/mirror-overrides";
import { listDestinationOwnerRepositories, listDestinationReleases } from "./destination-listing";
import { countsAsStorageMirror, destinationSizeColumns, summarizeReleaseAssets } from "./repository-storage";
import {
  createLinkCheck,
  listIssueAttachments,
  removeCopiesOverLimit,
  summarizeIssueAttachments,
  type LinkCheck,
} from "./issue-attachments";
import { findSourceForRepository, listSources, sourceAccessToken, type SourceRecord } from "./sources";
import { DEFAULT_UPLOAD_MAX_SIZE_MB, normalizeUploadMaxSizeMb } from "./utils/upload-settings";
import {
  containerVersionsForMirror,
  listContainerPackageVersions,
  measureContainerPackageVersions,
  type DestinationPackageVersion,
} from "./destination-packages";
import { processInParallel } from "./utils/concurrency";
import { withRepositoryLog } from "./log-context";

// Requests in flight against the destination at once.
const CONCURRENCY = 4;

export interface StorageRefreshProgress {
  running: boolean;
  /** Repositories this run measures. */
  total: number;
  /** Repositories finished, whatever the outcome. */
  done: number;
  measured: number;
  /** Not found on the destination where the mirror should be. */
  missing: number;
  /** A request failed; the stored numbers were kept. */
  failed: number;
  startedAt: string;
  finishedAt: string | null;
  /** Set when the run also removes the copies of uploads over the size limit (#777). */
  removal?: CopyRemovalProgress;
}

export interface CopyRemovalProgress {
  /** The size limit for copies the run removes above, in MB. */
  limitMb: number;
  removed: number;
  removedBytes: number;
  /** Over the limit but kept: the original link could not be found. */
  kept: number;
  failed: number;
}

export interface StartStorageRefreshOptions {
  /** Also remove the copies of uploads larger than the size limit for copies. */
  removeCopiesOverLimit?: boolean;
}

/** The destination's answer for one repository, the fields used here. */
interface DestinationRepository {
  name?: string;
  owner?: { login?: string } | string;
  mirror?: boolean;
  size?: number;
}

interface Target {
  repository: Repository;
  owner: string;
  name: string;
  /** False when the location was not recorded and is only where a sync would look. */
  recorded: boolean;
  releases: boolean;
  images: boolean;
  /**
   * Copies uploads and has no attachment totals yet, or copies over the limit
   * are being removed: its issues and comments are listed for their attachments.
   */
  attachments: boolean;
}

/** What removing copies needs for the run: the account the mirror writes with, and the limit. */
interface RemovalContext {
  account: string;
  limitBytes: number;
  progress: CopyRemovalProgress;
  /** Per repository: a Gitea or Forgejo source's address, and the check for its original links. */
  forRepository: (repository: Repository) => Promise<{ giteaSource?: string; checkLink: LinkCheck }>;
}

const runs = new Map<string, StorageRefreshProgress>();
const inFlight = new Map<string, Promise<void>>();

export function getStorageRefreshProgress(userId: string): StorageRefreshProgress | null {
  const run = runs.get(userId);
  return run ? { ...run } : null;
}

/** Resolves when the user's current run ends. For tests. */
export function waitForStorageRefresh(userId: string): Promise<void> {
  return inFlight.get(userId) ?? Promise.resolve();
}

export type StartStorageRefreshResult =
  | { ok: true; progress: StorageRefreshProgress }
  | { ok: false; status: number; error: string };

/** Start a run for the user, or report the one already running. */
export async function startStorageRefresh(
  userId: string,
  options: StartStorageRefreshOptions = {}
): Promise<StartStorageRefreshResult> {
  const previous = runs.get(userId);
  if (previous?.running) {
    if (options.removeCopiesOverLimit && !previous.removal) {
      return { ok: false, status: 409, error: "Refresh sizes is running. Try again when it ends" };
    }
    return { ok: true, progress: { ...previous } };
  }

  // Claimed before the first await so a second click cannot start a twin.
  const progress: StorageRefreshProgress = {
    running: true,
    total: 0,
    done: 0,
    measured: 0,
    missing: 0,
    failed: 0,
    startedAt: new Date().toISOString(),
    finishedAt: null,
  };
  runs.set(userId, progress);

  const release = () => {
    if (previous) runs.set(userId, previous);
    else runs.delete(userId);
  };
  const refuse = (status: number, error: string): StartStorageRefreshResult => {
    release();
    return { ok: false, status, error };
  };

  let config: Partial<Config>;
  let targets: Repository[];
  try {
    const [configRow] = await db
      .select()
      .from(configs)
      .where(eq(configs.userId, userId))
      .orderBy(sql`${configs.isActive} DESC`, sql`${configs.updatedAt} DESC`)
      .limit(1);
    if (!configRow?.giteaConfig?.url || !configRow.giteaConfig.token) {
      return refuse(400, "Configure the destination URL and token first");
    }
    if (isPushDestinationKind(normalizeDestinationProviderKind(configRow.giteaConfig.provider))) {
      return refuse(400, "Sizes are read from Gitea and Forgejo destinations only");
    }
    config = configRow as unknown as Partial<Config>;
    if (options.removeCopiesOverLimit) {
      progress.removal = {
        limitMb: normalizeUploadMaxSizeMb(configRow.giteaConfig.uploadMaxSizeMb) ?? DEFAULT_UPLOAD_MAX_SIZE_MB,
        removed: 0,
        removedBytes: 0,
        kept: 0,
        failed: 0,
      };
    }

    const rows = await db.select().from(repositories).where(eq(repositories.userId, userId));
    targets = (rows as Repository[]).filter((row) =>
      countsAsStorageMirror({
        status: row.status,
        destinationProvider: row.destinationProvider ?? "gitea",
        destinationSize: row.destinationSize ?? null,
        releaseAssetsSize: row.releaseAssetsSize ?? null,
        containerImagesSize: row.containerImagesSize ?? null,
        issueAttachmentsSize: row.issueAttachmentsSize ?? null,
      })
    );
  } catch (error) {
    release();
    throw error;
  }

  progress.total = targets.length;
  // The tag the log puts on a repository's lines, here naming the run.
  const run = withRepositoryLog("Storage", () => measureAll(config, targets, progress, userId))
    .catch((error) => {
      console.error(
        `[Storage] Refresh sizes stopped for user ${userId}: ${error instanceof Error ? error.message : String(error)}`
      );
    })
    .finally(() => {
      progress.failed += progress.total - progress.done;
      progress.done = progress.total;
      progress.running = false;
      progress.finishedAt = new Date().toISOString();
      inFlight.delete(userId);
      console.log(
        `[Storage] Refreshed sizes for user ${userId}: ${progress.measured} measured, ${progress.missing} not found, ${progress.failed} failed`
      );
      const removal = progress.removal;
      if (removal) {
        const line = `[Uploads] Removed ${removal.removed} ${removal.removed === 1 ? "copy" : "copies"} over ${
          removal.limitMb
        } MB for user ${userId}, ${removal.kept} kept because the original link could not be found, ${removal.failed} failed`;
        if (removal.failed > 0) console.warn(line);
        else console.log(line);
      }
    });
  inFlight.set(userId, run);

  return { ok: true, progress: { ...progress } };
}

function parseLocation(location: string | null | undefined): { owner: string; name: string } | null {
  const trimmed = (location ?? "").trim();
  const slash = trimmed.indexOf("/");
  if (slash <= 0 || slash === trimmed.length - 1) return null;
  return { owner: trimmed.slice(0, slash), name: trimmed.slice(slash + 1) };
}

/** The account the mirror writes with, the limit, and how to check each repository's original links. */
async function removalContext(
  baseUrl: string,
  token: string,
  userId: string,
  progress: CopyRemovalProgress
): Promise<RemovalContext | null> {
  const account = await httpGet<{ login?: string }>(`${baseUrl}/api/v1/user`, { Authorization: `token ${token}` }).then(
    ({ data }) => data?.login?.toLowerCase(),
    () => undefined
  );
  if (!account) {
    console.warn(
      "[Uploads] Could not read which account the mirror writes with, so no copies were removed. The destination token needs the read:user scope"
    );
    return null;
  }
  const sources = await listSources(userId).catch(() => [] as SourceRecord[]);
  const tokens = new Map<string, Promise<string>>();
  const sourceToken = (source: SourceRecord) => {
    let value = tokens.get(source.id);
    if (!value) {
      value = sourceAccessToken(source).catch(() => "");
      tokens.set(source.id, value);
    }
    return value;
  };
  return {
    account,
    limitBytes: progress.limitMb * 1024 * 1024,
    progress,
    forRepository: async (repository) => {
      const source = findSourceForRepository(repository, sources);
      const giteaSource = source?.provider === "gitea" ? source.url.replace(/\/+$/, "") : undefined;
      // A private repository's uploads need its token, sent only to its own host.
      const sourceHost = source ? new URL(giteaSource ?? "https://github.com").host : "";
      const header =
        source && repository.isPrivate === true && (source.provider === "github" || giteaSource)
          ? await sourceToken(source).then((value) => (value ? `token ${value}` : undefined))
          : undefined;
      return {
        giteaSource,
        checkLink: createLinkCheck({
          authorization: (url) => (header && new URL(url).host === sourceHost ? header : undefined),
        }),
      };
    },
  };
}

async function measureAll(
  config: Partial<Config>,
  rows: Repository[],
  progress: StorageRefreshProgress,
  userId: string
): Promise<void> {
  const baseUrl = config.giteaConfig!.url.replace(/\/+$/, "");
  const token = decryptConfigTokens(config as Config).giteaConfig.token;
  const removal = progress.removal ? await removalContext(baseUrl, token, userId, progress.removal) : null;

  // Where each mirror is, or where a sync would look for it.
  const targets: Target[] = [];
  for (const repository of rows) {
    const options = await resolveMirrorOptionsForRepository({ config, repository });
    const what = {
      releases: options.mirrorReleases,
      images: options.mirrorContainerImages,
      attachments:
        options.mirrorMetadata &&
        options.mirrorUploads &&
        (removal !== null || (repository.issueAttachmentsSize ?? null) === null),
    };
    const recorded = parseLocation(repository.mirroredLocation);
    if (recorded) {
      targets.push({ repository, ...recorded, recorded: true, ...what });
      continue;
    }
    const owner = await getGiteaRepoOwnerAsync({ config, repository }).catch(() => "");
    if (owner) {
      targets.push({ repository, owner, name: repository.name, recorded: false, ...what });
    } else {
      progress.failed += 1;
      progress.done += 1;
    }
  }

  // One listing per owner. A failed listing leaves its repositories to the
  // single GET below.
  const owners = [...new Map(targets.map((t) => [t.owner.toLowerCase(), t.owner])).values()];
  const listings = new Map<string, Map<string, DestinationRepository>>();
  await processInParallel(
    owners,
    async (owner) => {
      const listing = await listDestinationOwnerRepositories<DestinationRepository>({ baseUrl, token, owner });
      if (!listing.complete) return;
      const byName = new Map<string, DestinationRepository>();
      for (const repo of listing.items) {
        if (typeof repo?.name === "string") byName.set(repo.name.toLowerCase(), repo);
      }
      listings.set(owner.toLowerCase(), byName);
    },
    CONCURRENCY
  );

  // One listing of container packages per owner that has a mirror copying
  // images. A failed listing leaves those mirrors' image sizes as they were.
  const imageOwners = [
    ...new Map(targets.filter((t) => t.images).map((t) => [t.owner.toLowerCase(), t.owner])).values(),
  ];
  const packages = new Map<string, DestinationPackageVersion[]>();
  await processInParallel(
    imageOwners,
    async (owner) => {
      const listing = await listContainerPackageVersions({ baseUrl, token, owner });
      if (listing.complete) packages.set(owner.toLowerCase(), listing.items);
    },
    CONCURRENCY
  );

  await processInParallel(
    targets,
    async (target) => {
      try {
        const outcome = await measureOne({ baseUrl, token, target, listings, packages, removal });
        progress[outcome] += 1;
      } catch (error) {
        progress.failed += 1;
        console.warn(
          `[Storage] Could not measure ${target.owner}/${target.name}: ${
            error instanceof Error ? error.message : String(error)
          }`
        );
      } finally {
        progress.done += 1;
      }
    },
    CONCURRENCY
  );
}

async function measureOne({
  baseUrl,
  token,
  target,
  listings,
  packages,
  removal,
}: {
  baseUrl: string;
  token: string;
  target: Target;
  listings: Map<string, Map<string, DestinationRepository>>;
  packages: Map<string, DestinationPackageVersion[]>;
  removal: RemovalContext | null;
}): Promise<"measured" | "missing" | "failed"> {
  let info = listings.get(target.owner.toLowerCase())?.get(target.name.toLowerCase()) ?? null;
  if (!info) {
    try {
      const response = await httpGet<DestinationRepository>(
        `${baseUrl}/api/v1/repos/${encodeURIComponent(target.owner)}/${encodeURIComponent(target.name)}`,
        { Authorization: `token ${token}` }
      );
      info = response.data;
    } catch (error) {
      if (error instanceof HttpError && error.status === 404) return "missing";
      throw error;
    }
  }
  // Without a recorded location, only a mirror at the expected place is ours.
  if (!info || (!target.recorded && info.mirror !== true)) return "missing";

  const now = new Date();
  const columns: Partial<
    Pick<
      Repository,
      | "destinationSize"
      | "releaseAssetsSize"
      | "releaseAssetsCount"
      | "containerImagesSize"
      | "containerImagesCount"
      | "issueAttachmentsSize"
      | "issueAttachmentsCount"
      | "storageCheckedAt"
    >
  > = { ...destinationSizeColumns(info, now) };

  const owner = (typeof info.owner === "string" ? info.owner : info.owner?.login) || target.owner;
  if (target.releases) {
    const releases = await listDestinationReleases<{ assets?: Array<{ size?: unknown }> | null }>({
      baseUrl,
      token,
      owner,
      repo: info.name || target.name,
    });
    if (releases.complete) {
      const summary = summarizeReleaseAssets(releases.items);
      columns.releaseAssetsSize = summary.bytes;
      columns.releaseAssetsCount = summary.count;
      columns.storageCheckedAt = now;
    }
  }

  // Images are owned by the destination owner, not the repository. Only a
  // mirror with images found is written, so one the server cannot attach
  // packages to keeps what its last copy measured.
  const ownerPackages = packages.get(target.owner.toLowerCase());
  if (target.images && ownerPackages) {
    const versions = containerVersionsForMirror(ownerPackages, info.name || target.name);
    if (versions.length > 0) {
      const storage = await measureContainerPackageVersions({ baseUrl, token, owner: target.owner, versions });
      if (storage) {
        columns.containerImagesSize = storage.bytes;
        columns.containerImagesCount = storage.images;
        columns.storageCheckedAt = now;
      }
    }
  }

  if (target.attachments) {
    const repo = info.name || target.name;
    const listing = await listIssueAttachments({ baseUrl, token, owner, repo });
    let summary = summarizeIssueAttachments(listing);
    if (removal) {
      const { giteaSource, checkLink } = await removal.forRepository(target.repository);
      const removed = await removeCopiesOverLimit({
        baseUrl,
        token,
        owner,
        repo,
        account: removal.account,
        limitBytes: removal.limitBytes,
        listing,
        giteaSource,
        checkLink,
      });
      removal.progress.removed += removed.removed;
      removal.progress.removedBytes += removed.removedBytes;
      removal.progress.kept += removed.kept;
      removal.progress.failed += removed.failed;
      if (removed.removed > 0) {
        console.log(
          `[Uploads] Removed ${removed.removed} ${removed.removed === 1 ? "copy" : "copies"} over ${
            removal.progress.limitMb
          } MB from ${owner}/${repo}, putting the original links back`
        );
      }
      summary = { count: summary.count - removed.removed, bytes: summary.bytes - removed.removedBytes };
    }
    if (listing.complete) {
      columns.issueAttachmentsSize = summary.bytes;
      columns.issueAttachmentsCount = summary.count;
      columns.storageCheckedAt = now;
    }
  }

  if (Object.keys(columns).length === 0) return "failed";
  await db.update(repositories).set(columns).where(eq(repositories.id, target.repository.id!));
  return "measured";
}

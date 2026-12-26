/**
 * Enhanced Gitea operations with better error handling for starred repositories
 * This module provides fixes for:
 * 1. "Repository is not a mirror" errors
 * 2. Duplicate organization constraint errors
 * 3. Race conditions in parallel processing
 */

import type { Config } from "@/types/config";
import { isRateLimitError } from "@/lib/rate-limit-gate";
import { persistMetadataPassProgress } from "./metadata-progress-store";
import {
  getRepositorySource,
  SOURCE_PROVIDER_LABELS,
} from "@/lib/source-providers/kinds";
import { sourceConnectionFromSource } from "@/lib/source-providers";
import {
  destinationAcceptsMirrorCredentials,
  refreshMirrorCredentials,
  replaceMirrorCredentials,
} from "./gitea-mirror-credentials";
import { mirrorHoldsReplacedToken, mirrorNeedsCurrentToken, sourceTokenVersion } from "./mirror-token-version";
import { buildSourceAuthPayload } from "./utils/mirror-source-auth";
import {
  findSourceForRepository,
  isGitHubAppSource,
  listSources,
  sourceAccessToken,
  resolveGitHubApiBaseUrl,
  type SourceRecord,
} from "@/lib/sources";
import type { Repository } from "./db/schema";
import type { Octokit } from "@octokit/rest";
import { createGitHubClient, createPublicGitHubClient } from "./github";
import { createMirrorJob } from "./helpers";
import { recordRateLimitPause } from "./rate-limit-pause";
import { notifyPartsLeftOut, PartProblems } from "./partial-sync";
import { usesPushEngine } from "./destination-connection";
import { ensureRepositoryOnConfiguredDestination } from "./destination-relink";
import { decryptConfigTokens } from "./utils/config-encryption";
import { httpPost, httpGet, httpPatch, HttpError } from "./http-client";
import { db, repositories } from "./db";
import { eq } from "drizzle-orm";
import { repoStatusEnum } from "@/types/Repository";
import { claimRepositoryForInFlightWork } from "./utils/repo-status-claim";
import { holdInFlight } from "./in-flight-work";
import { IN_FLIGHT_SKIP } from "./utils/in-flight-skip";
import { waitForGiteaImport } from "./gitea-import-wait";
import { waitForPulledTag } from "./gitea-tag-wait";
import { checkSourcePrivacy, recordMirrorMadePrivate } from "./source-visibility";
import { resolveMirrorOptionsForRepository } from "./utils/mirror-overrides";
import {
  createPreSyncBundleBackup,
  shouldBlockSyncOnBackupFailure,
  resolveBackupStrategy,
  shouldBackupForStrategy,
  shouldBlockSyncForStrategy,
  strategyNeedsDetection,
} from "./repo-backup";
import { detectForcePush } from "./utils/force-push-detection";
import { destinationSizeColumns } from "./repository-storage";
import {
  assessMirrorPull,
  lastPullFailed,
  assessMirrorSyncRequest,
  formatWaitedTime,
  STUCK_MIRROR_QUEUE_HINT,
  FAILED_PULL_HINT,
} from "./mirror-sync-health";
import { triggerMirrorPullFailedNotification, triggerMirrorSyncStalledNotification } from "./notification-service";
import { sourceWikiMissingOnMirror, WIKI_AFTER_MIRROR_HINT } from "./wiki-check";
import { metadataReadersFor, noteSourceWithoutIssues, sanitizeRepoNameAlphaDashDot, type GiteaMilestoneIds } from "./gitea";
import {
  parseRepositoryMetadataState,
  serializeRepositoryMetadataState,
} from "./metadata-state";
import { formatLogTime } from "@/lib/log-time";
import { destinationMirrorInterval } from "./destination-schedule";
import { describeSyncSteps, recordSyncedSteps, runsStep, SYNC_STEPS, type SyncPlan, type SyncStep } from "./change-detection";
import { syncOptionsKey } from "./change-detection-options";

/** Give one mirror its source's current token at sync. Logs and moves on when the destination refuses. */
async function handOverTokenAtSync({
  config,
  giteaToken,
  repository,
  source,
  token,
  owner,
  repo,
  replaced,
}: {
  config: Partial<Config>;
  giteaToken: string;
  repository: Repository;
  source: SourceRecord;
  token: string;
  owner: string;
  repo: string;
  /** The mirror holds a token the user replaced, not just an unknown one. */
  replaced: boolean;
}): Promise<void> {
  const auth = buildSourceAuthPayload({
    provider: source.provider,
    token,
    username: source.username,
    repositoryOwner: repository.owner,
  });
  if (!("auth_token" in auth)) return;
  try {
    if (!(await destinationAcceptsMirrorCredentials(config, giteaToken))) return;
    await replaceMirrorCredentials({
      config,
      giteaToken,
      owner,
      repo,
      username: auth.auth_username,
      token: auth.auth_token,
    });
    if (repository.id) {
      await db
        .update(repositories)
        .set({ mirrorTokenSetAt: sourceTokenVersion(source) })
        .where(eq(repositories.id, repository.id));
    }
    if (replaced) console.log(`[Sync] ${owner}/${repo} pulls with the new token of ${source.name} now`);
    else console.debug(`[Sync] ${owner}/${repo} pulls with the current token of ${source.name}`);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    if (replaced) {
      console.warn(`[Sync] Could not give ${owner}/${repo} the new token of ${source.name}; it still pulls with the old one: ${reason}`);
    } else {
      console.debug(`[Sync] Could not give ${owner}/${repo} the current token of ${source.name}: ${reason}`);
    }
  }
}

type SyncDependencies = {
  getGiteaRepoOwnerAsync: typeof import("./gitea")["getGiteaRepoOwnerAsync"];
  syncRepositoryMetadataToGitea: typeof import("./gitea")["syncRepositoryMetadataToGitea"];
  mirrorGitHubReleasesToGitea: typeof import("./gitea")["mirrorGitHubReleasesToGitea"];
  /**
   * Optional so the many existing test doubles of this dependency bag keep
   * type checking; the real module always carries it and the sync path falls
   * back to importing it when a double leaves it out.
   */
  mirrorGiteaSourceReleasesToGitea?: typeof import("./gitea")["mirrorGiteaSourceReleasesToGitea"];
  /** Optional for the same reason as mirrorGiteaSourceReleasesToGitea. */
  mirrorGiteeSourceReleasesToGitea?: typeof import("./gitea")["mirrorGiteeSourceReleasesToGitea"];
  mirrorGitRepoIssuesToGitea: typeof import("./gitea")["mirrorGitRepoIssuesToGitea"];
  mirrorGitRepoPullRequestsToGitea: typeof import("./gitea")["mirrorGitRepoPullRequestsToGitea"];
  mirrorGitRepoLabelsToGitea: typeof import("./gitea")["mirrorGitRepoLabelsToGitea"];
  mirrorGitRepoMilestonesToGitea: typeof import("./gitea")["mirrorGitRepoMilestonesToGitea"];
  /** Optional: the real check is used when a double leaves it out. */
  checkSourcePrivacy?: typeof checkSourcePrivacy;
  /** Optional for the same reason as mirrorGiteaSourceReleasesToGitea. */
  mirrorSecurityAdvisoriesToGitea?: typeof import("./security-advisories")["mirrorSecurityAdvisoriesToGitea"];
  /** Optional for the same reason as mirrorGiteaSourceReleasesToGitea. */
  mirrorDiscussionsToGitea?: typeof import("./discussions")["mirrorDiscussionsToGitea"];
  /** Optional for the same reason as mirrorGiteaSourceReleasesToGitea. */
  mirrorContainerImagesToGitea?: typeof import("./container-images")["mirrorContainerImagesToGitea"];
  /** Optional for the same reason as mirrorGiteaSourceReleasesToGitea. */
  mirrorGitLabContainerImagesToGitea?: typeof import("./container-images")["mirrorGitLabContainerImagesToGitea"];
  /** Optional for the same reason as mirrorGiteaSourceReleasesToGitea; tests pass one that does not sleep. */
  waitForGiteaImport?: typeof waitForGiteaImport;
  /** Optional for the same reason as mirrorGiteaSourceReleasesToGitea. */
  sourceWikiMissingOnMirror?: typeof sourceWikiMissingOnMirror;
  /** Optional for the same reason as mirrorGiteaSourceReleasesToGitea. */
  pointLinksAtMirror?: typeof import("./mirror-links")["pointLinksAtMirror"];
};

/**
 * Enhanced repository information including mirror status
 */
export interface GiteaRepoInfo {
  id: number;
  name: string;
  owner: { login: string } | string;
  // owner/name as Gitea knows it now. A lookup at an old address follows the
  // redirect, so this can differ from the address that was asked for.
  full_name?: string;
  mirror: boolean;
  mirror_interval?: string;
  // True until the first commit arrives; with an empty mirror_interval it means
  // Gitea is still importing the repository (#496).
  empty?: boolean;
  clone_url?: string;
  // Original migration source URL. Gitea/Forgejo populate this with the
  // upstream clone address for migrated/mirrored repos, so it is the
  // authoritative way to tell whether an existing mirror points at THIS
  // GitHub source (vs. a same-named mirror of a different source).
  original_url?: string;
  private: boolean;
  // What the requesting token may do with the repository.
  permissions?: { admin?: boolean; push?: boolean; pull?: boolean };
  // Current description/topics, so the per-sync metadata reconciliation can
  // skip writes that would not change anything.
  description?: string;
  topics?: string[];
  // KiB, Git plus LFS, recorded for the storage page (#479).
  size?: number;
  // Set while a transfer waits for the new owner to accept it (issue #400).
  repo_transfer?: { recipient?: { login?: string; username?: string } | null } | null;
  // Last pull mirror run Gitea processed, failed runs included. Tells whether
  // the previous mirror-sync request ever ran (#493).
  mirror_updated?: string;
  // Last pull that worked, on Gitea 1.27 and later; 1970 before the first.
  mirror_last_sync_at?: string;
}

export interface GiteaTransferResult {
  /** True when the destination wants an owner of the target to accept before the move happens. */
  pending: boolean;
  repo: GiteaRepoInfo;
}

interface SyncTargetCandidate {
  owner: string;
  repoName: string;
  /**
   * True for the guessed `archived-{name}` fallback candidate (see
   * syncGiteaRepoEnhanced). Unlike the recorded mirroredLocation or the
   * expected-owner candidate, this one is derived purely from the repo NAME,
   * so it can collide with a different source repo that shares the same base
   * name — it must pass an original_url source check before being accepted.
   */
  isArchivedFallback?: boolean;
}

/**
 * Normalize a git remote URL for source-identity comparison: lowercase,
 * strip trailing slashes and a trailing `.git`.
 */
function normalizeSourceUrl(url: string): string {
  return url
    .trim()
    .toLowerCase()
    .replace(/\/+$/, "")
    .replace(/\.git$/, "")
    .replace(/\/+$/, "");
}

function parseMirroredLocation(location?: string | null): SyncTargetCandidate | null {
  if (!location) return null;

  const trimmed = location.trim();
  if (!trimmed) return null;

  const slashIndex = trimmed.indexOf("/");
  if (slashIndex <= 0 || slashIndex === trimmed.length - 1) return null;

  const owner = trimmed.slice(0, slashIndex).trim();
  const repoName = trimmed.slice(slashIndex + 1).trim();
  if (!owner || !repoName) return null;

  return { owner, repoName };
}

function dedupeSyncTargets(targets: SyncTargetCandidate[]): SyncTargetCandidate[] {
  const seen = new Set<string>();
  const deduped: SyncTargetCandidate[] = [];

  for (const target of targets) {
    const key = `${target.owner}/${target.repoName}`.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push(target);
  }

  return deduped;
}

/**
 * Check if a repository exists in Gitea and return its details
 */
export async function getGiteaRepoInfo({
  config,
  owner,
  repoName,
}: {
  config: Partial<Config>;
  owner: string;
  repoName: string;
}): Promise<GiteaRepoInfo | null> {
  try {
    if (!config.giteaConfig?.url || !config.giteaConfig?.token) {
      throw new Error("Gitea config is required.");
    }

    const decryptedConfig = decryptConfigTokens(config as Config);
    
    const response = await httpGet<GiteaRepoInfo>(
      `${config.giteaConfig.url}/api/v1/repos/${owner}/${repoName}`,
      {
        Authorization: `token ${decryptedConfig.giteaConfig.token}`,
      }
    );

    return response.data;
  } catch (error) {
    if (error instanceof HttpError && error.status === 404) {
      return null; // Repository doesn't exist
    }
    throw error;
  }
}

const SEARCH_PAGE_SIZE = 50;
const SEARCH_MAX_PAGES = 4;

/**
 * Ask the server for a mirror of this repository's source anywhere the token
 * can see, for when the recorded and the expected location both came up
 * empty: someone transferred the mirror to another owner in Gitea (issue
 * #400). The keyword search is by name, so the match is decided on
 * `original_url`, never on the name alone; a hit without a source URL is
 * ignored rather than guessed at. When `accept` is given, a same-source hit
 * must pass it too, and the scan goes on through the hits and pages until one
 * does (#800: a never-mirrored row takes only a mirror under its own owner).
 */
export async function findGiteaMirrorBySource({
  config,
  repository,
  accept,
}: {
  config: Partial<Config>;
  repository: Pick<Repository, "name" | "cloneUrl" | "url">;
  accept?: (hit: GiteaRepoInfo) => boolean | Promise<boolean>;
}): Promise<GiteaRepoInfo | null> {
  if (!config.giteaConfig?.url || !config.giteaConfig?.token) {
    throw new Error("Gitea config is required.");
  }

  const ownSources = [repository.cloneUrl, repository.url]
    .filter((u): u is string => typeof u === "string" && u.trim() !== "")
    .map(normalizeSourceUrl);
  if (ownSources.length === 0) return null;

  const decryptedConfig = decryptConfigTokens(config as Config);
  const headers = { Authorization: `token ${decryptedConfig.giteaConfig.token}` };
  const keyword = encodeURIComponent(repository.name);

  for (let page = 1; page <= SEARCH_MAX_PAGES; page += 1) {
    const response = await httpGet<{ data?: GiteaRepoInfo[] }>(
      `${config.giteaConfig.url}/api/v1/repos/search?q=${keyword}&mode=mirror&limit=${SEARCH_PAGE_SIZE}&page=${page}`,
      headers
    );
    const hits = Array.isArray(response.data?.data) ? response.data.data : [];
    for (const hit of hits) {
      if (!hit.mirror) continue;
      const original = typeof hit.original_url === "string" ? hit.original_url.trim() : "";
      if (!original || !ownSources.includes(normalizeSourceUrl(original))) continue;
      if (!accept || (await accept(hit))) return hit;
    }
    if (hits.length < SEARCH_PAGE_SIZE) break;
  }

  return null;
}

/**
 * Transfer a repository to another owner on the destination (issue #400).
 *
 * Gitea completes the transfer at once when the token may create
 * repositories under the new owner, and otherwise records a pending transfer
 * that an owner of the target has to accept. It answers 202 for a completed
 * transfer and 201 for a pending one; the owner in the body is checked as
 * well, so a server that numbers them differently still lands in the right
 * branch. Errors (409 transfer in progress, 422 name taken, 403, 404) are
 * left to the caller as HttpError.
 */
export async function transferGiteaRepo({
  config,
  owner,
  repoName,
  newOwner,
}: {
  config: Partial<Config>;
  owner: string;
  repoName: string;
  newOwner: string;
}): Promise<GiteaTransferResult> {
  if (!config.giteaConfig?.url || !config.giteaConfig?.token) {
    throw new Error("Gitea config is required.");
  }

  const decryptedConfig = decryptConfigTokens(config as Config);
  const response = await httpPost<GiteaRepoInfo>(
    `${config.giteaConfig.url}/api/v1/repos/${owner}/${repoName}/transfer`,
    { new_owner: newOwner },
    { Authorization: `token ${decryptedConfig.giteaConfig.token}` }
  );

  const repo = (response.data ?? {}) as GiteaRepoInfo;
  const landedOwner = typeof repo.owner === "string" ? repo.owner : repo.owner?.login ?? "";

  let pending: boolean;
  if (repo.repo_transfer) {
    pending = true;
  } else if (landedOwner) {
    pending = landedOwner.toLowerCase() !== newOwner.toLowerCase();
  } else {
    pending = response.status === 201;
  }

  return { pending, repo };
}

/**
 * Enhanced organization creation with better error handling and retry logic
 */
export async function getOrCreateGiteaOrgEnhanced({
  orgName,
  orgId,
  config,
  maxRetries = 3,
  retryDelay = 100,
}: {
  orgId?: string;
  orgName: string;
  config: Partial<Config>;
  maxRetries?: number;
  retryDelay?: number;
}): Promise<number> {
  if (!config.giteaConfig?.url || !config.giteaConfig?.token || !config.userId) {
    throw new Error("Gitea config is required.");
  }

  const decryptedConfig = decryptConfigTokens(config as Config);
  
  // First, validate the user's authentication by getting their information
  console.debug(`[Org Creation] Validating user authentication before organization operations`);
  try {
    const userResponse = await httpGet(
      `${config.giteaConfig.url}/api/v1/user`,
      {
        Authorization: `token ${decryptedConfig.giteaConfig.token}`,
      }
    );
    console.debug(`[Org Creation] Authenticated as user: ${userResponse.data.username || userResponse.data.login} (ID: ${userResponse.data.id})`);
  } catch (authError) {
    if (authError instanceof HttpError && authError.status === 401) {
      console.error(`[Org Creation] Authentication failed: Invalid or expired token`);
      throw new Error(`Authentication failed: Please check your Gitea token has the required permissions. The token may be invalid or expired.`);
    }
    console.error(`[Org Creation] Failed to validate authentication:`, authError);
    throw new Error(`Failed to validate Gitea authentication: ${authError instanceof Error ? authError.message : String(authError)}`);
  }
  
  for (let attempt = 0; attempt < maxRetries; attempt++) {
    try {
      console.debug(`[Org Creation] Attempting to get or create organization: ${orgName} (attempt ${attempt + 1}/${maxRetries})`);

      // Check if org exists
      try {
        const orgResponse = await httpGet<{ id: number }>(
          `${config.giteaConfig.url}/api/v1/orgs/${orgName}`,
          {
            Authorization: `token ${decryptedConfig.giteaConfig.token}`,
          }
        );

        console.debug(`[Org Creation] Organization ${orgName} already exists with ID: ${orgResponse.data.id}`);
        return orgResponse.data.id;
      } catch (error) {
        if (!(error instanceof HttpError) || error.status !== 404) {
          throw error; // Unexpected error
        }
        // Organization doesn't exist, continue to create it
      }

      // Try to create the organization
      console.log(`[Org Creation] Organization ${orgName} not found. Creating new organization.`);

      const visibility = config.giteaConfig.visibility || "public";
      const createOrgPayload = {
        username: orgName,
        full_name: orgName === "starred" ? "Starred Repositories" : orgName,
        description: orgName === "starred" 
          ? "Repositories starred on GitHub" 
          : `Mirrored from GitHub organization: ${orgName}`,
        website: "",
        location: "",
        visibility: visibility,
      };

      try {
        const createResponse = await httpPost<{ id: number }>(
          `${config.giteaConfig.url}/api/v1/orgs`,
          createOrgPayload,
          {
            Authorization: `token ${decryptedConfig.giteaConfig.token}`,
          }
        );

        console.log(`[Org Creation] Successfully created organization ${orgName} with ID: ${createResponse.data.id}`);
        
        await createMirrorJob({
          kind: "organization",
          userId: config.userId,
          organizationId: orgId,
          organizationName: orgName,
          message: `Successfully created Gitea organization: ${orgName}`,
          status: "synced",
          details: `Organization ${orgName} was created in Gitea with ID ${createResponse.data.id}.`,
        });

        return createResponse.data.id;
      } catch (createError) {
        // Check if it's a duplicate error
        if (createError instanceof HttpError) {
          const errorResponse = createError.response?.toLowerCase() || "";
          const isDuplicateError = 
            errorResponse.includes("duplicate") ||
            errorResponse.includes("already exists") ||
            errorResponse.includes("uqe_user_lower_name") ||
            errorResponse.includes("constraint");

          if (isDuplicateError && attempt < maxRetries - 1) {
            console.warn(`[Org Creation] Organization creation failed due to duplicate. Will retry check.`);
            
            // Wait before retry with exponential backoff
            const delay = process.env.NODE_ENV === 'test' ? 0 : retryDelay * Math.pow(2, attempt);
            console.log(`[Org Creation] Waiting ${delay}ms before retry...`);
            if (delay > 0) {
              await new Promise(resolve => setTimeout(resolve, delay));
            }
            continue; // Retry the loop
          }
          
          // Check for permission errors
          if (createError.status === 403) {
            console.error(`[Org Creation] Permission denied: User may not have rights to create organizations`);
            throw new Error(`Permission denied: Your Gitea user account does not have permission to create organizations. Please ensure your account has the necessary privileges or contact your Gitea administrator.`);
          }
          
          // Check for authentication errors
          if (createError.status === 401) {
            console.error(`[Org Creation] Authentication failed when creating organization`);
            throw new Error(`Authentication failed: The Gitea token does not have sufficient permissions to create organizations. Please ensure your token has 'write:organization' scope.`);
          }
        }
        throw createError;
      }
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : "Unknown error";

      if (attempt === maxRetries - 1) {
        // Final attempt failed
        console.error(`[Org Creation] Failed to get or create organization ${orgName} after ${maxRetries} attempts: ${errorMessage}`);

        await createMirrorJob({
          kind: "organization",
          userId: config.userId,
          organizationId: orgId,
          organizationName: orgName,
          message: `Failed to create or fetch Gitea organization: ${orgName}`,
          status: "failed",
          details: `Error after ${maxRetries} attempts: ${errorMessage}`,
        });

        throw new Error(`Failed to create organization ${orgName}: ${errorMessage}`);
      }

      // Log retry attempt
      console.warn(`[Org Creation] Attempt ${attempt + 1} failed for organization ${orgName}: ${errorMessage}. Retrying...`);
      
      // Wait before retry
      const delay = retryDelay * Math.pow(2, attempt);
      await new Promise(resolve => setTimeout(resolve, delay));
    }
  }

  // Should never reach here
  throw new Error(`Failed to create organization ${orgName} after ${maxRetries} attempts`);
}

/**
 * mirror-sync answers 400 "not a mirror" for a repository that is flagged as a
 * mirror but has no mirror record, which is what an import that never finished
 * leaves behind on Gitea and Forgejo alike (#502, #521).
 */
const MIRROR_RECORD_MISSING =
  "Gitea refused to sync this repository as a mirror because it has no mirror settings. " +
  "That usually means its import never finished. Delete the repository in Gitea and retry.";

/**
 * One line for a sync whose source GitHub answers 404 for. Once repository
 * cleanup has recorded the source as missing, the line is information; before
 * that it is the first sign, so it is a warning.
 */
function logSourceNotFound(repository: Repository): void {
  const missingSince = (repository as { sourceMissingSince?: Date | number | string | null })
    .sourceMissingSince;
  if (missingSince) {
    console.log(
      `[Sync] Skipped metadata for ${repository.fullName}: it has been missing on GitHub since ${formatLogTime(new Date(missingSince)).slice(0, 10)}.`
    );
    return;
  }
  console.warn(
    `[Sync] Skipped metadata for ${repository.fullName}: GitHub answers 404 for it, so it was deleted or the token can no longer see it.`
  );
}

/** Go-style durations ("8h0m0s", "8h", "0s") in ms; null when unreadable. */
function goDurationMs(value: unknown): number | null {
  if (typeof value !== "string" || !value.trim()) return null;
  const units: Record<string, number> = { h: 3_600_000, m: 60_000, s: 1_000 };
  let total = 0;
  let rest = value.trim();
  while (rest) {
    const match = rest.match(/^(\d+(?:\.\d+)?)(h|m|s)/);
    if (!match) return null;
    total += Number(match[1]) * units[match[2]];
    rest = rest.slice(match[0].length);
  }
  return total;
}

/** Whether the mirror already pulls on this interval, so it need not be sent again. */
export function sameMirrorInterval(current: unknown, wanted: string): boolean {
  const a = goDurationMs(current);
  const b = goDurationMs(wanted);
  return a !== null && a === b;
}

/**
 * The row update for a failed sync. A row archived by cleanup stays archived
 * with its cleanup message, so a failed sync never puts it back into
 * scheduled syncs (#336, #801).
 */
function syncFailureUpdate(
  startedArchived: boolean,
  errorMessage: string,
): Partial<typeof repositories.$inferInsert> {
  if (startedArchived) {
    return { status: "archived", updatedAt: new Date() };
  }
  return { status: "failed", updatedAt: new Date(), errorMessage };
}

/**
 * Enhanced sync operation that handles non-mirror repositories
 */
export async function syncGiteaRepoEnhanced({
  config,
  repository,
  skipForcePushDetection,
  alreadyClaimed,
  plan,
}: {
  config: Partial<Config>;
  repository: Repository;
  /** When true, skip force-push detection and blocking (used by approve-sync). */
  skipForcePushDetection?: boolean;
  /**
   * The steps a scheduled sync runs (#740); without one every step runs.
   * The code step is the force-push check, the snapshot and the pull.
   */
  plan?: SyncPlan;
  /**
   * Set by a caller that already claimed this row for the sync with its own
   * conditional UPDATE (approve-sync does, so the UI sees "syncing" right
   * away). Skips the claim below instead of refusing to run on the caller's
   * own "syncing" status.
   */
  alreadyClaimed?: boolean;
}, deps?: SyncDependencies): Promise<any> {
  // Recorded with the steps that succeed: anything that changes on the
  // source after this is picked up by the next run (#740).
  const syncStartedAt = new Date();
  const runsCode = runsStep(plan, "code");
  // Steps that ran and failed; the others that ran succeeded.
  const failedSteps = new Set<SyncStep>();
  const problems = new PartProblems();
  // Status "archived" means archived by cleanup, and nothing else (#801): a
  // repository archived only on its source keeps syncing like any other.
  const startedArchived = repository.status === "archived";
  let release = () => {};
  try {
    if (!config.userId || !config.giteaConfig?.url || !config.giteaConfig?.token) {
      throw new Error("Gitea config is required.");
    }

    const decryptedConfig = decryptConfigTokens(config as Config);

    // Metadata and force-push detection talk to the repository's own source,
    // so the user's sources are loaded once and this repository's row drives
    // every GitHub client below.
    const sources = config.userId ? await listSources(config.userId) : [];
    const repoSource = findSourceForRepository(repository, sources);
    const repoUsesGitHubApp = repoSource ? isGitHubAppSource(repoSource) : false;
    const repoSourceToken = repoSource ? await sourceAccessToken(repoSource) : "";
    // The mirror pulls with a token the user has since replaced. An App
    // mirror gets a fresh token before every sync, so it never does.
    const mirrorTokenReplaced = !repoUsesGitHubApp && mirrorHoldsReplacedToken(repository, repoSource);
    // A mirror made before token versions were recorded holds an unknown one.
    const mirrorNeedsToken = !repoUsesGitHubApp && !!repoSource && mirrorNeedsCurrentToken(repository, repoSource);
    const repoSourceKind = getRepositorySource(repository).provider;
    const repoIsGitHub = repoSourceKind === "github";

    if (usesPushEngine(config)) {
      throw new Error("The configured destination is a push target; syncing goes through the push engine.");
    }
    // A row recorded on another address is synced only when this server
    // already holds its mirror (the same server moved to a new URL).
    await ensureRepositoryOnConfiguredDestination({
      repository,
      config,
      resolveOwner: async () =>
        (deps ?? (await import("./gitea"))).getGiteaRepoOwnerAsync({ config, repository }),
    });

    console.debug(`[Sync] Starting sync for repository ${repository.name}`);

    // Mark repo as "syncing" in DB, but only while no other run owns the row.
    // This used to be an unconditional write: a sync would start on a
    // repository that was already mirroring or syncing, and the two passes
    // reconciled the same releases against the same destination at the same
    // time, which duplicated release assets (#417). A row left in an in-flight
    // status by a crash is taken over once it goes stale (two hours), and
    // resetStuckMirrorStatuses resets those rows to "failed" as well, so
    // nothing is locked out permanently.
    if (!alreadyClaimed) {
      const claimed = await claimRepositoryForInFlightWork({
        repositoryId: repository.id!,
        set: {
          status: repoStatusEnum.parse("syncing"),
          updatedAt: new Date(),
        },
      });

      if (!claimed) {
        console.log(
          `[Sync] Skipping ${repository.name}: it is already being mirrored or synced by another run.`
        );
        return IN_FLIGHT_SKIP;
      }
    }
    release = holdInFlight(repository.id);

    // Resolve sync target in a backward-compatible order:
    // 1) recorded mirroredLocation (actual historical mirror location)
    // 2) owner derived from current strategy/config
    // 3) (archived repos only) the `archived-{name}` rename that
    //    archiveGiteaRepo applies to mirror repos (see #331 follow-up).
    //    Repos archived before mirroredLocation was backfilled on rename, or
    //    any lingering false-positive orphan hit, would otherwise be
    //    unreachable from a manual Sync (the UI's documented way to refresh
    //    an archived mirror) because the recorded/expected name no longer
    //    exists and Gitea returns HTTP 405 for it.
    const dependencies = deps ?? (await import("./gitea"));
    const expectedOwner = await dependencies.getGiteaRepoOwnerAsync({ config, repository });
    const recordedTarget = parseMirroredLocation(repository.mirroredLocation);
    const candidateTargets = dedupeSyncTargets([
      ...(recordedTarget ? [recordedTarget] : []),
      { owner: expectedOwner, repoName: repository.name },
      // Legacy cleanup rows may keep only isArchived.
      ...(startedArchived || !!repository.isArchived
        ? [
            {
              owner: expectedOwner,
              repoName: `archived-${sanitizeRepoNameAlphaDashDot(repository.name)}`,
              isArchivedFallback: true,
            },
          ]
        : []),
    ]);

    let repoOwner = expectedOwner;
    let repoName = repository.name;
    let repoInfo: GiteaRepoInfo | null = null;
    let firstNonMirrorTarget: SyncTargetCandidate | null = null;

    for (const target of candidateTargets) {
      const candidateInfo = await getGiteaRepoInfo({
        config,
        owner: target.owner,
        repoName: target.repoName,
      });

      if (!candidateInfo) {
        continue;
      }

      if (!candidateInfo.mirror) {
        if (!firstNonMirrorTarget) {
          firstNonMirrorTarget = target;
        }
        continue;
      }

      // The archived-{name} fallback candidate is guessed from the repo NAME
      // alone, so it can hit a DIFFERENT source's archived mirror when two
      // sources share a base name (e.g. foo/tools and bar/tools both mirrored;
      // foo's archived as `archived-tools`). Before accepting it, verify the
      // candidate's original_url (the authoritative migration source — see
      // GiteaRepoInfo) points at THIS repository's GitHub source. An empty/
      // unset original_url is accepted as before (some migrations leave it
      // unset). This guard deliberately does NOT apply to the recorded
      // mirroredLocation or expected-name candidates.
      if (
        target.isArchivedFallback &&
        typeof candidateInfo.original_url === "string" &&
        candidateInfo.original_url.trim() !== ""
      ) {
        const candidateSource = normalizeSourceUrl(candidateInfo.original_url);
        const ownSources = [repository.cloneUrl, repository.url]
          .filter((u): u is string => typeof u === "string" && u.trim() !== "")
          .map(normalizeSourceUrl);

        if (!ownSources.includes(candidateSource)) {
          console.warn(
            `[Sync] Skipping archived-name candidate ${target.owner}/${target.repoName} for ${repository.name}: its original_url (${candidateInfo.original_url}) points at a different source`
          );
          continue;
        }
      }

      // Adopt the canonical identity from the response, not the requested target.
      // Gitea/Forgejo answer GETs for a renamed repo's old name with a 301 that
      // fetch follows silently, so `target` may be a stale pre-rename name; a
      // follow-up POST (mirror-sync) to the stale path gets its method downgraded
      // by the redirect and fails with 405. The response body always carries the
      // repo's current name/owner (#331 follow-up, verified on Forgejo 15).
      const canonicalOwner =
        typeof candidateInfo.owner === "string"
          ? candidateInfo.owner
          : candidateInfo.owner?.login;
      repoOwner = canonicalOwner || target.owner;
      repoName = candidateInfo.name || target.repoName;
      repoInfo = candidateInfo;
      break;
    }

    // Neither the recorded nor the expected location holds the mirror. Before
    // failing, ask the server whether a mirror of this source exists under
    // another owner: someone may have transferred it in Gitea (issue #400).
    // A hit is adopted like any other candidate, and the success path below
    // records its location so the next run goes straight there.
    if (!repoInfo) {
      try {
        const relocated = await findGiteaMirrorBySource({ config, repository });
        const relocatedOwner =
          typeof relocated?.owner === "string" ? relocated.owner : relocated?.owner?.login;
        if (relocated && relocatedOwner) {
          console.log(
            `[Sync] ${repository.name} is not at ${candidateTargets
              .map((t) => `${t.owner}/${t.repoName}`)
              .join(", ")}; found its mirror at ${relocatedOwner}/${relocated.name}, recording the new location`
          );
          repoOwner = relocatedOwner;
          repoName = relocated.name || repository.name;
          repoInfo = relocated;
        }
      } catch (error) {
        console.warn(
          `[Sync] Could not search the destination for a moved mirror of ${repository.name}: ${
            error instanceof Error ? error.message : String(error)
          }`
        );
      }
    }

    if (!repoInfo) {
      if (firstNonMirrorTarget) {
        console.warn(
          `[Sync] Repository ${repository.name} exists at ${firstNonMirrorTarget.owner}/${firstNonMirrorTarget.repoName} but is not configured as a mirror`
        );

        await db
          .update(repositories)
          .set(
            syncFailureUpdate(
              startedArchived,
              "Repository exists in Gitea but is not configured as a mirror. Manual intervention required."
            )
          )
          .where(eq(repositories.id, repository.id!));

        await createMirrorJob({
          kind: "sync",
          userId: config.userId,
          repositoryId: repository.id,
          repositoryName: repository.name,
          message: `Cannot sync ${repository.name}: Not a mirror repository`,
          details: `Repository ${repository.name} exists in Gitea but is not configured as a mirror. You may need to delete and recreate it as a mirror, or manually configure it as a mirror in Gitea.`,
          status: "failed",
        });

        throw new Error(`Repository ${repository.name} is not a mirror. Cannot sync.`);
      }

      throw new Error(
        `Repository ${repository.name} not found in Gitea. Tried locations: ${candidateTargets
          .map((t) => `${t.owner}/${t.repoName}`)
          .join(", ")}`
      );
    }

    // Check if it's a mirror repository
    if (!repoInfo.mirror) {
      console.warn(`[Sync] Repository ${repository.name} exists but is not configured as a mirror`);
      
      // Update database to reflect this status
      await db
        .update(repositories)
        .set(
          syncFailureUpdate(
            startedArchived,
            "Repository exists in Gitea but is not configured as a mirror. Manual intervention required."
          )
        )
        .where(eq(repositories.id, repository.id!));

      await createMirrorJob({
        kind: "sync",
        userId: config.userId,
        repositoryId: repository.id,
        repositoryName: repository.name,
        message: `Cannot sync ${repository.name}: Not a mirror repository`,
        details: `Repository ${repository.name} exists in Gitea but is not configured as a mirror. You may need to delete and recreate it as a mirror, or manually configure it as a mirror in Gitea.`,
        status: "failed",
      });

      throw new Error(`Repository ${repository.name} is not a mirror. Cannot sync.`);
    }

    // Gitea gives a mirror its record only when the import ends, and refuses
    // mirror-sync as "not a mirror" until then. A retry, a manual sync or a
    // scheduled one can land in that window, after the migrate call for a large
    // repository went unanswered (#521), so wait for the import like the
    // migrate path does (#496).
    repoInfo = await (deps?.waitForGiteaImport ?? waitForGiteaImport)({
      location: `${repoOwner}/${repoName}`,
      initial: repoInfo,
      readRepo: () => getGiteaRepoInfo({ config, owner: repoOwner, repoName }),
    });

    // A repository that turned private on the source must not keep a public
    // mirror (GHSA-xwcj-2r6m-pxrh). Only a public mirror needs the check, and
    // it runs before anything is pulled, backed up or compared. Never the
    // other way: a private mirror of a public source is left alone.
    if (!repoInfo.private) {
      const sourceIsPrivate = await (deps?.checkSourcePrivacy ?? checkSourcePrivacy)({
        repository,
        source: repoSource,
        userId: config.userId,
        config,
        onError: "stored",
        mirrorTokenReplaced,
      });
      // The listing that gave the answer may have made the mirror private a
      // moment ago, so its state is read again before it is changed.
      const madePrivateMeanwhile =
        sourceIsPrivate &&
        (await getGiteaRepoInfo({ config, owner: repoOwner, repoName }).catch(() => null))?.private === true;
      if (sourceIsPrivate && !madePrivateMeanwhile) {
        try {
          await httpPatch(
            `${config.giteaConfig.url}/api/v1/repos/${repoOwner}/${repoName}`,
            { private: true },
            { Authorization: `token ${decryptedConfig.giteaConfig.token}` }
          );
        } catch (privacyError) {
          throw new Error(
            `${repository.fullName} is private on the source, but its mirror ${repoOwner}/${repoName} is public and could not be made private (${
              privacyError instanceof Error ? privacyError.message : String(privacyError)
            }). Nothing was synced. Make it private on the destination, then sync again.`
          );
        }
        console.log(
          `[Sync] ${repository.fullName} is private on the source now: made its mirror ${repoOwner}/${repoName} private`
        );
        await recordMirrorMadePrivate({
          userId: config.userId,
          repository,
          location: `${repoOwner}/${repoName}`,
        });
      }
      if (sourceIsPrivate) repoInfo = { ...repoInfo, private: true };
    }

    // Parse repository metadata state up-front. The force-push
    // detection below needs the acknowledgedDeletions list to suppress
    // already-handled deletions, and a successful snapshot needs to
    // record new entries back into the same state object. The
    // metadata-mirroring block downstream reuses this same variable.
    const metadataState = parseRepositoryMetadataState(repository.metadata);
    let metadataUpdated = false;

    // ---- Smart backup strategy with force-push detection ----
    const backupStrategy = resolveBackupStrategy(config);
    let forcePushDetected = false;
    let forcePushAffected: ReadonlyArray<{ name: string; reason: string; giteaSha: string }> = [];

    // Without a push since the last sync there is nothing to compare,
    // snapshot or pull (#740).
    if (runsCode && backupStrategy !== "disabled") {
      // Run force-push detection if the strategy requires it
      // (skip when called from approve-sync to avoid re-blocking)
      if (strategyNeedsDetection(backupStrategy) && !skipForcePushDetection) {
        try {
          // Force-push detection compares branches through the GitHub API,
          // so it only runs for GitHub sources, with the repository's own
          // source token.
          if (repoSource && repoSourceToken && repoIsGitHub) {
            const fpOctokit = createGitHubClient(
              repoSourceToken,
              config.userId || undefined,
              repoSource.username || undefined,
              resolveGitHubApiBaseUrl(repoSource.url)
            );
            const detectionResult = await detectForcePush({
              giteaUrl: config.giteaConfig.url,
              giteaToken: decryptedConfig.giteaConfig.token,
              giteaOwner: repoOwner,
              giteaRepo: repoName,
              octokit: fpOctokit,
              githubOwner: repository.owner,
              githubRepo: repository.name,
              acknowledgedDeletions: metadataState.acknowledgedDeletions,
              branches: config.giteaConfig?.backupWatchBranches === "default" ? "default" : "all",
            });

            forcePushDetected = detectionResult.detected;
            forcePushAffected = detectionResult.affectedBranches;
            const mergedDeletions = detectionResult.mergedDeletions ?? [];
            if (mergedDeletions.length > 0) {
              console.debug(
                `[Sync] Deleted branches already in the default branch, no snapshot needed for ${repository.name}: ${mergedDeletions
                  .map((entry) => entry.branch)
                  .join(", ")}`,
              );
            }

            if (detectionResult.skipped) {
              console.debug(
                `[Sync] Force-push detection skipped for ${repository.name}: ${detectionResult.skipReason}`,
              );
            } else if (forcePushDetected) {
              const branchNames = detectionResult.affectedBranches
                .map((b) => `${b.name} (${b.reason})`)
                .join(", ");
              console.warn(
                `[Sync] Force-push detected on ${repository.name}: ${branchNames}`,
              );
            }

            // Record each detected "deleted" branch into the
            // acknowledged list. We do this based on detection alone,
            // BEFORE the backup attempt below, so that:
            //   - concurrent sync invocations both add the entry
            //     (the second one whose `createPreSyncBundleBackup`
            //     short-circuits would otherwise skip the push and
            //     race its empty in-memory state onto the metadata
            //     row, undoing the first invocation's write);
            //   - if the backup later fails the deletion is still
            //     acknowledged (the branch is genuinely gone from
            //     GitHub; not re-detecting it next sync is correct
            //     regardless of whether THIS invocation's backup
            //     succeeded — prior backups still exist on disk and
            //     the user can re-trigger one manually if needed).
            const newAcknowledged = [
              ...forcePushAffected
                .filter((b) => b.reason === "deleted")
                .map((b) => ({ branch: b.name, giteaSha: b.giteaSha })),
              ...mergedDeletions,
            ];
            if (newAcknowledged.length > 0) {
              const existingKeys = new Set(
                metadataState.acknowledgedDeletions.map(
                  (e) => `${e.branch}@${e.giteaSha}`,
                ),
              );
              for (const entry of newAcknowledged) {
                const key = `${entry.branch}@${entry.giteaSha}`;
                if (!existingKeys.has(key)) {
                  metadataState.acknowledgedDeletions.push(entry);
                  existingKeys.add(key);
                  metadataUpdated = true;
                }
              }
            }
          } else {
            console.debug(
              `[Sync] Skipping force-push detection for ${repository.name}: no GitHub token`,
            );
          }
        } catch (detectionError) {
          // Fail-open: detection errors should never block sync
          console.warn(
            `[Sync] Force-push detection failed for ${repository.name}, proceeding with sync: ${
              detectionError instanceof Error ? detectionError.message : String(detectionError)
            }`,
          );
        }
      }

      // Check if sync should be blocked (block-on-force-push mode)
      if (shouldBlockSyncForStrategy(backupStrategy, forcePushDetected)) {
        const branchInfo = `Force-push detected; sync blocked for manual approval.`;

        await db
          .update(repositories)
          .set({
            status: "pending-approval",
            updatedAt: new Date(),
            errorMessage: branchInfo,
          })
          .where(eq(repositories.id, repository.id!));

        await createMirrorJob({
          kind: "force-push",
          userId: config.userId,
          repositoryId: repository.id,
          repositoryName: repository.name,
          message: `Sync blocked for ${repository.name}: force-push detected`,
          details: branchInfo,
          status: "pending-approval",
        });

        console.warn(`[Sync] Sync blocked for ${repository.name}: pending manual approval`);
        return { blocked: true, reason: branchInfo };
      }

      // Create backup if strategy says so
      if (shouldBackupForStrategy(backupStrategy, forcePushDetected)) {
        // Always derive the clone URL from the user-configured Gitea URL rather
        // than repoInfo.clone_url (which reflects Gitea's ROOT_URL and may be
        // unreachable from the app — e.g. Tailscale MagicDNS deployments where
        // ROOT_URL resolves externally but the app talks to Gitea on a private
        // address).
        const cloneUrl = `${config.giteaConfig.url.replace(/\/$/, "")}/${repoOwner}/${repoName}.git`;

        try {
          const backupResult = await createPreSyncBundleBackup({
            config,
            owner: repoOwner,
            repoName,
            cloneUrl,
            force: true, // Strategy already decided to backup; skip legacy gate
            repository,
            reason: forcePushDetected ? "force-push" : "before-sync",
          });

          if (backupResult.bundlePath) {
            await createMirrorJob({
              kind: "snapshot",
              userId: config.userId,
              repositoryId: repository.id,
              repositoryName: repository.name,
              message: `Snapshot created for ${repository.name}`,
              details: `Pre-sync snapshot created at ${backupResult.bundlePath}.`,
              // The snapshot is already complete (createPreSyncBundleBackup
              // returned above). Using "syncing" here left the row in a
              // non-terminal state and there was no later code path to
              // advance it, so every force-push-triggered backup leaked an
              // orphan row that accumulated on the jobs page forever.
              status: "synced",
            });
          }
          // Note: acknowledging the deletion happens earlier (right
          // after detection) so concurrent sync invocations both
          // record the entry. Don't move it back here — see the
          // detection block above for the rationale.
        } catch (backupError) {
          const errorMessage =
            backupError instanceof Error ? backupError.message : String(backupError);

          await createMirrorJob({
            kind: "snapshot",
            userId: config.userId,
            repositoryId: repository.id,
            repositoryName: repository.name,
            message: `Snapshot failed for ${repository.name}`,
            details: `Pre-sync snapshot failed: ${errorMessage}`,
            status: "failed",
          });

          if (shouldBlockSyncOnBackupFailure(config)) {
            await db
              .update(repositories)
              .set(
                syncFailureUpdate(
                  startedArchived,
                  `Snapshot failed; sync blocked to protect history. ${errorMessage}`
                )
              )
              .where(eq(repositories.id, repository.id!));

            throw new Error(
              `Snapshot failed; sync blocked to protect history. ${errorMessage}`,
            );
          }

          console.warn(
            `[Sync] Snapshot failed for ${repository.name}, continuing because blockSyncOnBackupFailure=false: ${errorMessage}`,
          );
        }
      }
    }

    // Update mirror interval if needed
    // NOTE: Gitea before 1.27 and Forgejo ignore mirror credentials
    // (mirror_username/mirror_password) on PATCH /repos/{owner}/{repo}. Repos
    // that were migrated without credentials must be deleted and re-mirrored
    // there; GitHub App repos, which need a new token every sync, are refused
    // on those destinations (gitea-mirror-credentials.ts).
    //
    // Skipped for repos archived by cleanup: archiveGiteaRepo deliberately disabled
    // Gitea's own periodic pulling, and the documented contract
    // (AutomationSettings.tsx: "Archive ... disables automatic syncs ... use
    // Sync on the Repositories page to refresh") says a manual Sync refreshes
    // once without re-enabling any automatic syncing.
    //
    // With force-push protection asking for it, the interval is "0h", so
    // only these checked syncs pull (#731).
    // Sent only when the mirror holds another one: saving the settings gives
    // every mirror the interval they ask for (destination-schedule.ts).
    const mirrorInterval = destinationMirrorInterval(config);
    if (
      runsCode &&
      config.giteaConfig?.url &&
      !startedArchived &&
      !repoUsesGitHubApp &&
      !sameMirrorInterval(repoInfo.mirror_interval, mirrorInterval)
    ) {
      try {
        console.debug(`[Sync] Updating mirror interval for ${repoOwner}/${repoName} to ${mirrorInterval}`);
        const updateUrl = `${config.giteaConfig.url}/api/v1/repos/${repoOwner}/${repoName}`;
        await httpPatch(updateUrl, {
          mirror_interval: mirrorInterval,
        }, {
          Authorization: `token ${decryptedConfig.giteaConfig.token}`,
        });
        console.debug(`[Sync] Successfully updated mirror interval for ${repoOwner}/${repoName}`);
      } catch (updateError) {
        console.warn(`[Sync] Failed to update mirror interval for ${repoOwner}/${repoName}:`, updateError);
        // Continue with sync even if interval update fails
      }
    }

    // A GitHub App installation token expires within an hour: hand Gitea a
    // fresh one with enough headroom for its queued pull, before the sync.
    if (runsCode && repoUsesGitHubApp && repoSource) {
      await refreshMirrorCredentials({
        config,
        giteaToken: decryptedConfig.giteaConfig.token,
        owner: repoOwner,
        repo: repoName,
        accessToken: await sourceAccessToken(repoSource, { minValidityMs: 30 * 60_000 }),
      });
    }

    // A mirror the token handover missed (the destination was down, or the
    // app restarted), or one made before token versions were recorded, gets
    // the source's current token before it pulls again. Forgejo and Gitea
    // before 1.27 cannot take it; the privacy check above already covered
    // what a replaced token could still reach.
    if (runsCode && mirrorNeedsToken && repoSource) {
      await handOverTokenAtSync({
        config,
        giteaToken: decryptedConfig.giteaConfig.token,
        repository,
        source: repoSource,
        token: repoSourceToken,
        owner: repoOwner,
        repo: repoName,
        replaced: mirrorTokenReplaced,
      });
    }

    // Perform the sync
    const apiUrl = `${config.giteaConfig.url}/api/v1/repos/${repoOwner}/${repoName}/mirror-sync`;

    try {
      const response = runsCode
        ? await httpPost(apiUrl, undefined, {
            Authorization: `token ${decryptedConfig.giteaConfig.token}`,
          })
        : null;

      // Gitea queues the pull and answers 200 before running it, so whether
      // the previous request ever ran shows only in mirror_updated (#493).
      // repoInfo is from the GET before this request, so the value it holds
      // is what this request is measured against next time.
      const pullCheck = assessMirrorPull({
        reported: metadataState.pullFailureReported,
        previous: metadataState.mirrorSyncRequest,
        repo: repoInfo,
      });
      metadataState.pullFailureReported = pullCheck.reported;
      const mirrorSyncCheck = runsCode
        ? assessMirrorSyncRequest({
            previous: metadataState.mirrorSyncRequest,
            mirrorUpdated: repoInfo.mirror_updated,
            reportsLastSync: lastPullFailed(repoInfo) !== undefined,
          })
        : { next: metadataState.mirrorSyncRequest };
      metadataState.mirrorSyncRequest = mirrorSyncCheck.next;

      if (mirrorSyncCheck.stalled) {
        const { mirrorUpdated, waitedMs } = mirrorSyncCheck.stalled;
        const destination = `${repoOwner}/${repoName}`;
        const waited = formatWaitedTime(waitedMs);
        console.warn(
          `[Sync] Gitea has not run the sync requested for ${destination} ${waited} ago (mirror_updated still ${mirrorUpdated})`
        );

        void triggerMirrorSyncStalledNotification({
          userId: config.userId,
          repositoryName: repository.name,
          destination,
          waited,
          mirrorUpdated,
        });

        // Reported here rather than at the end: the record above is marked as
        // warned and can be persisted by a metadata pass even if the rest of
        // the sync fails. Same shape as the all-releases-removed alert: an
        // activity-only "warning" row, kept out of the job notifications (the
        // trigger above sends its own) and out of the event stream so it does
        // not swallow the completion event.
        await createMirrorJob({
          kind: "sync",
          userId: config.userId,
          repositoryId: repository.id,
          repositoryName: repository.name,
          status: "warning",
          skipNotification: true,
          skipDuplicateEvent: true,
          message: `Gitea has not run the requested sync for ${destination}`,
          details:
            `The sync was requested ${waited} ago, but Gitea's last mirror run is still ${mirrorUpdated}. ` +
            STUCK_MIRROR_QUEUE_HINT,
        }).catch((activityError) => {
          console.error(
            `[Sync] Failed to record the stalled sync activity for ${repository.name}: ${
              activityError instanceof Error ? activityError.message : String(activityError)
            }`
          );
        });
      }

      if (pullCheck.failed) {
        // The code on the destination is older than the last sync suggested.
        // Same shape as the stalled warning above.
        const destination = `${repoOwner}/${repoName}`;
        const { lastSuccess } = pullCheck.failed;
        const since = lastSuccess
          ? `The last pull that worked was ${lastSuccess}.`
          : "No pull that worked is recorded.";
        console.warn(`[Sync] Gitea's last pull of ${destination} failed. ${since}`);

        void triggerMirrorPullFailedNotification({
          userId: config.userId,
          repositoryName: repository.name,
          destination,
          since,
        });

        await createMirrorJob({
          kind: "sync",
          userId: config.userId,
          repositoryId: repository.id,
          repositoryName: repository.name,
          status: "warning",
          skipNotification: true,
          skipDuplicateEvent: true,
          message: `Gitea could not pull ${destination}`,
          details: `Gitea's last pull from the source failed, so the mirror's code may be out of date. ${since} ${FAILED_PULL_HINT}`,
        }).catch((activityError) => {
          console.error(
            `[Sync] Failed to record the failed pull activity for ${repository.name}: ${
              activityError instanceof Error ? activityError.message : String(activityError)
            }`
          );
        });
      }

      // metadataState + metadataUpdated are hoisted above the backup
      // strategy block so force-push detection can read/write the
      // acknowledged-deletions list. Don't shadow them here.
      // Same resolution as the initial mirror path in gitea.ts: global config,
      // then organization override, then repository override, with the
      // starredCodeOnly clamp folded in. Without this, a repository's overrides
      // would be honored on first mirror and then ignored on every later sync.
      const mirrorOptions = await resolveMirrorOptionsForRepository({
        config,
        repository,
      });
      noteSourceWithoutIssues(config, repository);

      // Gitea and Forgejo copy a wiki only when they create the mirror, so a
      // wiki the source gained later never arrives (#684). Said on every sync
      // in the log, once in the activity log.
      if (runsCode && mirrorOptions.wiki) {
        const destination = `${repoOwner}/${repoName}`;
        let wikiMissing = false;
        try {
          wikiMissing = await (deps?.sourceWikiMissingOnMirror ?? sourceWikiMissingOnMirror)({
            destinationUrl: config.giteaConfig.url,
            destinationToken: decryptedConfig.giteaConfig.token,
            owner: repoOwner,
            repoName,
            cloneUrl: repository.cloneUrl,
            source: repoSource
              ? {
                  provider: repoSource.provider,
                  token: repoSourceToken,
                  username: repoSource.username,
                  repositoryOwner: repository.owner,
                }
              : null,
          });
        } catch (wikiError) {
          console.debug(
            `[Wiki] Could not check the wiki of ${destination}: ${
              wikiError instanceof Error ? wikiError.message : String(wikiError)
            }`
          );
        }
        if (wikiMissing) {
          console.warn(
            `[Wiki] ${destination} has no wiki, but the source has one. ` +
              WIKI_AFTER_MIRROR_HINT.replace("{destination}", destination)
          );
          if (!metadataState.wikiMissingNoticedAt) {
            metadataState.wikiMissingNoticedAt = new Date().toISOString();
            await createMirrorJob({
              kind: "sync",
              userId: config.userId,
              repositoryId: repository.id,
              repositoryName: repository.name,
              status: "warning",
              skipNotification: true,
              skipDuplicateEvent: true,
              message: `The wiki of ${repository.name} is not mirrored`,
              details:
                `The source has a wiki, but the mirror ${destination} has none. ` +
                WIKI_AFTER_MIRROR_HINT.replace("{destination}", destination),
            }).catch((activityError) => {
              console.error(
                `[Wiki] Failed to record the missing wiki activity for ${repository.name}: ${
                  activityError instanceof Error ? activityError.message : String(activityError)
                }`
              );
            });
          }
        } else if (metadataState.wikiMissingNoticedAt) {
          delete metadataState.wikiMissingNoticedAt;
        }
      }
      let metadataOctokit: Octokit | null = null;

      const ensureOctokit = (): Octokit | null => {
        if (metadataOctokit) {
          return metadataOctokit;
        }
        // Only the repository's own GitHub source can drive Octokit; other
        // hosts skip metadata. A GitHub source without a token gets an
        // anonymous public client (60 req/hr) so public-repo metadata still
        // mirrors — an empty token must never reach createGitHubClient,
        // which would send `auth: ""`.
        if (!repoSource || !repoIsGitHub) {
          return null;
        }
        metadataOctokit = repoSourceToken
          ? createGitHubClient(
              repoSourceToken,
              config.userId || undefined,
              repoSource.username || undefined,
              resolveGitHubApiBaseUrl(repoSource.url)
            )
          : createPublicGitHubClient(
              resolveGitHubApiBaseUrl(repoSource.url)
            );
        return metadataOctokit;
      };

      // Issues, pull requests, labels and milestones: GitHub through
      // Octokit, Gitea, Forgejo and GitLab through their own API with their
      // own token (#720, #726). Making the reader costs no request.
      const sourceReaders =
        repoSource && (repoSourceKind === "gitea" || repoSourceKind === "gitlab")
          ? metadataReadersFor(sourceConnectionFromSource(repoSource, { userId: config.userId }), null, repository)
          : null;
      const ensureMetadataClient = (): Octokit | null => sourceReaders?.metadataClient ?? ensureOctokit();

      // Keep the description and topics in step with GitHub on every sync,
      // not only at migration time. Mirrors created before the description
      // was carried over (#224), or whose upstream description changed since,
      // otherwise stay stale forever (reported in #361). `repoInfo` is the
      // Gitea state fetched during target resolution, so unchanged values
      // cost no write. Without a GitHub token the stored description is used
      // and topics are left alone.
      let sourceNotFound = false;
      // Nothing on the source says when these change: they follow the code,
      // and the full sync catches the rest (#740).
      const runsOther = runsStep(plan, "other");
      if (runsCode || runsOther) try {
        const metadataResult = await dependencies.syncRepositoryMetadataToGitea({
          config,
          octokit: ensureOctokit(),
          repository,
          giteaOwner: repoOwner,
          giteaRepoName: repoName,
          giteaToken: decryptedConfig.giteaConfig.token,
          current: repoInfo,
        });
        sourceNotFound = metadataResult?.sourceNotFound === true;
      } catch (metadataError) {
        console.warn(
          `[Sync] Failed to reconcile description/topics for ${repository.name}: ${
            metadataError instanceof Error
              ? metadataError.message
              : String(metadataError)
          }`
        );
      }

      // Reconcile metadata on every sync (matches the release path).
      // The underlying mirror* functions are idempotent: issues/PRs are
      // matched via [GH-ISSUE #N] / [GH-PR #N] markers and PATCHed in
      // place, labels are deduped by name, milestones by title.
      // GitHub answered 404 for the repository itself, so every listing
      // below would fail the same way: say it once and skip them (#608).
      if (sourceNotFound) {
        logSourceNotFound(repository);
      }
      const withSource = !sourceNotFound;
      // A source that answers 404 got none of its metadata: those steps run
      // again next time.
      if (sourceNotFound) {
        for (const step of SYNC_STEPS) if (step !== "code") failedSteps.add(step);
      }
      const runsIssues = runsStep(plan, "issues");
      const runsPullRequests = runsStep(plan, "pullRequests");
      const runsDiscussions = runsStep(plan, "discussions");
      const shouldMirrorReleases = mirrorOptions.mirrorReleases && withSource && runsStep(plan, "releases");
      const shouldMirrorIssuesThisRun = mirrorOptions.mirrorIssues && withSource && runsIssues;
      const shouldMirrorPullRequests = mirrorOptions.mirrorPullRequests && withSource && runsPullRequests;
      // Labels-only path; issues run already creates/reconciles labels.
      const shouldMirrorLabels =
        mirrorOptions.mirrorLabels && !mirrorOptions.mirrorIssues && withSource && runsOther;
      // The issues and pull request passes assign items to them.
      const shouldMirrorMilestones =
        mirrorOptions.mirrorMilestones && withSource && (runsIssues || runsPullRequests || runsOther);
      // The passes that write issues, comments and their uploads.
      const runsIssueWriters = runsIssues || runsPullRequests || runsDiscussions || runsOther;

      if (shouldMirrorReleases) {
        // GitHub reads releases through Octokit; Gitea and Forgejo sources
        // read them from their own instance with their own token (#440).
        // Any other source has no release listing and is skipped.
        // A release whose tag the pull asked for above brings waits for that
        // pull (#746); without a request this sync there is nothing to wait for.
        const destinationAuth = { Authorization: `token ${decryptedConfig.giteaConfig.token}` };
        const destinationRepoUrl = `${config.giteaConfig.url}/api/v1/repos/${repoOwner}/${repoName}`;
        const waitForTag = response
          ? (tagName: string) => {
              console.debug(`[Releases] Waiting up to a minute for Gitea to pull tag ${tagName}`);
              return waitForPulledTag({
                hasTag: () =>
                  httpGet(`${destinationRepoUrl}/tags/${encodeURIComponent(tagName)}`, destinationAuth).then(
                    () => true,
                    () => false
                  ),
                mirrorUpdated: () =>
                  httpGet<{ mirror_updated?: string }>(destinationRepoUrl, destinationAuth).then(
                    (res) => res.data?.mirror_updated ?? null,
                    () => null
                  ),
                pulledBefore: repoInfo.mirror_updated,
              });
            }
          : undefined;
        try {
          let mirrored = false;
          let releasePass: { missingTags: number } | void = undefined;

          if (repoIsGitHub) {
            const octokit = ensureOctokit();
            if (!octokit) {
              console.warn(
                `[Sync] Skipping release mirroring for ${repository.name}: Missing GitHub token`
              );
            } else {
              releasePass = await dependencies.mirrorGitHubReleasesToGitea({
                config,
                octokit,
                repository,
                sourceToken: repoSourceToken,
                giteaOwner: repoOwner,
                giteaRepoName: repoName,
                releaseLimit: mirrorOptions.releaseLimit,
                releaseAssetLimit: mirrorOptions.releaseAssetLimit,
                prereleaseLimit: mirrorOptions.prereleaseLimit,
                prereleaseAssetLimit: mirrorOptions.prereleaseAssetLimit,
                releaseType: mirrorOptions.releaseType,
                releaseIncludeTags: mirrorOptions.releaseIncludeTags,
                releaseExcludeTags: mirrorOptions.releaseExcludeTags,
                waitForTag,
              });
              mirrored = true;
            }
          } else if (repoSourceKind === "gitea" && repoSource) {
            const mirrorGiteaSourceReleases =
              dependencies.mirrorGiteaSourceReleasesToGitea ??
              (await import("./gitea")).mirrorGiteaSourceReleasesToGitea;
            releasePass = await mirrorGiteaSourceReleases({
              config,
              repository,
              // Carries that instance's own decrypted token, so the release
              // listing and the asset downloads authenticate against it.
                connection: sourceConnectionFromSource(repoSource, {
                  userId: config.userId,
                }),
                giteaOwner: repoOwner,
                giteaRepoName: repoName,
                releaseLimit: mirrorOptions.releaseLimit,
                releaseAssetLimit: mirrorOptions.releaseAssetLimit,
                prereleaseLimit: mirrorOptions.prereleaseLimit,
                prereleaseAssetLimit: mirrorOptions.prereleaseAssetLimit,
                releaseType: mirrorOptions.releaseType,
                releaseIncludeTags: mirrorOptions.releaseIncludeTags,
                releaseExcludeTags: mirrorOptions.releaseExcludeTags,
                waitForTag,
              });
            mirrored = true;
          } else if (repoSourceKind === "gitee" && repoSource) {
            const mirrorGiteeSourceReleases =
              dependencies.mirrorGiteeSourceReleasesToGitea ??
              (await import("./gitea")).mirrorGiteeSourceReleasesToGitea;
            releasePass = await mirrorGiteeSourceReleases({
              config,
              repository,
              connection: sourceConnectionFromSource(repoSource, {
                userId: config.userId,
              }),
              giteaOwner: repoOwner,
              giteaRepoName: repoName,
              releaseLimit: mirrorOptions.releaseLimit,
              releaseAssetLimit: mirrorOptions.releaseAssetLimit,
              prereleaseLimit: mirrorOptions.prereleaseLimit,
              prereleaseAssetLimit: mirrorOptions.prereleaseAssetLimit,
              releaseType: mirrorOptions.releaseType,
              releaseIncludeTags: mirrorOptions.releaseIncludeTags,
              releaseExcludeTags: mirrorOptions.releaseExcludeTags,
              waitForTag,
            });
            mirrored = true;
          } else {
            console.warn(
              `[Sync] Skipping release mirroring for ${repository.name}: ${
                SOURCE_PROVIDER_LABELS[repoSourceKind]
              } sources cannot list releases`
            );
          }

          // A release still waiting for its tag keeps the step unfinished, so
          // the next scheduled sync runs it, and the pull, again (#746).
          // Recorded as done, it waited for the next full sync.
          if (releasePass && releasePass.missingTags > 0) failedSteps.add("releases");

          if (mirrored) {
            metadataState.components.releases = true;
            metadataUpdated = true;
            console.debug(
              `[Sync] Mirrored releases for ${repository.name} after sync`
            );
          }
        } catch (releaseError) {
          // Rate limited: fail the sync so the scheduler restores the row and
          // retries after the reset instead of running the next component (#437).
          if (isRateLimitError(releaseError)) throw releaseError;
          failedSteps.add("releases");
          problems.add("releases", releaseError);
          console.error(
            `[Sync] Failed to mirror releases for ${repository.name}: ${
              releaseError instanceof Error
                ? releaseError.message
                : String(releaseError)
            }`
          );
        }
      }

      // Milestones go first so the issues and pull requests passes below
      // can assign each item to its milestone (#460).
      // Copies of uploads (#682, #720), used by the passes below and the
      // sweep after them.
      const uploadsClient =
        mirrorOptions.mirrorUploads && withSource && runsIssueWriters ? ensureMetadataClient() : null;
      const issueUploads = uploadsClient ? await import("./issue-uploads") : null;
      const uploads =
        uploadsClient && issueUploads
          ? await issueUploads.createUploadCopier({
              config,
              octokit: sourceReaders ? null : uploadsClient,
              uploadsFrom: sourceReaders?.uploadsFrom,
              repository,
              giteaOwner: repoOwner,
              giteaRepoName: repoName,
            })
          : undefined;

      let milestoneIds: GiteaMilestoneIds | undefined;
      if (shouldMirrorMilestones) {
        const octokit = ensureMetadataClient();
        if (!octokit) {
          console.warn(
            `[Sync] Skipping milestone mirroring for ${repository.name}: Missing GitHub token`
          );
        } else {
          try {
            milestoneIds = await dependencies.mirrorGitRepoMilestonesToGitea({
              config,
              octokit,
              repository,
              giteaOwner: repoOwner,
              giteaRepoName: repoName,
            });
            metadataState.components.milestones = true;
            metadataUpdated = true;
            console.debug(
              `[Sync] Mirrored milestones for ${repository.name} after sync`
            );
          } catch (milestoneError) {
            // Rate limited: fail the sync so the scheduler restores the row and
            // retries after the reset instead of running the next component (#437).
            if (isRateLimitError(milestoneError)) throw milestoneError;
            failedSteps.add("other");
            problems.add("milestones", milestoneError);
            console.error(
              `[Sync] Failed to mirror milestones for ${repository.name}: ${
                milestoneError instanceof Error
                  ? milestoneError.message
                  : String(milestoneError)
              }`
            );
          }
        }
      }

      if (shouldMirrorIssuesThisRun) {
        const octokit = ensureMetadataClient();
        if (!octokit) {
          console.warn(
            `[Sync] Skipping issue mirroring for ${repository.name}: Missing GitHub token`
          );
        } else {
          try {
            const issuesCursor = await dependencies.mirrorGitRepoIssuesToGitea({
              config,
              octokit,
              milestoneIds,
              repository,
              giteaOwner: repoOwner,
              giteaRepoName: repoName,
              issueState: mirrorOptions.mirrorIssueState,
              includeComments: mirrorOptions.mirrorIssueComments,
              includeMedia: mirrorOptions.mirrorIssueMedia,
              uploads,
              syncCursor: metadataState.syncCursors.issues,
              passProgress: metadataState.passProgress.issues,
              onPassProgress: async (progress, cursor) => {
                metadataUpdated = true;
                await persistMetadataPassProgress(repository.id, metadataState, "issues", progress, cursor);
              },
            });
            if (issuesCursor) metadataState.syncCursors.issues = issuesCursor;
            metadataState.components.issues = true;
            metadataState.components.labels = true;
            metadataUpdated = true;
            console.debug(
              `[Sync] Mirrored issues for ${repository.name} after sync`
            );
          } catch (issueError) {
            // Rate limited: fail the sync so the scheduler restores the row and
            // retries after the reset instead of running the next component (#437).
            if (isRateLimitError(issueError)) throw issueError;
            failedSteps.add("issues");
            problems.add("issues", issueError);
            console.error(
              `[Sync] Failed to mirror issues for ${repository.name}: ${
                issueError instanceof Error
                  ? issueError.message
                  : String(issueError)
              }`
            );
          }
        }
      }

      // Copied comments and discussions link to the mirror by name: point
      // them here when they were written for another place, such as before
      // a move or a rename in Gitea (#700).
      const pointLinks =
        dependencies.pointLinksAtMirror ?? (await import("./mirror-links")).pointLinksAtMirror;
      if (
        runsIssueWriters &&
        await pointLinks({
          config,
          mirror: { owner: repoOwner, repo: repoName },
          state: metadataState,
          copiesLinks:
            withSource &&
            (repoIsGitHub || sourceReaders !== null) &&
            ((mirrorOptions.mirrorPullRequests && mirrorOptions.mirrorPullRequestComments) ||
              mirrorOptions.mirrorDiscussions),
        })
      ) {
        metadataUpdated = true;
      }

      if (shouldMirrorPullRequests) {
        const octokit = ensureMetadataClient();
        if (!octokit) {
          console.warn(
            `[Sync] Skipping pull request mirroring for ${repository.name}: Missing GitHub token`
          );
        } else {
          try {
            const pullRequestsCursor = await dependencies.mirrorGitRepoPullRequestsToGitea({
              config,
              octokit,
              milestoneIds,
              repository,
              giteaOwner: repoOwner,
              giteaRepoName: repoName,
              syncCursor: metadataState.syncCursors.pullRequests,
              passProgress: metadataState.passProgress.pullRequests,
              onPassProgress: async (progress, cursor) => {
                metadataUpdated = true;
                await persistMetadataPassProgress(repository.id, metadataState, "pullRequests", progress, cursor);
              },
              includeComments: mirrorOptions.mirrorPullRequestComments,
              uploads,
            });
            if (pullRequestsCursor) metadataState.syncCursors.pullRequests = pullRequestsCursor;
            metadataState.components.pullRequests = true;
            metadataUpdated = true;
            console.debug(
              `[Sync] Mirrored pull requests for ${repository.name} after sync`
            );
          } catch (prError) {
            // Rate limited: fail the sync so the scheduler restores the row and
            // retries after the reset instead of running the next component (#437).
            if (isRateLimitError(prError)) throw prError;
            failedSteps.add("pullRequests");
            problems.add("pull requests", prError);
            console.error(
              `[Sync] Failed to mirror pull requests for ${repository.name}: ${
                prError instanceof Error ? prError.message : String(prError)
              }`
            );
          }
        }
      }

      // Published GitHub security advisories, as issues (#561).
      if (mirrorOptions.mirrorSecurityAdvisories && withSource && runsOther) {
        const octokit = ensureOctokit();
        if (!octokit) {
          console.warn(
            `[Sync] Skipping security advisory mirroring for ${repository.name}: Missing GitHub token`
          );
        } else {
          try {
            const mirrorSecurityAdvisories =
              dependencies.mirrorSecurityAdvisoriesToGitea ??
              (await import("./security-advisories")).mirrorSecurityAdvisoriesToGitea;
            await mirrorSecurityAdvisories({
              config,
              octokit,
              repository,
              giteaOwner: repoOwner,
              giteaRepoName: repoName,
              uploads,
            });
            metadataState.components.securityAdvisories = true;
            metadataUpdated = true;
          } catch (advisoryError) {
            // Rate limited: fail the sync so the scheduler restores the row and
            // retries after the reset instead of running the next component (#437).
            if (isRateLimitError(advisoryError)) throw advisoryError;
            failedSteps.add("other");
            problems.add("security advisories", advisoryError);
            console.error(
              `[Sync] Failed to mirror security advisories for ${repository.name}: ${
                advisoryError instanceof Error ? advisoryError.message : String(advisoryError)
              }`
            );
          }
        }
      }

      // GitHub discussions, as issues (#632).
      if (mirrorOptions.mirrorDiscussions && withSource && runsDiscussions) {
        const octokit = ensureOctokit();
        if (!octokit) {
          console.warn(
            `[Sync] Skipping discussion mirroring for ${repository.fullName}: Missing GitHub token`
          );
        } else {
          try {
            const mirrorDiscussions =
              dependencies.mirrorDiscussionsToGitea ??
              (await import("./discussions")).mirrorDiscussionsToGitea;
            const discussions = await mirrorDiscussions({
              config,
              octokit,
              repository,
              giteaOwner: repoOwner,
              giteaRepoName: repoName,
              syncCursor: metadataState.syncCursors.discussions,
              uploads,
            });
            if (discussions.cursor) metadataState.syncCursors.discussions = discussions.cursor;
            metadataState.components.discussions = true;
            metadataUpdated = true;
          } catch (discussionError) {
            if (isRateLimitError(discussionError)) throw discussionError;
            failedSteps.add("discussions");
            problems.add("discussions", discussionError);
            console.error(
              `[Sync] Failed to mirror discussions for ${repository.fullName}: ${
                discussionError instanceof Error ? discussionError.message : String(discussionError)
              }`
            );
          }
        }
      }

      // Copies of GitHub uploads (#682): the passes above linked the ones
      // already copied; this copies the rest and records how far it got.
      if (uploads) {
        await uploads.sweep(metadataState);
        metadataUpdated = true;
      }

      // Container images from GitHub Packages (#633) or a GitLab project's
      // registry (#749).
      if (mirrorOptions.mirrorContainerImages && withSource && runsStep(plan, "images") && repoSourceKind === "gitlab") {
        if (repoSource) {
          try {
            const mirrorImages =
              dependencies.mirrorGitLabContainerImagesToGitea ??
              (await import("./container-images")).mirrorGitLabContainerImagesToGitea;
            await mirrorImages({
              config,
              connection: sourceConnectionFromSource(repoSource, { userId: config.userId }),
              project: repository.sourceRepoId || repository.fullName,
              repository,
              giteaOwner: repoOwner,
              giteaRepoName: repoName,
              imageOptions: mirrorOptions,
            });
          } catch (imageError) {
            if (isRateLimitError(imageError)) throw imageError;
            failedSteps.add("images");
            problems.add("container images", imageError);
            console.error(
              `[Container images] Failed to copy the container images of ${repository.fullName}: ${
                imageError instanceof Error ? imageError.message : String(imageError)
              }`
            );
          }
        }
      } else if (mirrorOptions.mirrorContainerImages && withSource && runsStep(plan, "images")) {
        const octokit = ensureOctokit();
        if (!octokit) {
          console.warn(
            `[Sync] Skipping container images for ${repository.fullName}: Missing GitHub token`
          );
        } else {
          try {
            const mirrorImages =
              dependencies.mirrorContainerImagesToGitea ??
              (await import("./container-images")).mirrorContainerImagesToGitea;
            await mirrorImages({
              config,
              octokit,
              repository,
              giteaOwner: repoOwner,
              giteaRepoName: repoName,
              imageOptions: mirrorOptions,
            });
          } catch (imageError) {
            if (isRateLimitError(imageError)) throw imageError;
            failedSteps.add("images");
            problems.add("container images", imageError);
            console.error(
              `[Container images] Failed to copy the container images of ${repository.fullName}: ${
                imageError instanceof Error ? imageError.message : String(imageError)
              }`
            );
          }
        }
      }

      if (shouldMirrorLabels) {
        const octokit = ensureMetadataClient();
        if (!octokit) {
          console.warn(
            `[Sync] Skipping label mirroring for ${repository.name}: Missing GitHub token`
          );
        } else {
          try {
            await dependencies.mirrorGitRepoLabelsToGitea({
              config,
              octokit,
              repository,
              giteaOwner: repoOwner,
              giteaRepoName: repoName,
            });
            metadataState.components.labels = true;
            metadataUpdated = true;
            console.debug(
              `[Sync] Mirrored labels for ${repository.name} after sync`
            );
          } catch (labelError) {
            // Rate limited: fail the sync so the scheduler restores the row and
            // retries after the reset instead of running the next component (#437).
            if (isRateLimitError(labelError)) throw labelError;
            failedSteps.add("other");
            problems.add("labels", labelError);
            console.error(
              `[Sync] Failed to mirror labels for ${repository.name}: ${
                labelError instanceof Error
                  ? labelError.message
                  : String(labelError)
              }`
            );
          }
        }
      }

      if (metadataUpdated) {
        metadataState.lastSyncedAt = new Date().toISOString();
      }

      // What this sync covered, for the next scheduled run (#740).
      const ranSteps = SYNC_STEPS.filter((step) => runsStep(plan, step));
      metadataState.changeDetection = recordSyncedSteps(metadataState.changeDetection, {
        optionsKey: syncOptionsKey({
          config,
          options: mirrorOptions,
          location: `${repoOwner}/${repoName}`,
          mirrorOverrides: repository.mirrorOverrides,
        }),
        startedAt: syncStartedAt,
        succeeded: ranSteps.filter((step) => !failedSteps.has(step)),
        failed: failedSteps,
        signals: plan?.signals,
      });

      const problem = problems.message();

      // Mark repo as "synced" in DB, unless cleanup archived it. The documented
      // contract (AutomationSettings.tsx: "Archive ... disables automatic
      // syncs ... use Sync on the Repositories page to refresh") means a manual Sync
      // of an archived repo must NOT re-enroll it into the scheduler's
      // auto-sync pool (which selects mirrored/synced/failed/pending) nor
      // clear the archived errorMessage annotation shown in the UI; it still
      // records lastMirrored and the (possibly corrected) mirroredLocation.
      await db
        .update(repositories)
        .set({
          status: startedArchived
            ? repoStatusEnum.parse("archived")
            : repoStatusEnum.parse("synced"),
          updatedAt: new Date(),
          lastMirrored: new Date(),
          ...(startedArchived ? {} : { errorMessage: problem }),
          mirroredLocation: `${repoOwner}/${repoName}`,
          metadata: serializeRepositoryMetadataState(metadataState),
          // From the GET that resolved the target, so before this sync's
          // fetch: the size lags one sync and costs no request.
          ...destinationSizeColumns(repoInfo),
        })
        .where(eq(repositories.id, repository.id!));

      await createMirrorJob({
        userId: config.userId,
        repositoryId: repository.id,
        repositoryName: repository.name,
        ...(response
          ? {
              kind: "sync" as const,
              message: `Sync requested for repository: ${repository.name}`,
              details: `Mirror sync was requested for ${repoOwner}/${repoName}.`,
            }
          : {
              // A scheduled sync of what changed, without a push (#740).
              kind: "sync-no-push" as const,
              message: `Synced ${describeSyncSteps(ranSteps)} for repository: ${repository.name}`,
              details: `No push since the last sync, so ${repoOwner}/${repoName} was not asked to pull.`,
            }),
        ...(problem ? { status: "warning" as const, details: problem } : { status: "synced" as const }),
      });
      if (problem) notifyPartsLeftOut(config.userId, repository, problem);

      console.debug(
        response
          ? `[Sync] Mirror sync requested for repository ${repository.name}`
          : `[Sync] Synced ${describeSyncSteps(ranSteps)} for ${repository.name}, no pull needed`
      );
      return response ? response.data : { pulled: false, steps: ranSteps };
    } catch (syncError) {
      if (syncError instanceof HttpError && syncError.status === 400) {
        // Handle specific mirror-sync errors
        const errorMessage = syncError.response?.toLowerCase() || "";
        if (errorMessage.includes("not a mirror")) {
          // Update status to indicate this specific error
          await db
            .update(repositories)
            .set(syncFailureUpdate(startedArchived, MIRROR_RECORD_MISSING))
            .where(eq(repositories.id, repository.id!));

          await createMirrorJob({
            kind: "sync",
            userId: config.userId,
            repositoryId: repository.id,
            repositoryName: repository.name,
            message: `Sync failed: ${repository.name} is not a mirror`,
            details: MIRROR_RECORD_MISSING,
            status: "failed",
          });
        }
      } else if (syncError instanceof HttpError && syncError.status === 405) {
        // Gitea returns HTTP 405 (with an empty body) when the repository is not
        // a pull-mirror in its database — e.g. Gitea auto-disabled the mirror or
        // the repo lost its mirror state after a manual edit.
        const actionableMessage =
          `Gitea reports this repository is not a pull mirror (HTTP 405). ` +
          `In Gitea check Settings → Mirror Settings; if the mirror section is ` +
          `missing, delete the repository in Gitea and re-mirror it from gitea-mirror.`;

        await db
          .update(repositories)
          .set(syncFailureUpdate(startedArchived, actionableMessage))
          .where(eq(repositories.id, repository.id!));

        await createMirrorJob({
          kind: "sync",
          userId: config.userId,
          repositoryId: repository.id,
          repositoryName: repository.name,
          message: `Sync failed: ${repository.name} is not a pull mirror in Gitea (HTTP 405)`,
          details: actionableMessage,
          status: "failed",
        });
      }
      throw syncError;
    }
  } catch (error) {
    if (isRateLimitError(error)) {
      // Not a failure: the repository goes back to where it was (#660).
      await recordRateLimitPause({ userId: config.userId, repository, action: "sync", error });
      throw error;
    }

    console.error(`[Sync] Error while syncing repository ${repository.name}:`, error);

    // Update repo with error status
    await db
      .update(repositories)
      .set(
        syncFailureUpdate(
          startedArchived,
          error instanceof Error ? error.message : "Unknown error"
        )
      )
      .where(eq(repositories.id, repository.id!));

    if (config.userId && repository.id && repository.name) {
      await createMirrorJob({
        kind: "sync",
        userId: config.userId,
        repositoryId: repository.id,
        repositoryName: repository.name,
        message: `Failed to sync repository: ${repository.name}`,
        details: error instanceof Error ? error.message : "Unknown error",
        status: "failed",
      });
    }

    throw error;
  } finally {
    release();
  }
}

/**
 * Sequential organization creation to avoid race conditions
 */
export async function createOrganizationsSequentially({
  config,
  orgNames,
}: {
  config: Partial<Config>;
  orgNames: string[];
}): Promise<Map<string, number>> {
  const orgIdMap = new Map<string, number>();
  
  for (const orgName of orgNames) {
    try {
      const orgId = await getOrCreateGiteaOrgEnhanced({
        orgName,
        config,
        maxRetries: 3,
        retryDelay: 100,
      });
      orgIdMap.set(orgName, orgId);
    } catch (error) {
      console.error(`Failed to create organization ${orgName}:`, error);
      // Continue with other organizations
    }
  }
  
  return orgIdMap;
}


import { usesPushEngine } from "./destination-connection";
import { ensureRepositoryOnConfiguredDestination } from "./destination-relink";
import {
  repoStatusEnum,
  type RepositoryVisibility,
  type RepoStatus,
} from "@/types/Repository";
import { membershipRoleEnum } from "@/types/organizations";
import { Octokit } from "@octokit/rest";
import type { Config } from "@/types/config";
import type { IssueStateFilter, Organization, ReleaseType, Repository } from "./db/schema";
import { httpPost, httpGet, httpDelete, httpPut, httpPatch, httpRequest } from "./http-client";
import { withMigrateRejectionReason } from "./utils/migrate-error";
import { createMirrorJob } from "./helpers";
import { recordRateLimitPause } from "./rate-limit-pause";
import { applyIssueMediaOption, stripIssueMedia } from "./utils/issue-media";
import { db, organizations, repositories } from "./db";
import { eq, and, ne, sql } from "drizzle-orm";
import { decryptConfigTokens } from "./utils/config-encryption";
import { normalizeStarredReposMode, usesStarredDestination } from "./utils/starred-destination";
import { formatDateShort } from "./utils";
import { buildSourceAuthPayload } from "./utils/mirror-source-auth";
import {
  assertRepositoryMatchesConnectedSource,
  resolveSourceConnection,
  sourceConnectionFromSource,
} from "./source-providers";
import { GiteaSourceProvider } from "./source-providers/gitea-source";
import { GiteeSourceProvider } from "./source-providers/gitee-source";
import { SOURCE_PROVIDER_LABELS, getRepositorySource, normalizeSourceProviderKind, sourceKindSupportsIssues } from "./source-providers/kinds";
import { destinationOwnerName } from "./destination-owner-name";
import { mirrorOwnerPart, ownerAddedName, shouldAddOwner } from "./mirror-name";
import type { SourceConnection, SourceRelease } from "./source-providers/types";
import {
  findSourceForOrganization,
  findSourceForRepository,
  isGitHubAppSource,
  listSources,
  sourceAccessToken,
} from "./sources";
import { triggerAllReleasesRemovedNotification } from "./notification-service";
import {
  RATE_LIMIT_FAST_FAIL_THRESHOLD_SECONDS,
  RateLimitPausedError,
  isRateLimitError,
  markRateLimited,
  rateLimitGateKey,
  rateLimitResetFromResponse,
  waitForRateLimitGate,
} from "./rate-limit-gate";
import { assertMirrorCredentialUpdateSupported } from "./gitea-mirror-credentials";
import { guardedFetch, OutboundUrlError } from "./utils/outbound-url";
import {
  DownloadLimitError,
  downloadWithLimits,
  type BoundedDownload,
  type DownloadLimits,
} from "./utils/bounded-download";
import { multipartFileBody, type MultipartFileBody } from "./utils/multipart-file-body";
import { createReleaseAssetDir } from "./utils/release-asset-files";
import { withRepositoryLog } from "./log-context";
import { settledRepositoryStatus } from "./settled-status";
import {
  createIssueCommentsLoader,
  createPullRequestDetailsLoader,
  type PullRequestDetails,
} from "./github-graphql-details";
import { rm } from "node:fs/promises";
import path from "node:path";
import { persistMetadataPassProgress, savePassProgressRegularly } from "./metadata-progress-store";
import { trackPassProgress } from "./pass-progress";
import { mirrorSecurityAdvisoriesToGitea } from "./security-advisories";
import { mirrorDiscussionsToGitea } from "./discussions";
import { mirrorContainerImagesToGitea, mirrorGitLabContainerImagesToGitea } from "./container-images";
// Re-exported so the sync path's dependency bag can carry it like the other metadata steps.
export { mirrorSecurityAdvisoriesToGitea, mirrorDiscussionsToGitea, mirrorContainerImagesToGitea, mirrorGitLabContainerImagesToGitea };
import { summarizeReleaseAssets } from "./repository-storage";
import { recordReleaseAssetStorage } from "./repository-storage-store";
import { listDestinationPages, listDestinationReleases } from "./destination-listing";
import { loadDestinationLabels } from "./destination-labels";
import { readDestinationIssues } from "./destination-issue-index";
import { pointLinksAtMirror } from "./mirror-links";
export { pointLinksAtMirror };
import {
  buildPullRequestCommentEntries,
  mirroredCommentKeys,
  type ReviewComment,
  type TimelineEvent,
} from "./pull-request-comments";
import { createUploadCopier, gitLabUploadSource, giteaUploadSource, type UploadCopier, type UploadSource } from "./issue-uploads";
import { createGiteaMetadataClient, metadataSourceName } from "./source-providers/gitea-metadata";
import { sourceIssueComments } from "./source-providers/metadata-client";
import { createGitLabMetadataClient } from "./source-providers/gitlab-metadata";
import {
  advanceMetadataSyncCursor,
  buildPassProgress,
  classifyPassItem,
  parseRepositoryMetadataState,
  planMetadataPassWithProgress,
  serializeRepositoryMetadataState,
  type MetadataPassProgress,
  type MetadataSyncCursor,
} from "./metadata-state";
import {
  capRetryWaits,
  describeRetryWait,
  isRetryDue,
  MAX_RETRY_WAITS,
  noteRetryFailure,
  type RetryWaits,
} from "./retry-wait";
import {
  compileReleaseTagPattern,
  compileReleaseTagPatterns,
  normalizePrereleaseAssetLimit,
  normalizePrereleaseLimit,
  normalizeReleaseAssetLimit,
  normalizeReleaseLimit,
  normalizeReleaseTagPatterns,
  normalizeReleaseType,
  releaseMatchesTagFilters,
  releaseMatchesType,
  releaseScanLimit,
  releasesWithAssets,
  selectReleases,
  resolveMirrorOptionsForRepository,
  resolveOrganizationSkipForks,
  type ResolvedMirrorOptions,
} from "./utils/mirror-overrides";
import { repositoryDestinationColumns } from "./repo-utils";
import { resolveDestinationIdentity } from "./destination-connection";
import { withKeyedLock } from "./utils/keyed-mutex";
import { claimRepositoryForInFlightWork } from "./utils/repo-status-claim";
import { holdInFlight, isHeldInFlight } from "./in-flight-work";
import { IN_FLIGHT_SKIP, type InFlightSkip, wasSkippedAsInFlight } from "./utils/in-flight-skip";
import { withRequestLog } from "./utils/request-log";
import { isMigrateCutOff, waitForGiteaImport } from "./gitea-import-wait";
import { checkSourcePrivacy } from "./source-visibility";
import { sourceTokenVersion } from "./mirror-token-version";
import { notifyPartsLeftOut, PartProblems } from "./partial-sync";
import type { GiteaRepoInfo } from "./gitea-enhanced";
import { formatLogTime } from "@/lib/log-time";
import { destinationMirrorInterval } from "./destination-schedule";

/**
 * Run the release mirror for one repository through whichever source it came
 * from (#440).
 *
 * GitHub goes through the Octokit path, Gitea and Forgejo through the source
 * instance's REST API with that instance's own credentials. Any other source
 * (GitLab today) has no release listing, so the caller logs and moves on;
 * `resolveMirrorOptions` already keeps the switch off for it, this is the
 * belt to that braces.
 *
 * Returns true when a release pass actually ran.
 */
export async function mirrorRepositoryReleases({
  config,
  repository,
  sourceConnection,
  sourceToken,
  octokit,
  giteaOwner,
  giteaRepoName,
  releaseLimit,
  releaseAssetLimit,
  prereleaseLimit,
  prereleaseAssetLimit,
  releaseType,
  releaseIncludeTags,
  releaseExcludeTags,
}: {
  config: Partial<Config>;
  repository: Repository;
  sourceConnection: SourceConnection;
  /** Decrypted token of the repository's own source row. */
  sourceToken: string;
  /** Only used for a GitHub source; null means no client could be built. */
  octokit: Octokit | null;
  giteaOwner: string;
  giteaRepoName: string;
  releaseLimit?: number;
  releaseAssetLimit?: number | null;
  prereleaseLimit?: number | null;
  prereleaseAssetLimit?: number | null;
  releaseType?: ReleaseType;
  releaseIncludeTags?: string[];
  releaseExcludeTags?: string[];
}): Promise<boolean> {
  if (sourceConnection.provider === "github") {
    if (!octokit) {
      console.warn(
        `[Releases] Skipping release mirroring for ${repository.name}: no GitHub client for its source`
      );
      return false;
    }
    await mirrorGitHubReleasesToGitea({
      config,
      octokit,
      repository,
      sourceToken,
      giteaOwner,
      giteaRepoName,
      releaseLimit,
      releaseAssetLimit,
      prereleaseLimit,
      prereleaseAssetLimit,
      releaseType,
      releaseIncludeTags,
      releaseExcludeTags,
    });
    return true;
  }

  if (sourceConnection.provider === "gitea") {
    await mirrorGiteaSourceReleasesToGitea({
      config,
      repository,
      connection: { ...sourceConnection, token: sourceToken },
      giteaOwner,
      giteaRepoName,
      releaseLimit,
      releaseAssetLimit,
      prereleaseLimit,
      prereleaseAssetLimit,
      releaseType,
      releaseIncludeTags,
      releaseExcludeTags,
    });
    return true;
  }

  if (sourceConnection.provider === "gitee") {
    await mirrorGiteeSourceReleasesToGitea({
      config,
      repository,
      connection: { ...sourceConnection, token: sourceToken },
      giteaOwner,
      giteaRepoName,
      releaseLimit,
      releaseAssetLimit,
      prereleaseLimit,
      prereleaseAssetLimit,
      releaseType,
      releaseIncludeTags,
      releaseExcludeTags,
    });
    return true;
  }

  console.warn(
    `[Releases] Skipping release mirroring for ${repository.name}: ${
      SOURCE_PROVIDER_LABELS[sourceConnection.provider]
    } sources cannot list releases`
  );
  return false;
}

/**
 * Helper function to get organization configuration including destination override
 */
export const getOrganizationConfig = async ({
  orgName,
  userId,
}: {
  orgName: string;
  userId: string;
}): Promise<Organization | null> => {
  try {
    const result = await db
      .select()
      .from(organizations)
      .where(and(eq(organizations.name, orgName), eq(organizations.userId, userId)))
      .limit(1);

    if (!result[0]) {
      return null;
    }

    // Validate and cast the membershipRole to ensure type safety
    const rawOrg = result[0];
    const membershipRole = membershipRoleEnum.parse(rawOrg.membershipRole);
    const status = repoStatusEnum.parse(rawOrg.status);

    return {
      ...rawOrg,
      membershipRole,
      status,
    } as Organization;
  } catch (error) {
    console.error(`Error fetching organization config for ${orgName}:`, error);
    return null;
  }
};

/**
 * True for a repository of a Git URL source that sits in a folder, like
 * `gist.github.com/<user>/<id>`. Such a source has no account of its own, so
 * none of its repositories is the user's own, and preserve keeps the folder
 * as the owner (#764). One at the root of the host has only the host name
 * standing in for an owner, and stays with the default owner.
 */
export function isGitUrlRepositoryInFolder(
  repository: Pick<Repository, "owner" | "sourceProvider" | "sourceUrl">
): boolean {
  const source = getRepositorySource(repository);
  if (source.provider !== "git") return false;
  const owner = repository.owner.trim().toLowerCase();
  if (!owner) return false;
  try {
    return owner !== new URL(source.url).hostname.toLowerCase();
  } catch {
    return true;
  }
}

/**
 * Enhanced async version of getGiteaRepoOwner that supports organization overrides
 */
export const getGiteaRepoOwnerAsync = async ({
  config,
  repository,
  sourceUsername,
}: {
  config: Partial<Config>;
  repository: Repository;
  /** Account name of the repository's own source, when already resolved. */
  sourceUsername?: string;
}): Promise<string> => {
  if (!config.githubConfig || !config.giteaConfig) {
    throw new Error("GitHub or Gitea config is required.");
  }

  if (!config.giteaConfig.defaultOwner) {
    throw new Error("Gitea username is required.");
  }

  if (!config.userId) {
    throw new Error("User ID is required for organization overrides.");
  }

  // The organization override is the only tier that needs a database read,
  // and only when the starred mode or a repository override has not already
  // decided. Everything else is shared with `resolveDestinationOwner` below,
  // which the repositories list uses to filter by the real destination
  // without one query per row.
  const starredPlacement = usesStarredDestination(repository, config.githubConfig.starredReposMode);
  let organizationDestination: string | undefined;
  if (!starredPlacement && !repository.destinationOrg && repository.organization) {
    const orgConfig = await getOrganizationConfig({
      orgName: repository.organization,
      userId: config.userId,
    });
    organizationDestination = orgConfig?.destinationOrg ?? undefined;
  }

  const owner = resolveDestinationOwner({
    config,
    repository,
    organizationDestination,
    sourceUsername,
  });

  // Logged here rather than in the resolver, which the repositories list
  // runs for every row on every load.
  if (!starredPlacement && repository.destinationOrg) {
    console.debug(`Using repository override: ${repository.fullName} -> ${repository.destinationOrg}`);
  } else if (organizationDestination) {
    console.debug(`Using organization override: ${repository.organization} -> ${organizationDestination}`);
  }

  return owner;
};

export const getGiteaRepoOwner = ({
  config,
  repository,
  sourceUsername,
}: {
  config: Partial<Config>;
  repository: Repository;
  /** Account name of the repository's own source, when already resolved. */
  sourceUsername?: string;
}): string => {
  if (!config.githubConfig || !config.giteaConfig) {
    throw new Error("GitHub or Gitea config is required.");
  }

  if (!config.giteaConfig.defaultOwner) {
    throw new Error("Gitea username is required.");
  }

  // A source's owner or organization name, as the destination can have it (#771).
  const fromSource = (name: string) =>
    destinationOwnerName(name, config.giteaConfig!.provider, config.giteaConfig!.defaultOwner);

  // Starred repositories have their own placement unless they follow the
  // strategy like everything else (#551).
  if (usesStarredDestination(repository, config.githubConfig.starredReposMode)) {
    const starredReposMode = config.githubConfig.starredReposMode || "dedicated-org";
    if (starredReposMode === "preserve-owner") {
      return fromSource(repository.organization || repository.owner);
    }
    return config.githubConfig.starredReposOrg || "starred";
  }

  // Get the mirror strategy - use preserveOrgStructure for backward compatibility
  const mirrorStrategy = config.githubConfig.mirrorStrategy || 
    (config.giteaConfig.preserveOrgStructure ? "preserve" : "flat-user");
  // The account the repository's own source belongs to. Callers that
  // resolved the source row pass its username; everyone else keeps the
  // configured owner.
  const configuredGitHubOwner = (
    sourceUsername ??
    config.githubConfig.owner ??
    (config.githubConfig as typeof config.githubConfig & { username?: string }).username ??
    ""
  )
    .trim()
    .toLowerCase();

  switch (mirrorStrategy) {
    case "preserve":
      // Keep GitHub structure:
      // - org repos stay in the same org
      // - personal repos owned by other users keep their source owner namespace
      // - personal repos owned by the configured account go to defaultOwner,
      //   or keep their owner's name too with ownReposInOrg (#752)
      if (repository.organization) {
        return fromSource(repository.organization);
      }

      const normalizedRepoOwner = repository.owner.trim().toLowerCase();
      if (normalizedRepoOwner === config.giteaConfig.defaultOwner.trim().toLowerCase()) {
        return config.giteaConfig.defaultOwner;
      }
      if (
        normalizedRepoOwner &&
        (config.githubConfig.ownReposInOrg === true ||
          isGitUrlRepositoryInFolder(repository) ||
          (configuredGitHubOwner && normalizedRepoOwner !== configuredGitHubOwner))
      ) {
        return fromSource(repository.owner);
      }

      // Personal repos from the configured GitHub account go to the configured default owner
      return config.giteaConfig.defaultOwner;

    case "single-org":
      // All non-starred repos go to the destination organization
      if (config.giteaConfig.organization) {
        return config.giteaConfig.organization;
      }
      // Fallback to username if no organization specified
      return config.giteaConfig.defaultOwner;

    case "flat-user":
      // All non-starred repos go under the user account
      return config.giteaConfig.defaultOwner;

    case "mixed":
      // Mixed mode: personal repos to single org, organization repos preserve structure
      if (repository.organization) {
        // Organization repos preserve their structure
        return fromSource(repository.organization);
      }
      // Personal repos go to configured organization (same as single-org)
      if (config.giteaConfig.organization) {
        return config.giteaConfig.organization;
      }
      // Fallback to username if no organization specified
      return config.giteaConfig.defaultOwner;

    default:
      // Default fallback
      return config.giteaConfig.defaultOwner;
  }
};

/**
 * Resolve the destination owner with the same precedence the mirror uses:
 * starred mode > repository override > organization override > strategy.
 *
 * The organization override is passed in rather than fetched so callers that
 * already hold the organization rows (the repositories list) can resolve many
 * repositories without a database round-trip per row.
 */
export const resolveDestinationOwner = ({
  config,
  repository,
  organizationDestination,
  sourceUsername,
}: {
  config: Partial<Config>;
  repository: Repository;
  organizationDestination?: string | null;
  /** Account name of the repository's own source, when already resolved. */
  sourceUsername?: string;
}): string => {
  if (!config.githubConfig || !config.giteaConfig) {
    throw new Error("GitHub or Gitea config is required.");
  }

  if (!config.giteaConfig.defaultOwner) {
    throw new Error("Gitea username is required.");
  }

  if (usesStarredDestination(repository, config.githubConfig.starredReposMode)) {
    const starredReposMode = config.githubConfig.starredReposMode || "dedicated-org";
    if (starredReposMode === "preserve-owner") {
      return destinationOwnerName(
        repository.organization || repository.owner,
        config.giteaConfig.provider,
        config.giteaConfig.defaultOwner
      );
    }
    return config.githubConfig.starredReposOrg || "starred";
  }

  if (repository.destinationOrg) {
    return repository.destinationOrg;
  }

  if (repository.organization && organizationDestination) {
    return organizationDestination;
  }

  return getGiteaRepoOwner({ config, repository, sourceUsername });
};

export const isRepoPresentInGitea = async ({
  config,
  owner,
  repoName,
}: {
  config: Partial<Config>;
  owner: string;
  repoName: string;
}): Promise<boolean> => {
  try {
    if (!config.giteaConfig?.url || !config.giteaConfig?.token) {
      throw new Error("Gitea config is required.");
    }

    // Decrypt config tokens for API usage
    const decryptedConfig = decryptConfigTokens(config as Config);

    // Check if the repository exists at the specified owner location
    const response = await guardedFetch(
      `${config.giteaConfig.url}/api/v1/repos/${owner}/${repoName}`,
      {
        headers: {
          Authorization: `token ${decryptedConfig.giteaConfig.token}`,
        },
      },
      { checkFirstHop: false }
    );

    return response.ok;
  } catch (error) {
    console.error("Error checking if repo exists in Gitea:", error);
    return false;
  }
};

/**
 * Check if a repository is currently being mirrored (in-progress state in database)
 * This prevents race conditions where multiple concurrent operations try to mirror the same repo
 */
export const isRepoCurrentlyMirroring = async ({
  config,
  repoName,
  expectedLocation,
}: {
  config: Partial<Config>;
  repoName: string;
  expectedLocation?: string; // Format: "owner/repo"
}): Promise<boolean> => {
  try {
    if (!config.userId) {
      return false;
    }

    const { or } = await import("drizzle-orm");

    // Check database for any repository with "mirroring" or "syncing" status
    const inProgressRepos = await db
      .select()
      .from(repositories)
      .where(
        and(
          eq(repositories.userId, config.userId),
          eq(repositories.name, repoName),
          // Check for in-progress statuses
          or(
            eq(repositories.status, "mirroring"),
            eq(repositories.status, "syncing")
          )
        )
      );

    if (inProgressRepos.length > 0) {
      // Check if any of the in-progress repos are stale (stuck for > 2 hours)
      const TWO_HOURS_MS = 2 * 60 * 60 * 1000;
      const now = new Date().getTime();

      const activeRepos = inProgressRepos.filter((repo) => {
        if (isHeldInFlight(repo.id)) return true; // Still being worked on (#867)
        if (!repo.updatedAt) return true; // No timestamp, assume active
        const updatedTime = new Date(repo.updatedAt).getTime();
        const isStale = (now - updatedTime) > TWO_HOURS_MS;

        if (isStale) {
          console.warn(
            `[Idempotency] Repository ${repo.name} has been in "${repo.status}" status for over 2 hours. ` +
            `Considering it stale and allowing retry.`
          );
        }

        return !isStale;
      });

      if (activeRepos.length === 0) {
        console.log(
          `[Idempotency] All in-progress operations for ${repoName} are stale (>2h). Allowing retry.`
        );
        return false;
      }

      // If we have an expected location, verify it matches
      if (expectedLocation) {
        const matchingRepo = activeRepos.find(
          (repo) => repo.mirroredLocation === expectedLocation
        );
        if (matchingRepo) {
          console.log(
            `[Idempotency] Repository ${repoName} is already being mirrored at ${expectedLocation}`
          );
          return true;
        }
      } else {
        console.log(
          `[Idempotency] Repository ${repoName} is already being mirrored (${activeRepos.length} in-progress operations found)`
        );
        return true;
      }
    }

    return false;
  } catch (error) {
    console.error("Error checking if repo is currently mirroring:", error);
    console.error("Error details:", error);
    return false;
  }
};

/**
 * Helper function to check if a repository exists in Gitea.
 * First checks the recorded mirroredLocation, then falls back to the expected location.
 */
export const checkRepoLocation = async ({
  config,
  repository,
  expectedOwner,
}: {
  config: Partial<Config>;
  repository: Repository;
  expectedOwner: string;
}): Promise<{ present: boolean; actualOwner: string }> => {
  // First check if we have a recorded mirroredLocation and if the repo exists there
  if (
    repository.mirroredLocation &&
    repository.mirroredLocation.trim() !== ""
  ) {
    // The recorded name too: a starred repository may be mirrored under another.
    const [mirroredOwner, mirroredName] = repository.mirroredLocation.split("/");
    if (mirroredOwner) {
      const mirroredPresent = await isRepoPresentInGitea({
        config,
        owner: mirroredOwner,
        repoName: mirroredName || repository.name,
      });

      if (mirroredPresent) {
        console.debug(
          `Repository found at recorded mirrored location: ${repository.mirroredLocation}`
        );
        return { present: true, actualOwner: mirroredOwner };
      }
    }
  }

  // If not found at the recorded location, check the expected location
  const present = await isRepoPresentInGitea({
    config,
    owner: expectedOwner,
    repoName: repository.name,
  });

  if (present) {
    return { present: true, actualOwner: expectedOwner };
  }

  // Repository not found at any location
  return { present: false, actualOwner: expectedOwner };
};

/**
 * Gitea and Forgejo accept topics of up to 35 characters, GitHub of up to 50.
 * One longer topic makes them refuse the whole list.
 */
const GITEA_MAX_TOPIC_LENGTH = 35;

const sanitizeTopicForGitea = (topic: string): string =>
  topic
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-+/, "")
    .replace(/-+$/, "");

const normalizeTopicsForGitea = (
  topics: string[],
  topicPrefix?: string
): string[] => {
  const normalizedPrefix = topicPrefix ? sanitizeTopicForGitea(topicPrefix) : "";
  const transformedTopics = topics
    .map((topic) => sanitizeTopicForGitea(topic))
    .filter((topic) => topic.length > 0)
    .map((topic) => (normalizedPrefix ? `${normalizedPrefix}-${topic}` : topic));

  return [...new Set(transformedTopics)];
};

/** The concurrency last noted per user and kind, so the note is not repeated. */
const notedMetadataConcurrency = new Map<string, number>();

/**
 * Say once that issues or pull requests are created in parallel and may land
 * out of order, and again only when the setting changes. It used to be a
 * warning on every repository's pass, for the default setting (#607).
 */
export function noteMetadataConcurrency(
  userId: string | null | undefined,
  kind: "issues" | "pull requests",
  limit: number,
): void {
  const key = `${userId ?? ""}:${kind}`;
  if (notedMetadataConcurrency.get(key) === limit) return;
  notedMetadataConcurrency.set(key, limit);
  if (limit <= 1) return;
  const variable = kind === "issues" ? "MIRROR_ISSUE_CONCURRENCY" : "MIRROR_PULL_REQUEST_CONCURRENCY";
  console.log(
    `[Metadata] Mirroring up to ${limit} ${kind} at a time, so Gitea may number them out of order. Set ${variable}=1 to keep the source order.`
  );
}

const getSourceRepositoryCoordinates = (repository: Repository) => {
  const delimiterIndex = repository.fullName.indexOf("/");
  if (
    delimiterIndex > 0 &&
    delimiterIndex < repository.fullName.length - 1
  ) {
    return {
      owner: repository.fullName.slice(0, delimiterIndex),
      repo: repository.fullName.slice(delimiterIndex + 1),
    };
  }

  return {
    owner: repository.owner,
    repo: repository.name,
  };
};

type GitHubRepositoryMetadata = {
  description: string | null;
  /** Null when the payload carried no usable topic list. */
  topics: string[] | null;
};

/**
 * Fetch the upstream description and topics in one call.
 * `GET /repos/{owner}/{repo}` carries both, and the client's ETag layer (see
 * createGitHubClient) turns the per-sync re-check into a rate-limit-free 304
 * whenever nothing changed upstream. "not-found" means GitHub answered 404:
 * the repository was deleted, or the token can no longer see it.
 */
const fetchGitHubRepositoryMetadata = async ({
  octokit,
  repository,
}: {
  octokit: Octokit;
  repository: Repository;
}): Promise<GitHubRepositoryMetadata | "not-found" | null> => {
  const { owner, repo } = getSourceRepositoryCoordinates(repository);

  try {
    const response = await octokit.request("GET /repos/{owner}/{repo}", {
      owner,
      repo,
      headers: {
        Accept: "application/vnd.github+json",
      },
    });

    const data = response.data as { description?: unknown; topics?: unknown };
    const description =
      typeof data.description === "string" ? data.description : null;
    const topics = Array.isArray(data.topics)
      ? data.topics.filter((topic): topic is string => typeof topic === "string")
      : null;

    if (topics === null) {
      console.warn(
        `[Metadata] Unexpected topics payload for ${repository.fullName}; topic sync will be skipped.`
      );
    }

    return { description, topics };
  } catch (error) {
    if ((error as { status?: unknown })?.status === 404) return "not-found";
    console.warn(
      `[Metadata] Failed to fetch repository metadata from GitHub for ${repository.fullName}: ${
        error instanceof Error ? error.message : String(error)
      }`
    );
    return null;
  }
};

/** Order-insensitive, case-insensitive topic list comparison. */
const sameTopicSet = (a: string[], b: string[]): boolean => {
  if (a.length !== b.length) return false;
  const sortedA = a.map((topic) => topic.toLowerCase()).sort();
  const sortedB = b.map((topic) => topic.toLowerCase()).sort();
  return sortedA.every((topic, index) => topic === sortedB[index]);
};

/**
 * Bring the Gitea repository's description and topics in line with GitHub.
 *
 * Runs after migration and on every sync. GitHub is authoritative whenever it
 * can be reached; the stored `repository.description` is only a fallback (no
 * token, or a transient GitHub failure), and an empty fallback is never
 * written so a blip upstream cannot wipe a description Gitea already has.
 * A refreshed description is written back to the local row so the UI and any
 * token-less path see the same value Gitea does.
 *
 * `current` is what Gitea holds right now, for callers that already fetched
 * the repo. Values that already match are not rewritten.
 *
 * Every step degrades to a warning: metadata must never fail a mirror run.
 */
export const syncRepositoryMetadataToGitea = async ({
  config,
  octokit,
  repository,
  giteaOwner,
  giteaRepoName,
  giteaToken,
  current,
}: {
  config: Partial<Config>;
  /** Null when no GitHub token is available. */
  octokit: Octokit | null;
  repository: Repository;
  giteaOwner: string;
  giteaRepoName: string;
  giteaToken: string;
  current?: { description?: string | null; topics?: string[] | null } | null;
}): Promise<{ sourceNotFound: boolean }> => {
  const giteaBaseUrl = config.giteaConfig?.url;
  if (!giteaBaseUrl) {
    return { sourceNotFound: false };
  }

  const target = `${giteaOwner}/${giteaRepoName}`;
  const repoApiUrl = `${giteaBaseUrl}/api/v1/repos/${target}`;
  const authHeaders = {
    Authorization: `token ${giteaToken}`,
  };

  const fetched = octokit
    ? await fetchGitHubRepositoryMetadata({ octokit, repository })
    : null;
  // Gone from GitHub (or out of the token's reach): leave Gitea as it is and
  // tell the caller, which skips the rest of the metadata (#608).
  if (fetched === "not-found") {
    return { sourceNotFound: true };
  }
  const upstream = fetched;

  const storedDescription = repository.description ?? null;
  const description =
    (upstream ? upstream.description : storedDescription)?.trim() || "";

  if (upstream && repository.id && upstream.description !== storedDescription) {
    try {
      await db
        .update(repositories)
        .set({ description: upstream.description, updatedAt: new Date() })
        .where(eq(repositories.id, repository.id));
    } catch (error) {
      console.warn(
        `[Metadata] Failed to store the refreshed description for ${repository.fullName}: ${
          error instanceof Error ? error.message : String(error)
        }`
      );
    }
  }

  if (!upstream && !description) {
    console.debug(
      `[Metadata] No description available for ${repository.fullName} (GitHub not consulted); leaving ${target} unchanged`
    );
  } else if (current && (current.description ?? "").trim() === description) {
    console.debug(
      `[Metadata] Description for ${repository.fullName} already matches ${target}; skipping`
    );
  } else {
    try {
      await httpPatch(repoApiUrl, { description }, authHeaders);
      console.log(
        `[Metadata] Synced description for ${repository.fullName} to ${target}`
      );
    } catch (error) {
      console.warn(
        `[Metadata] Failed to sync description for ${repository.fullName} to ${target}: ${
          error instanceof Error ? error.message : String(error)
        }`
      );
    }
  }

  if (config.giteaConfig?.addTopics === false) {
    return { sourceNotFound: false };
  }

  if (!octokit) {
    console.debug(
      `[Metadata] Skipping topic sync for ${repository.fullName}: no GitHub token`
    );
    return { sourceNotFound: false };
  }

  if (!upstream?.topics) {
    console.warn(
      `[Metadata] Skipping topic sync for ${repository.fullName} because GitHub topics could not be fetched.`
    );
    return { sourceNotFound: false };
  }

  const sourceTopics = normalizeTopicsForGitea(
    upstream.topics,
    config.giteaConfig?.topicPrefix
  );
  const topics = sourceTopics.filter((topic) => topic.length <= GITEA_MAX_TOPIC_LENGTH);
  if (topics.length < sourceTopics.length) {
    const tooLong = sourceTopics.filter((topic) => topic.length > GITEA_MAX_TOPIC_LENGTH);
    console.debug(
      `[Metadata] Left out topic(s) of ${repository.fullName} longer than ${GITEA_MAX_TOPIC_LENGTH} characters: ${tooLong.join(", ")}`
    );
  }

  if (current?.topics && sameTopicSet(current.topics, topics)) {
    console.debug(
      `[Metadata] Topics for ${repository.fullName} already match ${target}; skipping`
    );
    return { sourceNotFound: false };
  }

  try {
    await httpPut(`${repoApiUrl}/topics`, { topics }, authHeaders);
    console.log(
      `[Metadata] Synced ${topics.length} topic(s) for ${repository.fullName} to ${target}`
    );
  } catch (error) {
    console.warn(
      `[Metadata] Failed to sync topics for ${repository.fullName} to ${target}: ${
        error instanceof Error ? error.message : String(error)
      }`
    );
  }
  return { sourceNotFound: false };
};

/**
 * The migrate call failed without an answer from Gitea: our request gave up
 * after five minutes, or a proxy did. Gitea carries on with the import either
 * way, so failing the mirror here only sent the retry into a repository with no
 * mirror record yet, which mirror-sync refuses as "not a mirror" (#521). When
 * the repository is there and mirrors this source, wait for the import and
 * hand back what Gitea has, so the caller carries on as if the call had
 * returned. Null means there is nothing to wait for and the caller reports
 * the original error.
 */
async function waitForImportAfterCutOff({
  config,
  owner,
  repoName,
  cloneUrl,
  error,
}: {
  config: Partial<Config>;
  owner: string;
  repoName: string;
  cloneUrl?: string | null;
  error: unknown;
}): Promise<GiteaRepoInfo | null> {
  if (!isMigrateCutOff(error)) return null;

  const { getGiteaRepoInfo } = await import("./gitea-enhanced");
  const { isMirrorOfSource } = await import("./utils/mirror-source-match");

  let repoInfo: GiteaRepoInfo | null;
  try {
    repoInfo = await getGiteaRepoInfo({ config, owner, repoName });
  } catch {
    return null;
  }
  if (!repoInfo?.mirror || !isMirrorOfSource(repoInfo, cloneUrl)) return null;

  console.log(
    `[Mirror] No answer to the migrate call for ${owner}/${repoName}, but Gitea has the repository; following its import instead`
  );
  return waitForGiteaImport({
    location: `${owner}/${repoName}`,
    initial: repoInfo,
    readRepo: () => getGiteaRepoInfo({ config, owner, repoName }),
  });
}

/**
 * A mirror of this source is already on the destination, so there is nothing to
 * migrate: bring it up to date the way a sync does. This is where a retry lands
 * after a proxy timed out on the migrate call while Gitea carried on (#496).
 * Only recording that the mirror exists left the row green with no releases,
 * issues or anything else a first mirror brings, and with scheduling off nothing
 * ever came back for them.
 */
async function syncExistingMirror({
  config,
  repository,
  owner,
  repoName,
  repoInfo,
}: {
  config: Partial<Config>;
  repository: Repository;
  owner: string;
  repoName: string;
  repoInfo: GiteaRepoInfo;
}): Promise<InFlightSkip | undefined> {
  const { getGiteaRepoInfo, syncGiteaRepoEnhanced } = await import("./gitea-enhanced");
  const location = {
    mirroredLocation: `${owner}/${repoName}`,
    ...repositoryDestinationColumns(resolveDestinationIdentity(config)),
  };

  const claimed = await claimRepositoryForInFlightWork({
    repositoryId: repository.id!,
    set: { status: repoStatusEnum.parse("mirroring"), updatedAt: new Date(), ...location },
  });

  if (!claimed) {
    console.log(
      `[Idempotency] ${repository.fullName} is being mirrored or synced by another process. Skipping.`
    );
    return IN_FLIGHT_SKIP;
  }

  const release = holdInFlight(repository.id);
  try {
    await waitForGiteaImport({
      location: location.mirroredLocation,
      initial: repoInfo,
      readRepo: () => getGiteaRepoInfo({ config, owner, repoName }),
    });

    await syncGiteaRepoEnhanced({
      config,
      repository: { ...repository, ...location },
      alreadyClaimed: true,
    });
  } finally {
    release();
  }
  return undefined;
}

/**
 * What the issue, pull request, label and milestone passes read the source
 * with: Octokit for GitHub, and for a Gitea, Forgejo (#720) or GitLab (#726)
 * source its own API with its own token, along with where its uploads are
 * kept. Other sources have no reader here.
 */
export function metadataReadersFor(
  connection: SourceConnection,
  octokit: Octokit | null,
  repository: Pick<Repository, "isPrivate" | "fullName"> & Partial<Pick<Repository, "sourceRepoId" | "url">>
): { metadataClient: Octokit | null; uploadsFrom?: UploadSource } {
  const uploads = { instanceUrl: connection.url, token: connection.token, isPrivate: repository.isPrivate };
  if (connection.provider === "gitea") {
    return { metadataClient: createGiteaMetadataClient(connection), uploadsFrom: giteaUploadSource(uploads) };
  }
  if (connection.provider === "gitlab") {
    const base = connection.url.replace(/\/+$/, "");
    const project = {
      project: repository.sourceRepoId || repository.fullName,
      projectUrl: repository.url?.startsWith(`${base}/`) ? repository.url : `${base}/${repository.fullName}`,
    };
    return {
      metadataClient: createGitLabMetadataClient(connection, project),
      uploadsFrom: gitLabUploadSource({ ...uploads, ...project }),
    };
  }
  return { metadataClient: octokit };
}

/**
 * Container images from GitHub Packages (#633) or a GitLab project's
 * registry (#749). A problem is logged; the rest of the sync goes on.
 */
async function copyContainerImages({
  config,
  octokit,
  connection,
  repository,
  giteaOwner,
  giteaRepoName,
  imageOptions,
  problems,
}: {
  config: Partial<Config>;
  octokit: Octokit | null;
  connection: SourceConnection;
  repository: Repository;
  giteaOwner: string;
  giteaRepoName: string;
  imageOptions: Parameters<typeof mirrorContainerImagesToGitea>[0]["imageOptions"];
  problems: PartProblems;
}): Promise<void> {
  try {
    if (connection.provider === "gitlab") {
      await mirrorGitLabContainerImagesToGitea({
        config,
        connection,
        project: repository.sourceRepoId || repository.fullName,
        repository,
        giteaOwner,
        giteaRepoName,
        imageOptions,
      });
    } else if (octokit !== null) {
      await mirrorContainerImagesToGitea({ config, octokit, repository, giteaOwner, giteaRepoName, imageOptions });
    }
  } catch (error) {
    if (isRateLimitError(error)) throw error;
    problems.add("container images", error);
    console.error(
      `[Container images] Failed to copy the container images of ${repository.fullName}: ${
        error instanceof Error ? error.message : String(error)
      }`
    );
  }
}

/** Repositories told while the app runs that their source has no issues to copy. */
const toldWithoutIssues = new Set<string>();

/**
 * Says so when issues or pull requests are turned on for a repository whose
 * source cannot give them (Gitee, a plain git URL): at info the first time
 * for each repository while the app runs, then at debug. Before #726 a
 * GitLab mirror's empty issues looked like something had failed.
 */
export function noteSourceWithoutIssues(
  config: Partial<Config>,
  repository: Pick<Repository, "fullName" | "sourceProvider"> & Partial<Pick<Repository, "id" | "mirrorOverrides">>
): void {
  const kind = normalizeSourceProviderKind(repository.sourceProvider);
  if (sourceKindSupportsIssues(kind)) return;
  const overrides = (repository.mirrorOverrides ?? {}) as Record<string, unknown>;
  const asked = (key: "mirrorMetadata" | "mirrorIssues" | "mirrorPullRequests") =>
    Boolean(overrides[key] ?? config.giteaConfig?.[key]);
  if (!asked("mirrorMetadata") || !(asked("mirrorIssues") || asked("mirrorPullRequests"))) return;
  const line =
    `[Metadata] Issues and pull requests are not copied from ${SOURCE_PROVIDER_LABELS[kind]} sources, ` +
    "only from GitHub, Gitea, Forgejo and GitLab, so this mirror gets the code alone";
  const key = repository.id ?? repository.fullName;
  if (toldWithoutIssues.has(key)) {
    console.debug(line);
  } else {
    toldWithoutIssues.add(key);
    console.log(line);
  }
}

export const mirrorGithubRepoToGitea = async ({
  octokit,
  repository,
  config,
}: {
  octokit: Octokit | null;
  repository: Repository;
  config: Partial<Config>;
}): Promise<any> => {
  // Declared here (not inside try) so the catch block can read it.
  // `let` is block-scoped — declaring inside try makes it inaccessible
  // from catch, which previously caused a ReferenceError that swallowed
  // the real error and left repos stuck in "mirroring" state.
  let migrateSucceeded = false;
  let release = () => {};
  try {
    if (!config.userId || !config.githubConfig || !config.giteaConfig) {
      throw new Error("github config and gitea config are required.");
    }

    if (!config.giteaConfig.defaultOwner) {
      throw new Error("Gitea username is required.");
    }

    // Decrypt config tokens for API usage
    const decryptedConfig = decryptConfigTokens(config as Config);

    // Never send another host's token: the repository must come from one of
    // the connected sources, and its own source provides the credentials.
    const sources = await listSources(config.userId);
    assertRepositoryMatchesConnectedSource({ repository, sources });
    if (usesPushEngine(config)) {
      throw new Error("The configured destination is a push target; the Gitea mirror path cannot serve it.");
    }
    // The source this repository came from. The assert above refused rows
    // no connected source owns, so this practically always resolves; the
    // config fallback only keeps the types honest.
    const repoSource = findSourceForRepository(repository, sources);

    // Nor to a different destination than the one the row was mirrored to,
    // unless this server already holds the row's mirror (it moved address).
    await ensureRepositoryOnConfiguredDestination({
      repository,
      config,
      resolveOwner: () =>
        getGiteaRepoOwnerAsync({ config, repository, sourceUsername: repoSource?.username }),
    });
    const sourceConnection = repoSource
      ? sourceConnectionFromSource(repoSource, { userId: config.userId })
      : resolveSourceConnection(config);
    // A GitHub App installation token expires within an hour, so the mirror
    // can only keep pulling where Gitea lets each sync replace it.
    const repoUsesGitHubApp = repoSource ? isGitHubAppSource(repoSource) : false;
    if (repoUsesGitHubApp) {
      await assertMirrorCredentialUpdateSupported(config, decryptedConfig.giteaConfig.token);
    }
    const repoSourceToken = repoSource ? await sourceAccessToken(repoSource) : "";
    sourceConnection.token = repoSourceToken;
    const { metadataClient, uploadsFrom } = metadataReadersFor(sourceConnection, octokit, repository);

    // Get the correct owner based on the strategy (with organization overrides)
    let repoOwner = await getGiteaRepoOwnerAsync({
      config,
      repository,
      sourceUsername: repoSource?.username,
    });
    const mirrorStrategy = config.githubConfig.mirrorStrategy ||
      (config.giteaConfig.preserveOrgStructure ? "preserve" : "flat-user");
    const configuredGitHubOwner = (repoSource?.username ?? "")
      .trim()
      .toLowerCase();
    const normalizedRepoOwner = repository.owner.trim().toLowerCase();
    // A personal repository that keeps its owner's name in preserve mode:
    // someone else's, the source account's own with ownReposInOrg (#752), or
    // one in a folder of a Git URL source (#764).
    const isExternalPersonalRepoInPreserveMode =
      mirrorStrategy === "preserve" &&
      !repository.organization &&
      !usesStarredDestination(repository, config.githubConfig.starredReposMode) &&
      normalizedRepoOwner !== "" &&
      (config.githubConfig.ownReposInOrg === true ||
        isGitUrlRepositoryInFolder(repository) ||
        (configuredGitHubOwner !== "" && normalizedRepoOwner !== configuredGitHubOwner));

    // Determine the actual repository name to use (handle duplicates for starred repos)
    let targetRepoName = repository.name;

    // REUSE-FIRST (issues #315 / #309): before generating any (suffixed) name,
    // check whether this exact source is already mirrored — either at the
    // recorded mirroredLocation or at the base name. If so, reuse that location
    // and route into the "already mirrored" handling below instead of creating
    // a duplicate. This must run before generateUniqueRepoName so the names
    // converge under concurrency (the in-flight guard then becomes effective).
    const { findExistingMirror } = await import("./utils/mirror-source-match");
    const existingMirror = await findExistingMirror({
      repository,
      config,
      candidateOwner: repoOwner,
      candidateName: repository.name,
    });

    // A mirror in an owner other than its source owner gets the source owner
    // in its name when the setting is on (#800).
    const addOwner = shouldAddOwner({
      enabled: config.githubConfig.addOwnerToMirrorName === true,
      repositoryOwner: repository.owner,
      sourceAccount: repoSource?.username ?? null,
      ownerPart: mirrorOwnerPart(repository.fullName),
      destinationOwner: repoOwner,
    });

    if (existingMirror) {
      repoOwner = existingMirror.owner;
      targetRepoName = existingMirror.repoName;
      console.log(
        `Reusing existing same-source mirror for ${repository.fullName} at ${repoOwner}/${targetRepoName}`
      );
    } else if (
      addOwner ||
      (repository.isStarred &&
        config.githubConfig &&
        // A starred repository shares its owner with others in the starred
        // organization, and with the user's own repositories when it follows
        // the strategy (#551), so both need a name that cannot clash. Under its
        // source owner it keeps its own name.
        normalizeStarredReposMode(config.githubConfig.starredReposMode) !== "preserve-owner")
    ) {
      // Extract GitHub owner from full_name (format: owner/repo)
      const githubOwner = repository.fullName.split('/')[0];

      targetRepoName = await generateUniqueRepoName({
        config,
        orgName: repoOwner,
        baseName: repository.name,
        githubOwner,
        fullName: repository.fullName,
        strategy: config.githubConfig.starredDuplicateStrategy,
        sourceCloneUrl: repository.cloneUrl,
        skipBaseName: addOwner,
      });

      if (targetRepoName !== repository.name) {
        console.log(
          `Repository ${repository.fullName} will be mirrored as ${repoOwner}/${targetRepoName}`
        );
      }
    }

    // IDEMPOTENCY CHECK: Check if this repo is already being mirrored
    const expectedLocation = `${repoOwner}/${targetRepoName}`;
    const isCurrentlyMirroring = await isRepoCurrentlyMirroring({
      config,
      repoName: targetRepoName,
      expectedLocation,
    });

    if (isCurrentlyMirroring) {
      console.log(
        `[Idempotency] Skipping ${repository.fullName} - already being mirrored to ${expectedLocation}`
      );

      // Don't throw an error, just return to allow other repos to continue
      return IN_FLIGHT_SKIP;
    }

    const isExisting = await isRepoPresentInGitea({
      config,
      owner: repoOwner,
      repoName: targetRepoName,
    });

    if (isExisting) {
      const { getGiteaRepoInfo } = await import("./gitea-enhanced");
      const existingRepoInfo = await getGiteaRepoInfo({
        config,
        owner: repoOwner,
        repoName: targetRepoName,
      });

      if (existingRepoInfo && !existingRepoInfo.mirror) {
        // A regular repository is someone's work, never ours to replace.
        throw new Error(nonMirrorInTheWayMessage(repoOwner, targetRepoName));
      } else if (existingRepoInfo?.mirror) {
        // PHANTOM-FORK GUARD (#309): a mirror at this name is only "ours" if it
        // mirrors THIS source. existingMirror short-circuits the check
        // because findExistingMirror already confirmed the source match.
        const { isMirrorOfSource } = await import("./utils/mirror-source-match");
        const sameSource =
          !!existingMirror ||
          isMirrorOfSource(existingRepoInfo, repository.cloneUrl);

        if (!sameSource) {
          // A different source occupies this name. Treat as a genuine collision:
          // generate a unique name and fall through to create a separate mirror.
          console.warn(
            `[Mirror] ${repoOwner}/${targetRepoName} is a mirror of a different source. ` +
            `Generating a unique name for ${repository.fullName} to avoid overwriting it.`
          );
          targetRepoName = await generateUniqueRepoName({
            config,
            orgName: repoOwner,
            baseName: repository.name,
            githubOwner: repository.fullName.split("/")[0],
            fullName: repository.fullName,
            strategy: config.githubConfig?.starredDuplicateStrategy,
            sourceCloneUrl: repository.cloneUrl,
            skipBaseName: addOwner,
          });
          // expectedLocation is recomputed below before the "mirroring" write.
        } else {
          console.log(
            `Repository ${targetRepoName} already exists in Gitea under ${repoOwner}. Bringing it up to date.`
          );

          // The repository is there: a failure from here on keeps its location.
          migrateSucceeded = true;
          return await syncExistingMirror({
            config,
            repository,
            owner: repoOwner,
            repoName: targetRepoName,
            repoInfo: existingRepoInfo,
          });
        }
      } else {
        console.warn(
          `[Mirror] Repository ${repoOwner}/${targetRepoName} exists but mirror status could not be verified. Continuing with mirror creation flow.`
        );
      }
    }

    // Recompute the target location in case a phantom-fork collision above
    // forced a renamed target after the initial expectedLocation was derived.
    const targetLocation = `${repoOwner}/${targetRepoName}`;

    console.log(`Mirroring repository ${repository.name}`);

    // CLAIM THE ROW: mark it "mirroring" only while no other run owns it. This
    // used to be a second isRepoCurrentlyMirroring read followed by an
    // unconditional write, so two workers starting in the same tick both read
    // "free" and both mirrored the repository (#417). One conditional UPDATE
    // closes that window.
    // CRITICAL: Set mirroredLocation NOW (not after success) so idempotency checks work
    // This becomes the "target location" - where we intend to mirror to
    // Without this, the idempotency check can't detect concurrent operations on first mirror
    const claimed = await claimRepositoryForInFlightWork({
      repositoryId: repository.id!,
      set: {
        status: repoStatusEnum.parse("mirroring"),
        mirroredLocation: targetLocation,
        ...repositoryDestinationColumns(resolveDestinationIdentity(config)),
        updatedAt: new Date(),
      },
    });

    if (!claimed) {
      console.log(
        `[Idempotency] Race condition detected - ${repository.fullName} is now being mirrored or synced by another process. Skipping.`
      );
      return IN_FLIGHT_SKIP;
    }
    release = holdInFlight(repository.id);

    // Append log for "mirroring" status
    await createMirrorJob({
      kind: "mirror",
      userId: config.userId,
      repositoryId: repository.id,
      repositoryName: repository.name,
      message: `Started mirroring repository: ${repository.name}`,
      details: `Repository ${repository.name} is now in the mirroring state.`,
      status: "mirroring",
    });

    // Use clean clone URL without embedded credentials (Forgejo 12+ security requirement)
    const cloneAddress = repository.cloneUrl;

    const apiUrl = `${config.giteaConfig.url}/api/v1/repos/migrate`;

    // Handle organization creation if needed for single-org, preserve strategies, or starred repos
    if (repoOwner !== config.giteaConfig.defaultOwner) {
      // Need to create the organization if it doesn't exist
      try {
        await getOrCreateGiteaOrg({
          orgName: repoOwner,
          config,
        });
      } catch (orgError) {
        console.error(`Failed to create/access organization ${repoOwner}: ${orgError instanceof Error ? orgError.message : String(orgError)}`);

        // Check if we should fallback to user account
        if (orgError instanceof Error &&
            (orgError.message.includes('Permission denied') ||
             orgError.message.includes('Authentication failed') ||
             orgError.message.includes('does not have permission'))) {
          if (isExternalPersonalRepoInPreserveMode) {
            throw new Error(
              `Cannot create/access namespace "${repoOwner}" for ${repository.fullName}. ` +
              `Refusing fallback to "${config.giteaConfig.defaultOwner}" in preserve mode to avoid cross-owner overwrite.`
            );
          }

          console.warn(`[Fallback] Organization creation/access failed. Attempting to mirror to user account instead.`);

          // Update the repository owner to use the user account
          repoOwner = config.giteaConfig.defaultOwner;

          // Log this fallback in the database
          await db
            .update(repositories)
            .set({
              errorMessage: `Organization creation failed, using user account. ${orgError.message}`,
              updatedAt: new Date(),
            })
            .where(eq(repositories.id, repository.id!));
        } else {
          // Re-throw if it's not a permission issue
          throw orgError;
        }
      }
    }

    // Check if repository already exists as a non-mirror
    const { getGiteaRepoInfo } = await import("./gitea-enhanced");
    const existingRepo = await getGiteaRepoInfo({
      config,
      owner: repoOwner,
      repoName: targetRepoName,
    });

    if (existingRepo && !existingRepo.mirror) {
      throw new Error(nonMirrorInTheWayMessage(repoOwner, targetRepoName));
    }

    // Resolve mirror options once for this repository: global config, then any
    // organization override, then any repository override. This also folds in
    // the starredCodeOnly clamp that used to be applied ad hoc below.
    const mirrorOptions = await resolveMirrorOptionsForRepository({
      config,
      repository,
    });
    noteSourceWithoutIssues(config, repository);

    // The stored visibility is as old as the last listing of the source. A
    // repository that turned private since then must not get a public mirror
    // (GHSA-xwcj-2r6m-pxrh), so the source is asked unless it was listed
    // lately, and no mirror is created when it cannot answer.
    const sourceIsPrivate = await checkSourcePrivacy({
      repository,
      source: repoSource,
      userId: config.userId,
      config,
      onError: "throw",
    });

    // Prepare migration payload
    // For private repos, use separate auth fields instead of embedding credentials in URL
    // This is required for Forgejo 12+ which rejects URLs with embedded credentials
    const migratePayload: any = {
      clone_addr: cloneAddress,
      repo_name: targetRepoName,
      mirror: true,
      // App-backed mirrors are pulled only when this app has refreshed the
      // token; Gitea's own schedule would pull with an expired one.
      mirror_interval: destinationMirrorInterval(config, repoUsesGitHubApp),
      wiki: mirrorOptions.wiki,
      // Gitea performs the LFS fetch inside its own migration, so a failure
      // here aborts the entire migration with nothing to salvage. That is why
      // a per-repository opt-out exists (issue #361).
      lfs: mirrorOptions.lfs,
      private: sourceIsPrivate,
      repo_owner: repoOwner,
      description: repository.description?.trim() || "",
      service: "git",
    };

    // Always send authentication credentials so Gitea/Forgejo stores them
    // for subsequent mirror fetches. This prevents "terminal prompts disabled"
    // errors on public repos and raises GitHub API rate limits. The token and
    // account name belong to the repository's own source.
    {
      Object.assign(
        migratePayload,
        buildSourceAuthPayload({
          provider: sourceConnection.provider,
          token: repoSourceToken,
          username: repoUsesGitHubApp ? "x-access-token" : sourceConnection.username,
          repositoryOwner: repository.owner,
        })
      );
    }

    const response = await httpPost(
      apiUrl,
      migratePayload,
      {
        Authorization: `token ${decryptedConfig.giteaConfig.token}`,
      }
    ).catch(async (error) => {
      const imported = await waitForImportAfterCutOff({
        config,
        owner: repoOwner,
        repoName: targetRepoName,
        cloneUrl: repository.cloneUrl,
        error,
      });
      if (imported) return { data: imported };
      // Say why the destination refused, not just the status (#511).
      throw withMigrateRejectionReason(error);
    });

    migrateSucceeded = true;

    await syncRepositoryMetadataToGitea({
      config,
      octokit,
      repository,
      giteaOwner: repoOwner,
      giteaRepoName: targetRepoName,
      giteaToken: decryptedConfig.giteaConfig.token,
    });

    const metadataState = parseRepositoryMetadataState(repository.metadata);
    let metadataUpdated = false;
    const problems = new PartProblems();

    // Mirror releases if enabled (always allowed to rerun for updates).
    // mirrorOptions already accounts for org/repo overrides and starredCodeOnly.
    // Which source path runs is decided inside mirrorRepositoryReleases (#440).
    const shouldMirrorReleases = mirrorOptions.mirrorReleases;

    console.debug(
      `[Metadata] Release mirroring check: mirrorReleases=${mirrorOptions.mirrorReleases}, isStarred=${repository.isStarred}, starredCodeOnly=${config.githubConfig?.starredCodeOnly}, shouldMirrorReleases=${shouldMirrorReleases}`
    );

    if (shouldMirrorReleases) {
      try {
        const mirrored = await mirrorRepositoryReleases({
          config,
          repository,
          sourceConnection,
          sourceToken: repoSourceToken,
          octokit,
          giteaOwner: repoOwner,
          giteaRepoName: targetRepoName,
          releaseLimit: mirrorOptions.releaseLimit,
          releaseAssetLimit: mirrorOptions.releaseAssetLimit,
          prereleaseLimit: mirrorOptions.prereleaseLimit,
          prereleaseAssetLimit: mirrorOptions.prereleaseAssetLimit,
          releaseType: mirrorOptions.releaseType,
          releaseIncludeTags: mirrorOptions.releaseIncludeTags,
          releaseExcludeTags: mirrorOptions.releaseExcludeTags,
        });
        if (mirrored) {
          metadataState.components.releases = true;
          metadataUpdated = true;
          console.debug(
            `[Metadata] Successfully mirrored releases for ${repository.name}`
          );
        }
      } catch (error) {
        // A rate limit is not this repository's fault and the other
        // components would run into the same wall: fail the mirror so the
        // scheduler puts the row back and retries after the reset (#437).
        if (isRateLimitError(error)) throw error;
        problems.add("releases", error);
        console.error(
          `[Metadata] Failed to mirror releases for ${repository.name}: ${
            error instanceof Error ? error.message : String(error)
          }`
        );
        // Continue with other operations even if releases fail
      }
    }

    // Milestones go first so the issues and pull requests passes below
    // can assign each item to its milestone (#460).
    let milestoneIds: GiteaMilestoneIds | undefined;
    const shouldMirrorMilestones = mirrorOptions.mirrorMilestones && metadataClient !== null;

    console.debug(
      `[Metadata] Milestone mirroring check: mirrorMilestones=${mirrorOptions.mirrorMilestones}, isStarred=${repository.isStarred}, starredCodeOnly=${config.githubConfig?.starredCodeOnly}, shouldMirrorMilestones=${shouldMirrorMilestones}`
    );

    if (shouldMirrorMilestones) {
      try {
        milestoneIds = await mirrorGitRepoMilestonesToGitea({
          config,
          octokit: metadataClient,
          repository,
          giteaOwner: repoOwner,
          giteaRepoName: targetRepoName,
        });
        metadataState.components.milestones = true;
        metadataUpdated = true;
        console.debug(
          `[Metadata] Successfully mirrored milestones for ${repository.name}`
        );
      } catch (error) {
        // A rate limit is not this repository's fault and the other
        // components would run into the same wall: fail the mirror so the
        // scheduler puts the row back and retries after the reset (#437).
        if (isRateLimitError(error)) throw error;
        problems.add("milestones", error);
        console.error(
          `[Metadata] Failed to mirror milestones for ${repository.name}: ${
            error instanceof Error ? error.message : String(error)
          }`
        );
        // Continue with other metadata operations even if milestones fail
      }
    }

    // Reconcile metadata on every sync (matches the release path above).
    // The underlying mirror* functions are idempotent: issues/PRs are
    // matched via [GH-ISSUE #N] / [GH-PR #N] markers and PATCHed in place,
    // labels are deduped by name, milestones by title.
    // Copies of GitHub uploads (#682), used by the passes below and the
    // sweep after them.
    const uploads =
      mirrorOptions.mirrorUploads && metadataClient !== null
        ? await createUploadCopier({
            config,
            octokit: uploadsFrom ? null : metadataClient,
            uploadsFrom,
            repository,
            giteaOwner: repoOwner,
            giteaRepoName: targetRepoName,
          })
        : undefined;

    const shouldMirrorIssuesThisRun = mirrorOptions.mirrorIssues && metadataClient !== null;

    console.debug(
      `[Metadata] Issue mirroring check: mirrorIssues=${mirrorOptions.mirrorIssues}, isStarred=${repository.isStarred}, starredCodeOnly=${config.githubConfig?.starredCodeOnly}, shouldMirrorIssues=${shouldMirrorIssuesThisRun}`
    );

    if (shouldMirrorIssuesThisRun) {
      try {
        const issuesCursor = await mirrorGitRepoIssuesToGitea({
          config,
          octokit: metadataClient,
          milestoneIds,
          repository,
          giteaOwner: repoOwner,
          giteaRepoName: targetRepoName,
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
          `[Metadata] Successfully mirrored issues for ${repository.name}`
        );
      } catch (error) {
        // A rate limit is not this repository's fault and the other
        // components would run into the same wall: fail the mirror so the
        // scheduler puts the row back and retries after the reset (#437).
        if (isRateLimitError(error)) throw error;
        problems.add("issues", error);
        console.error(
          `[Metadata] Failed to mirror issues for ${repository.name}: ${
            error instanceof Error ? error.message : String(error)
          }`
        );
        // Continue with other metadata operations even if issues fail
      }
    }

    // Copied comments and discussions link to the mirror by name: point
    // them here when they were written for another place (#700).
    if (
      await pointLinksAtMirror({
        config,
        mirror: { owner: repoOwner, repo: targetRepoName },
        state: metadataState,
        copiesLinks:
          metadataClient !== null &&
          ((mirrorOptions.mirrorPullRequests && mirrorOptions.mirrorPullRequestComments) ||
            mirrorOptions.mirrorDiscussions),
      })
    ) {
      metadataUpdated = true;
    }

    const shouldMirrorPullRequests = mirrorOptions.mirrorPullRequests && metadataClient !== null;

    console.debug(
      `[Metadata] Pull request mirroring check: mirrorPullRequests=${mirrorOptions.mirrorPullRequests}, isStarred=${repository.isStarred}, starredCodeOnly=${config.githubConfig?.starredCodeOnly}, shouldMirrorPullRequests=${shouldMirrorPullRequests}`
    );

    if (shouldMirrorPullRequests) {
      try {
        const pullRequestsCursor = await mirrorGitRepoPullRequestsToGitea({
          config,
          octokit: metadataClient,
          milestoneIds,
          repository,
          giteaOwner: repoOwner,
          giteaRepoName: targetRepoName,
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
          `[Metadata] Successfully mirrored pull requests for ${repository.name}`
        );
      } catch (error) {
        // A rate limit is not this repository's fault and the other
        // components would run into the same wall: fail the mirror so the
        // scheduler puts the row back and retries after the reset (#437).
        if (isRateLimitError(error)) throw error;
        problems.add("pull requests", error);
        console.error(
          `[Metadata] Failed to mirror pull requests for ${repository.name}: ${
            error instanceof Error ? error.message : String(error)
          }`
        );
        // Continue with other metadata operations even if PRs fail
      }
    }

    // Published GitHub security advisories, as issues (#561).
    if (mirrorOptions.mirrorSecurityAdvisories && octokit !== null) {
      try {
        await mirrorSecurityAdvisoriesToGitea({
          config,
          octokit,
          repository,
          giteaOwner: repoOwner,
          giteaRepoName: targetRepoName,
          uploads,
        });
        metadataState.components.securityAdvisories = true;
        metadataUpdated = true;
      } catch (error) {
        // A rate limit is not this repository's fault and the other
        // components would run into the same wall: fail the mirror so the
        // scheduler puts the row back and retries after the reset (#437).
        if (isRateLimitError(error)) throw error;
        problems.add("security advisories", error);
        console.error(
          `[Metadata] Failed to mirror security advisories for ${repository.name}: ${
            error instanceof Error ? error.message : String(error)
          }`
        );
        // Continue with other metadata operations even if advisories fail
      }
    }

    // GitHub discussions, as issues (#632).
    if (mirrorOptions.mirrorDiscussions && octokit !== null) {
      try {
        const discussions = await mirrorDiscussionsToGitea({
          config,
          octokit,
          repository,
          giteaOwner: repoOwner,
          giteaRepoName: targetRepoName,
          syncCursor: metadataState.syncCursors.discussions,
          uploads,
        });
        if (discussions.cursor) metadataState.syncCursors.discussions = discussions.cursor;
        metadataState.components.discussions = true;
        metadataUpdated = true;
      } catch (error) {
        if (isRateLimitError(error)) throw error;
        problems.add("discussions", error);
        console.error(
          `[Metadata] Failed to mirror discussions for ${repository.fullName}: ${
            error instanceof Error ? error.message : String(error)
          }`
        );
      }
    }

    // Copies of GitHub uploads (#682): the passes above linked the ones
    // already copied; this copies the rest and records how far it got.
    if (uploads) {
      await uploads.sweep(metadataState);
      metadataUpdated = true;
    }

    if (mirrorOptions.mirrorContainerImages) {
      await copyContainerImages({
        config,
        octokit,
        connection: sourceConnection,
        repository,
        giteaOwner: repoOwner,
        giteaRepoName: targetRepoName,
        imageOptions: mirrorOptions,
        problems,
      });
    }

    // Labels-only path; issues run above already creates/reconciles labels.
    const shouldMirrorLabels =
      mirrorOptions.mirrorLabels && !shouldMirrorIssuesThisRun && metadataClient !== null;

    console.debug(
      `[Metadata] Label mirroring check: mirrorLabels=${mirrorOptions.mirrorLabels}, issuesRunning=${shouldMirrorIssuesThisRun}, isStarred=${repository.isStarred}, starredCodeOnly=${config.githubConfig?.starredCodeOnly}, shouldMirrorLabels=${shouldMirrorLabels}`
    );

    if (shouldMirrorLabels) {
      try {
        await mirrorGitRepoLabelsToGitea({
          config,
          octokit: metadataClient,
          repository,
          giteaOwner: repoOwner,
          giteaRepoName: targetRepoName,
        });
        metadataState.components.labels = true;
        metadataUpdated = true;
        console.debug(
          `[Metadata] Successfully mirrored labels for ${repository.name}`
        );
      } catch (error) {
        // A rate limit is not this repository's fault and the other
        // components would run into the same wall: fail the mirror so the
        // scheduler puts the row back and retries after the reset (#437).
        if (isRateLimitError(error)) throw error;
        problems.add("labels", error);
        console.error(
          `[Metadata] Failed to mirror labels for ${repository.name}: ${
            error instanceof Error ? error.message : String(error)
          }`
        );
        // Continue with other metadata operations even if labels fail
      }
    }

    if (metadataUpdated) {
      metadataState.lastSyncedAt = new Date().toISOString();
    }

    console.log(`Repository ${repository.name} mirrored successfully as ${targetRepoName}`);

    const problem = problems.message();

    // Mark repos as "mirrored" in DB
    await db
      .update(repositories)
      .set({
        status: repoStatusEnum.parse("mirrored"),
        updatedAt: new Date(),
        lastMirrored: new Date(),
        errorMessage: problem,
        mirroredLocation: `${repoOwner}/${targetRepoName}`,
        ...repositoryDestinationColumns(resolveDestinationIdentity(config)),
        // The mirror was just created with the source's current token.
        mirrorTokenSetAt: repoSource ? sourceTokenVersion(repoSource) : null,
        metadata: metadataUpdated
          ? serializeRepositoryMetadataState(metadataState)
          : repository.metadata ?? null,
      })
      .where(eq(repositories.id, repository.id!));

    // Append log for "mirrored" status
    await createMirrorJob({
      kind: "mirror",
      userId: config.userId,
      repositoryId: repository.id,
      repositoryName: repository.name,
      message: `Successfully mirrored repository: ${repository.name}${targetRepoName !== repository.name ? ` as ${targetRepoName}` : ''}`,
      details: problem ?? `Repository ${repository.fullName} was mirrored to Gitea at ${repoOwner}/${targetRepoName}.`,
      status: problem ? "warning" : "mirrored",
    });
    if (problem) notifyPartsLeftOut(config.userId, repository, problem);

    return response.data;
  } catch (error) {
    if (isRateLimitError(error)) {
      // Not a failure: the repository goes back to where it was (#660).
      await recordRateLimitPause({
        userId: config.userId,
        repository,
        action: "mirror",
        error,
        extraUpdate: migrateSucceeded ? {} : { mirroredLocation: "" },
      });
      throw error;
    }

    console.error(
      `Error while mirroring repository ${repository.name}: ${
        error instanceof Error ? error.message : String(error)
      }`
    );

    // Mark repos as "failed" in DB. Only clear mirroredLocation if the Gitea
    // migrate call itself failed (repo doesn't exist in Gitea). If migrate
    // succeeded but metadata mirroring failed, preserve the location since
    // the repo physically exists and we need the location for recovery/retry.
    const failureUpdate: Record<string, any> = {
      status: repoStatusEnum.parse("failed"),
      updatedAt: new Date(),
      errorMessage: error instanceof Error ? error.message : "Unknown error",
    };
    if (!migrateSucceeded) {
      failureUpdate.mirroredLocation = "";
    }
    await db
      .update(repositories)
      .set(failureUpdate)
      .where(eq(repositories.id, repository.id!));

    // Append log for failure
    await createMirrorJob({
      kind: "mirror",
      userId: config.userId ?? "", // userId is going to be there anyways
      repositoryId: repository.id,
      repositoryName: repository.name,
      message: `Failed to mirror repository: ${repository.name}`,
      details: `Repository ${repository.name} failed to mirror. Error: ${
        error instanceof Error ? error.message : "Unknown error"
      }`,
      status: "failed",
    });
    if (error instanceof Error) {
      throw new Error(`Failed to mirror repository: ${error.message}`);
    }
    throw new Error("Failed to mirror repository: An unknown error occurred.");
  } finally {
    release();
  }
};

export async function getOrCreateGiteaOrg({
  orgName,
  orgId,
  config,
}: {
  orgId?: string; //db id
  orgName: string;
  config: Partial<Config>;
}): Promise<number> {
  // Import the enhanced version with retry logic
  const { getOrCreateGiteaOrgEnhanced } = await import("./gitea-enhanced");
  
  try {
    return await getOrCreateGiteaOrgEnhanced({
      orgName,
      orgId,
      config,
      maxRetries: 3,
      retryDelay: 100,
    });
  } catch (error) {
    // Re-throw with original function name for backward compatibility
    if (error instanceof Error) {
      throw new Error(`Error in getOrCreateGiteaOrg: ${error.message}`);
    }
    throw error;
  }
}

/**
 * Check if a candidate mirroredLocation is already claimed by another repository
 * in the local database. This prevents race conditions during concurrent batch
 * mirroring where two repos could both claim the same name before either
 * finishes creating in Gitea. Gitea owner and repository names are
 * case-insensitive, so the comparison is too.
 */
export async function isMirroredLocationClaimedInDb({
  userId,
  candidateLocation,
  excludeFullName,
}: {
  userId: string;
  candidateLocation: string;
  excludeFullName: string;
}): Promise<boolean> {
  try {
    const existing = await db
      .select({ id: repositories.id })
      .from(repositories)
      .where(
        and(
          eq(repositories.userId, userId),
          sql`lower(${repositories.mirroredLocation}) = lower(${candidateLocation})`,
          ne(repositories.fullName, excludeFullName)
        )
      )
      .limit(1);

    return existing.length > 0;
  } catch (error) {
    console.error(
      `Error checking DB for mirroredLocation "${candidateLocation}":`,
      error
    );
    // Fail-closed: assume claimed to be conservative and prevent collisions
    return true;
  }
}

/**
 * Generate a unique repository name for starred repos with duplicate names.
 * Checks both the Gitea instance (HTTP) and the local DB (mirroredLocation)
 * to reduce collisions during concurrent batch mirroring.
 *
 * Source-aware (issues #315 / #309): when a candidate name is already occupied
 * by a mirror of THIS SAME GitHub source, the name is REUSED rather than
 * suffixed — this is what previously caused starred repos to spawn `-owner`,
 * `-owner-1`, … duplicates on every re-mirror. Suffixing only happens on a
 * genuine different-source collision (preserving the #95/#236 cross-owner
 * behavior). The per-user DB claim check is retained so two users mirroring the
 * same source into a shared org stay separated.
 *
 * NOTE: This function only checks availability — it does NOT claim the name.
 * The actual claim happens later when mirroredLocation is written at the
 * status="mirroring" DB update, which is protected by a unique partial index
 * on (userId, mirroredLocation) WHERE mirroredLocation != ''.
 */
async function generateUniqueRepoName({
  config,
  orgName,
  baseName,
  githubOwner,
  fullName,
  strategy,
  sourceCloneUrl,
  skipBaseName = false,
}: {
  config: Partial<Config>;
  orgName: string;
  baseName: string;
  githubOwner: string;
  fullName: string;
  strategy?: string;
  // Source GitHub clone URL, used to decide whether an occupied name belongs to
  // THIS repo's mirror (reuse) or a different source (suffix). When omitted,
  // behavior degrades to the legacy "any occupant collides" semantics.
  sourceCloneUrl?: string;
  // The mirror name gets its source owner even when the base name is free
  // (#800). A base name that already holds this source's mirror is still reused.
  skipBaseName?: boolean;
}): Promise<string> {
  if (!fullName?.includes("/")) {
    throw new Error(
      `Invalid fullName "${fullName}" for mirror name, expected "owner/repo" format`
    );
  }

  const duplicateStrategy = strategy || "suffix";
  const ownerPart = mirrorOwnerPart(fullName) ?? githubOwner;
  const userId = config.userId || "";

  const { getGiteaRepoInfo } = await import("./gitea-enhanced");
  const { classifyCandidateName } = await import("./utils/mirror-source-match");

  // Resolve the I/O for a candidate name (Gitea existence, DB claim, repo info)
  // and defer the available/reusable/taken decision to the pure, unit-tested
  // classifyCandidateName helper.
  const classifyName = async (candidateName: string) => {
    const existsInGitea = await isRepoPresentInGitea({
      config,
      owner: orgName,
      repoName: candidateName,
    });

    // A DB claim by a DIFFERENT repo (concurrent batch) always blocks reuse.
    let claimedByOther = false;
    if (userId) {
      claimedByOther = await isMirroredLocationClaimedInDb({
        userId,
        candidateLocation: `${orgName}/${candidateName}`,
        excludeFullName: fullName,
      });
    }

    // Only fetch repo info when it can actually change the decision (existing,
    // same-source candidate that is not DB-claimed by another repo).
    const repoInfo =
      existsInGitea && sourceCloneUrl && !claimedByOther
        ? await getGiteaRepoInfo({
            config,
            owner: orgName,
            repoName: candidateName,
          })
        : null;

    return classifyCandidateName({
      existsInGitea,
      claimedByOther,
      repoInfo,
      sourceCloneUrl,
    });
  };

  // First check the base name — reuse it if it already holds our own mirror.
  const baseClass = await classifyName(baseName);
  if (baseClass === "available" && !skipBaseName) {
    return baseName;
  }
  if (baseClass === "reusable") {
    console.log(`Reusing existing same-source mirror name: ${orgName}/${baseName}`);
    return baseName;
  }

  // Add the owner where the strategy puts it ("owner-org" falls back to suffix).
  let attempt = 0;
  const maxAttempts = 10;

  while (attempt < maxAttempts) {
    const candidateName = ownerAddedName({
      repoName: baseName,
      ownerPart,
      strategy: duplicateStrategy,
      attempt,
    });

    const candidateClass = await classifyName(candidateName);

    if (candidateClass === "reusable") {
      console.log(`Reusing existing same-source mirror name: ${orgName}/${candidateName}`);
      return candidateName;
    }

    if (candidateClass === "available") {
      console.log(`Found unique mirror name: ${candidateName}`);
      return candidateName;
    }

    attempt++;
  }

  // SECURITY FIX: Prevent infinite duplicate creation
  // Instead of falling back to timestamp (which creates infinite duplicates),
  // throw an error to prevent hundreds of duplicate repos
  console.error(`Failed to find unique name for ${baseName} after ${maxAttempts} attempts`);
  console.error(`Organization: ${orgName}, GitHub Owner: ${githubOwner}, Strategy: ${duplicateStrategy}`);
  throw new Error(
    `Unable to generate unique repository name for "${baseName}". ` +
    `All ${maxAttempts} naming attempts resulted in conflicts. ` +
    `Please manually resolve the naming conflict or adjust your duplicate strategy.`
  );
}

export async function mirrorGitHubRepoToGiteaOrg({
  octokit,
  config,
  repository,
  giteaOrgId,
  orgName,
}: {
  octokit: Octokit | null;
  config: Partial<Config>;
  repository: Repository;
  /** The organization's id when the caller has it; otherwise it is created only when the mirror is. */
  giteaOrgId?: number;
  orgName: string;
}) {
  // Declared here (not inside try) so the catch block can read it.
  // See note in mirrorGithubRepoToGitea for the scoping bug this prevents.
  let migrateSucceeded = false;
  let release = () => {};
  try {
    if (
      !config.giteaConfig?.url ||
      !config.giteaConfig?.token ||
      !config.userId
    ) {
      throw new Error("Gitea config is required.");
    }

    // Decrypt config tokens for API usage
    const decryptedConfig = decryptConfigTokens(config as Config);

    // Never send another host's token: the repository must come from one of
    // the connected sources, and its own source provides the credentials.
    const sources = await listSources(config.userId);
    assertRepositoryMatchesConnectedSource({ repository, sources });
    if (usesPushEngine(config)) {
      throw new Error("The configured destination is a push target; the Gitea mirror path cannot serve it.");
    }
    // Nor to a different destination than the one the row was mirrored to,
    // unless this server already holds the row's mirror (it moved address).
    await ensureRepositoryOnConfiguredDestination({
      repository,
      config,
      resolveOwner: () => orgName,
    });

    // The source this repository came from. The assert above refused rows
    // no connected source owns, so this practically always resolves; the
    // config fallback only keeps the types honest.
    const repoSource = findSourceForRepository(repository, sources);
    const sourceConnection = repoSource
      ? sourceConnectionFromSource(repoSource, { userId: config.userId })
      : resolveSourceConnection(config);
    // A GitHub App installation token expires within an hour, so the mirror
    // can only keep pulling where Gitea lets each sync replace it.
    const repoUsesGitHubApp = repoSource ? isGitHubAppSource(repoSource) : false;
    if (repoUsesGitHubApp) {
      await assertMirrorCredentialUpdateSupported(config, decryptedConfig.giteaConfig.token);
    }
    const repoSourceToken = repoSource ? await sourceAccessToken(repoSource) : "";
    sourceConnection.token = repoSourceToken;
    const { metadataClient, uploadsFrom } = metadataReadersFor(sourceConnection, octokit, repository);

    // Determine the actual repository name to use (handle duplicates for starred repos)
    let targetRepoName = repository.name;
    // The org we will record/reuse for. Stays === orgName on the create path
    // (migration uses orgName + giteaOrgId); a reuse hit may repoint it to the
    // recorded mirroredLocation's owner for the early-return DB update.
    let targetOwner = orgName;

    // REUSE-FIRST (issues #315 / #309): reuse an existing same-source mirror
    // before generating any suffixed name. See mirrorGithubRepoToGitea for the
    // rationale. Routes a hit into the "already mirrored" handling below.
    const { findExistingMirror } = await import("./utils/mirror-source-match");
    const existingMirror = await findExistingMirror({
      repository,
      config,
      candidateOwner: orgName,
      candidateName: repository.name,
    });

    // A mirror in an owner other than its source owner gets the source owner
    // in its name when the setting is on (#800).
    const addOwner = shouldAddOwner({
      enabled: config.githubConfig?.addOwnerToMirrorName === true,
      repositoryOwner: repository.owner,
      sourceAccount: repoSource?.username ?? null,
      ownerPart: mirrorOwnerPart(repository.fullName),
      destinationOwner: orgName,
    });

    if (existingMirror) {
      targetOwner = existingMirror.owner;
      targetRepoName = existingMirror.repoName;
      console.log(
        `Reusing existing same-source mirror for ${repository.fullName} at ${targetOwner}/${targetRepoName}`
      );
    } else if (
      addOwner ||
      (repository.isStarred &&
        config.githubConfig &&
        // A starred repository shares its owner with others in the starred
        // organization, and with the user's own repositories when it follows
        // the strategy (#551), so both need a name that cannot clash. Under its
        // source owner it keeps its own name.
        normalizeStarredReposMode(config.githubConfig.starredReposMode) !== "preserve-owner")
    ) {
      // Extract GitHub owner from full_name (format: owner/repo)
      const githubOwner = repository.fullName.split('/')[0];

      targetRepoName = await generateUniqueRepoName({
        config,
        orgName,
        baseName: repository.name,
        githubOwner,
        fullName: repository.fullName,
        strategy: config.githubConfig?.starredDuplicateStrategy,
        sourceCloneUrl: repository.cloneUrl,
        skipBaseName: addOwner,
      });

      if (targetRepoName !== repository.name) {
        console.log(
          `Repository ${repository.fullName} will be mirrored as ${orgName}/${targetRepoName}`
        );
      }
    }

    // IDEMPOTENCY CHECK: Check if this repo is already being mirrored
    const expectedLocation = `${targetOwner}/${targetRepoName}`;
    const isCurrentlyMirroring = await isRepoCurrentlyMirroring({
      config,
      repoName: targetRepoName,
      expectedLocation,
    });

    if (isCurrentlyMirroring) {
      console.log(
        `[Idempotency] Skipping ${repository.fullName} - already being mirrored to ${expectedLocation}`
      );

      // Don't throw an error, just return to allow other repos to continue
      return IN_FLIGHT_SKIP;
    }

    const isExisting = await isRepoPresentInGitea({
      config,
      owner: targetOwner,
      repoName: targetRepoName,
    });

    if (isExisting) {
      const { getGiteaRepoInfo } = await import("./gitea-enhanced");
      const existingRepoInfo = await getGiteaRepoInfo({
        config,
        owner: targetOwner,
        repoName: targetRepoName,
      });

      if (existingRepoInfo && !existingRepoInfo.mirror) {
        // A regular repository is someone's work, never ours to replace.
        throw new Error(nonMirrorInTheWayMessage(targetOwner, targetRepoName));
      } else if (existingRepoInfo?.mirror) {
        // PHANTOM-FORK GUARD (#309): only treat this as "ours" if it mirrors
        // THIS source. existingMirror short-circuits because findExistingMirror already
        // confirmed the source match.
        const { isMirrorOfSource } = await import("./utils/mirror-source-match");
        const sameSource =
          !!existingMirror ||
          isMirrorOfSource(existingRepoInfo, repository.cloneUrl);

        if (!sameSource) {
          // Different source occupies this name: generate a unique name and
          // fall through to create a separate mirror under orgName/giteaOrgId.
          console.warn(
            `[Mirror] ${targetOwner}/${targetRepoName} is a mirror of a different source. ` +
            `Generating a unique name for ${repository.fullName} to avoid overwriting it.`
          );
          targetOwner = orgName;
          targetRepoName = await generateUniqueRepoName({
            config,
            orgName,
            baseName: repository.name,
            githubOwner: repository.fullName.split("/")[0],
            fullName: repository.fullName,
            strategy: config.githubConfig?.starredDuplicateStrategy,
            sourceCloneUrl: repository.cloneUrl,
            skipBaseName: addOwner,
          });
        } else {
          console.log(
            `Repository ${targetRepoName} already exists in Gitea organization ${targetOwner}. Bringing it up to date.`
          );

          // The repository is there: a failure from here on keeps its location.
          migrateSucceeded = true;
          return await syncExistingMirror({
            config,
            repository,
            owner: targetOwner,
            repoName: targetRepoName,
            repoInfo: existingRepoInfo,
          });
        }
      } else {
        console.warn(
          `[Mirror] Repository ${targetOwner}/${targetRepoName} exists but mirror status could not be verified. Continuing with mirror creation flow.`
        );
      }
    }

    // Recompute the target location in case a phantom-fork collision above
    // forced a renamed target after the initial expectedLocation was derived.
    const targetLocation = `${orgName}/${targetRepoName}`;

    console.log(
      `Mirroring repository ${repository.fullName} to organization ${orgName} as ${targetRepoName}`
    );

    // Use clean clone URL without embedded credentials (Forgejo 12+ security requirement)
    const cloneAddress = repository.cloneUrl;

    // CLAIM THE ROW: see the same claim on the user-owner path above. One
    // conditional UPDATE replaces the old read-then-write, so two workers
    // starting in the same tick cannot both mirror this repository (#417).
    // CRITICAL: Set mirroredLocation NOW (not after success) so idempotency checks work
    // This becomes the "target location" - where we intend to mirror to
    // Without this, the idempotency check can't detect concurrent operations on first mirror
    const claimed = await claimRepositoryForInFlightWork({
      repositoryId: repository.id!,
      set: {
        status: repoStatusEnum.parse("mirroring"),
        mirroredLocation: targetLocation,
        ...repositoryDestinationColumns(resolveDestinationIdentity(config)),
        updatedAt: new Date(),
      },
    });

    if (!claimed) {
      console.log(
        `[Idempotency] Race condition detected - ${repository.fullName} is now being mirrored or synced by another process. Skipping.`
      );
      return IN_FLIGHT_SKIP;
    }
    release = holdInFlight(repository.id);

    // Note: "mirroring" status events are handled by the concurrency system
    // to avoid duplicate events during batch operations

    // The organization is created only now that a new mirror goes into it
    // (#757). A mirror that already exists, say where an earlier strategy
    // put it, was reused above and stays there until Move, so a change of
    // strategy creates no organizations on its own.
    const orgId = giteaOrgId ?? (await getOrCreateGiteaOrg({ orgName, config }));

    const apiUrl = `${config.giteaConfig.url}/api/v1/repos/migrate`;

    // Resolve mirror options once for this repository: global config, then any
    // organization override, then any repository override. This also folds in
    // the starredCodeOnly clamp that used to be applied ad hoc below.
    const mirrorOptions = await resolveMirrorOptionsForRepository({
      config,
      repository,
    });
    noteSourceWithoutIssues(config, repository);

    // The stored visibility is as old as the last listing of the source. A
    // repository that turned private since then must not get a public mirror
    // (GHSA-xwcj-2r6m-pxrh), so the source is asked unless it was listed
    // lately, and no mirror is created when it cannot answer.
    const sourceIsPrivate = await checkSourcePrivacy({
      repository,
      source: repoSource,
      userId: config.userId,
      config,
      onError: "throw",
    });

    // Prepare migration payload
    // For private repos, use separate auth fields instead of embedding credentials in URL
    // This is required for Forgejo 12+ which rejects URLs with embedded credentials
    const migratePayload: any = {
      clone_addr: cloneAddress,
      uid: orgId,
      repo_name: targetRepoName,
      mirror: true,
      // App-backed mirrors are pulled only when this app has refreshed the
      // token; Gitea's own schedule would pull with an expired one.
      mirror_interval: destinationMirrorInterval(config, repoUsesGitHubApp),
      wiki: mirrorOptions.wiki,
      // Gitea performs the LFS fetch inside its own migration, so a failure
      // here aborts the entire migration with nothing to salvage. That is why
      // a per-repository opt-out exists (issue #361).
      lfs: mirrorOptions.lfs,
      private: sourceIsPrivate,
      description: repository.description?.trim() || "",
      service: "git",
    };

    // Always send authentication credentials so Gitea/Forgejo stores them
    // for subsequent mirror fetches. This prevents "terminal prompts disabled"
    // errors on public repos and raises GitHub API rate limits. The token and
    // account name belong to the repository's own source.
    {
      Object.assign(
        migratePayload,
        buildSourceAuthPayload({
          provider: sourceConnection.provider,
          token: repoSourceToken,
          username: repoUsesGitHubApp ? "x-access-token" : sourceConnection.username,
          repositoryOwner: repository.owner,
        })
      );
    }

    const migrateRes = await httpPost(
      apiUrl,
      migratePayload,
      {
        Authorization: `token ${decryptedConfig.giteaConfig.token}`,
      }
    ).catch(async (error) => {
      const imported = await waitForImportAfterCutOff({
        config,
        owner: orgName,
        repoName: targetRepoName,
        cloneUrl: repository.cloneUrl,
        error,
      });
      if (imported) return { data: imported };
      // Say why the destination refused, not just the status (#511).
      throw withMigrateRejectionReason(error);
    });

    migrateSucceeded = true;

    await syncRepositoryMetadataToGitea({
      config,
      octokit,
      repository,
      giteaOwner: orgName,
      giteaRepoName: targetRepoName,
      giteaToken: decryptedConfig.giteaConfig.token,
    });

    const metadataState = parseRepositoryMetadataState(repository.metadata);
    let metadataUpdated = false;
    const problems = new PartProblems();

    // mirrorOptions already accounts for org/repo overrides and starredCodeOnly.
    // Which source path runs is decided inside mirrorRepositoryReleases (#440).
    const shouldMirrorReleases = mirrorOptions.mirrorReleases;

    console.debug(
      `[Metadata] Release mirroring check: mirrorReleases=${mirrorOptions.mirrorReleases}, isStarred=${repository.isStarred}, starredCodeOnly=${config.githubConfig?.starredCodeOnly}, shouldMirrorReleases=${shouldMirrorReleases}`
    );

    if (shouldMirrorReleases) {
      try {
        const mirrored = await mirrorRepositoryReleases({
          config,
          repository,
          sourceConnection,
          sourceToken: repoSourceToken,
          octokit,
          giteaOwner: orgName,
          giteaRepoName: targetRepoName,
          releaseLimit: mirrorOptions.releaseLimit,
          releaseAssetLimit: mirrorOptions.releaseAssetLimit,
          prereleaseLimit: mirrorOptions.prereleaseLimit,
          prereleaseAssetLimit: mirrorOptions.prereleaseAssetLimit,
          releaseType: mirrorOptions.releaseType,
          releaseIncludeTags: mirrorOptions.releaseIncludeTags,
          releaseExcludeTags: mirrorOptions.releaseExcludeTags,
        });
        if (mirrored) {
          metadataState.components.releases = true;
          metadataUpdated = true;
          console.debug(
            `[Metadata] Successfully mirrored releases for ${repository.name}`
          );
        }
      } catch (error) {
        // A rate limit is not this repository's fault and the other
        // components would run into the same wall: fail the mirror so the
        // scheduler puts the row back and retries after the reset (#437).
        if (isRateLimitError(error)) throw error;
        problems.add("releases", error);
        console.error(
          `[Metadata] Failed to mirror releases for ${repository.name}: ${
            error instanceof Error ? error.message : String(error)
          }`
        );
        // Continue with other operations even if releases fail
      }
    }

    // Milestones go first so the issues and pull requests passes below
    // can assign each item to its milestone (#460).
    let milestoneIds: GiteaMilestoneIds | undefined;
    const shouldMirrorMilestones = mirrorOptions.mirrorMilestones && metadataClient !== null;

    console.debug(
      `[Metadata] Milestone mirroring check: mirrorMilestones=${mirrorOptions.mirrorMilestones}, isStarred=${repository.isStarred}, starredCodeOnly=${config.githubConfig?.starredCodeOnly}, shouldMirrorMilestones=${shouldMirrorMilestones}`
    );

    if (shouldMirrorMilestones) {
      try {
        milestoneIds = await mirrorGitRepoMilestonesToGitea({
          config,
          octokit: metadataClient,
          repository,
          giteaOwner: orgName,
          giteaRepoName: targetRepoName,
        });
        metadataState.components.milestones = true;
        metadataUpdated = true;
        console.debug(
          `[Metadata] Successfully mirrored milestones for ${repository.name} to org ${orgName}/${targetRepoName}`
        );
      } catch (error) {
        // A rate limit is not this repository's fault and the other
        // components would run into the same wall: fail the mirror so the
        // scheduler puts the row back and retries after the reset (#437).
        if (isRateLimitError(error)) throw error;
        problems.add("milestones", error);
        console.error(
          `[Metadata] Failed to mirror milestones for ${repository.name} to org ${orgName}/${targetRepoName}: ${
            error instanceof Error ? error.message : String(error)
          }`
        );
        // Continue with other metadata operations even if milestones fail
      }
    }

    // Reconcile metadata on every sync. See note in mirrorGithubRepoToGitea
    // above. The underlying mirror* functions are idempotent.
    // Copies of GitHub uploads (#682), used by the passes below and the
    // sweep after them.
    const uploads =
      mirrorOptions.mirrorUploads && metadataClient !== null
        ? await createUploadCopier({
            config,
            octokit: uploadsFrom ? null : metadataClient,
            uploadsFrom,
            repository,
            giteaOwner: orgName,
            giteaRepoName: targetRepoName,
          })
        : undefined;

    const shouldMirrorIssuesThisRun = mirrorOptions.mirrorIssues && metadataClient !== null;

    console.debug(
      `[Metadata] Issue mirroring check: mirrorIssues=${mirrorOptions.mirrorIssues}, isStarred=${repository.isStarred}, starredCodeOnly=${config.githubConfig?.starredCodeOnly}, shouldMirrorIssues=${shouldMirrorIssuesThisRun}`
    );

    if (shouldMirrorIssuesThisRun) {
      try {
        const issuesCursor = await mirrorGitRepoIssuesToGitea({
          config,
          octokit: metadataClient,
          milestoneIds,
          repository,
          giteaOwner: orgName,
          giteaRepoName: targetRepoName,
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
          `[Metadata] Successfully mirrored issues for ${repository.name} to org ${orgName}/${targetRepoName}`
        );
      } catch (error) {
        // A rate limit is not this repository's fault and the other
        // components would run into the same wall: fail the mirror so the
        // scheduler puts the row back and retries after the reset (#437).
        if (isRateLimitError(error)) throw error;
        problems.add("issues", error);
        console.error(
          `[Metadata] Failed to mirror issues for ${repository.name} to org ${orgName}/${targetRepoName}: ${
            error instanceof Error ? error.message : String(error)
          }`
        );
        // Continue with other metadata operations even if issues fail
      }
    }

    // Copied comments and discussions link to the mirror by name: point
    // them here when they were written for another place (#700).
    if (
      await pointLinksAtMirror({
        config,
        mirror: { owner: orgName, repo: targetRepoName },
        state: metadataState,
        copiesLinks:
          metadataClient !== null &&
          ((mirrorOptions.mirrorPullRequests && mirrorOptions.mirrorPullRequestComments) ||
            mirrorOptions.mirrorDiscussions),
      })
    ) {
      metadataUpdated = true;
    }

    const shouldMirrorPullRequests = mirrorOptions.mirrorPullRequests && metadataClient !== null;

    console.debug(
      `[Metadata] Pull request mirroring check: mirrorPullRequests=${mirrorOptions.mirrorPullRequests}, isStarred=${repository.isStarred}, starredCodeOnly=${config.githubConfig?.starredCodeOnly}, shouldMirrorPullRequests=${shouldMirrorPullRequests}`
    );

    if (shouldMirrorPullRequests) {
      try {
        const pullRequestsCursor = await mirrorGitRepoPullRequestsToGitea({
          config,
          octokit: metadataClient,
          milestoneIds,
          repository,
          giteaOwner: orgName,
          giteaRepoName: targetRepoName,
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
          `[Metadata] Successfully mirrored pull requests for ${repository.name} to org ${orgName}/${targetRepoName}`
        );
      } catch (error) {
        // A rate limit is not this repository's fault and the other
        // components would run into the same wall: fail the mirror so the
        // scheduler puts the row back and retries after the reset (#437).
        if (isRateLimitError(error)) throw error;
        problems.add("pull requests", error);
        console.error(
          `[Metadata] Failed to mirror pull requests for ${repository.name} to org ${orgName}/${targetRepoName}: ${
            error instanceof Error ? error.message : String(error)
          }`
        );
        // Continue with other metadata operations even if PRs fail
      }
    }

    // Published GitHub security advisories, as issues (#561).
    if (mirrorOptions.mirrorSecurityAdvisories && octokit !== null) {
      try {
        await mirrorSecurityAdvisoriesToGitea({
          config,
          octokit,
          repository,
          giteaOwner: orgName,
          giteaRepoName: targetRepoName,
          uploads,
        });
        metadataState.components.securityAdvisories = true;
        metadataUpdated = true;
      } catch (error) {
        // A rate limit is not this repository's fault and the other
        // components would run into the same wall: fail the mirror so the
        // scheduler puts the row back and retries after the reset (#437).
        if (isRateLimitError(error)) throw error;
        problems.add("security advisories", error);
        console.error(
          `[Metadata] Failed to mirror security advisories for ${repository.name}: ${
            error instanceof Error ? error.message : String(error)
          }`
        );
        // Continue with other metadata operations even if advisories fail
      }
    }

    // GitHub discussions, as issues (#632).
    if (mirrorOptions.mirrorDiscussions && octokit !== null) {
      try {
        const discussions = await mirrorDiscussionsToGitea({
          config,
          octokit,
          repository,
          giteaOwner: orgName,
          giteaRepoName: targetRepoName,
          syncCursor: metadataState.syncCursors.discussions,
          uploads,
        });
        if (discussions.cursor) metadataState.syncCursors.discussions = discussions.cursor;
        metadataState.components.discussions = true;
        metadataUpdated = true;
      } catch (error) {
        if (isRateLimitError(error)) throw error;
        problems.add("discussions", error);
        console.error(
          `[Metadata] Failed to mirror discussions for ${repository.fullName}: ${
            error instanceof Error ? error.message : String(error)
          }`
        );
      }
    }

    // Copies of GitHub uploads (#682): the passes above linked the ones
    // already copied; this copies the rest and records how far it got.
    if (uploads) {
      await uploads.sweep(metadataState);
      metadataUpdated = true;
    }

    if (mirrorOptions.mirrorContainerImages) {
      await copyContainerImages({
        config,
        octokit,
        connection: sourceConnection,
        repository,
        giteaOwner: orgName,
        giteaRepoName: targetRepoName,
        imageOptions: mirrorOptions,
        problems,
      });
    }

    // Labels-only path; issues run above already creates/reconciles labels.
    const shouldMirrorLabels =
      mirrorOptions.mirrorLabels && !shouldMirrorIssuesThisRun && metadataClient !== null;

    console.debug(
      `[Metadata] Label mirroring check: mirrorLabels=${mirrorOptions.mirrorLabels}, issuesRunning=${shouldMirrorIssuesThisRun}, isStarred=${repository.isStarred}, starredCodeOnly=${config.githubConfig?.starredCodeOnly}, shouldMirrorLabels=${shouldMirrorLabels}`
    );

    if (shouldMirrorLabels) {
      try {
        await mirrorGitRepoLabelsToGitea({
          config,
          octokit: metadataClient,
          repository,
          giteaOwner: orgName,
          giteaRepoName: targetRepoName,
        });
        metadataState.components.labels = true;
        metadataUpdated = true;
        console.debug(
          `[Metadata] Successfully mirrored labels for ${repository.name} to org ${orgName}/${targetRepoName}`
        );
      } catch (error) {
        // A rate limit is not this repository's fault and the other
        // components would run into the same wall: fail the mirror so the
        // scheduler puts the row back and retries after the reset (#437).
        if (isRateLimitError(error)) throw error;
        problems.add("labels", error);
        console.error(
          `[Metadata] Failed to mirror labels for ${repository.name} to org ${orgName}/${targetRepoName}: ${
            error instanceof Error ? error.message : String(error)
          }`
        );
        // Continue with other metadata operations even if labels fail
      }
    }

    if (metadataUpdated) {
      metadataState.lastSyncedAt = new Date().toISOString();
    }

    console.log(
      `Repository ${repository.name} mirrored successfully to organization ${orgName} as ${targetRepoName}`
    );

    const problem = problems.message();

    // Mark repos as "mirrored" in DB
    await db
      .update(repositories)
      .set({
        status: repoStatusEnum.parse("mirrored"),
        updatedAt: new Date(),
        lastMirrored: new Date(),
        errorMessage: problem,
        mirroredLocation: `${orgName}/${targetRepoName}`,
        ...repositoryDestinationColumns(resolveDestinationIdentity(config)),
        // The mirror was just created with the source's current token.
        mirrorTokenSetAt: repoSource ? sourceTokenVersion(repoSource) : null,
        metadata: metadataUpdated
          ? serializeRepositoryMetadataState(metadataState)
          : repository.metadata ?? null,
      })
      .where(eq(repositories.id, repository.id!));

    //create a mirror job
    await createMirrorJob({
      kind: "mirror",
      userId: config.userId,
      repositoryId: repository.id,
      repositoryName: repository.name,
      message: `Repository ${repository.name} mirrored successfully${targetRepoName !== repository.name ? ` as ${targetRepoName}` : ''}`,
      details: problem ?? `Repository ${repository.fullName} was mirrored to Gitea at ${orgName}/${targetRepoName}`,
      status: problem ? "warning" : "mirrored",
    });
    if (problem) notifyPartsLeftOut(config.userId, repository, problem);

    return migrateRes.data;
  } catch (error) {
    if (isRateLimitError(error)) {
      // Not a failure: the repository goes back to where it was (#660).
      await recordRateLimitPause({
        userId: config.userId,
        repository,
        action: "mirror",
        error,
        extraUpdate: migrateSucceeded ? {} : { mirroredLocation: "" },
      });
      throw error;
    }

    console.error(
      `Error while mirroring repository ${repository.name}: ${
        error instanceof Error ? error.message : String(error)
      }`
    );
    // Mark repos as "failed" in DB. For starred repos, clear mirroredLocation
    // to release the name claim for retry. For non-starred repos, preserve it
    // since the Gitea repo may partially exist and we need the location for recovery.
    const failureUpdate2: Record<string, any> = {
      status: repoStatusEnum.parse("failed"),
      updatedAt: new Date(),
      errorMessage: error instanceof Error ? error.message : "Unknown error",
    };
    // Only clear mirroredLocation if the Gitea migrate call itself failed.
    // If migrate succeeded but metadata mirroring failed, preserve the
    // location since the repo physically exists in Gitea.
    if (!migrateSucceeded) {
      failureUpdate2.mirroredLocation = "";
    }
    await db
      .update(repositories)
      .set(failureUpdate2)
      .where(eq(repositories.id, repository.id!));

    // Append log for failure
    await createMirrorJob({
      kind: "mirror",
      userId: config.userId || "", // userId is going to be there anyways
      repositoryId: repository.id,
      repositoryName: repository.name,
      message: `Failed to mirror repository: ${repository.name}`,
      details: `Repository ${repository.name} failed to mirror. Error: ${
        error instanceof Error ? error.message : "Unknown error"
      }`,
      status: "failed",
    });
    if (error instanceof Error) {
      throw new Error(`Failed to mirror repository: ${error.message}`);
    }
    throw new Error("Failed to mirror repository: An unknown error occurred.");
  } finally {
    release();
  }
}

export async function mirrorGitHubOrgRepoToGiteaOrg({
  config,
  octokit,
  repository,
  orgName,
}: {
  config: Partial<Config>;
  octokit: Octokit | null;
  repository: Repository;
  orgName: string;
}) {
  try {
    if (!config.giteaConfig?.url || !config.giteaConfig?.token) {
      throw new Error("Gitea config is required.");
    }

    // The organization is created with the mirror, not before the check for
    // one that already exists (#757).
    return await mirrorGitHubRepoToGiteaOrg({
      octokit,
      config,
      repository,
      orgName,
    });
  } catch (error) {
    if (error instanceof Error) {
      throw new Error(`Failed to mirror repository: ${error.message}`);
    }
    throw new Error("Failed to mirror repository: An unknown error occurred.");
  }
}

export async function mirrorGitHubOrgToGitea({
  organization,
  octokit,
  config,
  resolveRepositoryOctokit,
}: {
  organization: Organization;
  octokit: Octokit | null;
  config: Partial<Config>;
  /**
   * GitHub client for one repository, built from that repository's own
   * source. Organizations are shared across sources, so the repos inside
   * one org can come from different hosts; without a resolver every repo
   * gets the single passed-in client.
   */
  resolveRepositoryOctokit?: (repository: Repository) => Octokit | null;
}) {
  // Reset by nobody while it runs, however long that takes (#867).
  const release = holdInFlight(organization.id);
  try {
    if (
      !config.userId ||
      !config.id ||
      !config.giteaConfig?.url
    ) {
      throw new Error("Config and Gitea URL are required.");
    }

    console.log(`Mirroring organization ${organization.name}`);

    //mark the org as "mirroring" in DB
    await db
      .update(organizations)
      .set({
        isIncluded: true,
        status: "mirroring",
        updatedAt: new Date(),
      })
      .where(eq(organizations.id, organization.id!));

    // Append log for "mirroring" status
    await createMirrorJob({
      kind: "mirror",
      userId: config.userId,
      organizationId: organization.id,
      organizationName: organization.name,
      message: `Started mirroring organization: ${organization.name}`,
      details: `Organization ${organization.name} is now in the mirroring state.`,
      status: repoStatusEnum.parse("mirroring"),
    });

    // Get the mirror strategy - use preserveOrgStructure for backward compatibility
    const mirrorStrategy = config.githubConfig?.mirrorStrategy ||
      (config.giteaConfig?.preserveOrgStructure ? "preserve" : "flat-user");

    let giteaOrgId: number | undefined;
    let targetOrgName: string;

    // GitHub and GitLab destinations are pushed by the engine, which creates
    // the target repository (and a GitLab group) itself; no Gitea
    // organization is created for them.
    const pushTransport = usesPushEngine(config);

    // Determine the target organization based on strategy
    if (organization.destinationOrg) {
      // Organization-level override takes precedence over the strategy
      targetOrgName = organization.destinationOrg;
      giteaOrgId = pushTransport ? undefined : await getOrCreateGiteaOrg({
        orgId: organization.id,
        orgName: targetOrgName,
        config,
      });
      console.log(`Using organization override: ${organization.name} -> ${targetOrgName}`);
    } else if (mirrorStrategy === "single-org" && config.giteaConfig?.organization) {
      // For single-org strategy, use the configured destination organization
      targetOrgName = config.giteaConfig.organization || config.giteaConfig.defaultOwner;
      giteaOrgId = pushTransport ? undefined : await getOrCreateGiteaOrg({
        orgId: organization.id,
        orgName: targetOrgName,
        config,
      });
      console.log(`Using single organization strategy: all repos will go to ${targetOrgName}`);
    } else if (mirrorStrategy === "preserve") {
      // For preserve strategy, create/use an org with the same name as the
      // source, or the closest one the destination accepts (#771)
      const defaultOwner = config.giteaConfig?.defaultOwner || "";
      targetOrgName = destinationOwnerName(organization.name, config.giteaConfig?.provider, defaultOwner);
      giteaOrgId = pushTransport || targetOrgName === defaultOwner ? undefined : await getOrCreateGiteaOrg({
        orgId: organization.id,
        orgName: targetOrgName,
        config,
      });
    } else {
      // flat-user: no organizations should be created at all.
      // mixed: org repos resolve per-repo via getGiteaRepoOwnerAsync in the
      // loop below (creating their target orgs on demand), so there is
      // nothing to pre-create here either.
      console.log(
        mirrorStrategy === "mixed"
          ? `Using mixed strategy: repos will be resolved per-repo (orgs created on demand)`
          : `Using flat-user strategy: repos will be placed under user account`
      );
      targetOrgName = config.giteaConfig?.defaultOwner || "";
    }

    // Query the db with the org name and get the repos. An organization
    // pinned to one source only mirrors that source's repositories of the
    // name; unpinned organizations (and pins whose source is gone) keep the
    // pre-multi-source behavior of following every connected source.
    const pinnedSource = findSourceForOrganization(
      organization,
      await listSources(config.userId)
    );
    const orgRepos = pinnedSource
      ? await db
          .select()
          .from(repositories)
          .where(
            and(
              eq(repositories.userId, config.userId),
              eq(repositories.organization, organization.name),
              eq(repositories.sourceId, pinnedSource.id)
            )
          )
      : await db
          .select()
          .from(repositories)
          .where(
            and(
              eq(repositories.userId, config.userId),
              eq(repositories.organization, organization.name)
            )
          );

    // The organization's fork policy (override -> global skipForks) drops
    // forked repositories from the batch so they are neither mirrored here
    // nor re-mirrored by later runs until the policy changes.
    const skipOrgForks = resolveOrganizationSkipForks({
      orgOverrides: organization.mirrorOverrides,
      config,
    });
    const mirrorableOrgRepos = skipOrgForks
      ? orgRepos.filter((repo) => !repo.isForked)
      : orgRepos;
    if (skipOrgForks && orgRepos.length !== mirrorableOrgRepos.length) {
      console.log(
        `Skipping ${orgRepos.length - mirrorableOrgRepos.length} forked repositories for organization ${organization.name} (skip forks is on)`
      );
    }

    if (mirrorableOrgRepos.length === 0) {
      console.log(
        `No repositories found for organization ${organization.name} - marking as successfully mirrored`
      );
    } else {
      console.log(
        `Mirroring ${mirrorableOrgRepos.length} repositories for organization ${organization.name}`
      );

      // Import the processWithRetry function
      const { processWithRetry } = await import("@/lib/utils/concurrency");

      // Process repositories in parallel with concurrency control
      await processWithRetry(
        mirrorableOrgRepos,
        // Each repository's lines name it (#652).
        async (repo) => withRepositoryLog(repo.fullName, async () => {
          // Prepare repository data
          const repoData = {
            ...repo,
            status: repo.status as RepoStatus,
            visibility: repo.visibility as RepositoryVisibility,
            lastMirrored: repo.lastMirrored ?? undefined,
            errorMessage: repo.errorMessage ?? undefined,
            organization: repo.organization ?? undefined,
            forkedFrom: repo.forkedFrom ?? undefined,
            mirroredLocation: repo.mirroredLocation || "",
          };

          // Log the start of mirroring
          console.debug(
            `Starting mirror for repository: ${repo.name} from GitHub org ${organization.name}`
          );

          if (pushTransport) {
            const { pushMirrorRepository } = await import("./push-engine/mirror");
            await pushMirrorRepository({ config, repository: repoData });
            return repo;
          }

          // Repos in one organization can come from different sources, so
          // the GitHub client is resolved per repository when a resolver is
          // available, and shared otherwise.
          const repoOctokit = resolveRepositoryOctokit
            ? resolveRepositoryOctokit(repoData)
            : octokit;

          // Resolve per repo with the canonical precedence
          const owner = await getGiteaRepoOwnerAsync({ config, repository: repoData });

          let outcome: unknown;
          if (owner === config.giteaConfig?.defaultOwner) {
            outcome = await mirrorGithubRepoToGitea({
              octokit: repoOctokit,
              repository: repoData,
              config,
            });
          } else if (owner === targetOrgName && giteaOrgId !== undefined) {
            outcome = await mirrorGitHubRepoToGiteaOrg({
              octokit: repoOctokit,
              config,
              repository: repoData,
              giteaOrgId,
              orgName: targetOrgName,
            });
          } else {
            // Created with the mirror, if one is created (#757).
            outcome = await mirrorGitHubRepoToGiteaOrg({
              octokit: repoOctokit,
              config,
              repository: repoData,
              orgName: owner,
            });
          }

          // A repository another run already owns was skipped, not mirrored (#744).
          return wasSkippedAsInFlight(outcome) ? null : repo;
        }, await settledRepositoryStatus(repo.id)),
        {
          concurrencyLimit: 3, // Process 3 repositories at a time
          maxRetries: 2,
          retryDelay: 2000,
          onProgress: (completed, total, result) => {
            const percentComplete = Math.round((completed / total) * 100);
            if (result) {
              console.log(
                `Mirrored repository "${result.name}" in organization ${organization.name} (${completed}/${total}, ${percentComplete}%)`
              );
            }
          },
          onRetry: (repo, error, attempt) => {
            console.warn(
              `Retrying repository ${repo.name} in organization ${organization.name} (attempt ${attempt}): ${error.message}`
            );
          },
        }
      );
    }

    console.log(`Organization ${organization.name} mirrored successfully`);

    // Mark org as "mirrored" in DB
    await db
      .update(organizations)
      .set({
        status: "mirrored",
        updatedAt: new Date(),
        lastMirrored: new Date(),
        errorMessage: null,
      })
      .where(eq(organizations.id, organization.id!));

    // Append log for "mirrored" status
    await createMirrorJob({
      kind: "mirror",
      userId: config.userId,
      organizationId: organization.id,
      organizationName: organization.name,
      message: `Successfully mirrored organization: ${organization.name}`,
      details:
        orgRepos.length === 0
          ? `Organization ${organization.name} was processed successfully (no repositories found).`
          : `Organization ${organization.name} was mirrored to Gitea with ${orgRepos.length} repositories.`,
      status: repoStatusEnum.parse("mirrored"),
    });
  } catch (error) {
    console.error(
      `Error while mirroring organization ${organization.name}: ${
        error instanceof Error ? error.message : String(error)
      }`
    );

    // Mark org as "failed" in DB
    await db
      .update(organizations)
      .set({
        status: "failed",
        updatedAt: new Date(),
        errorMessage: error instanceof Error ? error.message : "Unknown error",
      })
      .where(eq(organizations.id, organization.id!));

    // Append log for failure
    await createMirrorJob({
      kind: "mirror",
      userId: config.userId || "", // userId is going to be there anyways
      organizationId: organization.id,
      organizationName: organization.name,
      message: `Failed to mirror organization: ${organization.name}`,
      details: `Organization ${organization.name} failed to mirror. Error: ${
        error instanceof Error ? error.message : "Unknown error"
      }`,
      status: repoStatusEnum.parse("failed"),
    });

    if (error instanceof Error) {
      throw new Error(`Failed to mirror repository: ${error.message}`);
    }
    throw new Error("Failed to mirror repository: An unknown error occurred.");
  } finally {
    release();
  }
}

export const syncGiteaRepo = async ({
  config,
  repository,
  plan,
}: {
  config: Partial<Config>;
  repository: Repository;
  /** The steps a scheduled sync runs (#740); all of them without one. */
  plan?: import("./change-detection").SyncPlan;
}) => {
  // Use the enhanced sync function that handles non-mirror repos
  const { syncGiteaRepoEnhanced } = await import("./gitea-enhanced");
  
  try {
    return await syncGiteaRepoEnhanced(plan ? { config, repository, plan } : { config, repository });
  } catch (error) {
    // A rate limit stop goes up as it is, so callers still see what it is
    // and its message is not nested once more.
    if (isRateLimitError(error)) throw error;
    // Re-throw with original function name for backward compatibility
    if (error instanceof Error) {
      throw new Error(`Failed to sync repository: ${error.message}`);
    }
    throw new Error("Failed to sync repository: An unknown error occurred.");
  }
};

/**
 * Build the JSON body for creating/updating a Gitea release.
 *
 * Gitea/Forgejo expose the release title through the JSON field `name`, not
 * `title` (the API Go struct is `Title string \`json:"name"\``); sending `title`
 * is silently ignored and leaves the release name blank (#334). Create and update
 * send the same fields; `target` is intentionally omitted (see #331/#333) so Gitea
 * attaches the release to the already-synced tag instead of 404-ing on the target.
 */
export function buildGiteaReleasePayload(
  release: { tag_name: string; name?: string | null; draft?: boolean; prerelease?: boolean },
  releaseNote: string
): { tag_name: string; name: string; body: string; draft?: boolean; prerelease?: boolean } {
  return {
    tag_name: release.tag_name,
    name: release.name || release.tag_name,
    body: releaseNote,
    draft: release.draft,
    prerelease: release.prerelease,
  };
}

/**
 * Build the JSON body for a Gitea issue / PR-as-issue edit (PATCH .../issues/{index}).
 *
 * Deliberately excludes `labels`: Gitea's `EditIssueOption` has no `labels` field
 * (only `CreateIssueOption` does), so any `labels` key here is silently dropped —
 * the same class of bug as the release `title` mix-up (#334 sibling). Labels are
 * applied separately via the labels sub-resource (see buildGiteaIssueLabelsPayload).
 */
export function buildGiteaIssueEditPayload(opts: {
  title: string;
  /** Left out to keep the body the issue has. */
  body?: string;
  closed: boolean;
  /** Gitea milestone id to set, 0 to clear it, undefined to leave it alone. */
  milestone?: number;
}): { title: string; body?: string; state: "open" | "closed"; milestone?: number } {
  const payload: { title: string; body?: string; state: "open" | "closed"; milestone?: number } = {
    title: opts.title,
    state: opts.closed ? "closed" : "open",
  };
  if (opts.body !== undefined) payload.body = opts.body;
  if (opts.milestone !== undefined) payload.milestone = opts.milestone;
  return payload;
}

/**
 * How the body of a basic pull request issue starts. The full one starts with
 * a heading and links the pull request as `**Original PR:**`; a version that
 * misses a section keeps this wording on its link line instead (#629).
 */
const BASIC_PULL_REQUEST_BODY_START = "**Original Pull Request:**";

export type PullRequestBodyKind = "full" | "partial" | "basic" | "empty";

/**
 * What a mirrored pull request issue holds.
 *
 * - "full": author, branches, commits and changed files.
 * - "partial": the same, except the commits or the changed files, which
 *   GitHub did not give; that section says so.
 * - "basic": the link, state and description only, written when GitHub
 *   would not give the pull request's details.
 * - "empty": no body, so nothing worth keeping.
 *
 * Partial and basic issues are tried again on every sync until they are full.
 */
export function pullRequestBodyKind(body: unknown): PullRequestBodyKind {
  const text = typeof body === "string" ? body.trimStart() : "";
  if (!text) return "empty";
  if (text.startsWith(BASIC_PULL_REQUEST_BODY_START)) return "basic";
  // Only the information block, so a description quoting the marker does not count.
  const info = text.split("\n---")[0];
  return info.split("\n").some((line) => line.startsWith(BASIC_PULL_REQUEST_BODY_START))
    ? "partial"
    : "full";
}

interface PullRequestBodyParts {
  pr: {
    html_url: string;
    user?: { login?: string; html_url?: string } | null;
    created_at: string;
    state: string;
    merged_at: string | null;
    base: { ref: string };
    head: { ref: string };
    body?: string | null;
  };
  detail: {
    merged_by?: { login?: string; html_url?: string } | null;
    additions?: number;
    deletions?: number;
    changed_files?: number;
  };
  /** Null when GitHub did not give them. */
  commits: Array<{ sha: string; html_url: string; commit: { message: string } }> | null;
  /**
   * Null when GitHub did not give them this time; "unavailable" when GitHub
   * says it cannot make this pull request's diff, which a retry does not
   * change (#678).
   */
  files: Array<{ filename: string; status?: string; additions: number; deletions: number }> | null | "unavailable";
  /** Where the pull request is kept: "GitHub", or a Gitea or Forgejo host (#720). */
  source?: string;
}

/**
 * Whether GitHub refused to list a pull request's changed files because it
 * cannot make its diff: a 422 naming the diff as not available. GitHub says
 * "Sorry, there was a problem generating this diff" when the repository no
 * longer has the commits, and "this diff is taking too long to generate"
 * for a very large one.
 */
export function isDiffNotAvailable(error: unknown): boolean {
  const { status, response } = (error ?? {}) as { status?: unknown; response?: { data?: { errors?: unknown } } };
  const errors = response?.data?.errors;
  return (
    status === 422 &&
    Array.isArray(errors) &&
    errors.some((entry) => entry?.field === "diff" && entry?.code === "not_available")
  );
}

/**
 * The body of a mirrored pull request issue. A section GitHub did not give
 * says so, and the link line then marks the issue as partial so the next
 * sync tries again (#629).
 */
/**
 * A date as 2026-12-09, in UTC. The server's own locale would write 12/9/2026,
 * which half the world reads as the 12th of September.
 */
const isoDate = (timestamp: string) => new Date(timestamp).toISOString().slice(0, 10);

export function buildPullRequestIssueBody({ pr, detail, commits, files, source = "GitHub" }: PullRequestBodyParts): {
  body: string;
  kind: "full" | "partial";
} {
  // Changed files GitHub cannot show are a final answer, not a gap to fill.
  const kind = commits && files ? "full" : "partial";
  let body = `## 📋 Pull Request Information\n\n`;
  body += `${kind === "full" ? "**Original PR:**" : BASIC_PULL_REQUEST_BODY_START} ${pr.html_url}\n`;
  body += `**Author:** [@${pr.user?.login}](${pr.user?.html_url})\n`;
  body += `**Created:** ${isoDate(pr.created_at)}\n`;
  body += `**Status:** ${pr.state === 'closed' ? (pr.merged_at ? '✅ Merged' : '❌ Closed') : '🔄 Open'}\n`;

  if (pr.merged_at) {
    body += `**Merged:** ${isoDate(pr.merged_at)}\n`;
    body += `**Merged by:** [@${detail.merged_by?.login}](${detail.merged_by?.html_url})\n`;
  }

  body += `\n**Base:** \`${pr.base.ref}\` ← **Head:** \`${pr.head.ref}\`\n`;
  body += `\n---\n\n`;

  // Commit history (up to 10 commits)
  if (!commits) {
    body += `### 📝 Commits\n\n_${source} did not return the commits this time. The next sync tries again._\n\n`;
  } else if (commits.length > 0) {
    body += `### 📝 Commits (${commits.length}${commits.length >= 10 ? '+' : ''})\n\n`;
    commits.slice(0, 10).forEach(commit => {
      const shortSha = commit.sha.substring(0, 7);
      body += `- [\`${shortSha}\`](${commit.html_url}) ${commit.commit.message.split('\n')[0]}\n`;
    });
    if (commits.length > 10) {
      body += `\n_...and ${commits.length - 10} more commits_\n`;
    }
    body += `\n`;
  }

  // File changes summary
  if (files === "unavailable") {
    body += `### 📊 Changes\n\n_${source} cannot show the changed files of this pull request._\n\n`;
  } else if (!files || files.length > 0) {
    // Gitea and Forgejo answer 0 for a merged pull request whose branch is
    // gone; the files listed still carry their counts.
    const listedFiles = Array.isArray(files) ? files : [];
    const additions = detail.additions || listedFiles.reduce((sum, file) => sum + (file.additions || 0), 0);
    const deletions = detail.deletions || listedFiles.reduce((sum, file) => sum + (file.deletions || 0), 0);
    const changedFiles = detail.changed_files || files?.length || 0;

    body += `### 📊 Changes\n\n`;
    body += `**${changedFiles} file${changedFiles !== 1 ? 's' : ''} changed** `;
    body += `(+${additions} additions, -${deletions} deletions)\n\n`;

    if (!files) {
      body += `_${source} did not return the list of changed files this time. The next sync tries again._\n\n`;
    } else {
      // List changed files (up to 20)
      body += `<details>\n<summary>View changed files</summary>\n\n`;
      files.slice(0, 20).forEach(file => {
        const changeIndicator = file.status === 'added' ? '➕' :
                               file.status === 'removed' ? '➖' : '📝';
        body += `${changeIndicator} \`${file.filename}\` (+${file.additions} -${file.deletions})\n`;
      });
      if (files.length > 20) {
        body += `\n_...and ${files.length - 20} more files_\n`;
      }
      body += `\n</details>\n\n`;
    }
  }

  // Original PR description
  body += `### 📄 Description\n\n`;
  body += pr.body || '_No description provided_';
  body += `\n\n---\n`;
  body += source === "GitHub"
    ? `\n<sub>🔄 This issue represents a GitHub Pull Request. `
    : `\n<sub>🔄 This issue represents a pull request on ${source}. `;
  body += `It cannot be merged through Gitea due to API limitations.</sub>`;

  return { body, kind };
}

/**
 * Gitea milestone ids by title for the milestones that exist on GitHub, as
 * returned by mirrorGitRepoMilestonesToGitea. Milestones made in Gitea
 * alone are not in it.
 */
export type GiteaMilestoneIds = Map<string, number>;

/**
 * The Gitea milestone a mirrored issue or pull request should carry (#460):
 * the id of the milestone with the same title, 0 when the GitHub item has
 * none, or undefined when it cannot be told (milestones are not mirrored
 * for this repository, or this one is missing in Gitea). Undefined means
 * leave the Gitea side as it is.
 */
export function resolveGiteaMilestoneId(
  milestoneIds: GiteaMilestoneIds | undefined,
  githubMilestone: { title?: string | null } | null | undefined
): number | undefined {
  if (!milestoneIds) return undefined;
  const title = githubMilestone?.title;
  if (!title) return 0;
  const id = milestoneIds.get(title);
  return typeof id === "number" && id > 0 ? id : undefined;
}

/**
 * The milestone value to send when editing an existing Gitea issue: the
 * wanted id when it differs from what the issue carries, otherwise
 * undefined so the edit does not touch it (and Gitea writes no timeline
 * entry). A milestone made in Gitea alone is never cleared, only one that
 * mirrors a GitHub milestone.
 */
export function giteaMilestoneEdit(
  existingIssue: { milestone?: { id?: number } | null } | null | undefined,
  milestoneIds: GiteaMilestoneIds | undefined,
  githubMilestone: { title?: string | null } | null | undefined
): number | undefined {
  const wanted = resolveGiteaMilestoneId(milestoneIds, githubMilestone);
  if (wanted === undefined) return undefined;
  const current = existingIssue?.milestone?.id ?? 0;
  if (current === wanted) return undefined;
  if (wanted === 0 && ![...milestoneIds!.values()].includes(current)) return undefined;
  return wanted;
}

/**
 * Record a milestone edit on the cached Gitea issue, so a retry of the same
 * item does not send it again.
 */
function rememberGiteaMilestone(
  existingIssue: { milestone?: { id?: number } | null } | null | undefined,
  milestone: number | undefined
) {
  if (!existingIssue || milestone === undefined) return;
  existingIssue.milestone = milestone ? { id: milestone } : null;
}

/**
 * Build the JSON body for the Gitea issue labels sub-resource
 * (PUT .../issues/{index}/labels), which replaces the full label set idempotently.
 */
export function buildGiteaIssueLabelsPayload(labelIds: number[]): { labels: number[] } {
  return { labels: labelIds ?? [] };
}

/**
 * Replace the label set on an existing Gitea issue (or PR-as-issue) via the
 * dedicated labels sub-resource.
 *
 * Gitea/Forgejo's `EditIssueOption` has no `labels` field (only
 * `CreateIssueOption` does), so a `labels` key in a `PATCH .../issues/{index}`
 * body is silently dropped by the JSON decoder — the same class of bug as the
 * release `title` vs `name` mix-up (#334). Label changes on an already-mirrored
 * issue therefore have to go through `PUT .../issues/{index}/labels`, which
 * replaces the whole set idempotently: it both applies newly added labels and
 * removes ones deleted upstream.
 *
 * Best-effort: labels are secondary metadata, so a transient failure here is
 * logged and left to self-heal on the next sync rather than failing (and
 * retrying) the entire issue + comment mirror.
 */
/** The labels of a GitHub issue or pull request, as names with their color. */
function githubLabelsOf(labels: unknown): Array<{ name: string; color?: string | null }> {
  if (!Array.isArray(labels)) return [];
  return labels
    .map((label) => (typeof label === "string" ? { name: label } : label))
    .filter((label): label is { name: string; color?: string | null } => typeof label?.name === "string" && label.name !== "");
}

/** A GitHub label color ("d73a4a") as Gitea takes it ("#d73a4a"). */
function githubLabelColor(color?: string | null): string | undefined {
  return color ? `#${color.replace(/^#/, "")}` : undefined;
}

/** Whether a Gitea issue already carries exactly these label ids. */
function sameLabelIds(current: unknown, wanted: number[]): boolean {
  const have = (Array.isArray(current) ? current : [])
    .map((label: any) => Number(label?.id))
    .sort((a, b) => a - b);
  const want = [...wanted].sort((a, b) => a - b);
  return have.join(",") === want.join(",");
}

/**
 * Whether the mirrored issue already says all of this. Gitea marks an issue as
 * updated even when an edit changes nothing, and on a repository with
 * thousands of them those edits took most of the time (#867).
 */
function giteaIssueMatches(
  existing: { title?: string | null; body?: string | null; state?: string | null },
  wanted: ReturnType<typeof buildGiteaIssueEditPayload>
): boolean {
  return (
    wanted.milestone === undefined &&
    existing.title === wanted.title &&
    (wanted.body === undefined || String(existing.body ?? "") === wanted.body) &&
    existing.state === wanted.state
  );
}

async function reconcileGiteaIssueLabels({
  config,
  decryptedConfig,
  giteaOwner,
  repoName,
  issueNumber,
  labelIds,
}: {
  config: Partial<Config>;
  decryptedConfig: Config;
  giteaOwner: string;
  repoName: string;
  issueNumber: number;
  labelIds: number[];
}): Promise<void> {
  try {
    await httpPut(
      `${config.giteaConfig!.url}/api/v1/repos/${giteaOwner}/${repoName}/issues/${issueNumber}/labels`,
      buildGiteaIssueLabelsPayload(labelIds),
      { Authorization: `token ${decryptedConfig.giteaConfig!.token}` }
    );
  } catch (error) {
    console.warn(
      `[Labels] Failed to reconcile labels on issue #${issueNumber}: ${
        error instanceof Error ? error.message : String(error)
      } (will retry on next sync)`
    );
  }
}

export const mirrorGitRepoIssuesToGitea = async ({
  config,
  octokit,
  repository,
  giteaOwner,
  giteaRepoName,
  syncCursor,
  passProgress,
  onPassProgress,
  milestoneIds,
  issueState = "all",
  includeComments = true,
  includeMedia = true,
  uploads,
}: {
  config: Partial<Config>;
  octokit: Octokit;
  repository: Repository;
  giteaOwner: string;
  giteaRepoName?: string;
  /**
   * Which source issues get created. "all" keeps the historical behavior.
   * The listing still asks for every state, so an issue that is already
   * mirrored keeps following GitHub when it leaves the filter: closing it
   * there closes the copy. Nothing is deleted.
   */
  issueState?: IssueStateFilter;
  /** Copy issue comments. Off skips the per-issue comment listing entirely. */
  includeComments?: boolean;
  /** Keep images/videos/attachment links in issue bodies and comments. */
  includeMedia?: boolean;
  /** Copies GitHub uploads into the mirror (#682); see issue-uploads.ts. */
  uploads?: UploadCopier;
  /**
   * Gitea milestone ids by title from the milestones pass that ran just
   * before (#460). Without it the issues' milestones are left untouched.
   */
  milestoneIds?: GiteaMilestoneIds;
  /**
   * Watermark from the previous completed issues pass (#449). When set,
   * only issues updated since then are listed and reconciled.
   */
  syncCursor?: MetadataSyncCursor;
  /** Unfinished pass to pick up where it stopped (#449 follow-up). */
  passProgress?: MetadataPassProgress;
  /**
   * Called with the progress to keep when the pass does not finish, and
   * with undefined once a resumed pass completes. The caller persists it
   * right away, since a rate limit ends the sync with a throw.
   */
  /** A finished pass clears its progress and gives the cursor that replaces it. */
  onPassProgress?: (progress: MetadataPassProgress | undefined, cursor?: MetadataSyncCursor) => Promise<void> | void;
}): Promise<MetadataSyncCursor | undefined> => {
  //things covered here are- issue, title, body, labels, comments and assignees
  // The source client arrives as `octokit` (anonymous for a public-only
  // source), so only the destination has to be configured here.
  if (
    !config.giteaConfig?.token ||
    !config.giteaConfig?.url ||
    !config.giteaConfig?.defaultOwner
  ) {
    throw new Error("Missing destination configuration.");
  }

  // Decrypt config tokens for API usage
  const decryptedConfig = decryptConfigTokens(config as Config);
  
  // Use provided giteaRepoName or fall back to repository.name
  const repoName = giteaRepoName || repository.name;
  
  // Log configuration details for debugging
  console.debug(`[Issues] Starting issue mirroring for repository ${repository.name} as ${repoName}`);
  console.debug(`[Issues] Gitea URL: ${config.giteaConfig!.url}`);
  console.debug(`[Issues] Gitea Owner: ${giteaOwner}`);
  console.debug(`[Issues] Gitea Default Owner: ${config.giteaConfig!.defaultOwner}`);
  
  // Verify the repository exists in Gitea before attempting to mirror metadata
  console.debug(`[Issues] Verifying repository ${repoName} exists at ${giteaOwner}`);
  const repoExists = await isRepoPresentInGitea({
    config,
    owner: giteaOwner,
    repoName: repoName,
  });
  
  if (!repoExists) {
    console.error(`[Issues] Repository ${repoName} not found at ${giteaOwner}. Cannot mirror issues.`);
    throw new Error(`Repository ${repoName} does not exist in Gitea at ${giteaOwner}. Please ensure the repository is mirrored first.`);
  }

  const [owner, repo] = repository.fullName.split("/");
  // Where the issues are kept, for the text written with them (#720).
  const sourceName = metadataSourceName(octokit);

  // Incremental sync (#449): once a pass has completed, ask GitHub only
  // for issues updated since then. A new comment, a label, state,
  // milestone, title or body change all bump updated_at, so this is the
  // set that needs reconciling, and the per-issue comment listing below
  // only runs for it. The watermark is the time this listing started.
  const planned = planMetadataPassWithProgress(syncCursor, passProgress);
  let plan = planned.plan;
  let resume = planned.resume;
  const passStartedAt = planned.startedAt;
  if (resume) {
    console.log(
      `[Issues] Resuming an unfinished ${resume.mode} pass for ${repository.fullName} started at ${resume.startedAt}`
    );
  }
  // GitHub numbers this pass has finished, kept if it does not complete.
  const completedNumbers = new Set<number>();
  // Issues that failed wait longer between tries each time (#701). Kept with
  // the unfinished pass: a pass that completes has nothing left to retry.
  const runStartedAt = new Date();
  const retryWaits: RetryWaits = { ...resume?.retryWaits };
  const triedNumbers = new Set<number>();
  const waitingNumbers = new Set<number>();
  const waitsFor = (issue: { number: number; updated_at?: string | null }) =>
    !isRetryDue(retryWaits[String(issue.number)], runStartedAt, issue.updated_at);
  // Issues an earlier state filter left out have not changed since, so an
  // incremental listing would never return them. A pass under a different
  // filter lists everything once.
  if (plan.mode === "incremental" && (syncCursor?.issueState ?? "all") !== issueState) {
    console.log(
      `[Issues] The issue state filter for ${repository.fullName} changed; running a full pass`
    );
    plan = { mode: "full", reason: "the issue state filter changed" };
  }
  // Where and when this pass read the mirror's issues; kept from the last
  // pass until it does (#763).
  let destinationIndex = syncCursor?.destinationIndex;
  const finishPass = async (foundItems?: boolean) => {
    const cursor: MetadataSyncCursor = {
      ...advanceMetadataSyncCursor(syncCursor, plan.mode, passStartedAt, foundItems),
      ...(destinationIndex ? { destinationIndex } : {}),
    };
    const next = issueState === "all" ? cursor : { ...cursor, issueState };
    if (resume || savedAny()) await onPassProgress?.(undefined, next);
    return next;
  };
  let savedCount = 0;
  const savedAny = () => savedCount > 0;
  const keepPassProgress = async () => {
    savedCount = completedNumbers.size;
    const waits = capRetryWaits(retryWaits);
    await onPassProgress?.({
      ...buildPassProgress(plan, passStartedAt, completedNumbers, resume),
      ...(waits ? { retryWaits: waits } : {}),
    });
  };

  const listGitHubIssues = async (since?: string) => {
    const listed = await octokit.paginate(
      octokit.rest.issues.listForRepo,
      since
        ? {
            owner,
            repo,
            state: "all",
            per_page: 100,
            sort: "updated",
            direction: "asc",
            since,
          }
        : {
            owner,
            repo,
            state: "all",
            per_page: 100,
            sort: "created",
            direction: "asc",
          },
      (res) => res.data
    );
    // Filter out pull requests
    const onlyIssues = listed.filter((issue) => !(issue as any).pull_request);
    if (since) {
      // Process in creation order, like the full pass, so issues opened
      // since the last pass are created in Gitea in their GitHub order.
      onlyIssues.sort(
        (a, b) =>
          new Date(a.created_at).getTime() - new Date(b.created_at).getTime() ||
          a.number - b.number
      );
    }
    return onlyIssues;
  };

  let filteredIssues: Awaited<ReturnType<typeof listGitHubIssues>>;
  if (plan.mode === "incremental") {
    console.debug(
      `[Issues] Incremental pass for ${repository.fullName}: listing issues updated since ${plan.since}`
    );
    filteredIssues = await listGitHubIssues(plan.since);
    console.debug(
      `[Issues] Incremental listing returned ${filteredIssues.length} changed issue(s) for ${repository.fullName}`
    );
  } else {
    console.debug(
      `[Issues] Full pass for ${repository.fullName} (${plan.reason})`
    );
    filteredIssues = await listGitHubIssues();
  }

  console.debug(
    `Mirroring ${filteredIssues.length} issues from ${repository.fullName}`
  );

  if (filteredIssues.length === 0 && plan.mode === "full") {
    console.debug(`No issues to mirror for ${repository.fullName}`);
    return finishPass(false);
  }

  const ghIssueMarkerRegex = /\[GH-ISSUE #(\d+)\]/i;
  const extractGitHubIssueNumber = (value: string | null | undefined): number | null => {
    if (!value) return null;
    const match = value.match(ghIssueMarkerRegex);
    if (!match?.[1]) return null;
    const parsed = Number.parseInt(match[1], 10);
    return Number.isFinite(parsed) ? parsed : null;
  };

  // The Gitea copies of the issues this pass works on (#763): all of them
  // on a full pass, otherwise the changed ones, from the stored map.
  const destinationIssues = await readDestinationIssues({
    baseUrl: config.giteaConfig.url,
    token: decryptedConfig.giteaConfig.token,
    owner: giteaOwner,
    repo: repoName,
    repositoryId: repository.id,
    kind: "issue",
    sourceNumberOf: (giteaIssue) => extractGitHubIssueNumber(giteaIssue?.title),
    mode: plan.mode,
    previous: syncCursor?.destinationIndex,
    wanted: filteredIssues.map((issue) => issue.number),
    expectMapped: !syncCursor?.emptyAtLastFullPass,
    label: "[Issues]",
  });
  destinationIndex = destinationIssues.state;
  const giteaIssueByGitHubNumber = destinationIssues.bySourceNumber;
  const titleFallbackMap = new Map<string, any[]>();
  for (const giteaIssue of destinationIssues.unmarked) {
    const title = (giteaIssue.title || "").trim();
    if (!title) continue;
    const existing = titleFallbackMap.get(title) || [];
    existing.push(giteaIssue);
    titleFallbackMap.set(title, existing);
  }

  // A watermark with no mirrored issue on the Gitea side means the
  // destination was recreated or emptied since the last pass. Only a
  // full listing can repopulate it. Not when the last full pass found no
  // issues to mirror: then there is nothing to lose (#621).
  if (
    plan.mode === "incremental" &&
    destinationIssues.mappedCount === 0 &&
    !syncCursor?.emptyAtLastFullPass
  ) {
    console.log(
      `[Issues] No mirrored issues found in Gitea for ${repoName}; ignoring the watermark and running a full pass`
    );
    plan = { mode: "full", reason: "destination has no mirrored issues" };
    resume = undefined;
    filteredIssues = await listGitHubIssues();
    console.debug(
      `Mirroring ${filteredIssues.length} issues from ${repository.fullName}`
    );
  }

  if (filteredIssues.length === 0) {
    console.debug(`No issues to mirror for ${repository.fullName}`);
    return finishPass(plan.mode === "full" ? false : undefined);
  }

  // Every label of the mirror, read in full (#670).
  const destinationLabels = await loadDestinationLabels({
    base: `${config.giteaConfig.url}/api/v1/repos/${giteaOwner}/${repoName}`,
    token: decryptedConfig.giteaConfig.token,
    repository: `${giteaOwner}/${repoName}`,
  });

  // Import the processWithRetry function
  const { processWithRetry } = await import("@/lib/utils/concurrency");
  // Issues a create was sent for in this pass. Only those can have been
  // created by an attempt that then failed, so only they are searched for
  // before creating again.
  const createAttempted = new Set<number>();

  const rawIssueConcurrency = config.giteaConfig?.issueConcurrency ?? 3;
  const issueConcurrencyLimit =
    Number.isFinite(rawIssueConcurrency)
      ? Math.max(1, Math.floor(rawIssueConcurrency))
      : 1;

  noteMetadataConcurrency(config.userId, "issues", issueConcurrencyLimit);

  // The comments of the issues this pass copies them for, read 50 issues to
  // a GraphQL query instead of one REST request each, or for a Gitea or
  // Forgejo source in one listing of the repository's comments when that
  // takes fewer requests; REST still reads whatever these could not.
  const commentIssues = includeComments
    ? filteredIssues.filter(
        (issue) =>
          issue.comments !== 0 &&
          classifyPassItem({
            number: issue.number,
            updatedAt: issue.updated_at,
            plan,
            cursor: syncCursor,
            resume,
            existsInDestination: giteaIssueByGitHubNumber.has(issue.number),
          }) === "sync" &&
          !waitsFor(issue) &&
          (issueState === "all" || issue.state === issueState || giteaIssueByGitHubNumber.has(issue.number))
      )
    : [];
  const issueComments = includeComments
    ? (await createIssueCommentsLoader({
        octokit,
        owner,
        repo,
        order: commentIssues.map((issue) => issue.number),
      })) ??
      (await sourceIssueComments(octokit, {
        owner,
        repo,
        issues: commentIssues.map((issue) => ({ number: issue.number, comments: issue.comments ?? 0 })),
      }))
    : undefined;

  let unchangedIssueCount = 0;
  let filteredOutIssueCount = 0;

  // Process issues in parallel with concurrency control
  let mirroredIssues: unknown[];
  // A restart in the middle carries on from the last save (#867).
  const stopSaving = savePassProgressRegularly(keepPassProgress, () => completedNumbers.size > savedCount);
  const progress = trackPassProgress(repository.id, "issues", filteredIssues.length);
  try {
    mirroredIssues = await processWithRetry(
    filteredIssues,
    async (issue) => {
      const itemClass = classifyPassItem({
        number: issue.number,
        updatedAt: issue.updated_at,
        plan,
        cursor: syncCursor,
        resume,
        existsInDestination: giteaIssueByGitHubNumber.has(issue.number),
      });
      if (itemClass === "skip") {
        completedNumbers.add(issue.number);
        return issue;
      }

      // The state filter only decides what gets created. Not counted as done,
      // so a resumed pass under another filter looks at the issue again.
      if (
        issueState !== "all" &&
        issue.state !== issueState &&
        !giteaIssueByGitHubNumber.has(issue.number)
      ) {
        filteredOutIssueCount++;
        return issue;
      }

      // Failed recently and unchanged since: left for a later sync (#701).
      if (itemClass === "sync" && waitsFor(issue)) {
        waitingNumbers.add(issue.number);
        return issue;
      }
      if (itemClass === "sync") triedNumbers.add(issue.number);

      const giteaLabelIds: number[] = [];

      // Resolve or create labels in Gitea
      for (const label of githubLabelsOf(issue.labels)) {
        const id = await destinationLabels.ensure(label.name, { color: githubLabelColor(label.color) });
        if (id) giteaLabelIds.push(id);
      }

      const originalAssignees =
        issue.assignees && issue.assignees.length > 0
          ? `\n\nOriginally assigned to: ${issue.assignees
              .map((a) => `@${a.login}`)
              .join(", ")} on ${sourceName}.`
          : "";

      const issueAuthor = issue.user?.login ?? "unknown";
      const issueCreatedOn = formatDateShort(issue.created_at);
      const issueOriginHeader = `Originally created by @${issueAuthor} on ${sourceName}${
        issueCreatedOn ? ` (${issueCreatedOn})` : ""
      }.`;
      const issueMarker = `[GH-ISSUE #${issue.number}]`;
      const mirroredTitle = `${issueMarker} ${issue.title}`;
      const issueLinkLabel = sourceName === "GitHub" ? "Original GitHub issue" : "Original issue";
      const issueBody = `${issueOriginHeader}\n${issueLinkLabel}: ${issue.html_url}${originalAssignees}\n\n${applyIssueMediaOption(issue.body, includeMedia)}`;

      const wantedMilestoneId = resolveGiteaMilestoneId(milestoneIds, issue.milestone);
      const issuePayload: any = {
        title: mirroredTitle,
        body: issueBody,
        closed: issue.state === "closed",
        labels: giteaLabelIds,
      };
      if (wantedMilestoneId) issuePayload.milestone = wantedMilestoneId;

      let existingIssue = giteaIssueByGitHubNumber.get(issue.number);
      if (!existingIssue) {
        const titleFallbackCandidates = titleFallbackMap.get(issue.title.trim()) || [];
        if (titleFallbackCandidates.length === 1) {
          existingIssue = titleFallbackCandidates[0];
          giteaIssueByGitHubNumber.set(issue.number, existingIssue);
          console.debug(
            `[Issues] Matched legacy issue by title for #${issue.number}; converting to marker-based title`
          );
        } else if (titleFallbackCandidates.length > 1) {
          const filtered = titleFallbackCandidates.filter((candidate) =>
            String(candidate.body || "").startsWith(issueOriginHeader)
          );
          if (filtered.length === 1) {
            existingIssue = filtered[0];
            giteaIssueByGitHubNumber.set(issue.number, existingIssue);
            console.debug(
              `[Issues] Matched legacy issue by body prefix for #${issue.number}; converting to marker-based title`
            );
          }
        }
      }

      // Uploads already copied link to their copies without a download
      // (#682), so a body that changed on neither side still compares equal.
      if (uploads && existingIssue) {
        issuePayload.body = await uploads.rewrite(issuePayload.body, {
          kind: "issue",
          number: existingIssue.number,
          assets: existingIssue.assets,
        });
      }

      // A full pass revisiting an issue that has not changed since the last
      // completed pass: bring the Gitea copy in line from the listing alone
      // (a renamed label, an edit made on the Gitea side) and skip the
      // comment listing, which is the per-issue GitHub call.
      if (itemClass === "unchanged" && existingIssue) {
        const wantClosed = issue.state === "closed";
        const milestoneChange = giteaMilestoneEdit(existingIssue, milestoneIds, issue.milestone);
        if (
          existingIssue.title !== issuePayload.title ||
          String(existingIssue.body ?? "") !== issuePayload.body ||
          (existingIssue.state === "closed") !== wantClosed ||
          milestoneChange !== undefined
        ) {
          await httpPatch(
            `${config.giteaConfig!.url}/api/v1/repos/${giteaOwner}/${repoName}/issues/${existingIssue.number}`,
            buildGiteaIssueEditPayload({
              title: issuePayload.title,
              body: issuePayload.body,
              closed: wantClosed,
              milestone: milestoneChange,
            }),
            {
              Authorization: `token ${decryptedConfig.giteaConfig!.token}`,
            }
          );
          rememberGiteaMilestone(existingIssue, milestoneChange);
        }
        const currentLabelIds = (Array.isArray(existingIssue.labels) ? existingIssue.labels : [])
          .map((label: any) => Number(label?.id))
          .sort((a: number, b: number) => a - b);
        const wantedLabelIds = [...giteaLabelIds].sort((a, b) => a - b);
        if (currentLabelIds.join(",") !== wantedLabelIds.join(",")) {
          await reconcileGiteaIssueLabels({
            config,
            decryptedConfig,
            giteaOwner,
            repoName,
            issueNumber: existingIssue.number,
            labelIds: giteaLabelIds,
          });
        }
        unchangedIssueCount++;
        completedNumbers.add(issue.number);
        return issue;
      }

      let targetIssueNumber: number;
      // Created by this call: it has no comments on the destination yet,
      // so there is nothing to read back before adding them. A retry finds
      // the issue in giteaIssueByGitHubNumber and reads them as before.
      let createdNow = false;
      if (existingIssue) {
        targetIssueNumber = existingIssue.number;
        const milestoneChange = giteaMilestoneEdit(existingIssue, milestoneIds, issue.milestone);
        const edit = buildGiteaIssueEditPayload({
          title: issuePayload.title,
          body: issuePayload.body,
          closed: issue.state === "closed",
          milestone: milestoneChange,
        });
        if (!giteaIssueMatches(existingIssue, edit)) {
          await httpPatch(
            `${config.giteaConfig!.url}/api/v1/repos/${giteaOwner}/${repoName}/issues/${targetIssueNumber}`,
            edit,
            {
              Authorization: `token ${decryptedConfig.giteaConfig!.token}`,
            }
          );
        }
        rememberGiteaMilestone(existingIssue, milestoneChange);
      } else {
        // Defensive recheck before create: a previous retry attempt may
        // have already created this issue and then thrown. The common
        // trigger is Gitea's CreateIssue handler committing the issue
        // insert in one transaction and then deadlocking on the
        // addLabel / repository counter update in a second transaction.
        // The issue row is committed and visible, but the in-memory
        // giteaIssueByGitHubNumber map (built once at function entry)
        // doesn't know about it, so without this check processWithRetry
        // would create a duplicate every time the create returns 5xx
        // after a partial commit.
        //
        // Reproduces deterministically on MySQL (Error 1213 / 40001)
        // and PostgreSQL (40P01); SQLite escapes because writes
        // serialize globally.
        let recheckHit: any = null;
        // Only after a create was sent for it in this pass: the map read
        // at the start knows every issue created before.
        if (createAttempted.has(issue.number)) {
          try {
            const recheck = await httpGet(
              `${config.giteaConfig!.url}/api/v1/repos/${giteaOwner}/${repoName}/issues?state=all&type=issues&q=${encodeURIComponent(`[GH-ISSUE #${issue.number}]`)}`,
              {
                Authorization: `token ${decryptedConfig.giteaConfig!.token}`,
              }
            );
            const candidates = Array.isArray(recheck.data) ? recheck.data : [];
            recheckHit = candidates.find(
              (c: any) => extractGitHubIssueNumber(c.title) === issue.number
            ) ?? null;
          } catch {
            // Best-effort; fall through to create.
          }
        }

        if (recheckHit) {
          giteaIssueByGitHubNumber.set(issue.number, recheckHit);
          existingIssue = recheckHit;
          targetIssueNumber = recheckHit.number;
          console.debug(
            `[Issues] Recovered orphan from prior failed attempt for #${issue.number}; switching to PATCH`
          );
          const milestoneChange = giteaMilestoneEdit(recheckHit, milestoneIds, issue.milestone);
          await httpPatch(
            `${config.giteaConfig!.url}/api/v1/repos/${giteaOwner}/${repoName}/issues/${targetIssueNumber}`,
            buildGiteaIssueEditPayload({
              title: issuePayload.title,
              body: issuePayload.body,
              closed: issue.state === "closed",
              milestone: milestoneChange,
            }),
            {
              Authorization: `token ${decryptedConfig.giteaConfig!.token}`,
            }
          );
          rememberGiteaMilestone(recheckHit, milestoneChange);
        } else {
          createAttempted.add(issue.number);
          const createdIssue = await httpPost(
            `${config.giteaConfig!.url}/api/v1/repos/${giteaOwner}/${repoName}/issues`,
            issuePayload,
            {
              Authorization: `token ${decryptedConfig.giteaConfig!.token}`,
            }
          );
          targetIssueNumber = createdIssue.data.number;
          createdNow = true;
          // Cache the new issue immediately so a subsequent retry of
          // this callback (e.g. triggered by a later step like comment
          // sync failing) doesn't lose track of it.
          giteaIssueByGitHubNumber.set(issue.number, createdIssue.data);

          if (issue.state === "closed" && createdIssue.data.state !== "closed") {
            try {
              await httpPatch(
                `${config.giteaConfig!.url}/api/v1/repos/${giteaOwner}/${repoName}/issues/${targetIssueNumber}`,
                { state: "closed" },
                {
                  Authorization: `token ${decryptedConfig.giteaConfig!.token}`,
                }
              );
            } catch (closeError) {
              console.error(
                `[Issues] Failed to close issue #${targetIssueNumber}: ${
                  closeError instanceof Error ? closeError.message : String(closeError)
                }`
              );
            }
          }
        }
      }

      // Gitea's EditIssueOption ignores `labels`, so the PATCH above can't change
      // them on an already-mirrored issue — reconcile via the labels sub-resource.
      // Only needed on the update paths; a freshly POSTed issue already got its
      // labels from CreateIssueOption. (#334 sibling)
      if (existingIssue && !sameLabelIds(existingIssue.labels, giteaLabelIds)) {
        await reconcileGiteaIssueLabels({
          config,
          decryptedConfig,
          giteaOwner,
          repoName,
          issueNumber: targetIssueNumber,
          labelIds: giteaLabelIds,
        });
      }

      // The listing already carries the comment count, so an issue GitHub
      // reports with none needs no per-issue request. `!== 0` keeps the call
      // for responses that omit the field, where the count is unknown.
      if (includeComments && issue.comments !== 0) {
        // Clone comments
        const comments: Array<{
          id: number;
          body?: string | null;
          created_at: string;
          user?: { login?: string } | null;
        }> =
          (await issueComments?.take(issue.number)) ??
          (await octokit.paginate(
            octokit.rest.issues.listComments,
            {
              owner,
              repo,
              issue_number: issue.number,
              per_page: 100,
            },
            (res) => res.data
          ));

        // Ensure comments are applied in chronological order to preserve discussion flow
        const sortedComments = comments
          .slice()
          .sort(
            (a, b) =>
              new Date(a.created_at || 0).getTime() -
              new Date(b.created_at || 0).getTime()
          );

        // Process comments sequentially to preserve historical ordering
        if (sortedComments.length > 0) {
          const existingComments: any[] = [];
          if (!createdNow) {
            const listing = await listDestinationPages<any>({
              url: `${config.giteaConfig!.url}/api/v1/repos/${giteaOwner}/${repoName}/issues/${targetIssueNumber}/comments`,
              token: decryptedConfig.giteaConfig!.token,
            });
            // Without the full list a comment already there would be posted again.
            if (!listing.complete) throw new Error("could not list the comments already in Gitea");
            existingComments.push(...listing.items);
          }
          const mirroredCommentIds = new Set<number>();
          const existingCommentBodies = new Set<string>();
          for (const existingComment of existingComments) {
            const body = String(existingComment.body || "");
            if (body) {
              existingCommentBodies.add(body);
              // When media is off, compare against the stripped form too so a
              // comment mirrored before the option existed is not re-created
              // as a duplicate with the same text and no media.
              if (!includeMedia) {
                existingCommentBodies.add(stripIssueMedia(body));
              }
            }
            const marker = String(existingComment.body || "").match(
              /<!--\s*gh-comment-id:(\d+)\s*-->/i
            );
            if (marker?.[1]) {
              const parsed = Number.parseInt(marker[1], 10);
              if (Number.isFinite(parsed)) mirroredCommentIds.add(parsed);
            }
          }

          await processWithRetry(
            sortedComments,
            async (comment) => {
              if (mirroredCommentIds.has(comment.id)) {
                return comment;
              }
              const commenter = comment.user?.login ?? "unknown";
              const commentDate = formatDateShort(comment.created_at);
              const commentHeader = `@${commenter} commented on ${sourceName}${
                commentDate ? ` (${commentDate})` : ""
              }:`;
              const legacyBody = `${commentHeader}\n\n${applyIssueMediaOption(comment.body, includeMedia)}`;
              const markedBody = `<!-- gh-comment-id:${comment.id} -->\n${legacyBody}`;
              if (
                existingCommentBodies.has(legacyBody) ||
                existingCommentBodies.has(markedBody)
              ) {
                return comment;
              }

              await httpPost(
                `${config.giteaConfig!.url}/api/v1/repos/${giteaOwner}/${repoName}/issues/${targetIssueNumber}/comments`,
                {
                  body: markedBody,
                },
                {
                  Authorization: `token ${decryptedConfig.giteaConfig!.token}`,
                }
              );
              return comment;
            },
            {
              concurrencyLimit: 1,
              maxRetries: 2,
              retryDelay: 1000,
              onRetry: (_comment, error, attempt) => {
                console.warn(
                  `Retrying comment (attempt ${attempt}): ${error.message}`
                );
              },
            }
          );
        }
      }

      completedNumbers.add(issue.number);
      return issue;
    },
    {
      concurrencyLimit: issueConcurrencyLimit,
      maxRetries: 2,
      retryDelay: 2000,
      onProgress: (completed, total, result) => {
        progress.update(completed);
        const percentComplete = Math.round((completed / total) * 100);
        if (result) {
          console.debug(
            `Mirrored issue "${result.title}" (${completed}/${total}, ${percentComplete}%)`
          );
        }
      },
      onRetry: (issue, error, attempt) => {
        console.warn(
          `Retrying issue "${issue.title}" (attempt ${attempt}): ${error.message}`
        );
      },
    }
  );
  } catch (error) {
    // Stopped by the rate limit: keep what this pass finished so the run
    // after the reset carries on from here instead of starting over.
    if (isRateLimitError(error)) {
      await keepPassProgress();
      console.warn(
        `[Issues] Pass for ${repository.fullName} stopped by the rate limit after ${completedNumbers.size} of ${filteredIssues.length} issue(s); the next run continues from there`
      );
    }
    throw error;
  } finally {
    stopSaving();
    progress.stop();
  }

  // Shown at info only when the pass did something; a pass where every issue
  // was unchanged is detail (#603).
  const issuesTouched = filteredIssues.length - unchangedIssueCount - filteredOutIssueCount > 0;
  (issuesTouched ? console.log : console.debug)(
    `Completed mirroring ${filteredIssues.length} issues for ${repository.fullName}` +
      (unchangedIssueCount > 0
        ? ` (${unchangedIssueCount} unchanged since the last pass, no GitHub calls)`
        : "") +
      (filteredOutIssueCount > 0
        ? ` (${filteredOutIssueCount} not ${issueState}, skipped)`
        : "")
  );

  // processWithRetry logs and drops items that still fail after their
  // retries. Keep the old watermark so the pass lists them again; one still
  // waiting for its next try holds it too.
  const returned = new Set<unknown>(mirroredIssues);
  const failedNumbers = filteredIssues.filter((issue) => !returned.has(issue)).map((issue) => issue.number);
  const failedSet = new Set(failedNumbers);
  for (const number of failedNumbers) noteRetryFailure(retryWaits, number, runStartedAt);
  for (const number of triedNumbers) if (!failedSet.has(number)) delete retryWaits[String(number)];
  for (const key of Object.keys(retryWaits)) {
    if (!failedSet.has(Number(key)) && !waitingNumbers.has(Number(key))) delete retryWaits[key];
  }
  if (failedNumbers.length + waitingNumbers.size > 0) {
    if (failedNumbers.length > 0) {
      const attempts = Math.min(...failedNumbers.map((number) => retryWaits[String(number)]?.attempts ?? 1));
      console.warn(
        `[Issues] ${failedNumbers.length} issue(s) failed for ${repository.fullName}; keeping the previous watermark, the next try in ${describeRetryWait(attempts)}`
      );
    } else {
      console.debug(
        `[Issues] ${waitingNumbers.size} failed issue(s) of ${repository.fullName} wait for their next try; keeping the previous watermark`
      );
    }
    await keepPassProgress();
    return undefined;
  }

  return finishPass(true);
};

/**
 * Classify a set of GitHub releases against the set already present in Gitea.
 *
 * Returns:
 *   - `toCreate`: tag names that exist on GitHub but are missing from Gitea
 *   - `toSkip`:   tag names that already exist in Gitea (will be handled by PATCH-if-content-changed)
 *
 * Deliberately does NOT return anything to delete based on ordering — Gitea mirrors
 * order releases by tag-commit date, which can permanently disagree with GitHub's
 * published_at order (e.g. unaconfig_dart v0.1.0/v0.1.1 — #310). Destroying and
 * re-emitting releases for a cosmetic display-order difference is never worth it.
 */
export function classifyReleasesForReconciliation(
  githubTagNames: string[],
  giteaTagNames: string[]
): { toCreate: string[]; toSkip: string[] } {
  const giteaSet = new Set(giteaTagNames);
  const toCreate: string[] = [];
  const toSkip: string[] = [];

  for (const tag of githubTagNames) {
    if (giteaSet.has(tag)) {
      toSkip.push(tag);
    } else {
      toCreate.push(tag);
    }
  }

  return { toCreate, toSkip };
}

/**
 * Download one release asset from its source host.
 *
 * GitHub: `browser_download_url` (github.com/<owner>/<repo>/releases/download/...)
 * is meant for browsers. For a private repository it only accepts a logged-in
 * session and answers 404 to any API token, classic or fine-grained, so those
 * assets carry `api_url`: the REST asset URL, which with
 * `Accept: application/octet-stream` answers 302 to a pre-signed object-storage
 * URL (or, rarely, 200 with the content). The redirect is followed by hand so the
 * token is never sent to the storage host, whatever the runtime's redirect header
 * policy is.
 *
 * A REST download spends the same budget as any other GitHub API call but does not
 * go through Octokit, so it answers to the rate limit gate here: nothing is sent
 * while the gate is closed, and a refusal closes it for the assets after this one
 * (#437).
 *
 * Everything else uses browser_download_url: public GitHub assets, which cost no
 * API budget that way, and Gitea / Forgejo, whose URL accepts that instance's token.
 *
 * An external asset is different: the repository's owner wrote that URL, and that
 * owner may be anybody whose repository is being mirrored. It gets no token, and
 * it must be on the public internet at every hop, or a release could read the
 * operator's token or their internal services into a release attachment. That
 * owner also decides how much the link sends and how slowly, so it is held to a
 * size and a total time as well.
 *
 * Every download gives up when nothing arrives for a while, so a hung connection
 * cannot hold a sync forever, and every way out of it closes the connection
 * (see downloadWithLimits).
 */
async function downloadSourceAsset(
  doFetch: typeof fetch,
  asset: { browser_download_url: string; api_url?: string; external?: boolean },
  downloadAuthorization: string | null,
  rateLimitKey: string,
  limits: ReleaseAssetDownloadLimits,
  filePath: string
): Promise<BoundedDownload> {
  if (asset.external) {
    return downloadWithLimits(
      (signal) =>
        guardedFetch(
          asset.browser_download_url,
          { headers: { Accept: "application/octet-stream" }, signal },
          { publicOnly: true, fetchImpl: doFetch }
        ),
      limits.external,
      filePath
    );
  }
  if (asset.api_url && downloadAuthorization) {
    const apiUrl = asset.api_url;
    // Outside the limits: waiting for the gate is not a stalled download.
    await waitForRateLimitGate(
      { key: rateLimitKey, maxWaitMs: RATE_LIMIT_FAST_FAIL_THRESHOLD_SECONDS * 1000 },
      `GET ${apiUrl}`
    );
    return downloadWithLimits(async (signal) => {
      const firstRequest = new AbortController();
      const first = await guardedFetch(
        apiUrl,
        {
          headers: { Accept: "application/octet-stream", Authorization: downloadAuthorization },
          signal: AbortSignal.any([signal, firstRequest.signal]),
        },
        { maxRedirects: 0, fetchImpl: doFetch }
      );
      const resetAt = rateLimitResetFromResponse(first);
      if (resetAt) {
        markRateLimited(rateLimitKey, resetAt);
      }
      if (first.status < 300 || first.status >= 400) {
        return first;
      }
      const location = first.headers.get("location");
      if (!location) {
        return first;
      }
      // Only its Location is needed; abort it so its connection closes.
      firstRequest.abort();
      return guardedFetch(
        new URL(location, apiUrl).toString(),
        { headers: { Accept: "application/octet-stream" }, signal },
        { fetchImpl: doFetch }
      );
    }, limits.source, filePath);
  }
  return downloadWithLimits(
    (signal) =>
      guardedFetch(
        asset.browser_download_url,
        {
          headers: {
            Accept: "application/octet-stream",
            ...(downloadAuthorization ? { Authorization: downloadAuthorization } : {}),
          },
          signal,
        },
        { fetchImpl: doFetch }
      ),
    limits.source,
    filePath
  );
}

export interface ReleaseAssetDownloadLimits {
  /** Assets on the source instance itself. */
  source: DownloadLimits;
  /** Assets a repository's owner linked by URL. */
  external: DownloadLimits;
}

/**
 * Two minutes without a byte is a dead connection, also for a large file. An
 * external link is capped at 512 MB and 15 minutes, which still allows a full
 * size file at about 0.6 MB/s: past that, the copy stays where the owner linked
 * it and the mirror skips it with a warning.
 */
export const RELEASE_ASSET_DOWNLOAD_LIMITS: ReleaseAssetDownloadLimits = {
  source: { stallTimeoutMs: 2 * 60_000 },
  external: { stallTimeoutMs: 2 * 60_000, maxBytes: 512 * 1024 * 1024, totalTimeoutMs: 15 * 60_000 },
};

/**
 * Decide what to upload, keep and delete for one release's assets.
 *
 * Destination attachments are grouped by name because the destination happily
 * holds several attachments with the same name: Gitea's and Forgejo's
 * CreateReleaseAttachment has no name-collision check, so every POST appends a
 * new attachment. Two overlapping mirror passes each saw an asset as missing
 * and each uploaded it, which is how releases ended up with two, three or five
 * copies of every asset (#417). Grouping means a pass that finds duplicates
 * cleans them up instead of adding to them.
 *
 * For each GitHub asset, matched by name:
 *   - one or more copies match the size -> keep the lowest id, skip the
 *     upload, delete every other copy of that name
 *   - copies exist but none matches the size -> delete all of them, upload once
 *   - no copy exists                        -> upload
 *
 * A source size of 0 means the source did not say how big the file is.
 * Forgejo lists every asset added as a link that way (#596). Comparing sizes
 * then always fails, so every sync deleted the copy, downloaded the file and
 * uploaded it again, and a failed download left the release without it. Such
 * an asset counts as mirrored when a copy with its name exists, and the
 * lowest id copy is the one kept.
 *
 * A destination attachment whose name is not in the GitHub list is never
 * deleted: the asset limit (#311), an older upstream release and manual
 * uploads all leave attachments this reconciliation has no claim over.
 *
 * Pure function so the reconciliation decision is unit-testable without
 * hitting the network (regression guard for #331 and #417).
 */
export function classifyAssetsForReconciliation(
  sourceAssets: Array<{ name: string; size: number }>,
  giteaAssets: Array<{ id: number; name: string; size: number }>
): {
  toUpload: string[];
  toSkip: string[];
  toDelete: number[];
} {
  const existingByName = new Map<string, Array<{ id: number; name: string; size: number }>>();
  for (const existing of giteaAssets) {
    const copies = existingByName.get(existing.name);
    if (copies) {
      copies.push(existing);
    } else {
      existingByName.set(existing.name, [existing]);
    }
  }
  // Lowest id first, so "keep one copy" and the delete order are deterministic
  // whatever order the destination listed the attachments in.
  for (const copies of existingByName.values()) {
    copies.sort((a, b) => a.id - b.id);
  }

  const toUpload: string[] = [];
  const toSkip: string[] = [];
  const toDelete: number[] = [];
  const seen = new Set<string>();

  for (const asset of sourceAssets) {
    if (seen.has(asset.name)) {
      continue;
    }
    seen.add(asset.name);

    const copies = existingByName.get(asset.name) ?? [];
    if (copies.length === 0) {
      toUpload.push(asset.name);
      continue;
    }

    const keep =
      asset.size > 0 ? copies.find((copy) => copy.size === asset.size) : copies[0];
    if (keep) {
      // Already mirrored: keep the first (lowest id) matching copy and drop
      // every other attachment carrying that name.
      toSkip.push(asset.name);
      for (const copy of copies) {
        if (copy.id !== keep.id) {
          toDelete.push(copy.id);
        }
      }
    } else {
      // Every copy is stale (truncated, or changed upstream): remove them all
      // and upload a single fresh one.
      for (const copy of copies) {
        toDelete.push(copy.id);
      }
      toUpload.push(asset.name);
    }
  }

  return { toUpload, toSkip, toDelete };
}

/**
 * Idempotently mirror a GitHub release's assets onto the matching Gitea release.
 *
 * Runs on BOTH the create and update paths so assets are reconciled on every sync,
 * not only on the single sync where the Gitea release is first created. Previously
 * assets were uploaded inline in the create path only; the update path PATCHed the
 * body and `continue`d without ever looking at assets. Any release whose assets
 * failed or were interrupted on first creation therefore stayed permanently
 * asset-less, and re-syncing could never heal it (#331).
 *
 * Never adds a copy of an asset that is already there (#417):
 *   - the existing attachments are listed first, and if that listing fails the
 *     whole release is skipped ("fail closed") instead of being uploaded blind;
 *   - surplus and stale attachments are deleted BEFORE anything is uploaded;
 *   - an asset whose stale copy could not be deleted is not uploaded either, so
 *     a failed delete never turns into one more copy.
 *
 * The caller is expected to hold the per-destination lock (see
 * mirrorGitHubReleasesToGitea), which keeps two passes over the same
 * destination repository from interleaving their list and upload steps.
 *
 * Returns per-release counts so the caller can report.
 */
export async function reconcileReleaseAssets({
  config,
  decryptedConfig,
  repoOwner,
  repoName,
  giteaReleaseId,
  sourceAssets,
  downloadAuthorization,
  tagName,
  fetchImpl,
  downloadLimits = RELEASE_ASSET_DOWNLOAD_LIMITS,
}: {
  config: Partial<Config>;
  decryptedConfig: Config;
  repoOwner: string;
  repoName: string;
  giteaReleaseId: number;
  sourceAssets: Array<{
    name: string;
    size: number;
    browser_download_url: string;
    api_url?: string;
    external?: boolean;
  }>;
  /**
   * Authorization header value for the download requests, or null for none.
   * The caller supplies it because the assets live on the repository's own
   * source: a GitHub token for a GitHub release, that instance's token for a
   * Gitea or Forgejo release, and nothing for a tokenless public source. This
   * function must never pick a credential itself, or one host's token would
   * end up on another host (#440).
   */
  downloadAuthorization: string | null;
  tagName: string;
  /** Injected in tests; production uses the global fetch. */
  fetchImpl?: typeof fetch;
  /** Injected in tests; production uses RELEASE_ASSET_DOWNLOAD_LIMITS. */
  downloadLimits?: ReleaseAssetDownloadLimits;
}): Promise<{ uploaded: number; failed: number; skipped: number }> {
  let uploaded = 0;
  let failed = 0;
  let skipped = 0;

  if (!sourceAssets || sourceAssets.length === 0) {
    return { uploaded, failed, skipped };
  }

  const doFetch: typeof fetch = fetchImpl ?? fetch;
  // The destination's requests show in the debug log (#780); downloads go
  // through guardedFetch, which logs its own.
  const giteaFetch = withRequestLog(doFetch);
  const giteaBaseUrl = config.giteaConfig!.url;
  const giteaAuth = { Authorization: `token ${decryptedConfig.giteaConfig!.token}` };
  const assetsUrl = `${giteaBaseUrl}/api/v1/repos/${repoOwner}/${repoName}/releases/${giteaReleaseId}/assets`;

  // FAIL CLOSED: the list of what the release already has is the only thing
  // standing between a sync and a second copy of every asset. If it cannot be
  // read, upload nothing and let the next sync try again. Treating a failed
  // GET as "the release has no assets" is exactly how duplicates appeared.
  let existingAssets: Array<{ id: number; name: string; size: number }>;
  try {
    const listResponse = await giteaFetch(assetsUrl, { headers: giteaAuth });
    if (!listResponse.ok) {
      throw new Error(`HTTP ${listResponse.status} ${listResponse.statusText}`);
    }
    const body = await listResponse.json();
    if (!Array.isArray(body)) {
      throw new Error("the assets endpoint did not return a list");
    }
    existingAssets = body;
  } catch (listError) {
    console.error(
      `[Releases] Could not list the existing assets of ${tagName}: ${
        listError instanceof Error ? listError.message : String(listError)
      }. Skipping all ${sourceAssets.length} asset(s) for this release so no duplicate is created; the next sync retries.`
    );
    return { uploaded, failed: sourceAssets.length, skipped };
  }

  const { toUpload, toSkip, toDelete } = classifyAssetsForReconciliation(
    sourceAssets,
    existingAssets
  );
  skipped = toSkip.length;

  const nameById = new Map(existingAssets.map((a) => [a.id, a.name]));
  // Names that still have a surplus or stale attachment on the destination:
  // uploading now would leave one copy too many, so the upload waits.
  const undeletedNames = new Set<string>();

  // Deletes run before any upload, so a release that already has duplicates is
  // cleaned up by the very sync that notices them.
  for (const assetId of toDelete) {
    const name = nameById.get(assetId);
    try {
      const deleteResponse = await giteaFetch(`${assetsUrl}/${assetId}`, {
        method: "DELETE",
        headers: giteaAuth,
      });
      // 404 means it is already gone, which is the state we wanted.
      if (!deleteResponse.ok && deleteResponse.status !== 404) {
        throw new Error(`HTTP ${deleteResponse.status} ${deleteResponse.statusText}`);
      }
      console.log(
        `[Releases] Removed surplus/stale attachment ${name ?? assetId} (id ${assetId}) from ${tagName}`
      );
    } catch (deleteError) {
      if (name) {
        undeletedNames.add(name);
      }
      console.error(
        `[Releases] Failed to delete attachment ${name ?? assetId} (id ${assetId}) from ${tagName}: ${
          deleteError instanceof Error ? deleteError.message : String(deleteError)
        }`
      );
    }
  }

  const sourceByName = new Map(sourceAssets.map((a) => [a.name, a]));

  for (const name of toUpload) {
    const asset = sourceByName.get(name)!;

    if (undeletedNames.has(name)) {
      console.warn(
        `[Releases] Not uploading ${name} for ${tagName}: its stale copy is still on the destination and uploading would leave two copies. Retrying on the next sync.`
      );
      failed++;
      continue;
    }

    // The asset goes through a file of its own, so its size never decides how
    // much memory a sync takes (#523).
    let tempDir: string | undefined;
    let upload: MultipartFileBody | undefined;
    try {
      tempDir = await createReleaseAssetDir();
      const filePath = path.join(tempDir, "asset");

      // Download from the source host (see downloadSourceAsset: private GitHub
      // repositories go through the REST asset URL).
      console.debug(
        `[Releases] Downloading asset: ${asset.name} (${
          asset.size > 0 ? `${asset.size} bytes` : "size not given by the source"
        }) for ${tagName}`
      );
      const download = await downloadSourceAsset(
        doFetch,
        asset,
        downloadAuthorization,
        rateLimitGateKey(config.userId),
        downloadLimits,
        filePath
      );

      if (!download.ok) {
        console.error(
          `[Releases] Failed to download asset ${asset.name}: ${download.status} ${download.statusText}`
        );
        failed++;
        continue;
      }

      // Gitea and Forgejo take the name from the query, as they always have.
      upload = await multipartFileBody(filePath, { field: "attachment", fileName: asset.name });
      const uploadResponse = await giteaFetch(
        `${assetsUrl}?name=${encodeURIComponent(asset.name)}`,
        {
          method: "POST",
          headers: { ...giteaAuth, "Content-Type": upload.contentType },
          body: upload.body,
          duplex: "half",
        } as RequestInit
      );

      if (uploadResponse.ok) {
        console.log(`[Releases] Successfully uploaded asset: ${asset.name}`);
        uploaded++;
      } else {
        const errorText = await uploadResponse.text();
        console.error(
          `[Releases] Failed to upload asset ${asset.name}: ${uploadResponse.status} ${errorText}`
        );
        failed++;
      }
    } catch (assetError) {
      // The gate is closed for longer than a request may wait: every asset left
      // would be refused too, so stop here and let the sync report the pause.
      if (assetError instanceof RateLimitPausedError) throw assetError;
      // Refused by the outbound guard, or a link that went past its limits. The
      // repository's owner decides both, and should not be able to mark somebody
      // else's mirror as failing. The next sync tries again either way.
      if (
        assetError instanceof OutboundUrlError ||
        (asset.external && assetError instanceof DownloadLimitError)
      ) {
        console.warn(
          `[Releases] Skipping asset ${asset.name} of ${tagName}: ${assetError.message}`
        );
        skipped++;
        continue;
      }
      console.error(
        `[Releases] Error processing asset ${asset.name}: ${
          assetError instanceof Error ? assetError.message : String(assetError)
        }`
      );
      failed++;
    } finally {
      // Close the file before removing it. A removed file keeps its disk space
      // while anything still has it open, and a destination that answers
      // before reading the whole upload (a proxy's 413) leaves the request
      // body unread: Bun never cancels it, so only this close ends it (#539).
      await upload?.close();
      if (tempDir) {
        await rm(tempDir, { recursive: true, force: true }).catch(() => {});
      }
    }
  }

  return { uploaded, failed, skipped };
}

/**
 * Delete every attachment one release currently has on the destination.
 *
 * Used by the opt-in pruning in the retention pass, which removes what the
 * asset limit left behind: the uploads a release got before the limit was set
 * or lowered. Like `reconcileReleaseAssets` this reads before it writes, and a
 * listing that cannot be read deletes nothing, so a transient API error never
 * wipes a release that still had its assets.
 *
 * Returns what was removed so the caller can log it and keep the storage
 * totals honest. A release whose deletes all succeeded reports `failed: 0`.
 */
export async function pruneReleaseAttachments({
  baseUrl,
  token,
  repoOwner,
  repoName,
  giteaReleaseId,
  tagName,
  fetchImpl,
}: {
  baseUrl: string;
  token: string;
  repoOwner: string;
  repoName: string;
  giteaReleaseId: number;
  tagName: string;
  /** Injected in tests; production uses the global fetch. */
  fetchImpl?: typeof fetch;
}): Promise<{ removed: number; failed: number }> {
  // Only the destination's requests here; they show in the debug log (#780).
  const doFetch: typeof fetch = withRequestLog(fetchImpl ?? fetch);
  const giteaAuth = { Authorization: `token ${token}` };
  const assetsUrl = `${baseUrl}/api/v1/repos/${repoOwner}/${repoName}/releases/${giteaReleaseId}/assets`;

  let existingAssets: Array<{ id: number; name: string }>;
  try {
    const listResponse = await doFetch(assetsUrl, { headers: giteaAuth });
    if (!listResponse.ok) {
      throw new Error(`HTTP ${listResponse.status} ${listResponse.statusText}`);
    }
    const body = await listResponse.json();
    if (!Array.isArray(body)) {
      throw new Error("the assets endpoint did not return a list");
    }
    existingAssets = body;
  } catch (listError) {
    console.error(
      `[Releases] Could not list the attachments of ${tagName} to prune them: ${
        listError instanceof Error ? listError.message : String(listError)
      }. Deleted nothing; the next sync retries.`
    );
    return { removed: 0, failed: 0 };
  }

  let removed = 0;
  let failed = 0;

  for (const asset of existingAssets) {
    try {
      const deleteResponse = await doFetch(`${assetsUrl}/${asset.id}`, {
        method: "DELETE",
        headers: giteaAuth,
      });
      // 404 means it is already gone, which is the state we wanted.
      if (!deleteResponse.ok && deleteResponse.status !== 404) {
        throw new Error(`HTTP ${deleteResponse.status} ${deleteResponse.statusText}`);
      }
      removed++;
      console.log(
        `[Releases] Pruned attachment ${asset.name} (id ${asset.id}) from ${tagName} (past the release asset limit)`
      );
    } catch (deleteError) {
      failed++;
      console.error(
        `[Releases] Failed to prune attachment ${asset.name} (id ${asset.id}) from ${tagName}: ${
          deleteError instanceof Error ? deleteError.message : String(deleteError)
        }`
      );
    }
  }

  return { removed, failed };
}

/**
 * Where one release mirror pass gets its releases and its download credentials.
 *
 * The list-and-reconcile logic below is identical for every source; only the
 * listing call, the header label and the Authorization header used to download
 * assets differ (#440). Keeping those three in one object is what stops a
 * GitHub token from ever being sent to a Gitea host, or the other way round.
 */
type ReleaseSourceAdapter = {
  /** Host label for the release body header, e.g. "GitHub". */
  label: string;
  /**
   * Authorization header value for asset downloads, or null for no header.
   * Always a credential for the host the assets live on, never for another.
   */
  downloadAuthorization: string | null;
  /**
   * The newest `limit` releases of the source repository, newest first. When
   * `enough` is given, the listing also stops after the first page at which
   * it returns true for the releases listed so far.
   */
  listReleases: (
    owner: string,
    repo: string,
    limit: number,
    enough?: (releasesSoFar: SourceRelease[]) => boolean
  ) => Promise<SourceRelease[]>;
};

type MirrorReleasesParams = {
  octokit: Octokit;
  repository: Repository;
  config: Partial<Config>;
  giteaOwner?: string;
  giteaRepoName?: string;
  /**
   * Already-resolved limit (global -> org -> repo). Callers that went through
   * `resolveMirrorOptionsForRepository` pass it in; when absent it is resolved
   * here so direct callers still honor per-repo overrides.
   */
  releaseLimit?: number;
  /**
   * Decrypted token of the repository's own GitHub source, used to download
   * assets. Absent or empty, the primary config's GitHub token is used, which
   * is the historical behaviour for single-source setups.
   */
  sourceToken?: string;
  /**
   * Already-resolved asset limit (#311): assets are uploaded only for the
   * newest N of the mirrored releases. `null` means every release, 0 means
   * none, `undefined` means resolve it here like the release limit.
   */
  releaseAssetLimit?: number | null;
  /**
   * Already-resolved pre-release limit (#560): at most N of the mirrored
   * releases may be pre-releases. `null` means no separate limit, 0 means
   * none, `undefined` means resolve it here like the release limit.
   */
  prereleaseLimit?: number | null;
  /**
   * Already-resolved pre-release asset limit (#588): at most N of the releases
   * that get assets may be pre-releases. `null` means no separate limit, 0
   * means none, `undefined` means resolve it here like the release limit.
   */
  prereleaseAssetLimit?: number | null;
  /**
   * Already-resolved release type: `all` mirrors every release, `stable` only
   * the ones the source does not flag as a pre-release. `undefined` means
   * resolve it here like the other two.
   */
  releaseType?: ReleaseType;
  /**
   * Already-resolved tag patterns narrowing the release type filter further:
   * `releaseIncludeTags` keeps only tags matching one of them,
   * `releaseExcludeTags` drops the ones that do. An empty list means no filter.
   * `undefined` means resolve them here like the other three.
   */
  releaseIncludeTags?: string[];
  releaseExcludeTags?: string[];
  /**
   * Waits for the pull the sync asked the destination for, at the first
   * release whose tag it does not have yet (#746). True when the tag arrived.
   * Absent when nothing was asked to pull, so a missing tag waits for a later
   * sync as before.
   */
  waitForTag?: (tagName: string) => Promise<boolean>;
};

/** What a release pass left for a later sync. */
export interface ReleasePassResult {
  /** Releases skipped because the destination does not have their tag yet. */
  missingTags: number;
}

/** The same parameters with the source adapter in place of the GitHub client. */
type MirrorSourceReleasesParams = Omit<MirrorReleasesParams, "octokit"> & {
  source: ReleaseSourceAdapter;
};

/**
 * The stored tag patterns that can actually be compiled. Used only for the log
 * line, so a broken pattern is never named as if it were in effect.
 */
function usableTagPatterns(patterns: readonly string[]): string[] {
  return patterns.filter((pattern) => compileReleaseTagPattern(pattern) !== null);
}

/**
 * Lock key for one destination repository's releases: the destination base URL
 * plus the owner and repository name it is mirrored as, lowercased.
 *
 * Keyed on the destination and not on the repository row on purpose. Two rows
 * (the same upstream repository imported under two sources) resolve to the same
 * destination repository, and a per-row status guard cannot see that (#417).
 */
export function buildReleaseTargetLockKey(
  giteaBaseUrl: string,
  owner: string,
  repoName: string
): string {
  return `${giteaBaseUrl.replace(/\/+$/, "")}|${owner}|${repoName}`.toLowerCase();
}

/**
 * Mirror a repository's releases, and the assets of the newest ones, onto the
 * destination.
 *
 * One pass per destination repository at a time (#417): release reconciliation
 * reads what the destination already has and then writes what is missing, and
 * the destination appends a new attachment for every upload POST without any
 * name-collision check. Two passes that overlap on one repository (the
 * scheduler racing a manual sync, recovery resuming a live job, or two
 * repository rows pointing at the same destination) both read "missing" and
 * both upload, leaving duplicates. The lock makes the read and the write one
 * unit per destination repository.
 */
async function mirrorSourceReleasesToGitea(params: MirrorSourceReleasesParams) {
  const { config, repository, giteaOwner, giteaRepoName } = params;

  if (
    !config.giteaConfig?.defaultOwner ||
    !config.giteaConfig?.token ||
    !config.giteaConfig?.url
  ) {
    throw new Error("Gitea config is incomplete for mirroring releases.");
  }

  // Resolved here so the lock key names the destination repository, then passed
  // down so the locked body does not resolve it a second time.
  const repoOwner = giteaOwner || (await getGiteaRepoOwnerAsync({ config, repository }));
  const repoName = giteaRepoName || repository.name;

  return withKeyedLock(
    buildReleaseTargetLockKey(config.giteaConfig.url, repoOwner, repoName),
    () =>
      mirrorSourceReleasesToGiteaLocked({
        ...params,
        giteaOwner: repoOwner,
        giteaRepoName: repoName,
      })
  );
}

/**
 * Mirror releases from a GitHub source.
 *
 * The historical entry point: same signature and same behaviour as before the
 * mirror was made source agnostic, including the "Originally published on
 * GitHub:" header line, which must stay byte for byte or every already
 * mirrored release body would differ and be PATCHed on the next sync.
 */
export async function mirrorGitHubReleasesToGitea(params: MirrorReleasesParams) {
  const { octokit, ...rest } = params;

  // The source token downloads the assets; the destination token is read
  // inside the locked body. An empty token means an anonymous public client,
  // and an empty `token ` header is worse than sending none at all.
  const decryptedConfig = decryptConfigTokens(params.config as Config);
  const githubToken =
    params.sourceToken?.trim() || decryptedConfig.githubConfig?.token?.trim() || "";

  return mirrorSourceReleasesToGitea({
    ...rest,
    source: {
      label: SOURCE_PROVIDER_LABELS.github,
      downloadAuthorization: githubToken ? `token ${githubToken}` : null,
      listReleases: async (owner, repo, limit, enough) => {
        // GitHub API max per page is 100; paginate until we reach the limit.
        const releases: SourceRelease[] = [];
        let page = 1;
        const perPage = Math.min(100, limit);

        while (releases.length < limit) {
          const response = await octokit.rest.repos.listReleases({
            owner,
            repo,
            per_page: perPage,
            page,
          });

          if (response.data.length === 0) {
            break;
          }

          releases.push(...response.data.map(toSourceRelease));

          if (response.data.length < perPage || enough?.(releases)) {
            break;
          }

          page++;
        }

        return releases.slice(0, limit);
      },
    },
  });

  function toSourceRelease(
    release: Awaited<ReturnType<typeof octokit.rest.repos.listReleases>>["data"][number]
  ): SourceRelease {
    return {
      tag_name: release.tag_name,
      name: release.name,
      body: release.body,
      draft: release.draft,
      prerelease: release.prerelease,
      created_at: release.created_at,
      published_at: release.published_at,
      assets: (release.assets ?? []).map((asset) => ({
        name: asset.name,
        size: asset.size,
        browser_download_url: asset.browser_download_url,
        // Private only: this URL costs a REST request per download, and a
        // public repository's browser URL works and costs none.
        ...(rest.repository.isPrivate ? { api_url: asset.url } : {}),
      })),
    };
  }
}

/**
 * Mirror releases from a Gitea or Forgejo source, Codeberg included (#440).
 *
 * The connection is the repository's own source row, so assets are downloaded
 * with that instance's token when it has one and anonymously when it does not.
 * Public repositories need no token at all.
 */
export async function mirrorGiteaSourceReleasesToGitea(
  params: Omit<MirrorReleasesParams, "octokit"> & { connection: SourceConnection }
) {
  const { connection, ...rest } = params;
  const provider = new GiteaSourceProvider(connection);
  const token = connection.token.trim();

  return mirrorSourceReleasesToGitea({
    ...rest,
    source: {
      label: SOURCE_PROVIDER_LABELS.gitea,
      downloadAuthorization: token ? `token ${token}` : null,
      listReleases: (owner, repo, limit, enough) => provider.listReleases(owner, repo, limit, enough),
    },
  });
}

/**
 * Mirror releases from a Gitee source into the destination.
 *
 * Uses Gitee's v5 releases API (`direction=desc` for newest first) and
 * downloads attachments with `Bearer <token>` when a token is configured.
 */
export async function mirrorGiteeSourceReleasesToGitea(
  params: Omit<MirrorReleasesParams, "octokit"> & { connection: SourceConnection }
) {
  const { connection, ...rest } = params;
  const provider = new GiteeSourceProvider(connection);
  const token = connection.token.trim();

  return mirrorSourceReleasesToGitea({
    ...rest,
    source: {
      label: SOURCE_PROVIDER_LABELS.gitee,
      downloadAuthorization: token ? `Bearer ${token}` : null,
      listReleases: (owner, repo, limit, enough) => provider.listReleases(owner, repo, limit, enough),
    },
  });
}

async function mirrorSourceReleasesToGiteaLocked({
  source,
  repository,
  config,
  giteaOwner,
  giteaRepoName,
  releaseLimit: releaseLimitOverride,
  releaseAssetLimit: releaseAssetLimitOverride,
  prereleaseLimit: prereleaseLimitOverride,
  prereleaseAssetLimit: prereleaseAssetLimitOverride,
  releaseType: releaseTypeOverride,
  releaseIncludeTags: releaseIncludeTagsOverride,
  releaseExcludeTags: releaseExcludeTagsOverride,
  waitForTag,
}: MirrorSourceReleasesParams): Promise<ReleasePassResult | void> {
  if (
    !config.giteaConfig?.defaultOwner ||
    !config.giteaConfig?.token ||
    !config.giteaConfig?.url
  ) {
    throw new Error("Gitea config is incomplete for mirroring releases.");
  }

  // Decrypt config tokens for API usage
  const decryptedConfig = decryptConfigTokens(config as Config);

  // Determine target owner/repo in Gitea (supports renamed repos)
  const repoOwner = giteaOwner || (await getGiteaRepoOwnerAsync({ config, repository }));
  const repoName = giteaRepoName || repository.name;

  // Derive the SOURCE coordinates from fullName, matching the issues/PRs/labels/
  // milestones mirror functions (`const [owner, repo] = repository.fullName.split("/")`).
  // repository.name/owner can drift from the source (e.g. Gitea-side renames),
  // so fullName is authoritative; fall back only if it's malformed.
  const [fullNameOwner, fullNameRepo] = (repository.fullName || "").split("/");
  const sourceOwner = fullNameOwner && fullNameRepo ? fullNameOwner : repository.owner;
  const sourceRepo = fullNameOwner && fullNameRepo ? fullNameRepo : repository.name;

  // Verify the repository exists in Gitea before attempting to mirror releases
  console.debug(`[Releases] Verifying repository ${repoName} exists at ${repoOwner}`);
  const destinationUrl = `${config.giteaConfig.url}/api/v1/repos/${repoOwner}/${repoName}`;
  const destinationAuth = { Authorization: `token ${decryptedConfig.giteaConfig.token}` };
  const destinationRepo = await httpGet<{ has_releases?: boolean }>(destinationUrl, destinationAuth).then(
    (response) => response.data,
    () => null
  );

  if (!destinationRepo) {
    console.error(`[Releases] Repository ${repository.name} not found at ${repoOwner}. Cannot mirror releases.`);
    throw new Error(`Repository ${repository.name} does not exist in Gitea at ${repoOwner}. Please ensure the repository is mirrored first.`);
  }

  // How many of the newest releases to keep. Per-repo and per-org overrides
  // win over the global setting (#361); the resolver guarantees a positive
  // integer. Everything below the limit is created/updated, everything beyond
  // it is pruned from Gitea by the retention pass at the end.
  let resolvedOptions: ResolvedMirrorOptions | undefined;
  const resolveOptions = async () =>
    (resolvedOptions ??= await resolveMirrorOptionsForRepository({ config, repository }));

  const releaseLimit =
    normalizeReleaseLimit(releaseLimitOverride) ??
    (await resolveOptions()).releaseLimit;

  // Which of those releases also get their assets (#311). Older releases
  // past this point are still created with notes and tag, just without the
  // uploads. The limit alone only decides what a sync uploads - attachments
  // that already reached Gitea stay put, unless the opt-in pruning below is
  // enabled and takes them away again.
  const releaseAssetLimit =
    releaseAssetLimitOverride !== undefined
      ? (normalizeReleaseAssetLimit(releaseAssetLimitOverride) ?? null)
      : (await resolveOptions()).releaseAssetLimit;

  // Opt-in retroactive pruning (see `pruneOldReleaseAssets` on the config).
  // Global only; it prunes by the ranks this repository's own asset limit
  // produces, so a per-repo asset limit of 3 prunes that repo's 4th release.
  const pruneOldReleaseAssets = (await resolveOptions()).pruneOldReleaseAssets;

  // Which releases are candidates at all: every one, or only the ones the source
  // does not flag as a pre-release.
  const releaseType =
    normalizeReleaseType(releaseTypeOverride) ??
    (await resolveOptions()).releaseType;

  // Tag patterns narrow that further, for the projects that never set the
  // pre-release flag but tag `v1.2.3-rc.1`. Include keeps only matching tags,
  // exclude drops matching ones, and exclude wins when both name a tag.
  const releaseIncludeTags =
    normalizeReleaseTagPatterns(releaseIncludeTagsOverride) ??
    (await resolveOptions()).releaseIncludeTags;
  const releaseExcludeTags =
    normalizeReleaseTagPatterns(releaseExcludeTagsOverride) ??
    (await resolveOptions()).releaseExcludeTags;

  const includeTagPatterns = compileReleaseTagPatterns(releaseIncludeTags);
  const excludeTagPatterns = compileReleaseTagPatterns(releaseExcludeTags);
  // At most this many of the mirrored releases may be pre-releases (#560).
  // Stable only already leaves every pre-release out, so it has no effect there.
  const resolvedPrereleaseLimit =
    prereleaseLimitOverride !== undefined
      ? (normalizePrereleaseLimit(prereleaseLimitOverride) ?? null)
      : (await resolveOptions()).prereleaseLimit;
  const prereleaseLimit = releaseType === "all" ? resolvedPrereleaseLimit : null;
  // At most this many of the releases that get assets may be pre-releases
  // (#588), so pre-releases can keep their notes without their builds. Stable
  // only leaves no pre-release for it to act on either.
  const resolvedPrereleaseAssetLimit =
    prereleaseAssetLimitOverride !== undefined
      ? (normalizePrereleaseAssetLimit(prereleaseAssetLimitOverride) ?? null)
      : (await resolveOptions()).prereleaseAssetLimit;
  const prereleaseAssetLimit = releaseType === "all" ? resolvedPrereleaseAssetLimit : null;

  const hasTypeFilter = releaseType !== "all";
  const hasTagFilter =
    includeTagPatterns.length > 0 || excludeTagPatterns.length > 0;
  const hasPrereleaseLimit = prereleaseLimit !== null;
  const hasReleaseFilter = hasTypeFilter || hasTagFilter || hasPrereleaseLimit;

  const matchesFilters = (release: SourceRelease) =>
    releaseMatchesType(release, releaseType) &&
    releaseMatchesTagFilters(release.tag_name, includeTagPatterns, excludeTagPatterns);

  // The source lists its own newest releases; everything below this point is
  // the same reconciliation whichever host they came from. With a filter
  // active the mirror looks further back first, so "the newest 10" means the
  // newest 10 matching releases rather than whatever survives of the newest 10.
  // Stable only and a pre-release limit look much further back, for the
  // stable releases behind a run of nightly builds (#538), so a filtered
  // listing stops at the first page that fills the limit.
  const scanLimit = releaseScanLimit(releaseLimit, releaseType, hasTagFilter, prereleaseLimit);
  const fetchedReleases = await source.listReleases(
    sourceOwner,
    sourceRepo,
    scanLimit,
    hasReleaseFilter
      ? (soFar) =>
          selectReleases(soFar.filter(matchesFilters), releaseLimit, prereleaseLimit).length >=
          releaseLimit
      : undefined
  );
  const matchingReleases = fetchedReleases.filter(matchesFilters);
  const limitedReleases = selectReleases(matchingReleases, releaseLimit, prereleaseLimit);
  const filteredOutCount = fetchedReleases.length - matchingReleases.length;

  // Which of those get their assets, by position in that newest-first list:
  // the asset limit, with at most prereleaseAssetLimit pre-releases among
  // them (#588). Uploads and the opt-in pruning below both go by this set.
  const assetPositions = releasesWithAssets(limitedReleases, releaseAssetLimit, prereleaseAssetLimit);
  const hasAssetLimit = releaseAssetLimit !== null || prereleaseAssetLimit !== null;
  const assetLimitDescription =
    releaseAssetLimit === null
      ? prereleaseAssetLimit === null
        ? "assets for every release"
        : `assets for every stable release and ${
            prereleaseAssetLimit === 0 ? "no pre-release" : `the newest ${prereleaseAssetLimit} pre-release(s)`
          }`
      : `assets for the newest ${releaseAssetLimit}${
          prereleaseAssetLimit === null
            ? ""
            : prereleaseAssetLimit === 0
              ? ", none of them pre-releases"
              : `, at most ${prereleaseAssetLimit} of them pre-releases`
        }`;
  // Why the release at `index` gets no assets: the asset limit was already
  // filled by newer releases, or it is a pre-release past the pre-release cap.
  const assetSkipReason = (index: number) => {
    let newerWithAssets = 0;
    for (const position of assetPositions) if (position < index) newerWithAssets++;
    return releaseAssetLimit !== null && newerWithAssets >= releaseAssetLimit
      ? `outside the newest ${releaseAssetLimit} release(s) that get assets`
      : prereleaseAssetLimit === 0
        ? "pre-releases get no assets"
        : `past the newest ${prereleaseAssetLimit} pre-release(s) that get assets`;
  };

  // Only the patterns that actually compiled are named in the log, so a broken
  // one cannot look like it is doing something.
  const filterDescriptions: string[] = [];
  if (hasTypeFilter) filterDescriptions.push(`only ${releaseType} releases`);
  if (hasPrereleaseLimit) filterDescriptions.push(`at most ${prereleaseLimit} pre-releases`);
  const usableIncludeTags = usableTagPatterns(releaseIncludeTags);
  const usableExcludeTags = usableTagPatterns(releaseExcludeTags);
  if (usableIncludeTags.length > 0) {
    filterDescriptions.push(`only tags matching ${usableIncludeTags.join(", ")}`);
  }
  if (usableExcludeTags.length > 0) {
    filterDescriptions.push(`skipping tags matching ${usableExcludeTags.join(", ")}`);
  }

  console.debug(
    `[Releases] Found ${limitedReleases.length} releases (limited to latest ${releaseLimit}; ${
      filterDescriptions.length > 0
        ? `${filterDescriptions.join(", ")}; ${filteredOutCount} filtered out`
        : "any release type"
    }; ${assetLimitDescription}) to mirror for ${repository.fullName}`
  );

  if (limitedReleases.length === 0) {
    console.debug(`[Releases] No releases to mirror for ${repository.fullName}`);
    // With a filter active the destination may still hold releases the filter
    // excludes, and the retention pass below is what removes them, so only the
    // unfiltered case keeps its historical early exit.
    if (!hasReleaseFilter) return;
  }

  // Forgejo turns releases off on every mirror it creates together with the
  // wiki, and then answers each release with a 404 (#813).
  if (destinationRepo.has_releases === false && limitedReleases.length > 0) {
    let reason = "releases may be turned off for the whole server";
    const turnedOn = await httpPatch<{ has_releases?: boolean }>(destinationUrl, { has_releases: true }, destinationAuth).then(
      (response) => response.data?.has_releases !== false,
      (error) => {
        reason = error instanceof Error ? error.message : String(error);
        return false;
      }
    );
    if (!turnedOn) {
      console.warn(
        `[Releases] Not mirrored: releases are turned off for ${repoOwner}/${repoName} and could not be turned on (${reason}). Turn them on in the repository's settings on the destination.`
      );
      return;
    }
    console.log(`[Releases] Turned releases on for ${repoOwner}/${repoName}; the destination had them off`);
  }

  let mirroredCount = 0;
  let skippedCount = 0;
  let skippedMissingTagCount = 0;
  let waitedForPull = false;
  let totalAssetsUploaded = 0;
  let totalAssetsFailed = 0;
  let releasesPastAssetLimit = 0;

  // Process releases in the source API's order (newest first by default)
  const releasesToProcess = limitedReleases.slice();

  console.debug(`[Releases] Processing ${releasesToProcess.length} releases for ${repository.fullName}`);
  releasesToProcess.forEach((rel, idx) => {
    const publishedDate = new Date(rel.published_at || rel.created_at);
    const createdDate = new Date(rel.created_at);
    const dateInfo = rel.published_at !== rel.created_at
      ? `published ${formatLogTime(publishedDate)} (tag created ${formatLogTime(createdDate)})`
      : `published ${formatLogTime(publishedDate)}`;
    console.debug(`[Releases] ${idx + 1}. ${rel.tag_name} - ${dateInfo}`);
  });

  // The index doubles as the release's rank, newest first, which is what the
  // asset limit is measured against.
  for (const [releaseIndex, release] of releasesToProcess.entries()) {
    try {
      // Always check if release already exists — reconcile by tag set, not by ordering
      const existingReleasesResponse = await httpGet(
        `${config.giteaConfig.url}/api/v1/repos/${repoOwner}/${repoName}/releases/tags/${release.tag_name}`,
        {
          Authorization: `token ${decryptedConfig.giteaConfig.token}`,
        }
      ).catch(() => null);

      // Prepare release body with the source's original date header
      const sourcePublishedDate = release.published_at || release.created_at;
      const sourceTagCreatedDate = release.created_at;

      let sourceDateHeader = '';
      if (sourcePublishedDate) {
        sourceDateHeader = `> 📅 **Originally published on ${source.label}:** ${new Date(sourcePublishedDate).toUTCString()}`;

        // If the tag was created on a different date than the release was published,
        // show both dates (helps with repos that create multiple tags from the same commit)
        if (release.published_at && release.created_at && release.published_at !== release.created_at) {
          sourceDateHeader += `\n> 🏷️  **Git tag created:** ${new Date(sourceTagCreatedDate).toUTCString()}`;
        }

        sourceDateHeader += '\n\n';
      }

      const originalReleaseNote = release.body || "";
      const releaseNote = sourceDateHeader + originalReleaseNote;

      if (existingReleasesResponse) {
        // Update existing release if the changelog/body differs
        const existingRelease = existingReleasesResponse.data;
        const existingNote = existingRelease.body || "";

        if (existingNote !== releaseNote || existingRelease.name !== (release.name || release.tag_name)) {
          console.log(`[Releases] Updating existing release ${release.tag_name} with new changelog/title`);

          await httpPatch(
            `${config.giteaConfig.url}/api/v1/repos/${repoOwner}/${repoName}/releases/${existingRelease.id}`,
            buildGiteaReleasePayload(release, releaseNote),
            {
              Authorization: `token ${decryptedConfig.giteaConfig.token}`,
            }
          );

          if (originalReleaseNote) {
            console.debug(`[Releases] Updated changelog for ${release.tag_name} (${originalReleaseNote.length} characters + ${source.label} date header)`);
          } else {
            console.debug(`[Releases] Updated release ${release.tag_name} with ${source.label} date header`);
          }
          mirroredCount++;
        } else {
          console.debug(`[Releases] Release ${release.tag_name} already up-to-date, skipping`);
          skippedCount++;
        }

        // Reconcile assets on every sync — backfill any that are missing or changed.
        // The update path used to `continue` here without touching assets, so a
        // release that existed without its full asset set stayed broken forever (#331).
        //
        // The asset limit (#311) only gates the upload. Assets that reached
        // Gitea before the limit was set or lowered stay where they are;
        // nothing on this path deletes attachments.
        if (assetPositions.has(releaseIndex)) {
          const assetResult = await reconcileReleaseAssets({
            config,
            decryptedConfig,
            repoOwner,
            repoName,
            giteaReleaseId: existingRelease.id,
            sourceAssets: release.assets || [],
            downloadAuthorization: source.downloadAuthorization,
            tagName: release.tag_name,
          });
          if (assetResult.uploaded > 0) {
            console.log(
              `[Releases] Backfilled ${assetResult.uploaded} missing/changed asset(s) for existing release ${release.tag_name}`
            );
          }
          totalAssetsUploaded += assetResult.uploaded;
          totalAssetsFailed += assetResult.failed;
        } else if (release.assets && release.assets.length > 0) {
          console.debug(
            `[Releases] Skipping ${release.assets.length} asset(s) for ${release.tag_name}: ${assetSkipReason(releaseIndex)}${
              pruneOldReleaseAssets
                ? " (their existing attachments are pruned by the retention pass)"
                : " (anything already uploaded is kept)"
            }`
          );
          releasesPastAssetLimit++;
        }
        continue;
      }

      // The git tag must already exist in Gitea before we create a release for it.
      // For a mirror, tags are synced from upstream by Gitea's own git mirror, which
      // can lag behind this metadata sync (e.g. a large/slow initial clone). If the
      // tag isn't present yet, skip and let a later sync pick it up — do NOT ask Gitea
      // to create the release against a `target` branch:
      //   - if the target can't be resolved Gitea returns 404 "The target couldn't be
      //     found" and the release is lost (#331),
      //   - if it can, Gitea would create a brand-new tag at the wrong commit.
      let tagExists = await httpGet(
        `${config.giteaConfig.url}/api/v1/repos/${repoOwner}/${repoName}/tags/${encodeURIComponent(release.tag_name)}`,
        { Authorization: `token ${decryptedConfig.giteaConfig.token}` }
      )
        .then(() => true)
        .catch(() => false);

      // The destination answers a sync request before it pulls, and this pass
      // runs right after it, so a new tag is often not there yet (#746). Wait
      // once for the pull; it brings every new tag at the same time.
      if (!tagExists && waitForTag && !waitedForPull) {
        waitedForPull = true;
        tagExists = await waitForTag(release.tag_name);
      }

      if (!tagExists) {
        console.debug(
          `[Releases] Skipping release ${release.tag_name} for now: Gitea does not have its tag yet`
        );
        skippedMissingTagCount++;
        continue;
      }

      // Create new release with changelog/body content (includes the date header)
      if (originalReleaseNote) {
        console.debug(`[Releases] Including changelog for ${release.tag_name} (${originalReleaseNote.length} characters + ${source.label} date header)`);
      } else {
        console.debug(`[Releases] Creating release ${release.tag_name} with ${source.label} date header (no changelog)`);
      }

      const createReleaseResponse = await httpPost(
        `${config.giteaConfig.url}/api/v1/repos/${repoOwner}/${repoName}/releases`,
        buildGiteaReleasePayload(release, releaseNote),
        {
          Authorization: `token ${decryptedConfig.giteaConfig.token}`,
        }
      );

      // Mirror release assets if they exist (idempotent — see reconcileReleaseAssets)
      // and the release sits inside the asset limit (#311).
      if (release.assets && release.assets.length > 0) {
        if (assetPositions.has(releaseIndex)) {
          console.debug(`[Releases] Mirroring ${release.assets.length} assets for release ${release.tag_name}`);
          const assetResult = await reconcileReleaseAssets({
            config,
            decryptedConfig,
            repoOwner,
            repoName,
            giteaReleaseId: createReleaseResponse.data.id,
            sourceAssets: release.assets,
            downloadAuthorization: source.downloadAuthorization,
            tagName: release.tag_name,
          });
          totalAssetsUploaded += assetResult.uploaded;
          totalAssetsFailed += assetResult.failed;
        } else {
          console.debug(
            `[Releases] Skipping ${release.assets.length} asset(s) for ${release.tag_name}: ${assetSkipReason(releaseIndex)}`
          );
          releasesPastAssetLimit++;
        }
      }

      mirroredCount++;
      const noteInfo = originalReleaseNote ? ` with ${originalReleaseNote.length} character changelog` : " without changelog";
      console.log(`[Releases] Successfully mirrored release: ${release.tag_name}${noteInfo}`);
    } catch (error) {
      if (error instanceof RateLimitPausedError) throw error;
      console.error(`[Releases] Failed to mirror release ${release.tag_name}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  // Shown at info only when something changed or needs a look (#603).
  const releasesTouched =
    mirroredCount > 0 || totalAssetsUploaded > 0 || totalAssetsFailed > 0 || skippedMissingTagCount > 0;
  (releasesTouched ? console.log : console.debug)(
    `✅ Mirrored/Updated ${mirroredCount} releases to Gitea (${skippedCount} already up-to-date, ${skippedMissingTagCount} waiting for Gitea to pull their tag, created by the next sync); assets uploaded: ${totalAssetsUploaded}, failed: ${totalAssetsFailed}, releases past the asset limit: ${releasesPastAssetLimit}`
  );

  if (totalAssetsFailed > 0) {
    console.error(
      `[Releases] ⚠️ ${totalAssetsFailed} release asset(s) failed to mirror for ${repository.fullName} — they will be retried on the next sync`
    );
  }

  // Enforce release retention: first drop the releases the type filter excludes,
  // then the oldest releases past the limit.
  try {
    // A page that fails ends the listing early. Retention still runs on what
    // was listed, as before, but the storage totals are only recorded from a
    // complete listing.
    const { items: allGiteaReleases, complete: listingComplete } = await listDestinationReleases<{
      id: number;
      tag_name: string;
      created_at: string;
      prerelease?: boolean | null;
      assets?: Array<{ size?: number }> | null;
    }>({
      baseUrl: config.giteaConfig.url,
      token: decryptedConfig.giteaConfig.token,
      owner: repoOwner,
      repo: repoName,
    });

    const giteaBaseUrl = config.giteaConfig.url;
    const giteaToken = decryptedConfig.giteaConfig.token;
    const deletedReleaseIds = new Set<number>();

    const deleteGiteaRelease = async (
      release: { id: number; tag_name: string },
      reason: string
    ) => {
      try {
        await httpDelete(
          `${giteaBaseUrl}/api/v1/repos/${repoOwner}/${repoName}/releases/${release.id}`,
          {
            Authorization: `token ${giteaToken}`,
          }
        );
        deletedReleaseIds.add(release.id);
        console.log(`[Releases] Deleted ${reason} release: ${release.tag_name}`);
      } catch (deleteError) {
        console.error(
          `[Releases] Failed to delete ${reason} release ${release.tag_name}: ${
            deleteError instanceof Error ? deleteError.message : String(deleteError)
          }`
        );
      }
    };

    // Releases the filters exclude are no longer mirror candidates, so they leave
    // the destination the same way releases past the limit do. (A pre-release
    // limit alone excludes nothing here; it has its own step below.) A release the
    // destination did not report a pre-release flag for is kept: guessing which
    // kind it was risks deleting the wrong one. Tag patterns need no such caveat -
    // they are judged on the tag name, which every release has.
    let retainedReleases = allGiteaReleases;
    if (hasReleaseFilter) {
      const excluded = allGiteaReleases.filter(
        (rel) =>
          !releaseMatchesTagFilters(
            rel.tag_name ?? "",
            includeTagPatterns,
            excludeTagPatterns
          ) ||
          (hasTypeFilter &&
            typeof rel.prerelease === "boolean" &&
            !releaseMatchesType(rel, releaseType))
      );

      if (excluded.length > 0) {
        console.log(
          `[Releases] Enforcing release filters (${filterDescriptions.join(", ")}): removing ${excluded.length} release(s) in Gitea that do not match`
        );
        for (const rel of excluded) {
          await deleteGiteaRelease(rel, "excluded");
        }

        const excludedIds = new Set(excluded.map((rel) => rel.id));
        retainedReleases = allGiteaReleases.filter(
          (rel) => !excludedIds.has(rel.id)
        );
      }
    }

    // Pre-releases past the limit leave the destination too, newest kept. They
    // are ranked by the source's own newest-first order, so a release created
    // on the destination later than a newer one cannot take its place; one
    // the source no longer lists ranks after those, by date. A release the
    // destination did not report a pre-release flag for is kept, as above.
    if (prereleaseLimit !== null) {
      const sourceRank = new Map(fetchedReleases.map((rel, index) => [rel.tag_name, index]));
      const prereleases = retainedReleases
        .filter((rel) => rel.prerelease === true)
        .sort((a, b) => {
          const rankA = sourceRank.get(a.tag_name) ?? Number.POSITIVE_INFINITY;
          const rankB = sourceRank.get(b.tag_name) ?? Number.POSITIVE_INFINITY;
          if (rankA !== rankB) return rankA - rankB;
          return new Date(b.created_at).getTime() - new Date(a.created_at).getTime();
        });
      const overLimit = prereleases.slice(prereleaseLimit);

      if (overLimit.length > 0) {
        console.log(
          `[Releases] Enforcing pre-release limit (${prereleaseLimit}): removing ${overLimit.length} older pre-release(s)`
        );
        for (const rel of overLimit) {
          await deleteGiteaRelease(rel, "excess pre-release");
        }
        const overLimitIds = new Set(overLimit.map((rel) => rel.id));
        retainedReleases = retainedReleases.filter((rel) => !overLimitIds.has(rel.id));
      }
    }

    // The filters emptied a destination that had releases. The sync itself
    // succeeded, so no job-failure notification would fire; without this the
    // user would only notice the gone releases on the Gitea site. The activity
    // log gets its own row (like the force-push alerts) and the push channels
    // get the same warning through the "Sync errors" switch.
    if (allGiteaReleases.length > 0 && retainedReleases.length === 0) {
      const userId = config.userId ?? repository.userId;
      const removedCount = allGiteaReleases.length;

      void triggerAllReleasesRemovedNotification({
        userId,
        repositoryName: repository.name,
        destination: `${repoOwner}/${repoName}`,
        removedCount,
      });

      // skipNotification keeps the row out of the push notification system:
      // triggerAllReleasesRemovedNotification covers that side with its own
      // message. skipDuplicateEvent stops the row's `repo-<id>-warning` key
      // from swallowing the sync's own completion event on the event stream;
      // the terminal update already refreshes the activity view. The row uses
      // the activity-only "warning" status so it stands out from plain syncs.
      await createMirrorJob({
        kind: "mirror",
        userId,
        repositoryId: repository.id,
        repositoryName: repository.name,
        status: "warning",
        skipNotification: true,
        skipDuplicateEvent: true,
        message: `All releases removed from ${repoOwner}/${repoName}`,
        details:
          `${removedCount} release${removedCount === 1 ? "" : "s"} deleted by the release filters; the destination now has none.` +
          " Check the include/exclude tag patterns and the pre-release setting.",
      }).catch((activityError) => {
        console.error(
          `[Releases] Failed to record the all-releases-removed activity for ${repository.fullName}: ${
            activityError instanceof Error ? activityError.message : String(activityError)
          }`
        );
      });
    }

    if (retainedReleases.length > releaseLimit) {
      const excessCount = retainedReleases.length - releaseLimit;

      // Sort by created_at ascending (oldest first) so we delete the oldest excess
      const sorted = [...retainedReleases].sort(
        (a, b) => new Date(a.created_at).getTime() - new Date(b.created_at).getTime()
      );

      const toDelete = sorted.slice(0, excessCount);

      console.log(
        `[Releases] Enforcing retention limit (${releaseLimit}): ${retainedReleases.length} releases found, removing ${toDelete.length} oldest excess release(s)`
      );

      for (const excess of toDelete) {
        await deleteGiteaRelease(excess, "excess");
      }
    }

    // Opt-in cleanup of what the asset limit left behind. The limit gates
    // uploads, so releases that got their attachments before the limit was set
    // or lowered still carry them. Ranked by the same newest-first order the
    // uploads were gated on, so a destination release the source does not list
    // keeps its attachments - retention removes the release itself if it is
    // past the release limit.
    const prunedReleaseIds = new Set<number>();
    if (pruneOldReleaseAssets && hasAssetLimit) {
      const rankByTag = new Map(
        limitedReleases.map((rel, index) => [rel.tag_name, index])
      );
      const prunable = retainedReleases.filter((rel) => {
        if (deletedReleaseIds.has(rel.id)) return false;
        // The listing carries each release's attachments, so a release that
        // has none (one already pruned on an earlier sync) costs no request.
        if (Array.isArray(rel.assets) && rel.assets.length === 0) return false;
        const rank = rankByTag.get(rel.tag_name);
        return rank !== undefined && !assetPositions.has(rank);
      });

      if (prunable.length > 0) {
        console.log(
          `[Releases] Pruning release assets: ${prunable.length} kept release(s) get no assets (${assetLimitDescription})`
        );
        let prunedAssets = 0;
        for (const rel of prunable) {
          const pruneResult = await pruneReleaseAttachments({
            baseUrl: giteaBaseUrl,
            token: giteaToken,
            repoOwner,
            repoName,
            giteaReleaseId: rel.id,
            tagName: rel.tag_name,
          });
          prunedAssets += pruneResult.removed;
          // Only a release whose attachments actually went is worth zeroing out
          // in the storage summary below. A failed listing removed nothing, and
          // a partial failure left some behind; both keep the old totals, which
          // are closer to the truth than assuming they are gone.
          if (pruneResult.removed > 0 && pruneResult.failed === 0) {
            prunedReleaseIds.add(rel.id);
          }
        }
        console.log(
          `[Releases] Removed ${prunedAssets} attachment(s) from releases past the asset limit for ${repository.fullName}`
        );
      }
    }

    // The listing already carries every asset's size, so the storage page
    // gets its release numbers without another request (#479). Releases whose
    // delete failed are still on the destination and still count.
    if (listingComplete) {
      await recordReleaseAssetStorage(
        repository.id,
        summarizeReleaseAssets(
          allGiteaReleases
            .filter((rel) => !deletedReleaseIds.has(rel.id))
            .map((rel) =>
              prunedReleaseIds.has(rel.id) ? { ...rel, assets: [] } : rel
            )
        )
      );
    }
  } catch (cleanupError) {
    console.warn(
      `[Releases] Release retention cleanup failed: ${
        cleanupError instanceof Error ? cleanupError.message : String(cleanupError)
      }`
    );
  }

  return { missingTags: skippedMissingTagCount };
}

/**
 * True when a 404 from the pull request list means the source repository has
 * pull requests turned off (#621). GitHub answers the list with 404 then, not
 * an empty list, while issues, labels and releases answer as usual. The
 * repository is asked to tell this apart from any other 404, which stays an
 * error. Incremental passes list pull requests through the issues endpoint,
 * so only full passes get here.
 */
async function pullRequestsTurnedOff(
  octokit: Octokit,
  owner: string,
  repo: string,
  error: unknown
): Promise<boolean> {
  if ((error as { status?: unknown } | null)?.status !== 404) return false;
  try {
    const { data } = await octokit.rest.repos.get({ owner, repo });
    return (data as { has_pull_requests?: boolean }).has_pull_requests === false;
  } catch {
    return false;
  }
}

export async function mirrorGitRepoPullRequestsToGitea({
  config,
  octokit,
  repository,
  giteaOwner,
  giteaRepoName,
  syncCursor,
  passProgress,
  onPassProgress,
  milestoneIds,
  includeComments = true,
  uploads,
}: {
  config: Partial<Config>;
  octokit: Octokit;
  repository: Repository;
  giteaOwner: string;
  giteaRepoName?: string;
  /** Gitea milestone ids by title; see the issues pass (#460). */
  milestoneIds?: GiteaMilestoneIds;
  /**
   * Watermark from the previous completed pull request pass (#449).
   * When set, only pull requests updated since then are processed.
   */
  syncCursor?: MetadataSyncCursor;
  /** Unfinished pass to pick up where it stopped; see the issues pass. */
  passProgress?: MetadataPassProgress;
  /** A finished pass clears its progress and gives the cursor that replaces it. */
  onPassProgress?: (progress: MetadataPassProgress | undefined, cursor?: MetadataSyncCursor) => Promise<void> | void;
  /** Copy comments, reviews and review comments to each issue (#630). */
  includeComments?: boolean;
  /** Copies GitHub uploads into the mirror (#682); see issue-uploads.ts. */
  uploads?: UploadCopier;
}): Promise<MetadataSyncCursor | undefined> {
  // The source client arrives as `octokit`; see mirrorGitRepoIssuesToGitea.
  if (
    !config.giteaConfig?.token ||
    !config.giteaConfig?.url ||
    !config.giteaConfig?.defaultOwner
  ) {
    throw new Error("Missing destination configuration.");
  }

  // Decrypt config tokens for API usage
  const decryptedConfig = decryptConfigTokens(config as Config);
  
  // Use provided giteaRepoName or fall back to repository.name
  const repoName = giteaRepoName || repository.name;
  
  // Log configuration details for debugging
  console.debug(`[Pull Requests] Starting PR mirroring for repository ${repository.name} as ${repoName}`);
  console.debug(`[Pull Requests] Gitea URL: ${config.giteaConfig!.url}`);
  console.debug(`[Pull Requests] Gitea Owner: ${giteaOwner}`);
  console.debug(`[Pull Requests] Gitea Default Owner: ${config.giteaConfig!.defaultOwner}`);
  
  // Verify the repository exists in Gitea before attempting to mirror metadata
  console.debug(`[Pull Requests] Verifying repository ${repoName} exists at ${giteaOwner}`);
  const repoExists = await isRepoPresentInGitea({
    config,
    owner: giteaOwner,
    repoName: repoName,
  });
  
  if (!repoExists) {
    console.error(`[Pull Requests] Repository ${repoName} not found at ${giteaOwner}. Cannot mirror PRs.`);
    throw new Error(`Repository ${repoName} does not exist in Gitea at ${giteaOwner}. Please ensure the repository is mirrored first.`);
  }

  const [owner, repo] = repository.fullName.split("/");
  // Where the pull requests are kept, for the text written with them (#720).
  const sourceName = metadataSourceName(octokit);

  // Incremental sync (#449). pulls.list has no `since`, so an
  // incremental pass lists issues updated since the watermark and keeps
  // the pull request entries. The detail, commits and files calls below
  // then only run for those. The watermark is the time this listing
  // started.
  let planned = planMetadataPassWithProgress(syncCursor, passProgress);
  // A pass left unfinished without comments did not copy them for the pull
  // requests it finished, so it starts over (#630).
  if (includeComments && planned.resume && !planned.resume.comments) {
    planned = planMetadataPassWithProgress(syncCursor, undefined);
  }
  let plan = planned.plan;
  let resume = planned.resume;
  const passStartedAt = planned.startedAt;
  // Pull requests mirrored before comments were copied, or while they were
  // off, get theirs from one full pass (#630). Without a cursor every pull
  // request is synced in full anyway.
  const backfillComments = includeComments && !!syncCursor && !syncCursor.comments;
  if (backfillComments && !resume && plan.mode === "incremental") {
    plan = { mode: "full", reason: "copying the comments of pull requests mirrored before" };
  }
  if (resume) {
    console.log(
      `[Pull Requests] Resuming an unfinished ${resume.mode} pass for ${repository.fullName} started at ${resume.startedAt}`
    );
  }
  const completedNumbers = new Set<number>();
  // Pull requests that failed, or whose issue GitHub did not give everything
  // for, wait longer between tries each time (#701).
  const runStartedAt = new Date();
  const retryWaits: RetryWaits = { ...resume?.retryWaits ?? syncCursor?.retryWaits };
  const triedNumbers = new Set<number>();
  const troubledNumbers = new Set<number>();
  const waitingNumbers = new Set<number>();
  // Where and when this pass read the mirror's issues; kept from the last
  // pass until it does (#763).
  let destinationIndex = syncCursor?.destinationIndex;
  const finishPass = async (foundItems?: boolean) => {
    const next: MetadataSyncCursor = advanceMetadataSyncCursor(syncCursor, plan.mode, passStartedAt, foundItems);
    if (destinationIndex) next.destinationIndex = destinationIndex;
    if (includeComments && (plan.mode === "full" || syncCursor?.comments)) next.comments = true;
    const waits = capRetryWaits(retryWaits);
    if (waits) next.retryWaits = waits;
    if (resume || savedAny()) await onPassProgress?.(undefined, next);
    return next;
  };
  let savedCount = 0;
  const savedAny = () => savedCount > 0;
  const keepPassProgress = async () => {
    savedCount = completedNumbers.size;
    const waits = capRetryWaits(retryWaits);
    await onPassProgress?.({
      ...buildPassProgress(plan, passStartedAt, completedNumbers, resume),
      ...(includeComments ? { comments: true as const } : {}),
      ...(waits ? { retryWaits: waits } : {}),
    });
  };
  type ListedPullRequest = Awaited<
    ReturnType<typeof octokit.rest.pulls.list>
  >["data"][number];

  const listAllPullRequests = () =>
    octokit.paginate(
      octokit.rest.pulls.list,
      {
        owner,
        repo,
        state: "all",
        per_page: 100,
        sort: "created",
        direction: "asc",
      },
      (res) => res.data
    );

  const listChangedPullRequests = async (
    since: string
  ): Promise<ListedPullRequest[]> => {
    const changed = await octokit.paginate(
      octokit.rest.issues.listForRepo,
      {
        owner,
        repo,
        state: "all",
        per_page: 100,
        sort: "updated",
        direction: "asc",
        since,
      },
      (res) => res.data
    );
    return changed
      .filter((entry) => Boolean((entry as any).pull_request))
      .sort(
        (a, b) =>
          new Date(a.created_at).getTime() - new Date(b.created_at).getTime() ||
          a.number - b.number
      )
      .map(
        (entry) =>
          // The issues endpoint has no head/base refs. The per-PR detail
          // call below replaces this with the full pull request; these
          // fields are what the basic fallback needs if that call fails.
          ({
            number: entry.number,
            title: entry.title,
            body: entry.body ?? null,
            state: entry.state,
            html_url: entry.html_url,
            user: entry.user,
            created_at: entry.created_at,
            updated_at: entry.updated_at,
            merged_at: (entry as any).pull_request?.merged_at ?? null,
            milestone: entry.milestone ?? null,
            labels: entry.labels ?? [],
          }) as unknown as ListedPullRequest
      );
  };

  // Null when the source has pull requests turned off (#621).
  const listAllPullRequestsUnlessTurnedOff = async (): Promise<ListedPullRequest[] | null> => {
    try {
      return await listAllPullRequests();
    } catch (error) {
      if (await pullRequestsTurnedOff(octokit, owner, repo, error)) {
        console.debug(
          `[Pull Requests] Pull requests are turned off for ${repository.fullName}; nothing to mirror`
        );
        return null;
      }
      throw error;
    }
  };

  let pullRequests: ListedPullRequest[];
  let listedFromIssues = false;
  if (plan.mode === "incremental") {
    console.debug(
      `[Pull Requests] Incremental pass for ${repository.fullName}: listing pull requests updated since ${plan.since}`
    );
    pullRequests = await listChangedPullRequests(plan.since);
    listedFromIssues = true;
    console.debug(
      `[Pull Requests] Incremental listing returned ${pullRequests.length} changed pull request(s) for ${repository.fullName}`
    );
  } else {
    console.debug(
      `[Pull Requests] Full pass for ${repository.fullName} (${plan.reason})`
    );
    const listed = await listAllPullRequestsUnlessTurnedOff();
    if (!listed) return finishPass(false);
    pullRequests = listed;
  }

  console.debug(
    `Mirroring ${pullRequests.length} pull requests from ${repository.fullName}`
  );

  if (pullRequests.length === 0 && plan.mode === "full") {
    console.debug(`No pull requests to mirror for ${repository.fullName}`);
    return finishPass(false);
  }

  // Note: Gitea doesn't have a direct API to create pull requests from external sources
  // Pull requests are typically created through Git operations
  // For now, we'll create them as issues with a special label
  
  // Every label of the mirror, read in full (#670), and the "pull-request"
  // label every pull request issue carries.
  const destinationLabels = await loadDestinationLabels({
    base: `${config.giteaConfig.url}/api/v1/repos/${giteaOwner}/${repoName}`,
    token: decryptedConfig.giteaConfig.token,
    repository: `${giteaOwner}/${repoName}`,
  });
  const pullRequestLabelId = await destinationLabels.ensure("pull-request", {
    color: "#0366d6",
    description: "Mirrored from GitHub Pull Request",
  });

  // The pull request's own GitHub labels go on its issue next to
  // "pull-request", as on mirrored issues (#631).
  const labelIdsFor = async (source: { labels?: unknown } | undefined): Promise<number[]> => {
    const ids = new Set<number>();
    if (pullRequestLabelId) ids.add(pullRequestLabelId);
    for (const label of githubLabelsOf(source?.labels)) {
      const id = await destinationLabels.ensure(label.name, { color: githubLabelColor(label.color) });
      if (id) ids.add(id);
    }
    return [...ids];
  };

  // Comments, reviews and review comments (#630). The timeline holds the
  // conversation comments and the reviews in one listing; comments on lines
  // of code need their own, skipped when the detail says there are none.
  // Each pull request lists its own: one listing of every review comment in
  // the repository saved requests when REST read every pull request, but
  // GraphQL reads most of them now, and on a large repository GitHub times
  // out deep in that listing (#703).
  const giteaAuth = { Authorization: `token ${decryptedConfig.giteaConfig!.token}` };
  const mirrorLocation = { giteaUrl: config.giteaConfig!.url!, owner: giteaOwner, repo: repoName };
  let commentsPosted = 0;
  let commentFailedCount = 0;
  /**
   * Post what Gitea does not have yet. `reviewComments` is the count from
   * the detail, or "unknown" for a pull request mirrored before, whose
   * detail is not read.
   * `conversation` is what a GraphQL query read already; without it REST
   * lists them. Throws when something could not be read or posted; what
   * was posted stays, and the next try posts the rest.
   */
  const mirrorPullRequestComments = async ({
    number,
    giteaIssueNumber,
    reviewComments,
    newIssue,
    conversation,
  }: {
    number: number;
    giteaIssueNumber: number;
    reviewComments: number | "unknown";
    newIssue: boolean;
    conversation?: PullRequestDetails["conversation"];
  }): Promise<void> => {
    const timeline =
      conversation?.timeline ??
      (await octokit.paginate(
        octokit.rest.issues.listEventsForTimeline,
        { owner, repo, issue_number: number, per_page: 100 },
        (res) => res.data as unknown as TimelineEvent[]
      ));
    const lineComments = conversation
      ? conversation.reviewComments
      : reviewComments === "unknown" || reviewComments > 0
        ? await octokit.paginate(
            octokit.rest.pulls.listReviewComments,
            { owner, repo, pull_number: number, per_page: 100 },
            (res) => res.data as unknown as ReviewComment[]
          )
        : [];
    const entries = buildPullRequestCommentEntries({
      timeline,
      reviewComments: lineComments,
      mirror: mirrorLocation,
      source: sourceName,
    });
    if (entries.length === 0) return;

    let posted = new Set<string>();
    if (!newIssue) {
      const listing = await listDestinationPages<{ body?: string | null }>({
        url: `${config.giteaConfig!.url}/api/v1/repos/${giteaOwner}/${repoName}/issues/${giteaIssueNumber}/comments`,
        token: decryptedConfig.giteaConfig!.token,
      });
      // Without the full list a comment already there would be posted again.
      if (!listing.complete) throw new Error("could not list the comments already in Gitea");
      posted = mirroredCommentKeys(listing.items);
    }
    for (const entry of entries) {
      if (posted.has(entry.key)) continue;
      await httpPost(
        `${config.giteaConfig!.url}/api/v1/repos/${giteaOwner}/${repoName}/issues/${giteaIssueNumber}/comments`,
        { body: entry.body },
        giteaAuth
      );
      posted.add(entry.key);
      commentsPosted++;
    }
  };
  /** The comment step with its failure handled; false when it did not finish. */
  const tryPullRequestComments = async (args: Parameters<typeof mirrorPullRequestComments>[0]): Promise<boolean> => {
    try {
      await mirrorPullRequestComments(args);
      return true;
    } catch (error) {
      if (isRateLimitError(error)) throw error;
      commentFailedCount++;
      troubledNumbers.add(args.number);
      console.warn(
        `[Pull Requests] Could not copy all comments of PR #${args.number}: ${
          error instanceof Error ? error.message : String(error)
        }; tried again later`
      );
      return false;
    }
  };

  // The Gitea copies of the pull requests this pass works on (#763): all of
  // them on a full pass, otherwise the changed and incomplete ones, from the
  // stored map.
  const staleWaits = Object.keys(retryWaits).filter((key) => retryWaits[key]!.stale).map(Number);
  const destinationPrIssues = await readDestinationIssues({
    baseUrl: config.giteaConfig.url,
    token: decryptedConfig.giteaConfig.token,
    owner: giteaOwner,
    repo: repoName,
    repositoryId: repository.id,
    kind: "pull_request",
    sourceNumberOf: (giteaIssue) => {
      const match = String(giteaIssue?.title || "").match(/^\[PR #(\d+)\]/i);
      const prNumber = match?.[1] ? Number.parseInt(match[1], 10) : NaN;
      return Number.isFinite(prNumber) ? prNumber : null;
    },
    isIncomplete: (giteaIssue) => {
      const kind = pullRequestBodyKind(giteaIssue?.body);
      return kind === "basic" || kind === "partial";
    },
    loadIncomplete: true,
    mode: plan.mode,
    previous: syncCursor?.destinationIndex,
    wanted: [...pullRequests.map((entry) => entry.number), ...staleWaits],
    expectMapped: !syncCursor?.emptyAtLastFullPass,
    label: "[Pull Requests]",
  });
  destinationIndex = destinationPrIssues.state;
  const existingPrIssuesByNumber = destinationPrIssues.bySourceNumber;

  // Same guard as the issues pass: a watermark with no mirrored pull
  // request in Gitea means the destination was recreated or emptied.
  if (
    plan.mode === "incremental" &&
    destinationPrIssues.mappedCount === 0 &&
    !syncCursor?.emptyAtLastFullPass
  ) {
    console.log(
      `[Pull Requests] No mirrored pull requests found in Gitea for ${repoName}; ignoring the watermark and running a full pass`
    );
    plan = { mode: "full", reason: "destination has no mirrored pull requests" };
    resume = undefined;
    const listed = await listAllPullRequestsUnlessTurnedOff();
    if (!listed) return finishPass(false);
    pullRequests = listed;
    listedFromIssues = false;
    console.debug(
      `Mirroring ${pullRequests.length} pull requests from ${repository.fullName}`
    );
  }

  // Issues that hold less than the full version are tried again on every
  // sync, not only when the pull request changes (#629). A full pass lists
  // them anyway; an incremental one adds the ones it did not list.
  const incompleteNumbers = new Set<number>();
  for (const [number, issue] of existingPrIssuesByNumber) {
    const kind = pullRequestBodyKind(issue?.body);
    if (kind === "basic" || kind === "partial") incompleteNumbers.add(number);
  }
  // Nor does the full description kept when GitHub did not answer say that it
  // is behind, so its wait does (#867).
  const staleNumbers = new Set<number>();
  for (const number of staleWaits) {
    if (!existingPrIssuesByNumber.has(number)) continue;
    staleNumbers.add(number);
    incompleteNumbers.add(number);
  }
  type PullRequestWorkItem = ListedPullRequest & { retryOnly?: boolean };
  const workItems: PullRequestWorkItem[] = [...pullRequests];
  if (plan.mode === "incremental") {
    const listedNumbers = new Set(pullRequests.map((entry) => entry.number));
    for (const number of [...incompleteNumbers].sort((a, b) => a - b)) {
      if (!listedNumbers.has(number)) {
        workItems.push({ number, retryOnly: true } as PullRequestWorkItem);
      }
    }
  }

  if (workItems.length === 0) {
    console.debug(`No pull requests to mirror for ${repository.fullName}`);
    return finishPass(plan.mode === "full" ? false : undefined);
  }

  const { processWithRetry } = await import("@/lib/utils/concurrency");
  // Pull requests a create was sent for in this pass; only those are
  // searched for before creating (see createAttempted in the issues pass).
  const prCreateAttempted = new Set<number>();

  const rawPullConcurrency = config.giteaConfig?.pullRequestConcurrency ?? 5;
  const pullRequestConcurrencyLimit =
    Number.isFinite(rawPullConcurrency)
      ? Math.max(1, Math.floor(rawPullConcurrency))
      : 1;

  noteMetadataConcurrency(config.userId, "pull requests", pullRequestConcurrencyLimit);

  let successCount = 0;
  let failedCount = 0;
  let unchangedCount = 0;
  // Incomplete issues tried again in this pass: made full, or still not (#629).
  let retriedCount = 0;
  let completedRetryCount = 0;

  // Already finished by this pass, or a full pass revisiting a pull
  // request that is in Gitea and has not changed since the last completed
  // pass: its detail, commits and files are the same, so skip reading them
  // (#449 follow-up). An issue that is not complete yet gets them anyway
  // (#629).
  const classifyWorkItem = (item: PullRequestWorkItem) => {
    const retryOnly = item.retryOnly === true;
    const wasIncomplete = incompleteNumbers.has(item.number);
    let itemClass: ReturnType<typeof classifyPassItem> | "waiting" = retryOnly
      ? "sync"
      : classifyPassItem({
          number: item.number,
          updatedAt: (item as { updated_at?: string | null }).updated_at,
          plan,
          cursor: syncCursor,
          resume,
          existsInDestination: existingPrIssuesByNumber.has(item.number),
        });
    if (itemClass === "unchanged" && wasIncomplete) itemClass = "sync";
    if (
      itemClass === "sync" &&
      !isRetryDue(retryWaits[String(item.number)], runStartedAt, (item as { updated_at?: string | null }).updated_at)
    ) {
      itemClass = "waiting";
    }
    return { retryOnly, wasIncomplete, itemClass };
  };
  // The pull requests this pass reads from GitHub, read 20 to a GraphQL
  // query instead of four or five REST requests each; REST still reads
  // whatever GraphQL could not.
  const pullRequestDetails = await createPullRequestDetailsLoader({
    octokit,
    owner,
    repo,
    order: workItems
      .filter((item) => {
        const { itemClass } = classifyWorkItem(item);
        return (
          itemClass === "sync" ||
          (itemClass === "unchanged" && backfillComments && existingPrIssuesByNumber.has(item.number))
        );
      })
      .map((item) => item.number),
  });

  let processedPullRequests: unknown[];
  // A restart in the middle carries on from the last save (#867).
  const stopSaving = savePassProgressRegularly(keepPassProgress, () => completedNumbers.size > savedCount);
  const progress = trackPassProgress(repository.id, "pull-requests", workItems.length);
  try {
  processedPullRequests = await processWithRetry(
    workItems,
    async (listedPr) => {
      let pr: ListedPullRequest = listedPr;
      const { retryOnly, wasIncomplete, itemClass } = classifyWorkItem(listedPr);
      if (wasIncomplete && itemClass === "sync") retriedCount++;
      // Failed recently and unchanged since: left for a later sync (#701).
      if (itemClass === "waiting") {
        waitingNumbers.add(listedPr.number);
        return;
      }
      if (itemClass !== "sync") {
        if (itemClass === "unchanged") {
          unchangedCount++;
          // The listing carries the milestone, so a change on the Gitea
          // side (or an issue mirrored before #460) is fixed without the
          // detail calls. Best effort: a failed edit is retried by the
          // next full pass and does not hold this one back.
          const existing = existingPrIssuesByNumber.get(listedPr.number);
          const milestoneChange = giteaMilestoneEdit(existing, milestoneIds, listedPr.milestone);
          if (existing && milestoneChange !== undefined) {
            try {
              await httpPatch(
                `${config.giteaConfig!.url}/api/v1/repos/${giteaOwner}/${repoName}/issues/${existing.number}`,
                { milestone: milestoneChange },
                {
                  Authorization: `token ${decryptedConfig.giteaConfig!.token}`,
                }
              );
              rememberGiteaMilestone(existing, milestoneChange);
            } catch (milestoneError) {
              if (isRateLimitError(milestoneError)) throw milestoneError;
              console.error(
                `[Pull Requests] Failed to set the milestone for PR #${listedPr.number}: ${
                  milestoneError instanceof Error ? milestoneError.message : String(milestoneError)
                }`
              );
            }
          }
          // Labels too, which also brings issues mirrored before #631 up to date.
          if (existing) {
            const wantedLabelIds = await labelIdsFor(listedPr);
            if (!sameLabelIds(existing.labels, wantedLabelIds)) {
              await reconcileGiteaIssueLabels({
                config,
                decryptedConfig,
                giteaOwner,
                repoName,
                issueNumber: existing.number,
                labelIds: wantedLabelIds,
              });
            }
          }
          // Mirrored before comments were copied: copy them now (#630).
          if (existing && backfillComments) {
            const fetched = await pullRequestDetails?.take(listedPr.number);
            const copied = await tryPullRequestComments({
              number: listedPr.number,
              giteaIssueNumber: existing.number,
              reviewComments: "unknown",
              newIssue: false,
              conversation: fetched?.conversation,
            });
            if (!copied) return;
          }
        }
        completedNumbers.add(listedPr.number);
        return;
      }
      triedNumbers.add(listedPr.number);
      let wantedMilestoneId = retryOnly
        ? undefined
        : resolveGiteaMilestoneId(milestoneIds, listedPr.milestone);
      try {
        // Fetch additional PR data for rich metadata. Only the pull request
        // itself is needed; without the commits or the files the issue is
        // written without that section and tried again next sync (#629).
        const fetched = await pullRequestDetails?.take(pr.number);
        const [detailResult, commitsResult, filesResult] = await Promise.allSettled([
          fetched ? { data: fetched.detail } : octokit.rest.pulls.get({ owner, repo, pull_number: pr.number }),
          fetched
            ? { data: fetched.commits }
            : octokit.rest.pulls.listCommits({ owner, repo, pull_number: pr.number, per_page: 10 }),
          fetched?.files
            ? { data: fetched.files }
            : octokit.rest.pulls.listFiles({ owner, repo, pull_number: pr.number, per_page: 100 }),
        ]);
        for (const result of [detailResult, commitsResult, filesResult]) {
          if (result.status === "rejected" && isRateLimitError(result.reason)) throw result.reason;
        }
        if (detailResult.status === "rejected") throw detailResult.reason;
        const prDetail = detailResult.value;
        const filesUnavailable = filesResult.status === "rejected" && isDiffNotAvailable(filesResult.reason);
        if (filesUnavailable) {
          console.debug(`[Pull Requests] ${sourceName} cannot show the changed files of PR #${pr.number}`);
        }
        const missing: string[] = [];
        for (const [what, result] of [["commits", commitsResult], ["changed files", filesResult]] as const) {
          if (result.status === "rejected" && !(what === "changed files" && filesUnavailable)) {
            missing.push(`${what} (${result.reason instanceof Error ? result.reason.message : String(result.reason)})`);
          }
        }
        // An incremental listing came from the issues endpoint, and a
        // retry has no listing at all; the detail response has every field
        // the pulls.list entry has. A Gitea or Forgejo source lists pull
        // requests through its issues endpoint too, without branches (#720).
        if (listedFromIssues || retryOnly || !(pr as { head?: unknown }).head) {
          pr = prDetail.data as unknown as ListedPullRequest;
        }
        if (retryOnly) {
          wantedMilestoneId = resolveGiteaMilestoneId(milestoneIds, pr.milestone);
        }

        const { body: richBody, kind: bodyKind } = buildPullRequestIssueBody({
          pr: pr as unknown as PullRequestBodyParts["pr"],
          detail: prDetail.data,
          commits: commitsResult.status === "fulfilled" ? commitsResult.value.data : null,
          files: filesResult.status === "fulfilled" ? filesResult.value.data : filesUnavailable ? "unavailable" : null,
          source: sourceName,
        });
        if (missing.length > 0) {
          // Said once; the retries of an issue that stays incomplete are counted in the summary.
          (wasIncomplete ? console.debug : console.warn)(
            `[Pull Requests] ${sourceName} did not return the ${missing.join(" or the ")} for PR #${pr.number}; ` +
              `wrote the rest, tried again later`
          );
        }

        // Prepare issue title with status indicator
        const statusPrefix = pr.merged_at ? '[MERGED] ' : (pr.state === 'closed' ? '[CLOSED] ' : '');
        const issueTitle = `[PR #${pr.number}] ${statusPrefix}${pr.title}`;

        const issueData = {
          title: issueTitle,
          body: richBody,
          labels: await labelIdsFor(retryOnly ? pr : listedPr),
          closed: pr.state === "closed" || pr.merged_at !== null,
          ...(wantedMilestoneId ? { milestone: wantedMilestoneId } : {}),
        };

        let existingPrIssue = existingPrIssuesByNumber.get(pr.number);
        // Defensive recheck (see same pattern in mirrorGitRepoIssuesToGitea):
        // a previous attempt may have committed the PR-issue row and
        // then thrown on the addLabel/repository-counter update. The
        // pre-fetched map doesn't know about it, so without this check
        // processWithRetry would create a duplicate every retry.
        if (!existingPrIssue && prCreateAttempted.has(pr.number)) {
          try {
            const recheck = await httpGet(
              `${config.giteaConfig!.url}/api/v1/repos/${giteaOwner}/${repoName}/issues?state=all&type=issues&q=${encodeURIComponent(`[PR #${pr.number}]`)}`,
              {
                Authorization: `token ${decryptedConfig.giteaConfig!.token}`,
              }
            );
            const candidates = Array.isArray(recheck.data) ? recheck.data : [];
            const hit = candidates.find((c: any) => {
              const m = String(c.title || "").match(/^\[PR #(\d+)\]/i);
              return m && Number.parseInt(m[1], 10) === pr.number;
            });
            if (hit) {
              existingPrIssue = hit;
              existingPrIssuesByNumber.set(pr.number, hit);
              console.debug(
                `[Pull Requests] Recovered orphan from prior failed attempt for PR #${pr.number}; switching to PATCH`
              );
            }
          } catch {
            // Best-effort; fall through to create.
          }
        }
        if (existingPrIssue) {
          if (uploads) {
            issueData.body = await uploads.rewrite(issueData.body, {
              kind: "issue",
              number: existingPrIssue.number,
              assets: existingPrIssue.assets,
            });
          }
          const milestoneChange = giteaMilestoneEdit(
            existingPrIssue,
            milestoneIds,
            retryOnly ? pr.milestone : listedPr.milestone
          );
          const edit = buildGiteaIssueEditPayload({
            title: issueData.title,
            body: issueData.body,
            closed: issueData.closed,
            milestone: milestoneChange,
          });
          if (!giteaIssueMatches(existingPrIssue, edit)) {
            await httpPatch(
              `${config.giteaConfig!.url}/api/v1/repos/${giteaOwner}/${repoName}/issues/${existingPrIssue.number}`,
              edit,
              {
                Authorization: `token ${decryptedConfig.giteaConfig!.token}`,
              }
            );
          }
          rememberGiteaMilestone(existingPrIssue, milestoneChange);
        } else {
          console.debug(`[Pull Requests] Creating enriched issue for PR #${pr.number}: ${pr.title}`);
          prCreateAttempted.add(pr.number);
          const createdPrIssue = await httpPost(
            `${config.giteaConfig!.url}/api/v1/repos/${giteaOwner}/${repoName}/issues`,
            issueData,
            {
              Authorization: `token ${decryptedConfig.giteaConfig!.token}`,
            }
          );
          existingPrIssuesByNumber.set(pr.number, createdPrIssue.data);

          // Verify and explicitly close if the PR issue should be closed but wasn't
          const prShouldBeClosed = pr.state === "closed" || pr.merged_at !== null;
          const prIsActuallyClosed = createdPrIssue.data.state === "closed";

          if (prShouldBeClosed && !prIsActuallyClosed) {
            try {
              await httpPatch(
                `${config.giteaConfig!.url}/api/v1/repos/${giteaOwner}/${repoName}/issues/${createdPrIssue.data.number}`,
                { state: "closed" },
                {
                  Authorization: `token ${decryptedConfig.giteaConfig!.token}`,
                }
              );
            } catch (closeError) {
              console.error(
                `[Pull Requests] Failed to close issue for PR #${pr.number}: ${
                  closeError instanceof Error ? closeError.message : String(closeError)
                }`
              );
            }
          }
        }

        // Gitea drops `labels` on issue edit, so the "pull-request" marker label
        // can't be set via the PATCH above — reconcile it on the update path.
        // (#334 sibling)
        if (existingPrIssue && !sameLabelIds(existingPrIssue.labels, issueData.labels)) {
          await reconcileGiteaIssueLabels({
            config,
            decryptedConfig,
            giteaOwner,
            repoName,
            issueNumber: existingPrIssue.number,
            labelIds: issueData.labels,
          });
        }

        successCount++;
        if (wasIncomplete && bodyKind === "full") completedRetryCount++;
        if (bodyKind !== "full") troubledNumbers.add(pr.number);
        const giteaIssue = existingPrIssuesByNumber.get(pr.number);
        const commentsCopied =
          !includeComments ||
          !giteaIssue?.number ||
          (await tryPullRequestComments({
            number: pr.number,
            giteaIssueNumber: giteaIssue.number,
            reviewComments: Number((prDetail.data as { review_comments?: number }).review_comments ?? 1),
            newIssue: !existingPrIssue,
            conversation: fetched?.conversation,
          }));
        if (!retryOnly && commentsCopied) completedNumbers.add(pr.number);
        console.debug(`[Pull Requests] ✅ ${existingPrIssue ? "Updated" : "Created"} the issue for PR #${pr.number}`);
      } catch (apiError) {
        // A rate limit refusal is not a reason to write a stripped down
        // issue; let it end the pass so the next run redoes this PR (#437).
        if (isRateLimitError(apiError)) throw apiError;
        // A retry has nothing better to write than what Gitea holds; leave
        // it for the next sync (#629).
        if (retryOnly) {
          troubledNumbers.add(pr.number);
          console.debug(
            `[Pull Requests] PR #${pr.number} is still incomplete: ${apiError instanceof Error ? apiError.message : String(apiError)}`
          );
          return;
        }
        // If the detailed fetch fails, fall back to basic PR info. The
        // title carries the status like the full one does, so a later
        // full sync does not rename the issue.
        const basicStatusPrefix = pr.merged_at ? '[MERGED] ' : (pr.state === 'closed' ? '[CLOSED] ' : '');
        const basicIssueData = {
          title: `[PR #${pr.number}] ${basicStatusPrefix}${pr.title}`,
          body: `${BASIC_PULL_REQUEST_BODY_START} ${pr.html_url}\n\n**State:** ${pr.state}\n**Merged:** ${pr.merged_at ? 'Yes' : 'No'}\n\n---\n\n${pr.body || 'No description provided'}`,
          labels: await labelIdsFor(listedPr),
          closed: pr.state === "closed" || pr.merged_at !== null,
          ...(wantedMilestoneId ? { milestone: wantedMilestoneId } : {}),
        };
        
        try {
          let existingPrIssue = existingPrIssuesByNumber.get(pr.number);
          // Defensive recheck — same pattern as the enriched create
          // branch above. Without this, the basic-info fallback would
          // dup on retry-after-deadlock just like the enriched path.
          if (!existingPrIssue && prCreateAttempted.has(pr.number)) {
            try {
              const recheck = await httpGet(
                `${config.giteaConfig!.url}/api/v1/repos/${giteaOwner}/${repoName}/issues?state=all&type=issues&q=${encodeURIComponent(`[PR #${pr.number}]`)}`,
                {
                  Authorization: `token ${decryptedConfig.giteaConfig!.token}`,
                }
              );
              const candidates = Array.isArray(recheck.data) ? recheck.data : [];
              const hit = candidates.find((c: any) => {
                const m = String(c.title || "").match(/^\[PR #(\d+)\]/i);
                return m && Number.parseInt(m[1], 10) === pr.number;
              });
              if (hit) {
                existingPrIssue = hit;
                existingPrIssuesByNumber.set(pr.number, hit);
                console.debug(
                  `[Pull Requests] Recovered orphan from prior failed attempt for PR #${pr.number} (basic fallback); switching to PATCH`
                );
              }
            } catch {
              // Best-effort; fall through to create.
            }
          }
          // The copy in Gitea has more than the basic version, from a sync
          // where GitHub answered. Keep that body and only bring the
          // title, state and milestone up to date (#628).
          const keepFullBody =
            !!existingPrIssue &&
            ["full", "partial"].includes(pullRequestBodyKind(existingPrIssue.body));
          console.warn(
            keepFullBody
              ? `[Pull Requests] Could not sync PR #${pr.number} in full (${apiError}); keeping the description already in Gitea, tried again later`
              : `[Pull Requests] Falling back to basic info for PR #${pr.number} due to error: ${apiError}`
          );
          if (existingPrIssue) {
            if (uploads && !keepFullBody) {
              basicIssueData.body = await uploads.rewrite(basicIssueData.body, {
                kind: "issue",
                number: existingPrIssue.number,
                assets: existingPrIssue.assets,
              });
            }
            const milestoneChange = giteaMilestoneEdit(existingPrIssue, milestoneIds, listedPr.milestone);
            const edit = buildGiteaIssueEditPayload({
              title: basicIssueData.title,
              ...(keepFullBody ? {} : { body: basicIssueData.body }),
              closed: basicIssueData.closed,
              milestone: milestoneChange,
            });
            if (!giteaIssueMatches(existingPrIssue, edit)) {
              await httpPatch(
                `${config.giteaConfig!.url}/api/v1/repos/${giteaOwner}/${repoName}/issues/${existingPrIssue.number}`,
                edit,
                {
                  Authorization: `token ${decryptedConfig.giteaConfig!.token}`,
                }
              );
            }
            rememberGiteaMilestone(existingPrIssue, milestoneChange);
          } else {
            prCreateAttempted.add(pr.number);
            const createdBasicPrIssue = await httpPost(
              `${config.giteaConfig!.url}/api/v1/repos/${giteaOwner}/${repoName}/issues`,
              basicIssueData,
              {
                Authorization: `token ${decryptedConfig.giteaConfig!.token}`,
              }
            );
            existingPrIssuesByNumber.set(pr.number, createdBasicPrIssue.data);

            // Verify and explicitly close if needed
            const basicPrShouldBeClosed = pr.state === "closed" || pr.merged_at !== null;
            const basicPrIsActuallyClosed = createdBasicPrIssue.data.state === "closed";

            if (basicPrShouldBeClosed && !basicPrIsActuallyClosed) {
              try {
                await httpPatch(
                  `${config.giteaConfig!.url}/api/v1/repos/${giteaOwner}/${repoName}/issues/${createdBasicPrIssue.data.number}`,
                  { state: "closed" },
                  {
                    Authorization: `token ${decryptedConfig.giteaConfig!.token}`,
                  }
                );
              } catch (closeError) {
                console.error(
                  `[Pull Requests] Failed to close basic issue for PR #${pr.number}: ${
                    closeError instanceof Error ? closeError.message : String(closeError)
                  }`
                );
              }
            }
          }

          // Same as the enriched path — reconcile the marker label via the labels
          // sub-resource since PATCH ignores it. (#334 sibling)
          if (existingPrIssue && !sameLabelIds(existingPrIssue.labels, basicIssueData.labels)) {
            await reconcileGiteaIssueLabels({
              config,
              decryptedConfig,
              giteaOwner,
              repoName,
              issueNumber: existingPrIssue.number,
              labelIds: basicIssueData.labels,
            });
          }

          successCount++;
          troubledNumbers.add(pr.number);
          // Not finished: a pass that goes on after a restart reads it again.
          if (keepFullBody) staleNumbers.add(pr.number);
          else completedNumbers.add(pr.number);
          console.debug(
            keepFullBody
              ? `[Pull Requests] ✅ Kept the full issue for PR #${pr.number}`
              : `[Pull Requests] ✅ Created basic issue for PR #${pr.number}`
          );
        } catch (error) {
          failedCount++;
          troubledNumbers.add(pr.number);
          console.error(
            `[Pull Requests] ❌ Failed to mirror PR #${pr.number}: ${error instanceof Error ? error.message : String(error)}`
          );
        }
      }
    },
    {
      concurrencyLimit: pullRequestConcurrencyLimit,
      maxRetries: 3,
      retryDelay: 1000,
      onProgress: (completed) => progress.update(completed),
    }
  );
  } catch (error) {
    // Stopped by the rate limit: keep what this pass finished so the run
    // after the reset carries on from here instead of starting over.
    if (isRateLimitError(error)) {
      await keepPassProgress();
      console.warn(
        `[Pull Requests] Pass for ${repository.fullName} stopped by the rate limit after ${completedNumbers.size} of ${workItems.length} pull request(s); the next run continues from there`
      );
    }
    throw error;
  } finally {
    stopSaving();
    progress.stop();
  }

  // Shown at info only when a pull request was synced or failed (#603).
  (successCount > 0 || failedCount > 0 ? console.log : console.debug)(
    `✅ Mirrored ${successCount}/${workItems.length} pull requests to Gitea as enriched issues (${failedCount} failed` +
      (unchangedCount > 0 ? `, ${unchangedCount} unchanged since the last pass` : "") +
      `)`
  );
  if (commentsPosted > 0) {
    console.log(`[Pull Requests] ${repository.fullName}: copied ${commentsPosted} comment(s) and review(s)`);
  }
  // One more failure in a row for what failed or stayed incomplete, a clean
  // slate for what worked, and nothing kept for what is neither any more.
  for (const number of triedNumbers) {
    if (troubledNumbers.has(number)) {
      const wait = noteRetryFailure(retryWaits, number, runStartedAt);
      if (staleNumbers.has(number)) wait.stale = true;
    } else delete retryWaits[String(number)];
  }
  for (const key of Object.keys(retryWaits)) {
    const number = Number(key);
    if (!troubledNumbers.has(number) && !waitingNumbers.has(number) && !incompleteNumbers.has(number)) {
      delete retryWaits[key];
    }
  }
  const nextTry = (numbers: Iterable<number>) => {
    const attempts = [...numbers].map((number) => retryWaits[String(number)]?.attempts ?? 1);
    return attempts.length > 0 ? describeRetryWait(Math.min(...attempts)) : describeRetryWait(1);
  };
  const stillIncompleteNumbers = [...triedNumbers].filter(
    (number) => troubledNumbers.has(number) && incompleteNumbers.has(number)
  );
  if (retriedCount > 0) {
    const stillIncomplete = retriedCount - completedRetryCount;
    console.log(
      `[Pull Requests] ${repository.fullName}: ${completedRetryCount} of ${retriedCount} incomplete pull request issue(s) now complete` +
        (stillIncomplete > 0
          ? `, ${stillIncomplete} still incomplete, the next try in ${nextTry(stillIncompleteNumbers)}`
          : "")
    );
  }
  const waitingIncomplete = [...waitingNumbers].filter((number) => incompleteNumbers.has(number)).length;
  if (waitingIncomplete > 0) {
    console.debug(
      `[Pull Requests] ${repository.fullName}: ${waitingIncomplete} incomplete pull request issue(s) wait for their next try`
    );
  }

  // Keep the old watermark when any pull request failed so the pass lists
  // it again; one still waiting for its next try holds it too.
  const failedNow = Math.max(failedCount + commentFailedCount, workItems.length - processedPullRequests.length);
  const failedWaiting = [...waitingNumbers].filter((number) => !incompleteNumbers.has(number)).length;
  if (failedNow + failedWaiting > 0) {
    const failedNumbers = [...troubledNumbers].filter((number) => !incompleteNumbers.has(number));
    if (failedNow > 0) {
      console.warn(
        `[Pull Requests] ${failedNow} pull request(s) failed for ${repository.fullName}; keeping the previous watermark, the next try in ${nextTry(failedNumbers)}`
      );
    } else {
      console.debug(
        `[Pull Requests] ${failedWaiting} failed pull request(s) of ${repository.fullName} wait for their next try; keeping the previous watermark`
      );
    }
    await keepPassProgress();
    return undefined;
  }

  // More to try again than the waits can hold: the pass stays unfinished, so
  // the next one goes on with what is not done.
  if (staleNumbers.size > 0 && Object.keys(retryWaits).length > MAX_RETRY_WAITS) {
    await keepPassProgress();
    return undefined;
  }

  return finishPass(true);
}

export async function mirrorGitRepoLabelsToGitea({
  config,
  octokit,
  repository,
  giteaOwner,
  giteaRepoName,
}: {
  config: Partial<Config>;
  octokit: Octokit;
  repository: Repository;
  giteaOwner: string;
  giteaRepoName?: string;
}) {
  // The source client arrives as `octokit`; see mirrorGitRepoIssuesToGitea.
  if (!config.giteaConfig?.token || !config.giteaConfig?.url) {
    throw new Error("Missing destination configuration.");
  }

  // Decrypt config tokens for API usage
  const decryptedConfig = decryptConfigTokens(config as Config);
  
  // Use provided giteaRepoName or fall back to repository.name
  const repoName = giteaRepoName || repository.name;
  
  // Verify the repository exists in Gitea before attempting to mirror metadata
  console.debug(`[Labels] Verifying repository ${repoName} exists at ${giteaOwner}`);
  const repoExists = await isRepoPresentInGitea({
    config,
    owner: giteaOwner,
    repoName: repoName,
  });
  
  if (!repoExists) {
    console.error(`[Labels] Repository ${repoName} not found at ${giteaOwner}. Cannot mirror labels.`);
    throw new Error(`Repository ${repoName} does not exist in Gitea at ${giteaOwner}. Please ensure the repository is mirrored first.`);
  }

  const [owner, repo] = repository.fullName.split("/");

  // Fetch GitHub labels
  const labels = await octokit.paginate(
    octokit.rest.issues.listLabelsForRepo,
    {
      owner,
      repo,
      per_page: 100,
    },
    (res) => res.data
  );

  console.debug(`Mirroring ${labels.length} labels from ${repository.fullName}`);

  if (labels.length === 0) {
    console.debug(`No labels to mirror for ${repository.fullName}`);
    return;
  }

  // Every label of the mirror, read in full (#670).
  const destinationLabels = await loadDestinationLabels({
    base: `${config.giteaConfig.url}/api/v1/repos/${giteaOwner}/${repoName}`,
    token: decryptedConfig.giteaConfig.token,
    repository: `${giteaOwner}/${repoName}`,
  });

  let mirroredCount = 0;
  for (const label of labels) {
    if (destinationLabels.get(label.name) !== undefined) continue;
    const created = await destinationLabels.ensure(label.name, {
      color: githubLabelColor(label.color),
      description: label.description || "",
    });
    if (created) mirroredCount++;
  }

  (mirroredCount > 0 ? console.log : console.debug)(`✅ Mirrored ${mirroredCount} new labels to Gitea`);
}

/**
 * Gitea treats a deadline in year 9999 as none, and its edit endpoint
 * ignores an empty `due_on`, so this is how a removed due date is cleared.
 */
const GITEA_NO_MILESTONE_DEADLINE = "9999-12-31T00:00:00Z";

/**
 * A milestone due date as a calendar day. Gitea moves an edited deadline
 * to the end of that day in its own time zone and reports it with that
 * offset, so the date part of what it returns is the day it holds. A year
 * of 9999 is how it stores no deadline.
 */
function giteaMilestoneDueDay(value: string | null | undefined): string | null {
  const day = /^(\d{4})-\d{2}-\d{2}/.exec(value ?? "");
  if (!day || Number(day[1]) >= 9999) return null;
  return day[0];
}

/** GitHub due dates are instants in UTC; the day is their UTC date. */
function githubMilestoneDueDay(value: string | null | undefined): string | null {
  const ms = value ? Date.parse(value) : NaN;
  return Number.isFinite(ms) ? new Date(ms).toISOString().slice(0, 10) : null;
}

/**
 * The edit that brings an already mirrored Gitea milestone in line with
 * its GitHub milestone (state, due date, description), or null when they
 * already match.
 */
export function buildGiteaMilestoneEditPayload(
  gitea: { state?: string | null; due_on?: string | null; description?: string | null },
  github: { state?: string | null; due_on?: string | null; description?: string | null }
): { state?: string; due_on?: string; description?: string } | null {
  const edit: { state?: string; due_on?: string; description?: string } = {};
  const wantState = github.state === "closed" ? "closed" : "open";
  if ((gitea.state === "closed" ? "closed" : "open") !== wantState) edit.state = wantState;

  const wantDay = githubMilestoneDueDay(github.due_on);
  if (wantDay !== giteaMilestoneDueDay(gitea.due_on)) {
    // Noon UTC lands on the same day in any server time zone within 11
    // hours of UTC, which is the day Gitea then keeps.
    edit.due_on = wantDay ? `${wantDay}T12:00:00Z` : GITEA_NO_MILESTONE_DEADLINE;
  }

  const wantDescription = github.description ?? "";
  if ((gitea.description ?? "") !== wantDescription) edit.description = wantDescription;

  return Object.keys(edit).length > 0 ? edit : null;
}

export async function mirrorGitRepoMilestonesToGitea({
  config,
  octokit,
  repository,
  giteaOwner,
  giteaRepoName,
}: {
  config: Partial<Config>;
  octokit: Octokit;
  repository: Repository;
  giteaOwner: string;
  giteaRepoName?: string;
}): Promise<GiteaMilestoneIds> {
  // The source client arrives as `octokit`; see mirrorGitRepoIssuesToGitea.
  if (!config.giteaConfig?.token || !config.giteaConfig?.url) {
    throw new Error("Missing destination configuration.");
  }

  // Decrypt config tokens for API usage
  const decryptedConfig = decryptConfigTokens(config as Config);
  
  // Use provided giteaRepoName or fall back to repository.name
  const repoName = giteaRepoName || repository.name;
  
  // Verify the repository exists in Gitea before attempting to mirror metadata
  console.debug(`[Milestones] Verifying repository ${repoName} exists at ${giteaOwner}`);
  const repoExists = await isRepoPresentInGitea({
    config,
    owner: giteaOwner,
    repoName: repoName,
  });
  
  if (!repoExists) {
    console.error(`[Milestones] Repository ${repoName} not found at ${giteaOwner}. Cannot mirror milestones.`);
    throw new Error(`Repository ${repoName} does not exist in Gitea at ${giteaOwner}. Please ensure the repository is mirrored first.`);
  }

  const [owner, repo] = repository.fullName.split("/");

  // Fetch GitHub milestones
  const milestones = await octokit.paginate(
    octokit.rest.issues.listMilestones,
    {
      owner,
      repo,
      state: "all",
      per_page: 100,
    },
    (res) => res.data
  );

  console.debug(`Mirroring ${milestones.length} milestones from ${repository.fullName}`);

  if (milestones.length === 0) {
    console.debug(`No milestones to mirror for ${repository.fullName}`);
    return new Map();
  }

  // Get existing milestones from Gitea. Two correctness requirements:
  //   1. `state=all` — Gitea's /milestones endpoint defaults to OPEN
  //      only, so without this every CLOSED GitHub milestone is
  //      misclassified as missing and re-POSTed on every sync. This
  //      was the root cause of the 11k+ duplicate-closed-milestone
  //      blowup observed in production.
  //   2. Pagination via Link header (RFC 5988) — Gitea caps response
  //      size at `[api].MAX_RESPONSE_ITEMS` (default 50), so any repo
  //      with more than ~50 milestones in a given state silently
  //      truncates without it. Same Gitea-side cap that bit the
  //      issues / PRs pre-fetch in commit b76073b.
  // Pagination signal: prefer Link header (RFC 5988) when present, but
  // Gitea's /milestones endpoint does NOT emit a Link header — it only
  // emits `X-Total-Count`. A strict Link-only check terminates after
  // page 1 and re-POSTs every milestone past index 50 on every sync.
  // (Repro: post-fix deploy on Subnet-Calculator leaked 9 unique
  // milestones past page 1 of a 74-row /milestones response.)
  // Title to Gitea id, so issues and pull requests can be assigned to
  // their milestone afterwards (#460). The first id seen for a title
  // wins when older syncs left duplicates behind.
  const existingMilestones: GiteaMilestoneIds = new Map();
  // The Gitea milestone behind each id above, to bring it in line below.
  const giteaMilestoneByTitle = new Map<string, any>();
  const milestonesPerPage = 50;
  let milestonesPage = 1;
  let milestonesFetched = 0;
  while (true) {
    const giteaMilestonesRes = await httpGet(
      `${config.giteaConfig.url}/api/v1/repos/${giteaOwner}/${repoName}/milestones?state=all&page=${milestonesPage}&limit=${milestonesPerPage}`,
      {
        Authorization: `token ${decryptedConfig.giteaConfig.token}`,
      }
    );
    const pageMilestones = Array.isArray(giteaMilestonesRes.data)
      ? giteaMilestonesRes.data
      : [];
    if (!pageMilestones.length) break;
    for (const ms of pageMilestones) {
      if (!existingMilestones.has(ms.title)) {
        existingMilestones.set(ms.title, ms.id);
        giteaMilestoneByTitle.set(ms.title, ms);
      }
    }
    milestonesFetched += pageMilestones.length;

    const linkHeader = giteaMilestonesRes.headers.get("link") || "";
    if (/\brel="next"/.test(linkHeader)) {
      milestonesPage += 1;
      continue;
    }
    const totalStr = giteaMilestonesRes.headers.get("x-total-count");
    const total = totalStr ? Number.parseInt(totalStr, 10) : NaN;
    if (Number.isFinite(total) && milestonesFetched < total) {
      milestonesPage += 1;
      continue;
    }
    break;
  }

  let mirroredCount = 0;
  let updatedCount = 0;
  for (const milestone of milestones) {
    const giteaMilestone = giteaMilestoneByTitle.get(milestone.title);
    if (giteaMilestone) {
      // Already mirrored: carry over a close, reopen, due date or
      // description change made on GitHub since.
      const edit = buildGiteaMilestoneEditPayload(giteaMilestone, milestone);
      if (!edit) continue;
      try {
        await httpPatch(
          `${config.giteaConfig.url}/api/v1/repos/${giteaOwner}/${repoName}/milestones/${giteaMilestone.id}`,
          edit,
          {
            Authorization: `token ${decryptedConfig.giteaConfig.token}`,
          }
        );
        updatedCount++;
      } catch (error) {
        if (isRateLimitError(error)) throw error;
        console.error(
          `Failed to update milestone "${milestone.title}": ${error instanceof Error ? error.message : String(error)}`
        );
      }
      continue;
    }
    if (!existingMilestones.has(milestone.title)) {
      try {
        const created = await httpPost(
          `${config.giteaConfig.url}/api/v1/repos/${giteaOwner}/${repoName}/milestones`,
          {
            title: milestone.title,
            description: milestone.description || "",
            due_on: milestone.due_on,
            state: milestone.state,
          },
          {
            Authorization: `token ${decryptedConfig.giteaConfig.token}`,
          }
        );
        // Track locally so a duplicate within `milestones` (shouldn't
        // happen, but defensive) doesn't trigger a second POST.
        const createdId = created.data?.id;
        existingMilestones.set(milestone.title, typeof createdId === "number" ? createdId : 0);
        mirroredCount++;
      } catch (error) {
        console.error(
          `Failed to mirror milestone "${milestone.title}": ${error instanceof Error ? error.message : String(error)}`
        );
      }
    }
  }

  (mirroredCount > 0 || updatedCount > 0 ? console.log : console.debug)(
    `✅ Mirrored ${mirroredCount} new milestones to Gitea, updated ${updatedCount}`
  );
  // Only the milestones that mirror a GitHub one: a milestone made in
  // Gitea alone is never assigned or cleared by the issues passes.
  const githubTitles = new Set(milestones.map((m) => m.title));
  return new Map(
    [...existingMilestones].filter(([title, id]) => githubTitles.has(title) && id > 0)
  );
}

/**
 * Create a simple Gitea client object with base URL and token
 */
export function createGiteaClient(url: string, token: string) {
  return { url, token };
}

/**
 * Why a mirror run stopped at a regular repository that holds the name it
 * needs. Mirror runs used to delete such a repository and mirror in its
 * place; now they leave it alone and say what to do.
 */
export function nonMirrorInTheWayMessage(owner: string, name: string): string {
  return (
    `${owner}/${name} already exists on the destination and is not a mirror, so Gitea Mirror left it alone. ` +
    `Rename or delete it there, or give this repository another destination, then retry. ` +
    `A failed import looks the same: its page on the destination says the migration failed.`
  );
}

/**
 * Delete a repository from Gitea.
 *
 * Never follows a redirect. After a rename or a transfer Gitea answers the
 * old address with a 301 to the new one, and fetch repeats a DELETE there,
 * so following it would delete whatever the repository became. Callers pass
 * the current address of a repository they have confirmed is theirs.
 */
export async function deleteGiteaRepo(
  client: { url: string; token: string },
  owner: string,
  repo: string
): Promise<void> {
  try {
    const response = await httpRequest(
      `${client.url}/api/v1/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`,
      {
        method: "DELETE",
        headers: { Authorization: `token ${client.token}` },
        redirect: "manual",
      }
    );

    if (response.status >= 300) {
      throw new Error(`Failed to delete repository ${owner}/${repo}: ${response.status} ${response.statusText}`);
    }
    
    console.log(`Successfully deleted repository ${owner}/${repo} from Gitea`);
  } catch (error) {
    console.error(`Error deleting repository ${owner}/${repo}:`, error);
    throw error;
  }
}

/**
 * Sanitize a repository name to satisfy Gitea's AlphaDashDot rule for repo
 * names (letters, digits, `.`, and `-`; no leading/trailing separators).
 *
 * Extracted from archiveGiteaRepo (module-level, exported) so gitea-enhanced.ts
 * can build the identical `archived-{name}` candidate when probing for a repo
 * that was renamed by this exact archive flow — either just now, or by an
 * older version of this code before mirroredLocation was backfilled on rename
 * (see #331 follow-up).
 */
export function sanitizeRepoNameAlphaDashDot(name: string): string {
  // Replace anything that's not [A-Za-z0-9.-] with '-'
  const base = name.replace(/[^A-Za-z0-9.-]+/g, "-").replace(/-+/g, "-");
  // Trim leading/trailing separators and dots for safety
  return base.replace(/^[.-]+/, "").replace(/[.-]+$/, "");
}

/**
 * Archive a repository in Gitea
 *
 * IMPORTANT: This function NEVER deletes data. It only marks repositories as archived.
 * - For regular repos: Uses Gitea's archive feature (makes read-only)
 * - For mirror repos: Renames with [ARCHIVED] prefix (Gitea doesn't allow archiving mirrors)
 *
 * This ensures backups are preserved even when the GitHub source disappears.
 *
 * Returns the Gitea-side name the repository ended up with after a rename
 * (mirror path), or `null` when no rename occurred (regular-repo archive
 * path, or any failure). Callers that persist `mirroredLocation` should only
 * update it when `archivedName` is non-null.
 */
export async function archiveGiteaRepo(
  client: { url: string; token: string },
  owner: string,
  repo: string
): Promise<{ archivedName: string | null }> {
  try {
    // First, check if this is a mirror repository
    const repoResponse = await httpGet(
      `${client.url}/api/v1/repos/${owner}/${repo}`,
      {
        Authorization: `token ${client.token}`,
      }
    );
    
    if (!repoResponse.data) {
      console.warn(`[Archive] Repository ${owner}/${repo} not found in Gitea. Skipping.`);
      return { archivedName: null };
    }
    
    if (repoResponse.data?.mirror) {
      console.log(`[Archive] Repository ${owner}/${repo} is a mirror. Using safe rename strategy.`);
      
      // IMPORTANT: Gitea API doesn't allow archiving mirror repositories
      // According to Gitea source code, attempting to archive a mirror returns:
      // "repo is a mirror, cannot archive/un-archive" (422 Unprocessable Entity)
      // 
      // Our solution: Rename the repo to clearly mark it as orphaned
      // This preserves all data while indicating the repo is no longer actively synced
      
      const currentName = repoResponse.data.name;
      
      // Skip if already marked as archived
      const normalizedName = currentName.toLowerCase();
      if (
        currentName.startsWith('[ARCHIVED]') ||
        normalizedName.startsWith('archived-')
      ) {
        console.log(`[Archive] Repository ${owner}/${repo} already marked as archived. Skipping.`);
        return { archivedName: currentName };
      }
      
      // Use a safe prefix and sanitize the name to satisfy AlphaDashDot rule
      let archivedName = `archived-${sanitizeRepoNameAlphaDashDot(currentName)}`;
      const currentDesc = repoResponse.data.description || '';
      const archiveNotice = `\n\n⚠️ ARCHIVED: Original GitHub repository no longer exists. Preserved as backup on ${new Date().toISOString()}`;
      
      // Only add notice if not already present
      const newDescription = currentDesc.includes('⚠️ ARCHIVED:') 
        ? currentDesc 
        : currentDesc + archiveNotice;
      
      try {
        await httpPatch(
          `${client.url}/api/v1/repos/${owner}/${repo}`,
          {
            name: archivedName,
            description: newDescription,
          },
          {
            Authorization: `token ${client.token}`,
            'Content-Type': 'application/json',
          }
        );
      } catch {
        // If rename fails (e.g., 422 AlphaDashDot or name conflict), attempt a timestamped fallback
        const ts = new Date().toISOString().replace(/[-:T.]/g, "").slice(0, 14);
        archivedName = `archived-${ts}-${sanitizeRepoNameAlphaDashDot(currentName)}`;
        try {
          await httpPatch(
            `${client.url}/api/v1/repos/${owner}/${repo}`,
            {
              name: archivedName,
              description: newDescription,
            },
            {
              Authorization: `token ${client.token}`,
              'Content-Type': 'application/json',
            }
          );
        } catch (e2) {
          // If this also fails, log but don't throw - data remains preserved
          console.error(`[Archive] Failed to rename mirror repository ${owner}/${repo}:`, e2);
          console.log(`[Archive] Repository ${owner}/${repo} remains accessible but not marked as archived`);
          return { archivedName: null };
        }
      }
      
      console.log(`[Archive] Successfully marked mirror repository ${owner}/${repo} as archived (renamed to ${archivedName})`);
      
      // Also try to reduce sync frequency to prevent unnecessary API calls
      // This is optional - if it fails, the repo is still preserved
      try {
        await httpPatch(
          `${client.url}/api/v1/repos/${owner}/${archivedName}`,
          {
            mirror_interval: "0h", // Disable automatic syncing; manual sync is still available
          },
          {
            Authorization: `token ${client.token}`,
            'Content-Type': 'application/json',
          }
        );
        console.log(`[Archive] Disabled automatic syncs for ${owner}/${archivedName}; manual sync only`);
      } catch (intervalError) {
        // Non-critical - repo is still preserved even if we can't change interval
        console.warn(`[Archive] Could not disable mirror interval (non-critical):`, intervalError);
      }

      return { archivedName };
    } else {
      // For non-mirror repositories, use Gitea's native archive feature
      // This makes the repository read-only but preserves all data
      console.log(`[Archive] Archiving regular repository ${owner}/${repo}`);
      
      const response = await httpPatch(
        `${client.url}/api/v1/repos/${owner}/${repo}`,
        {
          archived: true,
        },
        {
          Authorization: `token ${client.token}`,
          'Content-Type': 'application/json',
        }
      );
      
      if (response.status >= 400) {
        // If archive fails, log but data is still preserved in Gitea
        console.error(`[Archive] Failed to archive repository ${owner}/${repo}: ${response.status}`);
        console.log(`[Archive] Repository ${owner}/${repo} remains accessible but not marked as archived`);
        return { archivedName: null };
      }

      console.log(`[Archive] Successfully archived repository ${owner}/${repo} (now read-only)`);
      return { archivedName: null };
    }
  } catch (error) {
    // Even on error, the repository data is preserved in Gitea
    // We just couldn't mark it as archived
    console.error(`[Archive] Could not mark repository ${owner}/${repo} as archived:`, error);
    console.log(`[Archive] Repository ${owner}/${repo} data is preserved but not marked as archived`);
    // Don't throw - we want cleanup to continue for other repos
    return { archivedName: null };
  }
}

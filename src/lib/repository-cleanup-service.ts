/**
 * Repository cleanup service for handling orphaned repositories
 * This service identifies and handles repositories that exist in Gitea
 * but are no longer present in GitHub (e.g., unstarred repositories)
 */

import { db, configs, organizations, repositories, watchedUsers } from '@/lib/db';
import { eq, and, or, sql, not, inArray } from 'drizzle-orm';
import {
  describeSource,
  getRepositorySource,
  isRepositoryFromConfiguredSource,
  sourceKindListsRepositories,
  sourceKindSupportsUserListings,
} from '@/lib/source-providers';
import { createGiteaClient, deleteGiteaRepo, archiveGiteaRepo, getGiteaRepoOwnerAsync } from '@/lib/gitea';
import { HttpError, httpGet } from '@/lib/http-client';
import { isRecordedMirror, ownerLogin, splitLocation } from '@/lib/destination-transfer';
import { isMirrorOfSource } from '@/lib/utils/mirror-source-match';
import type { GiteaRepoInfo } from '@/lib/gitea-enhanced';
import { usesPushEngine } from '@/lib/destination-connection';
import { getDecryptedGiteaToken } from '@/lib/utils/config-encryption';
import { publishEvent } from '@/lib/events';
import { triggerRepositoryCleanupNotification, triggerSourceMissingNotification } from '@/lib/notification-service';
import { isMirrorableGitHubRepo } from '@/lib/repo-eligibility';
import type { GitRepo } from '@/types/Repository';

let cleanupInterval: NodeJS.Timeout | null = null;
let isCleanupRunning = false;

/**
 * Decide whether a DB repository that appears to be missing from the bulk
 * GitHub fetch should actually be treated as orphaned.
 *
 * The bulk fetch (owned+collaborator+org repos, plus starred repos) that
 * feeds `fullNameFoundInBulkList` can be transiently incomplete — rate-limit
 * timing, GraphQL star-list pagination quirks, org-allowlist edge cases,
 * etc. — so a repo missing from it is only a *candidate*, not a confirmed
 * orphan. It is only orphaned when a direct, targeted GitHub call ALSO
 * confirms the repo is gone (a clean 404). Any other outcome — the repo
 * still exists, or the direct check itself failed for some other reason
 * (network error, rate limit, 5xx, timeout) — must NOT be treated as
 * orphaned; this fails safe and matches the existing fail-safe philosophy
 * already in this module for GitHub API errors.
 *
 * Pure/exported so the decision logic is unit-testable without hitting the
 * DB or octokit (see repository-cleanup-service.test.ts).
 */
export function resolveOrphanVerdict({
  fullNameFoundInBulkList,
  directCheckConfirmsGone,
}: {
  fullNameFoundInBulkList: boolean;
  directCheckConfirmsGone: boolean;
}): boolean {
  if (fullNameFoundInBulkList) {
    return false;
  }
  return directCheckConfirmsGone;
}

/**
 * Decide what an orphaned-repo cleanup action actually does, split into the
 * Gitea-side operation and the local-database operation.
 *
 * `deleteFromGitea` (CLEANUP_DELETE_FROM_GITEA) gates the Gitea side: it has
 * always been documented as "Delete repositories from Gitea" with a `false`
 * default, but until #366 the code never read it and archived/deleted on
 * Gitea unconditionally. With it disabled (the default), cleanup only
 * updates gitea-mirror's own records — orphans are marked archived or
 * removed from the local database, and the Gitea/Forgejo copy is left
 * untouched.
 *
 * Pure/exported so the decision logic is unit-testable (see
 * repository-cleanup-service.test.ts).
 */
export function planOrphanedRepoAction(
  action: "skip" | "archive" | "delete",
  deleteFromGitea: boolean
): { gitea: "archive" | "delete" | "none"; db: "archive" | "delete" | "none" } {
  if (action === "skip") {
    return { gitea: "none", db: "none" };
  }
  if (action === "archive") {
    return { gitea: deleteFromGitea ? "archive" : "none", db: "archive" };
  }
  return { gitea: deleteFromGitea ? "delete" : "none", db: "delete" };
}

/**
 * The organizations a public only source lists during cleanup (#589): the
 * ones added to that source that still hold one of its repositories. Any
 * other repository on the source (one added by URL, or one in an
 * organization that was never added) is checked on its own, which is
 * cheaper than listing a whole organization to vouch for a single row.
 */
export function organizationsToListForPublicSource(
  sourceId: string,
  sourceRepos: Array<{ sourceId?: string | null; organization?: string | null }>,
  organizationRows: Array<{ sourceId?: string | null; name: string; normalizedName?: string | null }>
): string[] {
  const held = new Set(
    sourceRepos
      .filter(repo => repo.sourceId === sourceId && repo.organization)
      .map(repo => repo.organization!.toLowerCase())
  );
  const names = new Map<string, string>();
  for (const org of organizationRows) {
    if (org.sourceId !== sourceId) continue;
    const key = (org.normalizedName || org.name).toLowerCase();
    if (held.has(key) && !names.has(key)) names.set(key, org.name);
  }
  return [...names.values()];
}

/**
 * What a public only source (no token) can vouch for in one pass (#589).
 * It has no account, so the personal, collaborator and starred listings are
 * skipped, the same way import and the scheduler skip them. The given
 * organizations are listed instead. A failed organization listing is logged
 * and leaves that organization's repositories to the direct check, which
 * only treats a clean 404 as gone.
 */
export async function listPublicOnlySourceRepositories(
  provider: { listOrganizationRepositories(name: string): Promise<GitRepo[]> },
  organizationNames: string[],
  sourceName: string
): Promise<GitRepo[]> {
  const repos: GitRepo[] = [];
  for (const name of organizationNames) {
    try {
      repos.push(...(await provider.listOrganizationRepositories(name)));
    } catch (error) {
      console.warn(
        `[Repository Cleanup] Could not list organization ${name} on source ${sourceName}, checking its repositories one by one instead: ${
          error instanceof Error ? error.message : String(error)
        }`
      );
    }
  }
  return repos;
}

/**
 * The watched accounts a cleanup pass lists in one request each. A watched
 * account's repositories carry no organization, so the listings above never
 * vouch for them: left alone, every one of them is confirmed with its own
 * request. Only an enabled watch that still holds a live repository of this
 * source is worth listing. A watch pinned to another source is not listed here
 * (that source vouches for it), and an unpinned watch follows the first source
 * that can list accounts, as discovery does.
 */
export function watchedUsersToListForSource(
  sourceId: string,
  isPrimaryForUnpinned: boolean,
  sourceRepos: Array<{ sourceId?: string | null; watchedUserId?: string | null }>,
  watchRows: Array<{ id: string; login: string; sourceId?: string | null; enabled?: boolean | null }>
): string[] {
  const held = new Set(
    sourceRepos
      .filter(repo => repo.sourceId === sourceId && repo.watchedUserId)
      .map(repo => repo.watchedUserId as string)
  );
  const logins = new Map<string, string>();
  for (const watch of watchRows) {
    if (watch.enabled === false || !held.has(watch.id)) continue;
    const readHere = watch.sourceId ? watch.sourceId === sourceId : isPrimaryForUnpinned;
    if (!readHere) continue;
    const key = watch.login.toLowerCase();
    if (!logins.has(key)) logins.set(key, watch.login);
  }
  return [...logins.values()];
}

/**
 * The repositories of the watched accounts, listed once per account. A failed
 * account is logged and left to the direct checks, like a failed organization.
 */
export async function listWatchedUserRepositories(
  provider: { listUserRepositories?(login: string): Promise<GitRepo[]> },
  logins: string[],
  sourceName: string
): Promise<GitRepo[]> {
  if (!provider.listUserRepositories) return [];
  const repos: GitRepo[] = [];
  for (const login of logins) {
    try {
      repos.push(...(await provider.listUserRepositories(login)));
    } catch (error) {
      console.warn(
        `[Repository Cleanup] Could not list watched account ${login} on source ${sourceName}, checking its repositories one by one instead: ${
          error instanceof Error ? error.message : String(error)
        }`
      );
    }
  }
  return repos;
}

/**
 * The config with the GitHub star list filter removed, for reading the stars
 * of rows flagged starred while starred import is off (#600). Lists saved from
 * an earlier setup would narrow the listing, or fail it when a list was
 * renamed since, and any star is enough to show such a row is still there.
 */
export function withEveryStar<T extends { githubConfig?: unknown }>(config: T): T {
  const githubConfig = (config.githubConfig ?? {}) as Record<string, unknown>;
  return { ...config, githubConfig: { ...githubConfig, starredLists: [] } };
}

/**
 * Identify orphaned repositories for a user
 * These are repositories that exist in our database (and likely in Gitea)
 * but are no longer in GitHub based on current criteria
 */
/**
 * Split a stored full name into the owner path and repository name the
 * source host expects. Falls back to the stored owner/name for rows whose
 * full name does not contain a slash.
 */
export function splitFullName(
  fullName: string,
  fallbackOwner: string,
  fallbackName: string
): { owner: string; name: string } {
  const segments = fullName.split('/').filter(Boolean);
  if (segments.length < 2) {
    return { owner: fallbackOwner, name: fallbackName };
  }
  return { owner: segments.slice(0, -1).join('/'), name: segments[segments.length - 1] };
}

const DAY_MS = 24 * 60 * 60 * 1000;

/** The configured wait in whole days (#549); anything unusable means none. */
export function cleanupGraceDays(cleanupConfig: { orphanedRepoGraceDays?: unknown } | null | undefined): number {
  const days = Number(cleanupConfig?.orphanedRepoGraceDays);
  return Number.isFinite(days) && days > 0 ? Math.floor(days) : 0;
}

/** When a repository whose source went missing at `missingSince` is acted on. */
export function cleanupDueAt(missingSince: Date, graceDays: number): Date {
  return new Date(missingSince.getTime() + graceDays * DAY_MS);
}

/** What one pass over the sources found. */
interface OrphanScan {
  /** Rows whose source is confirmed gone. */
  orphaned: any[];
  /** Rows that carry a source-missing time but whose source was found again. */
  seenAgain: any[];
}

async function identifyOrphanedRepositories(config: any): Promise<any[]> {
  return (await scanForOrphanedRepositories(config)).orphaned;
}

async function scanForOrphanedRepositories(config: any): Promise<OrphanScan> {
  const userId = config.userId;

  try {
    // Multi-source: each enabled source vouches for the repositories that
    // were imported from it. Orphans found by the sources are aggregated
    // (deduped by repository id).
    const { listSources } = await import('@/lib/sources');
    const { createSourceProviderFromSource } = await import('@/lib/source-providers');
    const sources = (await listSources(userId)).filter(source => source.enabled);
    const knownSourceIds = new Set(sources.map(source => source.id));

    const dbRepos = await db
      .select()
      .from(repositories)
      .where(eq(repositories.userId, userId));

    // Legacy rows without a source, and rows whose source was deleted
    // (dangling source id), keep mirroring on the destination side but
    // cleanup leaves them alone (the documented "switched source" behavior).
    const sourceOwnedRepos = dbRepos.filter(repo => {
      if (!repo.sourceId) {
        console.debug(`[Repository Cleanup] Skipping ${repo.fullName} - not tied to any source`);
        return false;
      }
      if (!knownSourceIds.has(repo.sourceId)) {
        console.debug(`[Repository Cleanup] Skipping ${repo.fullName} - its source no longer exists`);
        return false;
      }
      return true;
    });

    // Public only sources list the organizations added to them (#589).
    const organizationRows = await db
      .select({
        sourceId: organizations.sourceId,
        name: organizations.name,
        normalizedName: organizations.normalizedName,
      })
      .from(organizations)
      .where(eq(organizations.userId, userId));

    // Watched accounts are listed as a group as well, and an unpinned watch is
    // read through the first source that can list accounts.
    const watchRows = await db
      .select({
        id: watchedUsers.id,
        login: watchedUsers.login,
        sourceId: watchedUsers.sourceId,
        enabled: watchedUsers.enabled,
      })
      .from(watchedUsers)
      .where(eq(watchedUsers.userId, userId));
    const primaryUserSourceId =
      sources.find(source => sourceKindSupportsUserListings(source.provider))?.id ?? null;

    const orphanedById = new Map<string, any>();
    // Only a clean sighting clears the wait (#549); an error proves nothing.
    const seenAgainById = new Map<string, any>();
    const markSeen = (repo: any) => {
      if (repo.sourceMissingSince) seenAgainById.set(repo.id, repo);
    };

    for (const source of sources) {
      // A plain git host has no listing to be missing from, so nothing on it
      // can be told to be orphaned. Its repositories are left alone (#514).
      if (!sourceKindListsRepositories(source.provider)) {
        continue;
      }

      // The source host with its token decrypted (GitHub honors GH_API_URL and tracks rate limits)
      const sourceProvider = createSourceProviderFromSource(source, { userId });
      const sourceConnection = sourceProvider.connection;
      // No token means no account (#589): there is nothing personal to list,
      // and a listing for a blank user fails on every run.
      const publicOnly = (sourceConnection.token ?? '').trim() === '';

      let allGithubRepos: any[] = [];

      // A row flagged starred came in through the star list, and the flag
      // stays after an unstar (#600). With starred repositories imported, an
      // unstar counts as gone, as it always has. With them off the star list
      // is still read for such rows, so a star that is still there costs no
      // extra request, but only a deleted source counts as gone: a row
      // missing from the list gets the plain existence check below.
      const unstarCountsAsGone = config.githubConfig?.includeStarred === true;
      const hasStarredRows = sourceOwnedRepos.some(
        repo =>
          repo.sourceId === source.id &&
          repo.isStarred &&
          repo.status !== 'archived' &&
          !repo.isArchived
      );

      // Watched accounts of this source, listed once each rather than checked
      // repository by repository.
      const watchedLogins = watchedUsersToListForSource(
        source.id,
        source.id === primaryUserSourceId,
        sourceOwnedRepos.filter(repo => repo.status !== 'archived' && !repo.isArchived),
        watchRows
      );

      try {
        if (publicOnly) {
            const organizationNames = organizationsToListForPublicSource(
              source.id,
              sourceOwnedRepos.filter(repo => repo.status !== 'archived' && !repo.isArchived),
              organizationRows
            );
            console.log(
              `[Repository Cleanup] Source ${source.name} is public only: listing ${organizationNames.length} organization(s) and ${watchedLogins.length} watched account(s) added to it, checking its other repositories one by one`
            );
            allGithubRepos = [
              ...(await listPublicOnlySourceRepositories(sourceProvider, organizationNames, source.name)),
              ...(await listWatchedUserRepositories(sourceProvider, watchedLogins, source.name)),
            ];
          } else {
          // Fetch source data. Always include collaborator repos and bypass the
          // organization allowlist here regardless of the user's import filters,
          // otherwise repos previously mirrored as a collaborator or from an org the
          // user later removed from the allowlist would be flagged as orphaned and
          // archived/deleted as soon as the user narrows those filters.
          const [basicAndForkedRepos, starredRepos] = await Promise.all([
            sourceProvider.listRepositories(config, {
              includeCollaboratorReposOverride: true,
              includeAllOrgsOverride: true,
            }),
            unstarCountsAsGone
              ? sourceProvider.listStarredRepositories(config)
              : hasStarredRows
                ? sourceProvider.listStarredRepositories(withEveryStar(config))
                : Promise.resolve([]),
          ]);

          // The connected account never lists a third party's repositories, so
          // the watched accounts are listed on top of its own.
          allGithubRepos = [
            ...basicAndForkedRepos,
            ...starredRepos,
            ...(await listWatchedUserRepositories(sourceProvider, watchedLogins, source.name)),
          ];
        }
      } catch (githubError: any) {
        // Handle source API errors gracefully
        console.warn(`[Repository Cleanup] Source API error for user ${userId} on source ${source.name}: ${githubError.message}`);

        // Check if it's a critical error (like account deleted/banned)
        if (githubError.status === 404 || githubError.status === 403) {
          console.error(`[Repository Cleanup] CRITICAL: the account on source ${source.name} may be deleted/banned. Skipping cleanup for this source to prevent data loss.`);
          console.error(`[Repository Cleanup] Consider using CLEANUP_ORPHANED_REPO_ACTION=archive instead of delete for safety.`);
        } else {
          // For other errors, also skip this source to be safe
          console.error(`[Repository Cleanup] Skipping cleanup of source ${source.name} due to a source API error. This prevents accidental deletion of backups.`);
        }
        continue;
      }

      const githubReposByFullName = new Map(
        allGithubRepos.map((repo) => [repo.fullName, repo] as const)
      );

      // Only identify repositories as orphaned if we successfully accessed the
      // source. This prevents false positives when the source is down or the
      // account is inaccessible.
      //
      // First pass (sync, cheap): filter down to repos that merely *look*
      // orphaned based on map membership against the single bulk fetch above.
      // This is the false-positive-prone signal — see resolveOrphanVerdict.
      const candidateOrphans = sourceOwnedRepos.filter(repo => {
        // Skip repositories we've already archived/preserved
        if (repo.status === 'archived' || repo.isArchived) {
          console.debug(`[Repository Cleanup] Skipping ${repo.fullName} - already archived`);
          return false;
        }

        // Only this source can vouch for its own rows; other sources' rows
        // are handled by their source's iteration.
        if (repo.sourceId !== source.id) {
          return false;
        }

        // The row must still match the source it was imported from (the
        // source host cannot vouch for a repository imported from another
        // provider/instance before it was switched).
        if (!isRepositoryFromConfiguredSource(repo, sourceConnection)) {
          console.debug(
            `[Repository Cleanup] Skipping ${repo.fullName} - imported from ${describeSource(getRepositorySource(repo))}, not from source ${source.name}`
          );
          return false;
        }

        // Stars belong to an account; a public only source has none to ask.
        if (repo.isStarred && publicOnly) {
          console.debug(`[Repository Cleanup] Skipping starred repo ${repo.fullName} - source ${source.name} has no account to check stars with`);
          return false;
        }

        const githubRepo = githubReposByFullName.get(repo.fullName);
        if (!githubRepo) {
          // Missing from the bulk list — candidate for direct confirmation below,
          // not yet a confirmed orphan.
          return true;
        }
        markSeen(repo);

        if (!isMirrorableGitHubRepo(githubRepo)) {
          console.debug(`[Repository Cleanup] Preserving ${repo.fullName} - repository is disabled on the source`);
          return false;
        }

        return false;
      });

      if (candidateOrphans.length === 0) {
        continue;
      }

      // Second pass (async, targeted): confirm each candidate directly against
      // the source before finalizing it as orphaned. This only adds extra API
      // calls for the (presumably small) set of repos that look orphaned, not
      // for every repo, so it shouldn't meaningfully increase rate-limit
      // pressure in the common case (few or no orphans per run).
      // Promise.allSettled so one repo's verification failure can't block the
      // others.
      const verificationOutcomes = await Promise.allSettled(
        candidateOrphans.map(async (repo) => {
          // Look the repository up by its full name: a GitLab project under a
          // subgroup is stored with the top level group as owner, so owner/name
          // would not resolve on the source host.
          const upstreamPath = splitFullName(repo.fullName, repo.owner, repo.name);

          if (repo.isStarred && unstarCountsAsGone) {
            try {
              const stillStarred = await sourceProvider.isRepositoryStarred(
                upstreamPath.owner,
                upstreamPath.name
              );
              // Still starred => the bulk star fetch missed it. Fail safe: do
              // not treat as orphaned. A clean "not starred" confirms it.
              return { repo, directCheckConfirmsGone: !stillStarred, seen: stillStarred };
            } catch (starError: any) {
              console.warn(
                `[Repository Cleanup] Direct star-check for ${repo.fullName} failed with a non-404 error; skipping this cycle to be safe: ${
                  starError instanceof Error ? starError.message : String(starError)
                }`
              );
              return { repo, directCheckConfirmsGone: false, seen: false };
            }
          }

          try {
            const upstream = await sourceProvider.getRepository(
              upstreamPath.owner,
              upstreamPath.name
            );
            // Present => the bulk fetch missed it (e.g. an org-allowlist edge
            // case). Fail safe: not orphaned. A clean 404 (null) confirms it.
            return { repo, directCheckConfirmsGone: upstream === null, seen: upstream !== null };
          } catch (repoError: any) {
            console.warn(
              `[Repository Cleanup] Direct existence check for ${repo.fullName} failed with a non-404 error; skipping this cycle to be safe: ${
                repoError instanceof Error ? repoError.message : String(repoError)
              }`
            );
            return { repo, directCheckConfirmsGone: false, seen: false };
          }
        })
      );

      verificationOutcomes.forEach((outcome, index) => {
        if (outcome.status !== 'fulfilled') {
          const repo = candidateOrphans[index];
          console.warn(
            `[Repository Cleanup] Direct orphan verification threw unexpectedly for ${repo.fullName}; skipping this cycle to be safe: ${
              outcome.reason instanceof Error ? outcome.reason.message : String(outcome.reason)
            }`
          );
          return;
        }

        const { repo, directCheckConfirmsGone, seen } = outcome.value;
        if (seen) markSeen(repo);
        const isOrphaned = resolveOrphanVerdict({
          fullNameFoundInBulkList: false,
          directCheckConfirmsGone,
        });

        if (!isOrphaned) {
          return;
        }

        console.log(
          `[Repository Cleanup] Confirmed orphaned via direct source check: ${repo.fullName}`
        );
        orphanedById.set(repo.id, repo);
      });
    }

    const orphanedRepos = Array.from(orphanedById.values());
    if (orphanedRepos.length > 0) {
      console.log(`[Repository Cleanup] Found ${orphanedRepos.length} orphaned repositories for user ${userId}`);
    }

    return { orphaned: orphanedRepos, seenAgain: Array.from(seenAgainById.values()) };
  } catch (error) {
    console.error(`[Repository Cleanup] Error identifying orphaned repositories for user ${userId}:`, error);
    // Return empty array on error to prevent accidental deletions
    return { orphaned: [], seenAgain: [] };
  }
}

/**
 * Resolve the Gitea client and the owner/name the repo lives under on the
 * Gitea side. Only called when the cleanup plan actually touches Gitea, so
 * a database-only cleanup never needs a decryptable Gitea token.
 */
/**
 * What cleanup found on the destination for an orphan: its mirror, at the
 * repository's current address, or the reason the destination is left alone.
 */
export type OrphanDestinationTarget =
  | { kind: 'mirror'; owner: string; name: string }
  | { kind: 'absent'; location: string }
  | { kind: 'not-ours'; location: string; reason: string; askedAt: string };

/**
 * Find an orphan's mirror on the destination before archiving or deleting
 * it. Cleanup only acts on a repository it has confirmed is this row's
 * mirror. At the recorded location a mirror without original_url is trusted,
 * because that location came from our own success path. A row that was
 * never recorded falls back to where the strategy would put it, and there
 * the mirror has to name this source: the same name can hold a regular
 * repository or another source's mirror.
 *
 * The lookup follows redirects and answers with the repository's current
 * address, so a mirror renamed or moved on the destination is acted on
 * where it is now, never at the old address.
 */
export async function locateOrphanMirror(
  config: any,
  repo: any,
  deps: {
    getRepoInfo?: (owner: string, name: string) => Promise<GiteaRepoInfo | null>;
    guessOwner?: () => Promise<string>;
  } = {}
): Promise<OrphanDestinationTarget> {
  const recorded = splitLocation(repo.mirroredLocation);
  const owner = recorded?.owner
    ?? (await (deps.guessOwner ?? (() => getGiteaRepoOwnerAsync({ config, repository: repo })))()).trim();
  const name = recorded?.name ?? repo.name;
  const location = `${owner}/${name}`;

  const getRepoInfo = deps.getRepoInfo ?? (async (o: string, n: string) => {
    try {
      const response = await httpGet<GiteaRepoInfo>(
        `${config.giteaConfig.url}/api/v1/repos/${encodeURIComponent(o)}/${encodeURIComponent(n)}`,
        { Authorization: `token ${getDecryptedGiteaToken(config)}` }
      );
      return response.data ?? null;
    } catch (error) {
      if (error instanceof HttpError && error.status === 404) return null;
      throw error;
    }
  });

  const info = await getRepoInfo(owner, name);
  if (!info) return { kind: 'absent', location };

  const current = splitLocation(info.full_name) ?? { owner: ownerLogin(info) || owner, name: info.name || name };
  const currentLocation = `${current.owner}/${current.name}`;
  const ours = recorded ? isRecordedMirror(info, repo.cloneUrl) : isMirrorOfSource(info, repo.cloneUrl);
  if (!ours) {
    return {
      kind: 'not-ours',
      location: currentLocation,
      reason: info.mirror ? 'mirrors a different source' : 'is not a mirror',
      askedAt: location,
    };
  }
  return { kind: 'mirror', owner: current.owner, name: current.name };
}

/** A repository cleanup did not touch, as the Run now details and the notification list it. */
export function leftAloneListLine(target: Extract<OrphanDestinationTarget, { kind: 'not-ours' }>): string {
  const redirected = target.askedAt.toLowerCase() !== target.location.toLowerCase();
  return `${target.location} ${target.reason}${redirected ? ` (${target.askedAt} redirects here)` : ''}`;
}

/** One line for the log and the event when the destination is left alone. */
export function leftAloneNote(target: Exclude<OrphanDestinationTarget, { kind: 'mirror' }>): string {
  return target.kind === 'absent'
    ? `Nothing to change on the destination: there is no repository at ${target.location}.`
    : `${target.location} on the destination was left alone: it ${target.reason}.`;
}

/**
 * Handle an orphaned repository based on configuration
 */
/**
 * What handleOrphanedRepository did: "none" for the skip action, a dry run,
 * or a repository an earlier run already archived.
 */
export type OrphanedRepositoryOutcome = 'none' | 'archived' | 'deleted';

async function handleOrphanedRepository(
  config: any,
  repo: any,
  action: 'skip' | 'archive' | 'delete',
  dryRun: boolean,
  /** Told when a repository on the destination was left alone because it is not this row's mirror. */
  onLeftAlone?: (note: string) => void
): Promise<OrphanedRepositoryOutcome> {
  const repoFullName = repo.fullName;
  // Set when the destination was left alone (nothing there, or not this row's mirror).
  let destinationNote = '';
  // The line for the run's list, only for a repository that is there but not ours.
  let leftAloneLine = '';
  
  if (action === 'skip') {
    console.log(`[Repository Cleanup] Skipping orphaned repository ${repoFullName}`);
    return 'none';
  }

  if (repo.status === 'archived' || repo.isArchived) {
    console.log(`[Repository Cleanup] Repository ${repoFullName} already archived; skipping additional actions`);
    return 'none';
  }

  const plan = planOrphanedRepoAction(action, config.cleanupConfig?.deleteFromGitea === true);

  if (dryRun) {
    console.log(`[Repository Cleanup] DRY RUN: Would ${action} orphaned repository ${repoFullName}${plan.gitea === 'none' ? ' (database only; deleteFromGitea is disabled)' : ' (including the Gitea copy)'}`);
    return 'none';
  }

  try {
    if (action === 'archive') {
      const dbUpdate: Record<string, any> = {
        status: 'archived',
        isArchived: true,
        errorMessage: plan.gitea === 'archive'
          ? 'Repository archived - no longer in GitHub'
          : 'Repository archived in gitea-mirror - no longer in GitHub (Gitea copy untouched)',
        updatedAt: new Date(),
      };

      if (plan.gitea === 'archive' && usesPushEngine(config)) {
        console.log(`[Repository Cleanup] Archiving orphaned repository ${repoFullName} on the push target`);
        const { archiveOnPushTarget } = await import('@/lib/push-engine/cleanup');
        await archiveOnPushTarget({ config, repository: repo });
      } else if (plan.gitea === 'archive') {
        const target = await locateOrphanMirror(config, repo);
        if (target.kind === 'mirror') {
          console.log(`[Repository Cleanup] Archiving orphaned repository ${repoFullName} in Gitea at ${target.owner}/${target.name}`);
          const giteaClient = createGiteaClient(config.giteaConfig.url, getDecryptedGiteaToken(config));
          const { archivedName } = await archiveGiteaRepo(giteaClient, target.owner, target.name);

          // If the archive call renamed the repo in Gitea (mirror path), persist
          // the new location so a later manual Sync (the UI's documented
          // path for refreshing an archived mirror) can find it by its actual
          // current name instead of the stale pre-rename one — otherwise
          // syncGiteaRepoEnhanced looks up a name that no longer exists and
          // Gitea returns HTTP 405 ("not a pull mirror").
          //
          // Only mirroredLocation gets the Gitea-side `archived-{name}` value.
          // Do NOT write it into `name`: repositories.name is consumed as the
          // GITHUB repo name elsewhere (release listing, force-push detection),
          // and mirroredLocation alone is what syncGiteaRepoEnhanced resolves
          // first when locating the Gitea mirror.
          if (archivedName && archivedName !== target.name) {
            dbUpdate.mirroredLocation = `${target.owner}/${archivedName}`;
          }
        } else {
          destinationNote = leftAloneNote(target);
          if (target.kind === 'not-ours') leftAloneLine = leftAloneListLine(target);
          console.log(`[Repository Cleanup] ${repoFullName}: ${destinationNote}`);
          dbUpdate.errorMessage = `Repository archived in gitea-mirror - no longer in GitHub. ${destinationNote}`;
        }
      } else {
        console.log(`[Repository Cleanup] Marking orphaned repository ${repoFullName} archived in gitea-mirror (deleteFromGitea disabled; Gitea copy untouched)`);
      }

      await db.update(repositories).set(dbUpdate).where(eq(repositories.id, repo.id));

      // Create event
      await publishEvent({
        userId: config.userId,
        channel: 'repository',
        payload: {
          type: 'repository.archived',
          message: plan.gitea === 'archive'
            ? destinationNote
              ? `Repository ${repoFullName} marked archived in gitea-mirror (no longer in GitHub). ${destinationNote}`
              : `Repository ${repoFullName} archived (no longer in GitHub)`
            : `Repository ${repoFullName} marked archived in gitea-mirror (no longer in GitHub; Gitea copy untouched)`,
          metadata: {
            repositoryId: repo.id,
            repositoryName: repo.name,
            action: 'archive',
            reason: 'orphaned',
          },
        },
      });
      if (leftAloneLine) onLeftAlone?.(leftAloneLine);
      return 'archived';
    } else if (action === 'delete') {
      if (plan.gitea === 'delete' && usesPushEngine(config)) {
        console.log(`[Repository Cleanup] Deleting orphaned repository ${repoFullName} from the push target`);
        const { deleteOnPushTarget } = await import('@/lib/push-engine/cleanup');
        await deleteOnPushTarget({ config, repository: repo });
      } else if (plan.gitea === 'delete') {
        const target = await locateOrphanMirror(config, repo);
        if (target.kind === 'mirror') {
          console.log(`[Repository Cleanup] Deleting orphaned repository ${repoFullName} from Gitea at ${target.owner}/${target.name}`);
          const giteaClient = createGiteaClient(config.giteaConfig.url, getDecryptedGiteaToken(config));
          await deleteGiteaRepo(giteaClient, target.owner, target.name);
        } else {
          destinationNote = leftAloneNote(target);
          if (target.kind === 'not-ours') leftAloneLine = leftAloneListLine(target);
          console.log(`[Repository Cleanup] ${repoFullName}: ${destinationNote}`);
        }
      } else {
        console.log(`[Repository Cleanup] Removing orphaned repository ${repoFullName} from gitea-mirror (deleteFromGitea disabled; Gitea copy untouched)`);
      }

      // Delete from database
      await db.delete(repositories).where(eq(repositories.id, repo.id));

      if (usesPushEngine(config)) {
        // The bare clone has no row to belong to any more.
        const { removeCloneForRepository } = await import('@/lib/push-engine/cleanup');
        await removeCloneForRepository({ repository: repo });
      }

      // Create event
      await publishEvent({
        userId: config.userId,
        channel: 'repository',
        payload: {
          type: 'repository.deleted',
          message: plan.gitea === 'delete'
            ? destinationNote
              ? `Repository ${repoFullName} removed from gitea-mirror (no longer in GitHub). ${destinationNote}`
              : `Repository ${repoFullName} deleted (no longer in GitHub)`
            : `Repository ${repoFullName} removed from gitea-mirror (no longer in GitHub; Gitea copy untouched)`,
          metadata: {
            repositoryId: repo.id,
            repositoryName: repo.name,
            action: 'delete',
            reason: 'orphaned',
          },
        },
      });
      if (leftAloneLine) onLeftAlone?.(leftAloneLine);
      return 'deleted';
    }
    return 'none';
  } catch (error) {
    console.error(`[Repository Cleanup] Error handling orphaned repository ${repoFullName}:`, error);
    
    // Update repository with error status
    await db.update(repositories).set({
      status: 'failed',
      errorMessage: `Cleanup failed: ${error instanceof Error ? error.message : 'Unknown error'}`,
      updatedAt: new Date(),
    }).where(eq(repositories.id, repo.id));
    
    throw error;
  }
}

/**
 * Run repository cleanup for a single configuration
 */
/** What a repository cleanup run did, for logs and the Run now button. */
export interface RepositoryCleanupResult {
  orphanedCount: number;
  processedCount: number;
  errors: string[];
  /** Full names of the repositories whose source is gone. */
  repositories: string[];
  /** Full names of the repositories this run archived or removed. */
  handled: string[];
  /** Repositories whose destination copy was left alone, one line each with the reason. */
  leftAlone: string[];
  /** Repositories whose source is gone but whose wait is not over (#549). */
  waiting: Array<{ fullName: string; actOn: string }>;
  /** Planned actions were only logged. */
  dryRun: boolean;
  action: "skip" | "archive" | "delete";
}

/** Users with a repository cleanup in progress (#547). */
const usersCleaning = new Set<string>();

/** A Run now click while a run for the same user is still going. */
export class RepositoryCleanupBusyError extends Error {
  constructor() {
    super("Repository cleanup is already running");
    this.name = "RepositoryCleanupBusyError";
  }
}

/**
 * Run repository cleanup for one configuration, at most once at a time per
 * user, so a Run now click cannot overlap the background run. The background
 * loop skips a busy user; Run now reports it.
 */
async function runRepositoryCleanup(
  config: any,
  whenBusy: 'skip' | 'throw' = 'skip'
): Promise<RepositoryCleanupResult> {
  const userId = config.userId;
  if (usersCleaning.has(userId)) {
    if (whenBusy === 'throw') throw new RepositoryCleanupBusyError();
    console.log(`[Repository Cleanup] Cleanup for user ${userId} is already running, skipping`);
    const cleanupConfig = config.cleanupConfig || {};
    return {
      orphanedCount: 0,
      processedCount: 0,
      errors: [],
      repositories: [],
      handled: [],
      leftAlone: [],
      waiting: [],
      dryRun: cleanupConfig.dryRun ?? false,
      action: cleanupConfig.orphanedRepoAction || 'archive',
    };
  }
  usersCleaning.add(userId);
  try {
    return await runRepositoryCleanupUnlocked(config);
  } finally {
    usersCleaning.delete(userId);
  }
}

async function runRepositoryCleanupUnlocked(config: any): Promise<RepositoryCleanupResult> {
  const userId = config.userId;
  const cleanupConfig = config.cleanupConfig || {};
  
  console.log(`[Repository Cleanup] Starting repository cleanup for user ${userId}`);
  
  const results: RepositoryCleanupResult = {
    orphanedCount: 0,
    processedCount: 0,
    errors: [] as string[],
    repositories: [],
    handled: [],
    leftAlone: [],
    waiting: [],
    dryRun: cleanupConfig.dryRun ?? false,
    action: cleanupConfig.orphanedRepoAction || 'archive',
  };
  const graceDays = cleanupGraceDays(cleanupConfig);
  /** Found gone for the first time in this run and now waiting. */
  const noticed: Array<{ fullName: string; actOn: string }> = [];
  
  try {
    // Check if repository cleanup is enabled - either through the main toggle or the specific feature
    const isCleanupEnabled = cleanupConfig.enabled || cleanupConfig.deleteIfNotInGitHub;
    
    if (!isCleanupEnabled) {
      console.log(`[Repository Cleanup] Repository cleanup disabled for user ${userId} (enabled=${cleanupConfig.enabled}, deleteIfNotInGitHub=${cleanupConfig.deleteIfNotInGitHub})`);
      return results;
    }
    
    // Only process if deleteIfNotInGitHub is enabled (this is the main feature flag)
    if (!cleanupConfig.deleteIfNotInGitHub) {
      console.log(`[Repository Cleanup] Delete if not in GitHub disabled for user ${userId}`);
      return results;
    }
    
    // deleteFromGitea gates whether the orphaned-repo action also touches the
    // Gitea/Forgejo side (see planOrphanedRepoAction).
    if (cleanupConfig.deleteFromGitea !== true) {
      console.log(`[Repository Cleanup] deleteFromGitea is disabled: orphaned repositories will only be updated in gitea-mirror's database; the Gitea copies stay untouched. Set CLEANUP_DELETE_FROM_GITEA=true to also apply the '${cleanupConfig.orphanedRepoAction || 'archive'}' action on Gitea.`);
    }
    
    // Identify orphaned repositories
    const scan = await scanForOrphanedRepositories(config);
    await clearSourceMissing(scan.seenAgain);
    const orphanedRepos = scan.orphaned;
    results.orphanedCount = orphanedRepos.length;
    results.repositories = orphanedRepos.map((repo: any) => repo.fullName);
    
    if (orphanedRepos.length === 0) {
      console.log(`[Repository Cleanup] No orphaned repositories found for user ${userId}`);
      return results;
    }
    
    console.log(`[Repository Cleanup] Found ${orphanedRepos.length} orphaned repositories for user ${userId}`);
    
    // Get protected repositories
    const protectedRepos = new Set(cleanupConfig.protectedRepos || []);
    
    // Process orphaned repositories
    const action = cleanupConfig.orphanedRepoAction || 'archive';
    const dryRun = cleanupConfig.dryRun ?? false;
    const batchSize = cleanupConfig.batchSize || 10;
    const pauseBetweenDeletes = cleanupConfig.pauseBetweenDeletes || 2000;

    // The wait (#549): the first run that finds a source gone records when,
    // and the action waits until the source has been gone for graceDays. The
    // time is recorded in a dry run too, so a dry run shows the real dates.
    // Whole seconds, as stored, so every run reports the same date.
    const now = new Date(Math.floor(Date.now() / 1000) * 1000);
    const due: any[] = [];
    for (const repo of orphanedRepos) {
      // Skip protected repositories
      if (protectedRepos.has(repo.name) || protectedRepos.has(repo.fullName)) {
        console.log(`[Repository Cleanup] Skipping protected repository ${repo.fullName}`);
        continue;
      }

      const firstSeen = !repo.sourceMissingSince;
      const missingSince = firstSeen ? now : new Date(repo.sourceMissingSince);
      if (firstSeen) {
        await db
          .update(repositories)
          .set({ sourceMissingSince: now })
          .where(eq(repositories.id, repo.id));
      }

      const actOn = cleanupDueAt(missingSince, graceDays);
      if (actOn.getTime() <= now.getTime()) {
        due.push(repo);
        continue;
      }
      console.log(
        `[Repository Cleanup] The source of ${repo.fullName} is gone since ${missingSince.toISOString()}; waiting until ${actOn.toISOString()} (${graceDays} day wait) before the '${action}' action`
      );
      const entry = { fullName: repo.fullName, actOn: actOn.toISOString() };
      results.waiting.push(entry);
      if (firstSeen) noticed.push(entry);
    }

    // The heads-up goes out only when something will happen at the end of the
    // wait, like the cleanup notification itself.
    if (dryRun || action === 'skip') {
      noticed.length = 0;
    }
    
    for (let i = 0; i < due.length; i += batchSize) {
      const batch = due.slice(i, i + batchSize);
      
      for (const repo of batch) {
        try {
          const outcome = await handleOrphanedRepository(config, repo, action, dryRun, (note) => results.leftAlone.push(note));
          results.processedCount++;
          if (outcome !== 'none') {
            results.handled.push(repo.fullName);
          }
        } catch (error) {
          const errorMsg = `Failed to ${action} ${repo.fullName}: ${error instanceof Error ? error.message : 'Unknown error'}`;
          console.error(`[Repository Cleanup] ${errorMsg}`);
          results.errors.push(errorMsg);
        }
        
        // Pause between operations to avoid rate limiting
        if (i < due.length - 1) {
          await new Promise(resolve => setTimeout(resolve, pauseBetweenDeletes));
        }
      }
    }
    
    // No timestamps are written here: cleanupConfig.lastRun and nextRun belong
    // to database maintenance, and writing them moved its next run to 24 hours
    // out whenever an orphan was found (#548).

    console.log(`[Repository Cleanup] Completed cleanup for user ${userId}: ${results.processedCount}/${results.orphanedCount} processed`);
  } catch (error) {
    console.error(`[Repository Cleanup] Error during cleanup for user ${userId}:`, error);
    results.errors.push(`General cleanup error: ${error instanceof Error ? error.message : 'Unknown error'}`);
  }

  const destinationChanged = planOrphanedRepoAction(results.action, cleanupConfig.deleteFromGitea === true).gitea !== 'none';

  // A heads-up for sources found gone in this run that are now waiting
  // (#549), then one notification for what the run did (#554). Never throw.
  await triggerSourceMissingNotification({
    userId,
    action: results.action,
    destinationChanged,
    graceDays,
    repositories: noticed,
  });
  await triggerRepositoryCleanupNotification({
    userId,
    action: results.action,
    destinationChanged,
    repositoryNames: results.handled,
    leftAlone: results.leftAlone,
    failures: results.errors,
  });

  return results;
}

/**
 * Forget the source-missing time of rows whose source was found again, so a
 * later disappearance starts a new wait.
 */
async function clearSourceMissing(rows: any[]): Promise<void> {
  if (rows.length === 0) return;
  for (const row of rows) {
    console.log(`[Repository Cleanup] The source of ${row.fullName} is back; its cleanup wait is reset`);
  }
  await db
    .update(repositories)
    .set({ sourceMissingSince: null })
    .where(inArray(repositories.id, rows.map((row) => row.id)));
}

/**
 * Main repository cleanup loop
 */
async function repositoryCleanupLoop(): Promise<void> {
  if (isCleanupRunning) {
    console.log('[Repository Cleanup] Cleanup is already running, skipping this cycle');
    return;
  }
  
  isCleanupRunning = true;
  
  try {
    // Get all active configurations with repository cleanup enabled
    const activeConfigs = await db
      .select()
      .from(configs)
      .where(eq(configs.isActive, true));
    
    const enabledConfigs = activeConfigs.filter(config => {
      const cleanupConfig = config.cleanupConfig || {};
      // Enable cleanup if either the main toggle is on OR deleteIfNotInGitHub is enabled
      return cleanupConfig.enabled === true || cleanupConfig.deleteIfNotInGitHub === true;
    });
    
    if (enabledConfigs.length === 0) {
      console.debug('[Repository Cleanup] No configurations with repository cleanup enabled');
      return;
    }
    
    console.debug(`[Repository Cleanup] Processing ${enabledConfigs.length} configurations`);
    
    // Process each configuration
    for (const config of enabledConfigs) {
      await runRepositoryCleanup(config);
    }
  } catch (error) {
    console.error('[Repository Cleanup] Error in cleanup loop:', error);
  } finally {
    isCleanupRunning = false;
  }
}

/**
 * Start the repository cleanup service
 */
export function startRepositoryCleanupService(): void {
  if (cleanupInterval) {
    console.log('[Repository Cleanup] Service is already running');
    return;
  }
  
  console.log('[Repository Cleanup] Starting repository cleanup service');
  
  // Run immediately on start
  repositoryCleanupLoop().catch(error => {
    console.error('[Repository Cleanup] Error during initial cleanup run:', error);
  });
  
  // Run every 6 hours to check for orphaned repositories
  const checkInterval = 6 * 60 * 60 * 1000; // 6 hours
  cleanupInterval = setInterval(() => {
    repositoryCleanupLoop().catch(error => {
      console.error('[Repository Cleanup] Error during cleanup run:', error);
    });
  }, checkInterval);
  
  console.log('[Repository Cleanup] Service started, checking every 6 hours');
}

/**
 * Stop the repository cleanup service
 */
export function stopRepositoryCleanupService(): void {
  if (cleanupInterval) {
    clearInterval(cleanupInterval);
    cleanupInterval = null;
    console.log('[Repository Cleanup] Service stopped');
  }
}

/**
 * Check if the repository cleanup service is running
 */
export function isRepositoryCleanupServiceRunning(): boolean {
  return cleanupInterval !== null;
}

// Export functions for use by scheduler
export { identifyOrphanedRepositories, handleOrphanedRepository };

/**
 * Repository cleanup as part of a scheduled sync: the same run as the
 * background check and Run now (protected repositories, the wait and the
 * notifications included), skipped when one is already going for the user.
 */
export function runRepositoryCleanupForConfig(config: any): Promise<RepositoryCleanupResult> {
  return runRepositoryCleanup(config, 'skip');
}

/**
 * Manually trigger repository cleanup for a specific user
 */
export async function triggerRepositoryCleanup(userId: string): Promise<RepositoryCleanupResult> {
  const [config] = await db
    .select()
    .from(configs)
    .where(and(
      eq(configs.userId, userId),
      eq(configs.isActive, true)
    ))
    .limit(1);
  
  if (!config) {
    throw new Error('No active configuration found for user');
  }
  
  return runRepositoryCleanup(config, 'throw');
}

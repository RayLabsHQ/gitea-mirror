/**
 * Watched user discovery.
 *
 * A watched user is a subscription to one public account: every repository it
 * owns is imported, and the list is read again on an interval so repositories
 * published later turn up on their own. The mirror itself is untouched:
 * discovery only inserts `imported` rows, which the existing auto-mirror and
 * sync passes already pick up (see scheduler-service).
 *
 * Listed repositories are matched by their upstream id whenever one is known,
 * because a renamed or transferred repository keeps its content while its full
 * name changes; those rows are updated in place instead of being added twice.
 * Nothing here removes a repository. An account that vanishes upstream leaves
 * the mirrored data where it is, and repository-cleanup-service decides what
 * happens to it (which is: keep it, unless the user asked otherwise).
 */

import { and, eq, isNotNull, or } from 'drizzle-orm';
import { v4 as uuidv4 } from 'uuid';
import { db, repositories, watchedUsers } from '@/lib/db';
import type { Config, WatchedUser } from '@/lib/db/schema';
import {
  calcBatchSizeForInsert,
  normalizeGitRepoToInsert,
  repositoryIdentityKey,
  repositoryIdentityKeys,
  selectNewRepositoriesByIdentity,
} from '@/lib/repo-utils';
import { resolveOrganizationSkipForks } from '@/lib/utils/mirror-overrides';
import { parseInterval } from '@/lib/utils/duration-parser';
import { isUsableAccount, parseGitHubOwnerReference } from '@/lib/utils/github-url';
import { triggerNewRepositoriesNotification } from '@/lib/notification-service';
import { createMirrorJob } from '@/lib/helpers';
import type { SourceRecord } from '@/lib/sources';
import { reportListedRepositories } from '@/lib/source-visibility';
import {
  SOURCE_PROVIDER_DEFAULT_URLS,
  sourceKindSupportsUserListings,
} from '@/lib/source-providers/kinds';
import type { GitRepo } from '@/types/Repository';

/** The statuses that count as "this account's mirror is up to date". */
const MIRRORED_STATUSES = new Set(['mirrored', 'synced']);

/** A watched user row as the discovery code needs it. */
export interface WatchedUserFields {
  id: string;
  login: string;
  normalizedLogin?: string;
  sourceId?: string | null;
  enabled?: boolean | null;
  mirrorOverrides?: unknown;
  destinationOrg?: string | null;
}

export interface WatchedUserDiscoveryResult {
  /** False when nothing ran: the watch is off, or no source can list users. */
  ran: boolean;
  /** Repositories the source listed for the account. */
  listed: number;
  /** New repository rows inserted by this pass. */
  imported: number;
  /** Listed repositories another row already tracks on the same host. */
  alreadyTracked: number;
  /** Rows updated in place because the repository was renamed or moved. */
  renamed: number;
}

const NOTHING_DISCOVERED: WatchedUserDiscoveryResult = {
  ran: false,
  listed: 0,
  imported: 0,
  alreadyTracked: 0,
  renamed: 0,
};

/** Thrown when the login is not a usable account name. */
export class InvalidWatchedUserLoginError extends Error {}

/** Thrown when the source has no such account. */
export class WatchedUserNotFoundError extends Error {}

/** Thrown when the login belongs to an organization, which has its own flow. */
export class WatchedUserIsOrganizationError extends Error {}

/** Thrown when the source host cannot list another account's repositories. */
export class UserListingsUnsupportedError extends Error {}

/**
 * Clean a pasted login or profile URL down to the account name. GitHub's own
 * account rule applies, so a reserved root segment ("settings") or a malformed
 * name is rejected before anything is fetched.
 */
export function normalizeWatchedUserLogin(input: string): string | null {
  const trimmed = (input ?? '').trim().replace(/\/+$/, '');
  if (!trimmed) return null;
  // A pasted profile URL (https://github.com/torvalds) is as good as the name.
  const candidate = trimmed.includes('/') || trimmed.includes(':')
    ? parseGitHubOwnerReference(trimmed)
    : trimmed;
  if (!candidate || !isUsableAccount(candidate)) return null;
  return candidate;
}

/**
 * The source whose credentials a watch reads with: the pinned row when it
 * still resolves, otherwise the first connected source of a host that can list
 * accounts (the primary source, since listSources orders by createdAt). Null
 * means the watch is read anonymously, which GitHub allows at 60 req/hr.
 */
export function resolveWatchedUserSource(
  watch: Pick<WatchedUserFields, 'sourceId'>,
  sources: SourceRecord[]
): SourceRecord | null {
  if (watch.sourceId) {
    return sources.find(source => source.id === watch.sourceId) ?? null;
  }
  return sources.find(source => sourceKindSupportsUserListings(source.provider)) ?? null;
}

/**
 * The provider a watch is read through. With no resolvable source the account
 * is still readable: an anonymous GitHub client sees every public repository,
 * just at the lower rate limit.
 */
async function createWatchedUserProvider(
  watch: Pick<WatchedUserFields, 'sourceId'>,
  source: SourceRecord | null,
  userId: string
) {
  const { createSourceProvider, createSourceProviderFromSource } = await import('@/lib/source-providers');
  if (source) return createSourceProviderFromSource(source, { userId });
  return createSourceProvider({
    provider: 'github',
    url: SOURCE_PROVIDER_DEFAULT_URLS.github,
    username: '',
    token: '',
    userId,
  });
}

/**
 * Subscribe to one public account. The login is checked against the source
 * first, so a typo is reported instead of leaving a watch that lists nothing.
 * Adding an account twice returns the existing row with `created: false`,
 * which the API answers with 409.
 */
export async function addWatchedUser({
  userId,
  configId,
  login,
  sourceId = null,
  sources,
}: {
  userId: string;
  configId: string;
  login: string;
  sourceId?: string | null;
  /** Enabled sources, when the caller already loaded them. */
  sources?: SourceRecord[];
}): Promise<{ watch: WatchedUser; created: boolean }> {
  const normalized = normalizeWatchedUserLogin(login);
  if (!normalized) {
    throw new InvalidWatchedUserLoginError(
      `"${login}" is not a usable account name. Pass the account itself, for example "torvalds" or https://github.com/torvalds.`
    );
  }

  const { listSources } = await import('@/lib/sources');
  const sourceList = sources ?? (await listSources(userId)).filter(source => source.enabled);
  const source = resolveWatchedUserSource({ sourceId }, sourceList);
  const provider = await createWatchedUserProvider({ sourceId }, source, userId);
  if (!provider.getUserAccount || !provider.listUserRepositories) {
    throw new UserListingsUnsupportedError(
      'This source host cannot list the repositories of another account yet. Watched users are available for GitHub sources.'
    );
  }

  const account = await provider.getUserAccount(normalized);
  if (!account) {
    throw new WatchedUserNotFoundError(`No account named "${normalized}" was found on this source.`);
  }
  if (account.isOrganization) {
    throw new WatchedUserIsOrganizationError(
      `"${normalized}" is an organization. Add it as an organization instead, its repositories are then tracked as a group.`
    );
  }

  const id = uuidv4();
  await db.insert(watchedUsers).values({
    id,
    userId,
    configId,
    login: account.login,
    normalizedLogin: account.login.toLowerCase(),
    sourceAccountId: account.id,
    avatarUrl: account.avatarUrl ?? '',
    profileUrl: account.profileUrl ?? '',
    sourceId: source?.id ?? null,
    enabled: true,
  }).onConflictDoNothing({ target: [watchedUsers.userId, watchedUsers.normalizedLogin] });

  const stored = await db
    .select()
    .from(watchedUsers)
    .where(and(eq(watchedUsers.userId, userId), eq(watchedUsers.normalizedLogin, account.login.toLowerCase())))
    .get();
  if (!stored) throw new Error('The watched account was not stored.');

  return { watch: stored, created: stored.id === id };
}

/**
 * Re-list one watched account and register what is missing.
 *
 * Three outcomes per listed repository: it is already tracked (nothing), it is
 * new (an `imported` row that auto-mirror picks up), or its upstream id
 * matches a row under another name (a rename or a transfer, so the row is
 * updated in place and keeps its mirror).
 */
export async function discoverWatchedUser({
  config,
  userId,
  watch,
  sources,
  existingRepoKeys,
  phase,
  logPrefix = '[Scheduler]',
}: {
  config: Partial<Config> & { id: string };
  userId: string;
  watch: WatchedUserFields;
  /** Enabled sources, when the caller already loaded them. */
  sources?: SourceRecord[];
  /**
   * Identity keys of the repositories already tracked, when the caller already
   * built them. Keys claimed by this pass are added to the set, so a caller
   * that loops over watches passes one set and never inserts a repository
   * twice.
   */
  existingRepoKeys?: Set<string>;
  /** Named in the log lines, e.g. "scheduled sync". */
  phase: string;
  logPrefix?: string;
}): Promise<WatchedUserDiscoveryResult> {
  if (watch.enabled === false) return NOTHING_DISCOVERED;

  const { listSources } = await import('@/lib/sources');
  const sourceList = sources ?? (await listSources(userId)).filter(source => source.enabled);
  const source = resolveWatchedUserSource(watch, sourceList);
  const provider = await createWatchedUserProvider(watch, source, userId);
  if (!provider.listUserRepositories) {
    return NOTHING_DISCOVERED;
  }

  const knownKeys = existingRepoKeys ?? repositoryIdentityKeys(
    await db
      .select({
        normalizedFullName: repositories.normalizedFullName,
        sourceProvider: repositories.sourceProvider,
        sourceUrl: repositories.sourceUrl,
      })
      .from(repositories)
      .where(eq(repositories.userId, userId))
  );

  const listed = await provider.listUserRepositories(watch.login);
  // Tracked repositories of this account that turned private are noticed here;
  // a public account's repositories are in no other listing.
  await reportListedRepositories(userId, config, listed);

  const skipForks = resolveOrganizationSkipForks({
    orgOverrides: watch.mirrorOverrides,
    config,
  });
  const mirrorable = listed.filter(
    repo => repo.isDisabled !== true && !(skipForks && repo.isForked)
  );

  const renamed = await applyUpstreamRenames({
    userId,
    watch,
    listed: mirrorable,
    knownKeys,
    logPrefix,
    phase,
  });

  const destinationOrg = watch.destinationOrg?.trim() || null;
  const { fresh: repoRecords, alreadyTracked } = selectNewRepositoriesByIdentity(
    mirrorable.map(repo =>
      normalizeGitRepoToInsert(
        {
          ...repo,
          // The watch's destination is written onto the row: the placement
          // lookup resolves an organization override through
          // repositories.organization, which a user's repositories have not.
          destinationOrg: destinationOrg ?? repo.destinationOrg ?? null,
          watchedUserId: watch.id,
        },
        { userId, configId: config.id, sourceId: source?.id ?? null }
      )
    ),
    knownKeys
  );

  if (repoRecords.length > 0) {
    const sample = repoRecords[0];
    const columnCount = Object.keys(sample ?? {}).length || 1;
    const BATCH_SIZE = calcBatchSizeForInsert(columnCount);
    for (let i = 0; i < repoRecords.length; i += BATCH_SIZE) {
      const batch = repoRecords.slice(i, i + BATCH_SIZE);
      await db
        .insert(repositories)
        .values(batch)
        .onConflictDoNothing({ target: [repositories.userId, repositories.sourceId, repositories.normalizedFullName] });
    }
    console.log(`${logPrefix} Discovered ${repoRecords.length} new repositories for ${watch.login} on ${source?.name ?? 'the public source'} for user ${userId} during ${phase}`);

    triggerNewRepositoriesNotification({
      userId,
      kind: 'watched',
      groupLabel: watch.login,
      repositoryNames: repoRecords.map(repo => repo.fullName ?? '').filter(Boolean),
      details: `Discovered during ${phase}.`,
    }).catch(error => {
      console.error(`${logPrefix} Failed to send the new repository notification for ${watch.login}:`, error);
    });
  }
  if (alreadyTracked.length > 0) {
    console.debug(`${logPrefix} ${watch.login}: ${alreadyTracked.length} repositories are already tracked for user ${userId} on the same host, not adding them again`);
  }

  await updateWatchedUserCounts(watch.id, listed.length);

  return {
    ran: true,
    listed: listed.length,
    imported: repoRecords.length,
    alreadyTracked: alreadyTracked.length,
    renamed,
  };
}

/** Rows a rename or transfer may rewrite. */
interface RenameCandidateRow {
  id: string;
  fullName: string;
  normalizedFullName: string;
  sourceRepoId: string | null;
}

/**
 * Point rows at the repository they really are when its name or owner changed.
 *
 * The upstream id is the only field that survives both, so it decides: a row
 * whose id reappears under a new full name is updated in place, which keeps
 * its mirror, its history and its destination. A row is never updated when the
 * new name already belongs to another row, because that would collide with the
 * unique index and lose one of the two.
 */
async function applyUpstreamRenames({
  userId,
  watch,
  listed,
  knownKeys,
  logPrefix,
  phase,
}: {
  userId: string;
  watch: WatchedUserFields;
  listed: GitRepo[];
  knownKeys: Set<string>;
  logPrefix: string;
  phase: string;
}): Promise<number> {
  const withIds = listed.filter(repo => repo.sourceRepoId);
  if (withIds.length === 0) return 0;

  // Only rows on the same host can hold the same upstream id, and a transfer
  // keeps the host, so the scan stays scoped to this watch and its source.
  const conditions = [eq(repositories.userId, userId), isNotNull(repositories.sourceRepoId)];
  const scoped = watch.sourceId
    ? or(eq(repositories.watchedUserId, watch.id), eq(repositories.sourceId, watch.sourceId))
    : eq(repositories.watchedUserId, watch.id);
  const rows: RenameCandidateRow[] = await db
    .select({
      id: repositories.id,
      fullName: repositories.fullName,
      normalizedFullName: repositories.normalizedFullName,
      sourceRepoId: repositories.sourceRepoId,
    })
    .from(repositories)
    .where(and(...conditions, scoped));
  if (rows.length === 0) return 0;

  const byUpstreamId = new Map<string, RenameCandidateRow>();
  for (const row of rows) {
    if (row.sourceRepoId) byUpstreamId.set(row.sourceRepoId, row);
  }

  let renamed = 0;
  for (const repo of withIds) {
    const key = repositoryIdentityKey({
      sourceProvider: repo.sourceProvider,
      sourceUrl: repo.sourceUrl,
      normalizedFullName: repo.fullName.toLowerCase(),
    });
    if (knownKeys.has(key)) continue;

    const row = byUpstreamId.get(repo.sourceRepoId!);
    if (!row) continue;

    await db
      .update(repositories)
      .set({
        name: repo.name,
        fullName: repo.fullName,
        normalizedFullName: repo.fullName.toLowerCase(),
        url: repo.url,
        cloneUrl: repo.cloneUrl,
        owner: repo.owner,
        organization: repo.organization ?? null,
        watchedUserId: watch.id,
        isPrivate: repo.isPrivate,
        visibility: repo.visibility,
        isArchived: repo.isArchived,
        // The source is back in the listing, so any cleanup wait is over.
        sourceMissingSince: null,
        updatedAt: new Date(),
      })
      .where(eq(repositories.id, row.id));

    knownKeys.delete(repositoryIdentityKey({
      sourceProvider: repo.sourceProvider,
      sourceUrl: repo.sourceUrl,
      normalizedFullName: row.normalizedFullName,
    }));
    knownKeys.add(key);
    renamed++;

    console.log(`${logPrefix} Repository ${row.fullName} is now ${repo.fullName} for user ${userId} during ${phase}, updated the tracked row`);
    await createMirrorJob({
      userId,
      repositoryId: row.id,
      repositoryName: repo.fullName,
      status: 'warning',
      message: `Renamed or transferred upstream: ${row.fullName} is now ${repo.fullName}`,
      details: `Matched by its upstream id ${repo.sourceRepoId}. The mirror at its old destination keeps running.`,
    }).catch(error => {
      console.error(`${logPrefix} Failed to record the rename of ${row.fullName}:`, error);
    });
  }
  return renamed;
}

/** Refresh the counts a watch shows in the UI. */
export async function updateWatchedUserCounts(watchId: string, listed: number): Promise<void> {
  const rows = await db
    .select({ status: repositories.status })
    .from(repositories)
    .where(eq(repositories.watchedUserId, watchId));
  const mirrored = rows.filter(row => MIRRORED_STATUSES.has(row.status ?? '')).length;
  await db
    .update(watchedUsers)
    .set({
      repositoryCount: listed,
      mirroredRepositoryCount: mirrored,
      lastDiscoveredAt: new Date(),
      errorMessage: null,
      updatedAt: new Date(),
    })
    .where(eq(watchedUsers.id, watchId));
}

/** Remember why a watch did not discover anything, for the UI. */
export async function recordWatchedUserError(watchId: string, message: string): Promise<void> {
  await db
    .update(watchedUsers)
    .set({ errorMessage: message.slice(0, 500), updatedAt: new Date() })
    .where(eq(watchedUsers.id, watchId));
}

/**
 * Whether a discovery interval is one the scheduler can use. parseInterval
 * throws rather than reporting, so the API needs a boolean.
 */
export function isValidDiscoveryInterval(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (!trimmed) return false;
  try {
    return parseInterval(trimmed) > 0;
  } catch {
    return false;
  }
}

/**
 * True when a watch is due again: its own interval wins over the scheduler's,
 * and a watch that never ran is always due.
 */
export function isWatchedUserDue(
  watch: Pick<WatchedUser, 'discoveryInterval' | 'lastDiscoveredAt'>,
  fallbackMs: number,
  now = Date.now()
): boolean {
  const raw = watch.discoveryInterval?.trim();
  let periodMs = fallbackMs;
  if (raw) {
    try {
      periodMs = parseInterval(raw);
    } catch {
      periodMs = fallbackMs;
    }
  }
  if (!Number.isFinite(periodMs) || periodMs <= 0) return true;
  const last = watch.lastDiscoveredAt ? new Date(watch.lastDiscoveredAt).getTime() : 0;
  return now - last >= periodMs;
}

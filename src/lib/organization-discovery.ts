/**
 * Organization repository discovery.
 *
 * An organization pinned to a source can gain newly published upstream
 * repositories at any time, and a public-only (tokenless) source never runs
 * the personal listings that would otherwise surface them. The scheduler
 * re-lists every included organization on each tick and the manual
 * organization sync re-lists a single one, so both go through the function
 * below and the identity rules (what already counts as tracked) live in one
 * place.
 *
 * Repositories missing from the listing are deliberately NOT removed: a
 * tokenless listing only shows public repositories, so cleanup stays
 * membership-based (repository-cleanup-service).
 */

import { and, eq, ne, sql } from 'drizzle-orm';
import { db, organizations, repositories } from '@/lib/db';
import type { Config } from '@/lib/db/schema';
import {
  calcBatchSizeForInsert,
  normalizeGitRepoToInsert,
  repositoryIdentityKeys,
} from '@/lib/repo-utils';
import { selectNewRepositories } from '@/lib/repository-renames';
import { resolveOrganizationSkipForks } from '@/lib/utils/mirror-overrides';
import { triggerNewRepositoriesNotification } from '@/lib/notification-service';
import type { SourceRecord } from '@/lib/sources';
import { reportListedRepositories } from '@/lib/source-visibility';
import { listAccountRepositories, ownerIdOf } from '@/lib/source-providers/account-repositories';
import { withSelectedKinds } from '@/lib/source-providers/filters';
import { statusOf } from '@/lib/source-providers/github-source';
import { isBlockReason, NOTHING_IMPORTED } from '@/lib/organization-block';
import type { SourceAccountById, SourceProvider } from '@/lib/source-providers/types';
import { createMirrorJob } from '@/lib/helpers';
import type { GitRepo } from '@/types/Repository';

/** The organization fields re-discovery reads. */
export interface DiscoverableOrganization {
  id: string;
  name: string;
  /** "user" for a user account added like an organization (#644). */
  kind?: string | null;
  sourceId?: string | null;
  /** The account's id on the source, which survives a rename (#714). */
  sourceOrgId?: string | null;
  status?: string | null;
  errorMessage?: string | null;
  repositoryCount?: number | null;
  isIncluded?: boolean | null;
  mirrorOverrides?: unknown;
}

export interface OrganizationRediscoveryResult {
  /**
   * False when nothing ran: the organization is ignored or excluded, or its
   * pin resolves to no enabled source.
   */
  ran: boolean;
  /** Repositories the source listed for the organization. */
  listed: number;
  /** New repository rows inserted by this pass. */
  imported: number;
  /** Listed repositories that another row already tracks on the same host. */
  alreadyTracked: number;
  /** The organization's new name, when this pass found it renamed and renamed its row. */
  renamedTo?: string;
  /**
   * Why nothing was imported: the name now belongs to another account and the
   * organization's own account is gone, or the new name is taken by another
   * row. The reason is stored on the organization row too.
   */
  blocked?: string;
}

const NOTHING_DISCOVERED: OrganizationRediscoveryResult = {
  ran: false,
  listed: 0,
  imported: 0,
  alreadyTracked: 0,
};

/**
 * Re-list one organization on the source it is pinned to and insert the
 * repositories that are not tracked yet (onConflictDoNothing keeps repeats
 * idempotent). Unpinned organizations and pins whose source is gone keep the
 * legacy DB-only behavior, so nothing changes for them.
 */
export async function rediscoverRepositoriesForOrganization({
  config,
  userId,
  organization,
  sources,
  existingRepoKeys,
  phase,
  logPrefix = '[Scheduler]',
}: {
  config: Partial<Config> & { id: string };
  userId: string;
  organization: DiscoverableOrganization;
  /** Enabled sources, when the caller already loaded them. */
  sources?: SourceRecord[];
  /**
   * Identity keys of the repositories already tracked, when the caller
   * already built them. Claimed keys are added to the set, so a caller that
   * loops over organizations passes one set and never inserts the same
   * upstream repository twice.
   */
  existingRepoKeys?: Set<string>;
  /** Named in the log lines, e.g. "scheduled sync". */
  phase: string;
  logPrefix?: string;
}): Promise<OrganizationRediscoveryResult> {
  // An ignored organization is left alone entirely: rediscovering it would
  // insert its new repositories as imported and auto-mirror could pick them
  // up, which is what the user just asked to stop (#429).
  if (organization.status === 'ignored' || organization.isIncluded === false) {
    return NOTHING_DISCOVERED;
  }

  const { listSources, findSourceForOrganization } = await import('@/lib/sources');
  const { createSourceProviderFromSource } = await import('@/lib/source-providers');

  const sourceList = sources ?? (await listSources(userId)).filter(source => source.enabled);
  const source = findSourceForOrganization(organization, sourceList);
  if (!source) return NOTHING_DISCOVERED;

  // Same identity rule as personal discovery: an organization pinned to a
  // public-only source must not re-insert repositories the personal source
  // already tracks on the same host (or the other way round).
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

  const sourceProvider = createSourceProviderFromSource(source, { userId });
  const followed = await listFollowingRenames({ userId, organization, sourceId: source.id, sourceProvider, logPrefix });
  if ('blocked' in followed) {
    return { ...NOTHING_DISCOVERED, ran: true, blocked: followed.blocked };
  }
  const { organization: current, repos: orgRepos } = followed;
  // Tracked repositories of the organization that turned private are noticed
  // here: a public organization's repositories are in no other listing.
  await reportListedRepositories(userId, config, orgRepos);

  // The organization's fork policy (override -> global skipForks), the same
  // resolution the organization mirror path applies.
  const skipOrgForks = resolveOrganizationSkipForks({
    orgOverrides: organization.mirrorOverrides,
    config,
  });
  const mirrorableRepos = withSelectedKinds(orgRepos, config).filter(
    repo => repo.isDisabled !== true && !(skipOrgForks && repo.isForked)
  );

  const { fresh: repoRecords, alreadyTracked } = await selectNewRepositories(
    mirrorableRepos.map(repo =>
      normalizeGitRepoToInsert(
        { ...repo, organization: repo.organization ?? current.name },
        { userId, configId: config.id, sourceId: source.id }
      )
    ),
    knownKeys,
    { userId }
  );

  if (repoRecords.length > 0) {
    // Batch insert to avoid SQLite parameter limit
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
    console.log(`${logPrefix} Re-discovered ${repoRecords.length} new repositories for organization ${current.name} on source ${source.name} for user ${userId} during ${phase}`);

    // New repository notification for an organization (settings > notifications).
    // Fire-and-forget: a failing provider must never break discovery, and
    // the service itself swallows every error.
    triggerNewRepositoriesNotification({
      userId,
      kind: 'organization',
      groupLabel: current.name,
      repositoryNames: repoRecords.map(repo => repo.fullName ?? '').filter(Boolean),
      details: `Discovered during ${phase} on source ${source.name}.`,
    }).catch(error => {
      console.error(`${logPrefix} Failed to send the new repository notification for organization ${current.name}:`, error);
    });
  }
  if (alreadyTracked.length > 0) {
    console.log(`${logPrefix} Organization ${current.name}: ${alreadyTracked.length} repositories are already tracked for user ${userId} on the same host, not adding them again under source ${source.name}`);
  }

  await db
    .update(organizations)
    .set({
      repositoryCount: orgRepos.length,
      // Taken from the listing the first time, so existing rows need no backfill.
      ...(!organization.sourceOrgId && followed.ownerId ? { sourceOrgId: followed.ownerId } : {}),
      updatedAt: new Date(),
    })
    .where(eq(organizations.id, organization.id));
  if (isBlockReason(organization.errorMessage)) {
    // The name is followed again, so an earlier block is over. A manual sync
    // holds the row at mirroring and settles it itself.
    await db
      .update(organizations)
      // Back to where the row stood before the block: only a mirrored
      // organization has a last mirrored time.
      .set({
        status: sql`CASE WHEN ${organizations.lastMirrored} IS NOT NULL THEN 'mirrored' ELSE 'imported' END`,
        errorMessage: null,
      })
      .where(and(eq(organizations.id, organization.id), eq(organizations.status, 'failed')));
  }

  return {
    ran: true,
    listed: orgRepos.length,
    imported: repoRecords.length,
    alreadyTracked: alreadyTracked.length,
    ...(followed.renamedTo ? { renamedTo: followed.renamedTo } : {}),
  };
}

function accountLabel(kind: string | null | undefined): string {
  return kind === 'user' ? 'user' : 'organization';
}

type FollowedListing =
  | {
      organization: DiscoverableOrganization;
      repos: GitRepo[];
      /** The owner id the listing reported, if any. */
      ownerId: string | null;
      renamedTo?: string;
    }
  | { blocked: string };

/**
 * List the organization's repositories, following a rename on the source
 * (#714). The name is checked against the account id stored on the row,
 * using the owner id the listing already carries, so a normal run makes no
 * extra request. Only a different owner id (someone else has the name), a
 * 404 (the name was freed) or an empty listing for an organization that had
 * repositories costs one lookup of the stored id.
 */
async function listFollowingRenames({
  userId,
  organization,
  sourceId,
  sourceProvider,
  logPrefix,
}: {
  userId: string;
  organization: DiscoverableOrganization;
  sourceId: string;
  sourceProvider: SourceProvider;
  logPrefix: string;
}): Promise<FollowedListing> {
  const storedId = organization.sourceOrgId || null;
  const lookUp = storedId && sourceProvider.getAccountById
    ? () => sourceProvider.getAccountById!(storedId)
    : null;

  let repos: GitRepo[];
  try {
    repos = await listAccountRepositories(sourceProvider, organization);
  } catch (error) {
    if (!lookUp || statusOf(error) !== 404) throw error;
    const account = await lookUp();
    // The account still has the name, so the 404 means something else.
    if (account && sameName(account.name, organization.name)) throw error;
    return follow(account, { nameFree: true });
  }

  const ownerId = ownerIdOf(repos);
  if (lookUp && ownerId && ownerId !== storedId) {
    const account = await lookUp();
    if (account && sameName(account.name, organization.name)) {
      throw new Error(`The listing of ${organization.name} belongs to account ${ownerId}, but the organization's account ${storedId} still has the name`);
    }
    return follow(account, { nameFree: false });
  }

  // An account with no repositories could have taken the name.
  if (lookUp && repos.length === 0 && (await hasTrackedRepositories(userId, organization, sourceId))) {
    const account = await lookUp();
    if (account && sameName(account.name, organization.name)) {
      return { organization, repos, ownerId };
    }
    return follow(account, { nameFree: false });
  }

  return { organization, repos, ownerId };

  async function follow(
    account: SourceAccountById | null,
    { nameFree }: { nameFree: boolean }
  ): Promise<FollowedListing> {
    const label = accountLabel(organization.kind);
    if (!account) {
      const reason = nameFree
        ? `${organization.name} no longer lists as this ${label} on the source, and the ${label}'s own account (id ${storedId}) no longer exists. ${NOTHING_IMPORTED} Remove it if you no longer need it.`
        : `${organization.name} on the source now belongs to a different account, and the ${label}'s own account (id ${storedId}) no longer exists. ${NOTHING_IMPORTED} Remove it, or add the new account if you want it.`;
      return { blocked: await blockOrganization(userId, organization, reason, logPrefix) };
    }

    const [taken] = await db
      .select({ id: organizations.id })
      .from(organizations)
      .where(and(
        eq(organizations.userId, userId),
        eq(organizations.normalizedName, account.name.toLowerCase()),
        ne(organizations.id, organization.id)
      ))
      .limit(1);
    if (taken) {
      const reason = `The ${label} ${organization.name} is now named ${account.name} on the source, which is already added as another organization. ${NOTHING_IMPORTED} Remove one of them to continue.`;
      return { blocked: await blockOrganization(userId, organization, reason, logPrefix) };
    }

    const renamed = await renameOrganizationRow(userId, organization, account, sourceId, logPrefix);
    const renamedRepos = await listAccountRepositories(sourceProvider, renamed);
    const renamedOwnerId = ownerIdOf(renamedRepos);
    if (renamedOwnerId && renamedOwnerId !== storedId) {
      throw new Error(`The listing of ${renamed.name} belongs to account ${renamedOwnerId}, not to the ${label}'s account ${storedId}`);
    }
    return { organization: renamed, repos: renamedRepos, ownerId: renamedOwnerId, renamedTo: renamed.name };
  }
}

function sameName(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}

/**
 * Whether the organization had repositories: the count from its last listing,
 * or a repository row still under its name. The count matters because
 * personal discovery runs first in a tick and may already have moved the
 * rows to the new name.
 */
async function hasTrackedRepositories(
  userId: string,
  organization: DiscoverableOrganization,
  sourceId: string
): Promise<boolean> {
  if ((organization.repositoryCount ?? 0) > 0) return true;
  const [row] = await db
    .select({ id: repositories.id })
    .from(repositories)
    .where(and(
      eq(repositories.userId, userId),
      eq(repositories.organization, organization.name),
      eq(repositories.sourceId, sourceId)
    ))
    .limit(1);
  return !!row;
}

/**
 * Give the organization row, and the repository rows under its name, the
 * account's new name. Repository full names follow by their own ids when the
 * new name is listed. Existing mirrors stay where they are until moved.
 */
async function renameOrganizationRow(
  userId: string,
  organization: DiscoverableOrganization,
  account: SourceAccountById,
  sourceId: string,
  logPrefix: string
): Promise<DiscoverableOrganization> {
  const oldName = organization.name;
  const now = new Date();
  await db
    .update(organizations)
    .set({ name: account.name, normalizedName: account.name.toLowerCase(), kind: account.kind, updatedAt: now })
    .where(eq(organizations.id, organization.id));
  await db
    .update(repositories)
    .set({ organization: account.name, updatedAt: now })
    .where(and(
      eq(repositories.userId, userId),
      eq(repositories.organization, oldName),
      eq(repositories.sourceId, sourceId)
    ));

  console.log(`${logPrefix} Organization ${oldName} was renamed to ${account.name} on the source; its row follows`);
  await createMirrorJob({
    kind: "source-change",
    userId,
    organizationId: organization.id,
    organizationName: account.name,
    status: 'warning',
    // An activity-only entry, like the repository rename warnings.
    skipNotification: true,
    skipDuplicateEvent: true,
    message: `${oldName} is now ${account.name} on the source`,
    details:
      `The ${accountLabel(account.kind)} was renamed. New repositories land under ${account.name}. ` +
      `Existing mirrors stay under ${oldName} until you move them with Review and move on the Configuration page.`,
  }).catch(error => {
    console.warn(`${logPrefix} Could not record the rename of organization ${oldName}:`, error);
  });

  return { ...organization, name: account.name, kind: account.kind };
}

/**
 * Store why nothing is imported for the organization. The row is written on
 * every pass, since a manual sync marks it as mirroring first, but the reason
 * is logged and added to the Activity Log only when it is new.
 */
async function blockOrganization(
  userId: string,
  organization: DiscoverableOrganization,
  reason: string,
  logPrefix: string
): Promise<string> {
  await db
    .update(organizations)
    .set({ status: 'failed', errorMessage: reason, updatedAt: new Date() })
    .where(eq(organizations.id, organization.id));

  if (organization.errorMessage === reason) {
    console.debug(`${logPrefix} Organization ${organization.name} is still blocked: ${reason}`);
    return reason;
  }
  console.warn(`${logPrefix} Organization ${organization.name}: ${reason}`);
  await createMirrorJob({
    kind: "import",
    userId,
    organizationId: organization.id,
    organizationName: organization.name,
    status: 'failed',
    skipDuplicateEvent: true,
    message: `Nothing imported for ${organization.name}`,
    details: reason,
  }).catch(error => {
    console.warn(`${logPrefix} Could not record why ${organization.name} is blocked:`, error);
  });
  return reason;
}

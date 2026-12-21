/**
 * Keeps mirrors private when their source is private (GHSA-xwcj-2r6m-pxrh).
 *
 * A repository's visibility used to be stored once, at import. A repository
 * that was public then and turned private later kept a public mirror, and
 * the destination went on pulling its private content into it.
 *
 * Two things keep the stored value current without a request per
 * repository:
 * - a listing of a source reports the repositories it returned
 *   (`visibilityListener`, `reportListedRepositories`), and the tracked rows
 *   it names are refreshed and count as confirmed. The import listings do
 *   this for free, and the scheduler lists a source itself when no import
 *   did (`refreshVisibilityFromSources`);
 * - a row that no listing named in the last hour is not trusted: the source
 *   is asked about that one repository (`checkSourcePrivacy`). That covers
 *   scheduling being off, a listing that failed, and repositories no listing
 *   returns. When those single requests pile up for one source, it is
 *   listed once instead.
 *
 * The destination side: a repository that a listing finds private gets its
 * mirror made private right away (`mirror-privacy.ts`), whether or not it is
 * synced in that run, and the sync and the push engine check again before
 * they pull or push. Nothing here ever makes a mirror public.
 */

import { eq, inArray, sql } from "drizzle-orm";
import { db, repositories } from "@/lib/db";
import type { Config } from "@/types/config";
import { noteSourceActivity } from "@/lib/change-detection";
import { createMirrorJob } from "@/lib/helpers";
import { isRateLimitError } from "@/lib/rate-limit-gate";
import { repositoryIdentityKey, repositorySourceColumns } from "@/lib/repo-utils";
import type { SourceRecord } from "@/lib/sources";
import type { GitRepo } from "@/types/Repository";

/** What a source listing says about one repository. */
export interface ListedVisibility {
  fullName: string;
  sourceProvider?: string | null;
  sourceUrl?: string | null;
  isPrivate: boolean;
  visibility?: string | null;
  sourceRepoId?: string | null;
  /** The source's last push, in ms, when the listing says (#740). */
  pushedAt?: number | null;
  /** Archived on the source, when the listing says. */
  isArchived?: boolean;
}

/** The stored side of the comparison. */
export interface TrackedVisibility {
  id: string;
  fullName: string;
  normalizedFullName: string;
  sourceProvider?: string | null;
  sourceUrl?: string | null;
  isPrivate: boolean;
  visibility: string;
  sourceRepoId?: string | null;
}

/** A tracked repository whose mirror may need to follow it to private. */
export interface MirroredRepositoryRow {
  id: string;
  userId: string;
  name: string;
  fullName: string;
  mirroredLocation: string | null;
  destinationProvider?: string | null;
  destinationUrl?: string | null;
}

export interface VisibilityChange {
  id: string;
  fullName: string;
  isPrivate: boolean;
  visibility: "public" | "private" | "internal";
}

/** Private or internal on the source: either way its mirror must not be public. */
export function isPrivateSource(row: {
  isPrivate?: boolean | null;
  visibility?: string | null;
}): boolean {
  return !!row.isPrivate || row.visibility === "private" || row.visibility === "internal";
}

function listedVisibility(listed: ListedVisibility): VisibilityChange["visibility"] {
  if (listed.visibility === "internal") return "internal";
  if (listed.isPrivate || listed.visibility === "private") return "private";
  return "public";
}

/** A tracked row a listing names, with what the listing says about it. */
export interface TrackedMatch<Row> {
  row: Row;
  isPrivate: boolean;
  visibility: VisibilityChange["visibility"];
  sourceRepoId: string | null;
  pushedAt: number | null;
  isArchived?: boolean;
}

/** Each tracked row a listing names, with what the listing says about it. */
export function matchTrackedToListing<Row extends TrackedVisibility>(
  tracked: Row[],
  listed: ListedVisibility[]
): Array<TrackedMatch<Row>> {
  const listedByKey = new Map<string, ListedVisibility>();
  for (const repo of listed) {
    listedByKey.set(
      repositoryIdentityKey({
        normalizedFullName: repo.fullName.toLowerCase(),
        sourceProvider: repo.sourceProvider,
        sourceUrl: repo.sourceUrl,
      }),
      repo
    );
  }

  const matches: Array<TrackedMatch<Row>> = [];
  for (const row of tracked) {
    const now = listedByKey.get(repositoryIdentityKey(row));
    if (!now) continue;
    const visibility = listedVisibility(now);
    matches.push({
      row,
      isPrivate: visibility !== "public",
      visibility,
      sourceRepoId: now.sourceRepoId ?? null,
      pushedAt: now.pushedAt ?? null,
      isArchived: now.isArchived,
    });
  }
  return matches;
}

/** The tracked rows whose stored visibility differs from what the source lists now. */
export function findVisibilityChanges(
  tracked: TrackedVisibility[],
  listed: ListedVisibility[]
): VisibilityChange[] {
  return matchTrackedToListing(tracked, listed)
    .filter(({ row, isPrivate, visibility }) => row.isPrivate !== isPrivate || row.visibility !== visibility)
    .map(({ row, isPrivate, visibility }) => ({ id: row.id, fullName: row.fullName, isPrivate, visibility }));
}

/**
 * Bring the stored visibility of the user's tracked repositories, and
 * whether they are archived, in line with a listing. Each row the listing
 * names counts as confirmed for the next hour; repositories it does not name
 * are left alone.
 *
 * `onTurnedPrivate` is called for each repository that was public and is
 * private now, and that has a mirror: the caller makes that mirror private.
 * A failure there is logged and does not stop the others.
 */
export async function refreshTrackedVisibility(
  userId: string,
  listed: ListedVisibility[],
  { onTurnedPrivate }: { onTurnedPrivate?: (row: MirroredRepositoryRow) => Promise<unknown> } = {}
): Promise<VisibilityChange[]> {
  if (listed.length === 0) return [];

  const tracked = await db
    .select({
      id: repositories.id,
      userId: repositories.userId,
      name: repositories.name,
      fullName: repositories.fullName,
      normalizedFullName: repositories.normalizedFullName,
      sourceProvider: repositories.sourceProvider,
      sourceUrl: repositories.sourceUrl,
      isPrivate: repositories.isPrivate,
      visibility: repositories.visibility,
      mirroredLocation: repositories.mirroredLocation,
      destinationProvider: repositories.destinationProvider,
      destinationUrl: repositories.destinationUrl,
      sourceRepoId: repositories.sourceRepoId,
      isArchived: repositories.isArchived,
    })
    .from(repositories)
    .where(eq(repositories.userId, userId));
  const matches = matchTrackedToListing(tracked, listed);
  // The listing carries each repository's id on the source, which follows it
  // through a rename (repository-renames.ts). Rows that do not hold it yet,
  // tracked before the column existed, take it from here.
  await storeSourceRepoIds(
    matches
      .filter(({ row, sourceRepoId }) => sourceRepoId && row.sourceRepoId !== sourceRepoId)
      .map(({ row, sourceRepoId }) => ({ id: row.id, sourceRepoId: sourceRepoId! }))
  );
  // Scheduled syncs skip what the source did not change (#740).
  const seenAt = Date.now();
  for (const { row, pushedAt } of matches) noteSourceActivity(row.id, pushedAt, seenAt);
  const changes: VisibilityChange[] = [];
  for (const { row, isPrivate, visibility, isArchived } of matches) {
    // Archived on the source is kept current too; it is not a visibility
    // change, so it is not reported.
    const archivedChanged = isArchived !== undefined && row.isArchived !== isArchived;
    const archived = archivedChanged ? { isArchived } : {};
    if (row.isPrivate === isPrivate && row.visibility === visibility) {
      if (archivedChanged) {
        await db
          .update(repositories)
          .set({ isArchived, updatedAt: new Date() })
          .where(eq(repositories.id, row.id));
      }
      noteVisibilityConfirmed(row.id);
      continue;
    }

    const change: VisibilityChange = { id: row.id, fullName: row.fullName, isPrivate, visibility };
    changes.push(change);
    await db
      .update(repositories)
      .set({ isPrivate: change.isPrivate, visibility: change.visibility, ...archived, updatedAt: new Date() })
      .where(eq(repositories.id, change.id));
    noteVisibilityConfirmed(row.id);

    const turnedPrivate = change.isPrivate && !isPrivateSource(row);
    if (!turnedPrivate) {
      console.log(
        change.isPrivate
          ? `[Visibility] ${change.fullName} is ${change.visibility} on the source now`
          : `[Visibility] ${change.fullName} is public on the source now; its mirror is left as it is`
      );
      continue;
    }

    console.log(`[Visibility] ${change.fullName} is ${change.visibility} on the source now`);
    if (!onTurnedPrivate || !row.mirroredLocation) continue;
    try {
      await onTurnedPrivate(row);
    } catch (error) {
      console.error(
        `[Visibility] Could not make the mirror of ${change.fullName} private: ${
          error instanceof Error ? error.message : String(error)
        }`
      );
    }
  }
  return changes;
}

/** Three parameters a row (CASE pair and IN), under SQLite's 999. */
const SOURCE_ID_BATCH = 300;

/** Never throws: the visibility refresh it runs ahead of must not depend on it. */
async function storeSourceRepoIds(rows: Array<{ id: string; sourceRepoId: string }>): Promise<void> {
  try {
    for (let i = 0; i < rows.length; i += SOURCE_ID_BATCH) {
      const batch = rows.slice(i, i + SOURCE_ID_BATCH);
      const value = sql.join(
        [sql`CASE ${repositories.id}`, ...batch.map((row) => sql`WHEN ${row.id} THEN ${row.sourceRepoId}`), sql`END`],
        sql` `
      );
      await db
        .update(repositories)
        .set({ sourceRepoId: value })
        .where(inArray(repositories.id, batch.map((row) => row.id)));
    }
  } catch (error) {
    console.warn(
      `[Visibility] Could not store the source ids of ${rows.length} repositories: ${
        error instanceof Error ? error.message : String(error)
      }`
    );
  }
}

const RECORD_ONCE_WITHIN_MS = 60 * 1000;
const recordedAt = new Map<string, number>();

/**
 * The Activity Log entry for a mirror that was made private. An
 * activity-only row, like the other warnings: kept out of the job
 * notifications and the event stream so it does not stand in for a sync's
 * own completion event. Never throws.
 */
export async function recordMirrorMadePrivate({
  userId,
  repository,
  location,
}: {
  userId: string;
  repository: { id?: string | null; name: string; fullName: string };
  location: string;
}): Promise<void> {
  // A listing and a sync that runs beside it can both get here for the same
  // mirror. One entry is enough.
  const key = repository.id ?? `${userId}:${repository.fullName}`;
  const last = recordedAt.get(key);
  if (last !== undefined && Date.now() - last < RECORD_ONCE_WITHIN_MS) return;
  recordedAt.set(key, Date.now());
  try {
    await createMirrorJob({
      kind: "source-change",
      userId,
      repositoryId: repository.id ?? undefined,
      repositoryName: repository.name,
      status: "warning",
      skipNotification: true,
      skipDuplicateEvent: true,
      message: `Made the mirror private: ${repository.name}`,
      details: `${repository.fullName} is private on the source now, so its mirror ${location} was made private.`,
    });
  } catch (error) {
    console.error(`[Visibility] Failed to record that ${location} was made private:`, error);
  }
}

/** What a listing says about a repository, in the shape the comparison takes. */
export function toListedVisibility(repo: GitRepo): ListedVisibility {
  return {
    fullName: repo.fullName,
    ...repositorySourceColumns(repo),
    isPrivate: repo.isPrivate,
    visibility: repo.visibility,
    sourceRepoId: repo.sourceRepoId ?? null,
    pushedAt: repo.sourcePushedAt ? new Date(repo.sourcePushedAt).getTime() : null,
    isArchived: repo.isArchived,
  };
}

/** How long a confirmation of one repository's visibility holds. */
export const VISIBILITY_TRUST_MS = 60 * 60 * 1000;

// When each tracked repository's visibility was last confirmed with its
// source: a listing named it, or the source was asked. By repository row id.
// In memory on purpose: after a restart nothing is trusted until it has been
// confirmed again.
const confirmedAt = new Map<string, number>();

export function noteVisibilityConfirmed(repositoryId: string, at: number = Date.now()): void {
  confirmedAt.set(repositoryId, at);
}

/** Confirmed within the hour, and not before `notBefore` (a token replacement) when given. */
export function visibilityConfirmedRecently(
  repositoryId: string | null | undefined,
  now: number = Date.now(),
  notBefore?: Date | null
): boolean {
  if (!repositoryId) return false;
  const at = confirmedAt.get(repositoryId);
  if (at === undefined || now - at >= VISIBILITY_TRUST_MS) return false;
  return !notBefore || at >= notBefore.getTime();
}

// When each source was last listed in full, or a listing of it was last
// tried, by source id. It keeps a scheduled run from listing a source its
// import already listed, and single requests from turning into a listing
// more than once an hour. A full listing does not vouch for repositories it
// did not name.
const sourceListedAt = new Map<string, number>();

/** Single requests a source gets before one listing of it is cheaper. */
export const ASKS_BEFORE_LISTING = 10;
// Single requests per source since its last listing.
const asksSinceListing = new Map<string, number>();
// Listings that are running, so that syncs running side by side share one.
const listingsInFlight = new Map<string, Promise<void>>();

export function noteSourceListed(sourceId: string, at: number = Date.now()): void {
  sourceListedAt.set(sourceId, at);
  asksSinceListing.delete(sourceId);
}

export function sourceListedSince(sourceId: string, since: number): boolean {
  const at = sourceListedAt.get(sourceId);
  return at !== undefined && at >= since;
}

export function forgetVisibilityChecks(): void {
  confirmedAt.clear();
  sourceListedAt.clear();
  asksSinceListing.clear();
  listingsInFlight.clear();
  recordedAt.clear();
}

/**
 * Any listing of a source (its repositories, the starred ones, an
 * organization's) names repositories with their current visibility: the
 * tracked rows among them are refreshed, and the mirrors of the ones that
 * turned private are made private on the destination `config` points at.
 * Never throws, so a refresh that fails cannot fail the import it rides on.
 */
export async function reportListedRepositories(
  userId: string,
  config: Partial<Config>,
  repos: GitRepo[]
): Promise<boolean> {
  try {
    await refreshTrackedVisibility(userId, repos.map(toListedVisibility), {
      onTurnedPrivate: async (row) => {
        // Loaded here: that module reaches the sync code, which imports this one.
        const { lockMirrorOfPrivateSource } = await import("@/lib/mirror-privacy");
        await lockMirrorOfPrivateSource({ config, repository: row });
      },
    });
    return true;
  } catch (error) {
    console.warn(
      `[Visibility] Could not refresh the stored visibility from a listing: ${
        error instanceof Error ? error.message : String(error)
      }`
    );
    return false;
  }
}

/**
 * What a listing of `source` reports to (`onListed`): `reportListedRepositories`,
 * and when nothing was left out of the listing the source counts as listed
 * in this run.
 */
export function visibilityListener(
  userId: string,
  source: Pick<SourceRecord, "id" | "name">,
  config: Partial<Config>
) {
  return async (repos: GitRepo[], info: { complete: boolean }): Promise<void> => {
    const refreshed = await reportListedRepositories(userId, config, repos);
    if (refreshed && info.complete) noteSourceListed(source.id);
  };
}

/** A source this module can ask about visibility: it has a token and an API. */
async function readableSource(source: SourceRecord | null | undefined): Promise<boolean> {
  // A plain git host has no API. The row holds what the user entered.
  if (!source || source.provider === "git") return false;
  // No token: private repositories cannot be read, so none can be pulled.
  const { decryptSourceToken } = await import("@/lib/sources");
  return decryptSourceToken(source.token) !== "";
}

/**
 * List one source in full, with the selection rules off (a repository that
 * was imported and is excluded now still has a mirror), and the starred
 * repositories when they are imported. Every tracked row the listings name
 * is refreshed. A listing that fails is logged; a rate limit is not
 * swallowed. Calls that overlap share one listing.
 */
async function listSourceForVisibility({
  source,
  userId,
  config,
}: {
  source: SourceRecord;
  userId: string;
  config: Partial<Config>;
}): Promise<void> {
  const running = listingsInFlight.get(source.id);
  if (running) return running;

  const listing = (async () => {
    try {
      const { createSourceProviderFromSource } = await import("@/lib/source-providers");
      const provider = createSourceProviderFromSource(source, { userId });
      await provider.listRepositories(config, {
        includeCollaboratorReposOverride: true,
        includeAllOrgsOverride: true,
        onListed: visibilityListener(userId, source, config),
      });
      if (config.githubConfig?.includeStarred) {
        await reportListedRepositories(userId, config, await provider.listStarredRepositories(config));
      }
    } catch (error) {
      if (isRateLimitError(error)) throw error;
      console.warn(
        `[Visibility] Could not list ${source.name} to see which repositories turned private: ${
          error instanceof Error ? error.message : String(error)
        }`
      );
    } finally {
      // Tried, whatever came of it: the repositories are asked for one by
      // one until the next attempt.
      noteSourceListed(source.id);
      listingsInFlight.delete(source.id);
    }
  })();
  listingsInFlight.set(source.id, listing);
  return listing;
}

/**
 * List every enabled source that has not been listed in full since `since`
 * and refresh the stored visibility of the tracked repositories. That costs
 * a page per hundred repositories instead of a request per mirror, and
 * nothing when an import just listed the source.
 *
 * A source that cannot be listed is logged and skipped. Its repositories,
 * like any the listings do not name, are asked for one by one when they
 * sync.
 */
export async function refreshVisibilityFromSources({
  userId,
  config,
  since,
}: {
  userId: string;
  config: Partial<Config>;
  since?: number;
}): Promise<void> {
  const { listSources } = await import("@/lib/sources");

  const sources = (await listSources(userId)).filter((source) => source.enabled);
  for (const source of sources) {
    if (!(await readableSource(source))) continue;
    if (since !== undefined && sourceListedSince(source.id, since)) continue;
    await listSourceForVisibility({ source, userId, config });
  }
}

function upstreamPath(repository: { fullName: string; owner: string; name: string }) {
  // By full name: a GitLab project under a subgroup is stored with the top
  // level group as owner, so owner/name would not resolve on the host.
  const segments = repository.fullName.split("/").filter(Boolean);
  if (segments.length < 2) return { owner: repository.owner, name: repository.name };
  return { owner: segments.slice(0, -1).join("/"), name: segments[segments.length - 1] };
}

async function storedAsPrivate(repositoryId: string | null | undefined): Promise<boolean> {
  if (!repositoryId) return false;
  const [stored] = await db
    .select({ isPrivate: repositories.isPrivate, visibility: repositories.visibility })
    .from(repositories)
    .where(eq(repositories.id, repositoryId))
    .limit(1);
  return !!stored && isPrivateSource(stored);
}

/**
 * Whether a repository is private on its source right now.
 *
 * A row that already says private is believed without a request: nothing
 * here ever makes a mirror public. A row that says public is believed for an
 * hour after a listing named it or the source was asked; otherwise the
 * source is asked about this one repository. A repository that turned
 * private is recorded on its row.
 *
 * With a `config`, the source is listed once instead when more than
 * `ASKS_BEFORE_LISTING` of these requests reach it within the hour: a sync
 * of every repository then costs a page per hundred, not a request each.
 *
 * `onError` decides what an unreachable source means: "throw" refuses to go
 * on, "stored" keeps the stored answer. A rate limit always throws.
 *
 * A repository the source answers "not found" for is gone or hidden from
 * this token, so a pull with the same token gets nothing either: it counts
 * as not private. But a pull mirror that still holds a token the source has
 * since replaced (`mirrorTokenReplaced`) may read what the current token
 * cannot, so for it "not found" counts as private and the caller closes the
 * mirror. A "not found" is never trusted for the hour.
 */
export async function checkSourcePrivacy({
  repository,
  source,
  userId,
  config,
  onError,
  mirrorTokenReplaced = false,
}: {
  repository: {
    id?: string | null;
    fullName: string;
    owner: string;
    name: string;
    isPrivate?: boolean | null;
    visibility?: string | null;
  };
  source: SourceRecord | null | undefined;
  userId?: string;
  /** The user's config; with it, many single requests become one listing. */
  config?: Partial<Config>;
  onError: "throw" | "stored";
  /** The mirror pulls with an older token than the source's (`mirrorHoldsReplacedToken`). */
  mirrorTokenReplaced?: boolean;
}): Promise<boolean> {
  if (isPrivateSource(repository)) return true;
  // The caller may have loaded the row before a listing refreshed it.
  if (await storedAsPrivate(repository.id)) return true;
  if (!source || !(await readableSource(source))) return false;
  // What was confirmed with the old token says nothing to a mirror that still pulls with it.
  const notBefore = mirrorTokenReplaced ? source.tokenChangedAt : null;
  if (visibilityConfirmedRecently(repository.id, Date.now(), notBefore)) return false;

  const asks = (asksSinceListing.get(source.id) ?? 0) + 1;
  asksSinceListing.set(source.id, asks);
  if (
    config &&
    userId &&
    asks > ASKS_BEFORE_LISTING &&
    !sourceListedSince(source.id, Date.now() - VISIBILITY_TRUST_MS)
  ) {
    await listSourceForVisibility({ source, userId, config });
    if (visibilityConfirmedRecently(repository.id)) return storedAsPrivate(repository.id);
  }

  try {
    const { createSourceProviderFromSource } = await import("@/lib/source-providers");
    const provider = createSourceProviderFromSource(source, { userId });
    const path = upstreamPath(repository);
    const upstream = await provider.getRepository(path.owner, path.name);
    if (!upstream) {
      // Gone, or hidden from this token. Only a mirror holding an older
      // token can still pull it.
      if (mirrorTokenReplaced) {
        console.log(
          `[Visibility] ${repository.fullName} is not found with the current token of ${source.name}, and its mirror still pulls with the token that was replaced: treating it as private`
        );
      }
      return mirrorTokenReplaced;
    }
    if (!isPrivateSource(upstream)) {
      if (repository.id) noteVisibilityConfirmed(repository.id);
      return false;
    }

    const visibility = listedVisibility(upstream);
    if (repository.id) {
      await db
        .update(repositories)
        .set({ isPrivate: true, visibility, updatedAt: new Date() })
        .where(eq(repositories.id, repository.id));
      noteVisibilityConfirmed(repository.id);
    }
    console.log(`[Visibility] ${repository.fullName} is ${visibility} on the source now`);
    return true;
  } catch (error) {
    if (isRateLimitError(error)) throw error;
    const reason = error instanceof Error ? error.message : String(error);
    if (onError === "throw") {
      throw new Error(
        `Could not check whether ${repository.fullName} is private on the source: ${reason}`
      );
    }
    console.warn(
      `[Visibility] Could not check whether ${repository.fullName} is private on the source; going by the stored value: ${reason}`
    );
    return false;
  }
}

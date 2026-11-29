/**
 * Keeps mirrors private when their source is private (GHSA-xwcj-2r6m-pxrh).
 *
 * A repository's visibility used to be stored once, at import. A repository
 * that was public then and turned private later kept a public mirror, and
 * the destination went on pulling its private content into it.
 *
 * Two things keep the stored value current without a request per
 * repository:
 * - a listing of a source reports every repository it returned
 *   (`visibilityListener`), and the rows it names are refreshed. The import
 *   listings do this for free, and the scheduler lists a source itself when
 *   no import did (`refreshVisibilityFromSources`);
 * - when a source has not been listed in full lately (scheduling off, a
 *   listing that failed), the one repository is asked for
 *   (`checkSourcePrivacy`).
 *
 * The destination side: a repository that a listing finds private gets its
 * mirror made private right away (`mirror-privacy.ts`), whether or not it is
 * synced in that run, and the sync and the push engine check again before
 * they pull or push. Nothing here ever makes a mirror public.
 */

import { eq } from "drizzle-orm";
import { db, repositories } from "@/lib/db";
import type { Config } from "@/types/config";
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

/** The tracked rows whose stored visibility differs from what the source lists now. */
export function findVisibilityChanges(
  tracked: TrackedVisibility[],
  listed: ListedVisibility[]
): VisibilityChange[] {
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

  const changes: VisibilityChange[] = [];
  for (const row of tracked) {
    const now = listedByKey.get(repositoryIdentityKey(row));
    if (!now) continue;
    const visibility = listedVisibility(now);
    const isPrivate = visibility !== "public";
    if (row.isPrivate !== isPrivate || row.visibility !== visibility) {
      changes.push({ id: row.id, fullName: row.fullName, isPrivate, visibility });
    }
  }
  return changes;
}

/**
 * Bring the stored visibility of the user's tracked repositories in line
 * with a listing. Repositories the listing does not name are left alone.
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
    })
    .from(repositories)
    .where(eq(repositories.userId, userId));
  const rowsById = new Map(tracked.map((row) => [row.id, row]));

  const changes = findVisibilityChanges(tracked, listed);
  for (const change of changes) {
    await db
      .update(repositories)
      .set({ isPrivate: change.isPrivate, visibility: change.visibility, updatedAt: new Date() })
      .where(eq(repositories.id, change.id));

    const row = rowsById.get(change.id)!;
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
  try {
    await createMirrorJob({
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
  };
}

/** How long a full listing of a source stands in for asking about one repository. */
export const SOURCE_LISTING_TRUST_MS = 24 * 60 * 60 * 1000;

// When each source was last listed in full, by source id. In memory on
// purpose: after a restart nothing is trusted until the next listing.
const sourceListedAt = new Map<string, number>();

export function noteSourceListed(sourceId: string, at: number = Date.now()): void {
  sourceListedAt.set(sourceId, at);
}

export function sourceListedRecently(
  sourceId: string | null | undefined,
  now: number = Date.now()
): boolean {
  if (!sourceId) return false;
  const at = sourceListedAt.get(sourceId);
  return at !== undefined && now - at < SOURCE_LISTING_TRUST_MS;
}

export function sourceListedSince(sourceId: string, since: number): boolean {
  const at = sourceListedAt.get(sourceId);
  return at !== undefined && at >= since;
}

export function forgetSourceListings(): void {
  sourceListedAt.clear();
}

/**
 * What a listing of `source` reports to (`onListed`): the tracked rows it
 * names are refreshed, the mirrors of the ones that turned private are made
 * private on the destination `config` points at, and, when nothing was left
 * out of the listing, the source counts as listed. Never throws, so a
 * refresh that fails cannot fail the import it rides on.
 */
export function visibilityListener(
  userId: string,
  source: Pick<SourceRecord, "id" | "name">,
  config: Partial<Config>
) {
  return async (repos: GitRepo[], info: { complete: boolean }): Promise<void> => {
    try {
      await refreshTrackedVisibility(userId, repos.map(toListedVisibility), {
        onTurnedPrivate: async (row) => {
          // Loaded here: that module reaches the sync code, which imports this one.
          const { lockMirrorOfPrivateSource } = await import("@/lib/mirror-privacy");
          await lockMirrorOfPrivateSource({ config, repository: row });
        },
      });
      if (info.complete) noteSourceListed(source.id);
    } catch (error) {
      console.warn(
        `[Visibility] Could not refresh the stored visibility from ${source.name}: ${
          error instanceof Error ? error.message : String(error)
        }`
      );
    }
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
 * List every enabled source that has not been listed in full since `since`
 * and refresh the stored visibility of the tracked repositories. A
 * repository the account can still read after it turned private is always
 * in that listing, so this costs a page per hundred repositories instead of
 * a request per mirror, and nothing when an import just listed the source.
 *
 * A source that cannot be listed is logged and skipped; its repositories are
 * then asked for one by one when they sync. A rate limit is not swallowed.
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
  const { createSourceProviderFromSource } = await import("@/lib/source-providers");

  const sources = (await listSources(userId)).filter((source) => source.enabled);
  for (const source of sources) {
    if (!(await readableSource(source))) continue;
    if (since !== undefined && sourceListedSince(source.id, since)) continue;
    try {
      const provider = createSourceProviderFromSource(source, { userId });
      // The selection rules are off: a repository that was imported and is
      // excluded now still has a mirror.
      await provider.listRepositories(config, {
        includeCollaboratorReposOverride: true,
        includeAllOrgsOverride: true,
        onListed: visibilityListener(userId, source, config),
      });
    } catch (error) {
      if (isRateLimitError(error)) throw error;
      console.warn(
        `[Visibility] Could not list ${source.name} to see which repositories turned private: ${
          error instanceof Error ? error.message : String(error)
        }`
      );
    }
  }
}

function upstreamPath(repository: { fullName: string; owner: string; name: string }) {
  // By full name: a GitLab project under a subgroup is stored with the top
  // level group as owner, so owner/name would not resolve on the host.
  const segments = repository.fullName.split("/").filter(Boolean);
  if (segments.length < 2) return { owner: repository.owner, name: repository.name };
  return { owner: segments.slice(0, -1).join("/"), name: segments[segments.length - 1] };
}

/**
 * Whether a repository is private on its source right now.
 *
 * A row that already says private is believed without a request: nothing
 * here ever makes a mirror public. A row that says public is believed while
 * its source was listed in full lately; otherwise the source is asked about
 * this one repository. A repository that turned private is recorded on its
 * row.
 *
 * `onError` decides what an unreachable source means: "throw" refuses to go
 * on, "stored" keeps the stored answer. A rate limit always throws.
 */
export async function checkSourcePrivacy({
  repository,
  source,
  userId,
  onError,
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
  onError: "throw" | "stored";
}): Promise<boolean> {
  if (isPrivateSource(repository)) return true;
  // The caller may have loaded the row before a listing refreshed it.
  if (repository.id) {
    const [stored] = await db
      .select({ isPrivate: repositories.isPrivate, visibility: repositories.visibility })
      .from(repositories)
      .where(eq(repositories.id, repository.id))
      .limit(1);
    if (stored && isPrivateSource(stored)) return true;
  }
  if (!source || !(await readableSource(source))) return false;
  if (sourceListedRecently(source.id)) return false;

  try {
    const { createSourceProviderFromSource } = await import("@/lib/source-providers");
    const provider = createSourceProviderFromSource(source, { userId });
    const path = upstreamPath(repository);
    const upstream = await provider.getRepository(path.owner, path.name);
    // Gone, or not visible to this token: there is nothing to pull.
    if (!upstream || !isPrivateSource(upstream)) return false;

    const visibility = listedVisibility(upstream);
    if (repository.id) {
      await db
        .update(repositories)
        .set({ isPrivate: true, visibility, updatedAt: new Date() })
        .where(eq(repositories.id, repository.id));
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

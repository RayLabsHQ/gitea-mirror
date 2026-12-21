/**
 * Following a repository that was renamed or transferred on its source.
 *
 * A listing names a renamed repository under its new full name, which no row
 * tracks, so discovery used to add it again: two rows and, with auto-mirror,
 * two mirrors of one repository. The source's own id for the repository
 * survives a rename and a transfer, so a listed repository whose id belongs to
 * a row under another name is that row: the row takes the new name and keeps
 * its mirror, its history and its settings.
 */
import { and, eq, inArray } from "drizzle-orm";
import { db, repositories } from "@/lib/db";
import { createMirrorJob } from "@/lib/helpers";
import { PUSH_DESTINATION_KINDS } from "@/lib/destination-kinds";
import {
  repositoryIdentityKey,
  selectNewRepositoriesByIdentity,
  type RepoInsert,
} from "@/lib/repo-utils";

/** SQLite allows 999 parameters; the id lookup takes one per id plus the user. */
const ID_LOOKUP_CHUNK = 500;

/** The host part of an identity key: provider and URL, without the name. */
function hostOf(row: Pick<RepoInsert, "sourceProvider" | "sourceUrl">): string {
  return repositoryIdentityKey({ ...row, normalizedFullName: "" });
}

/**
 * Like `selectNewRepositoriesByIdentity`, except that a candidate whose source
 * id belongs to a row tracked under another name on the same host renames
 * that row instead of counting as new. `knownKeys` follows: the old name's
 * key leaves it and the new one joins.
 *
 * The rows are looked up only for candidates no row tracks by name, so a
 * listing with nothing new costs no query.
 */
export async function selectNewRepositories<T extends RepoInsert>(
  candidates: T[],
  knownKeys: Set<string>,
  { userId }: { userId: string }
): Promise<{ fresh: T[]; alreadyTracked: T[]; renamed: number }> {
  const renamed = await followRenames(candidates, knownKeys, userId);
  return { ...selectNewRepositoriesByIdentity(candidates, knownKeys), renamed };
}

async function followRenames(
  candidates: RepoInsert[],
  knownKeys: Set<string>,
  userId: string
): Promise<number> {
  const unknown = candidates.filter(
    (candidate) => candidate.sourceRepoId && !knownKeys.has(repositoryIdentityKey(candidate))
  );
  if (unknown.length === 0) return 0;

  const ids = [...new Set(unknown.map((candidate) => candidate.sourceRepoId!))];
  const rows: Array<
    Pick<
      RepoInsert,
      | "id"
      | "fullName"
      | "normalizedFullName"
      | "sourceProvider"
      | "sourceUrl"
      | "sourceRepoId"
      | "mirroredLocation"
      | "destinationProvider"
    >
  > = [];
  for (let i = 0; i < ids.length; i += ID_LOOKUP_CHUNK) {
    rows.push(
      ...(await db
        .select({
          id: repositories.id,
          fullName: repositories.fullName,
          normalizedFullName: repositories.normalizedFullName,
          sourceProvider: repositories.sourceProvider,
          sourceUrl: repositories.sourceUrl,
          sourceRepoId: repositories.sourceRepoId,
          mirroredLocation: repositories.mirroredLocation,
          destinationProvider: repositories.destinationProvider,
        })
        .from(repositories)
        .where(
          and(eq(repositories.userId, userId), inArray(repositories.sourceRepoId, ids.slice(i, i + ID_LOOKUP_CHUNK)))
        ))
    );
  }
  if (rows.length === 0) return 0;

  // Ids are only unique per host: GitHub and a GitLab instance can both have a 42.
  const rowByHostAndId = new Map(rows.map((row) => [`${hostOf(row)}#${row.sourceRepoId}`, row]));
  let renamed = 0;
  for (const candidate of unknown) {
    const row = rowByHostAndId.get(`${hostOf(candidate)}#${candidate.sourceRepoId}`);
    if (!row?.id) continue;
    const newKey = repositoryIdentityKey(candidate);
    // The row has the name already (renamed by an earlier listing in this
    // run, after the caller read the names): it is tracked, not new.
    if (row.normalizedFullName === candidate.normalizedFullName) {
      knownKeys.add(newKey);
      continue;
    }
    // Another candidate in this listing already took the name.
    if (knownKeys.has(newKey)) continue;

    try {
      await db
        .update(repositories)
        .set({
          name: candidate.name,
          fullName: candidate.fullName,
          normalizedFullName: candidate.normalizedFullName,
          url: candidate.url,
          cloneUrl: candidate.cloneUrl,
          owner: candidate.owner,
          organization: candidate.organization ?? null,
          // It is listed again, so a cleanup wait that started meanwhile is over.
          sourceMissingSince: null,
          updatedAt: new Date(),
        })
        .where(eq(repositories.id, row.id));
    } catch (error) {
      console.warn(
        `[Discovery] ${row.fullName} is ${candidate.fullName} on the source now, but its row could not be renamed: ${
          error instanceof Error ? error.message : String(error)
        }`
      );
      continue;
    }

    knownKeys.delete(repositoryIdentityKey(row));
    knownKeys.add(newKey);
    // Its row now holds the name the insert would have used.
    rowByHostAndId.delete(`${hostOf(row)}#${row.sourceRepoId}`);
    renamed++;

    const mirror = row.mirroredLocation?.trim();
    console.log(
      `[Discovery] ${row.fullName} was renamed or transferred to ${candidate.fullName} on the source; its row follows${
        mirror ? ` and its mirror stays at ${mirror}` : ""
      }`
    );
    if (mirror) {
      // A push target fetches from the stored clone URL, which has the new name
      // now. A pull mirror keeps the address it was created with: Gitea's API
      // cannot change it.
      const pushes = (PUSH_DESTINATION_KINDS as readonly string[]).includes(row.destinationProvider ?? "");
      await createMirrorJob({
        kind: "source-change",
        userId,
        repositoryId: row.id,
        repositoryName: candidate.fullName,
        status: "warning",
        // An activity-only entry, like the other warnings.
        skipNotification: true,
        skipDuplicateEvent: true,
        message: `${row.fullName} is now ${candidate.fullName} on the source`,
        details: pushes
          ? `The repository was renamed or transferred. Gitea Mirror follows it under the new name, and its ` +
            `mirror stays at ${mirror}.`
          : `The repository was renamed or transferred. Gitea Mirror follows it under the new name, and its ` +
            `mirror stays at ${mirror}, still pulling from the old address, which the source redirects until ` +
            `another repository takes the old name. To match the new name, rename the mirror on the destination; ` +
            `the next sync finds it there.`,
      }).catch((error) => {
        console.warn(`[Discovery] Could not record the rename of ${row.fullName}:`, error);
      });
    }
  }
  return renamed;
}

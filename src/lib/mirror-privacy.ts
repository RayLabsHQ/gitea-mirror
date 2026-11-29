/**
 * The destination side of GHSA-xwcj-2r6m-pxrh: once a repository is known to
 * be private on its source, its mirror is made private.
 *
 * `source-visibility.ts` notices the change from a listing of the source and
 * calls in here right away, so the mirror is closed in the same run whether
 * or not the repository is synced in it. Ignored repositories and ones that
 * wait for a force push approval are never synced, and their mirrors keep
 * pulling on the destination's own schedule.
 *
 * Only ever public to private.
 */
import { and, eq, inArray, ne, or } from "drizzle-orm";
import { db, repositories } from "@/lib/db";
import type { Config } from "@/types/config";
import { createMirrorJob } from "@/lib/helpers";
import { httpPatch } from "@/lib/http-client";
import { getGiteaRepoInfo } from "@/lib/gitea-enhanced";
import {
  createPushTargetFromConfig,
  resolveDestinationIdentity,
  usesPushEngine,
} from "@/lib/destination-connection";
import { isRepositoryOnConfiguredDestination } from "@/lib/destination-kinds";
import { decryptConfigTokens } from "@/lib/utils/config-encryption";
import { recordMirrorMadePrivate, type MirroredRepositoryRow } from "@/lib/source-visibility";

export type MirrorPrivacyOutcome =
  /** The mirror was public and is private now. */
  | "made-private"
  | "already-private"
  /** Nothing at the recorded location that this app mirrors into. */
  | "no-mirror"
  /** The mirror is on a destination other than the configured one. */
  | "other-destination";

function splitLocation(location: string | null | undefined): { owner: string; name: string } | null {
  const segments = (location ?? "").split("/").filter(Boolean);
  if (segments.length < 2) return null;
  // A GitLab target can sit in a subgroup: the owner is everything before the name.
  return { owner: segments.slice(0, -1).join("/"), name: segments[segments.length - 1] };
}

/** Make the mirror at the row's recorded location private when it is public. Throws when the destination refuses. */
export async function makeMirrorPrivate({
  config,
  repository,
}: {
  config: Partial<Config>;
  repository: Pick<MirroredRepositoryRow, "mirroredLocation" | "destinationProvider" | "destinationUrl">;
}): Promise<MirrorPrivacyOutcome> {
  const location = splitLocation(repository.mirroredLocation);
  if (!location) return "no-mirror";
  // The configured token must not be tried on a host the row was not mirrored to.
  if (!isRepositoryOnConfiguredDestination(repository, resolveDestinationIdentity(config))) {
    return "other-destination";
  }

  if (usesPushEngine(config)) {
    const target = createPushTargetFromConfig(config);
    const existing = await target.getRepository(location.owner, location.name);
    if (!existing) return "no-mirror";
    if (existing.isPrivate) return "already-private";
    if (!target.makePrivate) throw new Error("this target cannot change visibility");
    await target.makePrivate(existing.owner, existing.name);
    return "made-private";
  }

  const info = await getGiteaRepoInfo({ config, owner: location.owner, repoName: location.name });
  // A regular repository at that name is not pulled into, and is not ours to change.
  if (!info || !info.mirror) return "no-mirror";
  if (info.private) return "already-private";
  const decrypted = decryptConfigTokens(config as Config);
  await httpPatch(
    `${config.giteaConfig!.url}/api/v1/repos/${location.owner}/${location.name}`,
    { private: true },
    { Authorization: `token ${decrypted.giteaConfig.token}` }
  );
  return "made-private";
}

/**
 * `makeMirrorPrivate` with the Activity Log entries: a warning when the
 * mirror was made private, a failure when it could not be. Never throws.
 */
export async function lockMirrorOfPrivateSource({
  config,
  repository,
}: {
  config: Partial<Config>;
  repository: MirroredRepositoryRow;
}): Promise<MirrorPrivacyOutcome | "failed"> {
  const location = repository.mirroredLocation ?? "";
  try {
    const outcome = await makeMirrorPrivate({ config, repository });
    if (outcome === "made-private") {
      console.log(`[Visibility] ${repository.fullName} is private on the source now: made its mirror ${location} private`);
      await recordMirrorMadePrivate({ userId: repository.userId, repository, location });
    } else if (outcome === "other-destination") {
      console.warn(
        `[Visibility] ${repository.fullName} is private on the source now, but its mirror ${location} is on another destination than the configured one and was not checked`
      );
    }
    return outcome;
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    console.error(
      `[Visibility] ${repository.fullName} is private on the source, but its mirror ${location} could not be made private: ${reason}`
    );
    await createMirrorJob({
      userId: repository.userId,
      repositoryId: repository.id,
      repositoryName: repository.name,
      status: "failed",
      message: `Could not make the mirror private: ${repository.name}`,
      details: `${repository.fullName} is private on the source, but its mirror ${location} could not be checked or made private (${reason}). Make it private on the destination.`,
    }).catch((activityError) => {
      console.error(`[Visibility] Failed to record that ${location} could not be made private:`, activityError);
    });
    return "failed";
  }
}

/** Statuses a scheduled run never syncs, while the destination may still pull. */
const UNSYNCED_STATUSES = ["ignored", "pending-approval", "skipped"];

/**
 * A sync makes a public mirror of a private repository private before it
 * pulls. Repositories a scheduled run does not sync have no sync to do that,
 * so each run checks their mirrors here. That also retries a mirror that
 * could not be made private when the change was first noticed.
 */
export async function lockUnsyncedMirrorsOfPrivateSources({
  userId,
  config,
}: {
  userId: string;
  config: Partial<Config>;
}): Promise<void> {
  const rows = await db
    .select({
      id: repositories.id,
      userId: repositories.userId,
      name: repositories.name,
      fullName: repositories.fullName,
      mirroredLocation: repositories.mirroredLocation,
      destinationProvider: repositories.destinationProvider,
      destinationUrl: repositories.destinationUrl,
    })
    .from(repositories)
    .where(
      and(
        eq(repositories.userId, userId),
        inArray(repositories.status, UNSYNCED_STATUSES),
        or(eq(repositories.isPrivate, true), inArray(repositories.visibility, ["private", "internal"])),
        ne(repositories.mirroredLocation, "")
      )
    );

  for (const row of rows) {
    await lockMirrorOfPrivateSource({ config, repository: row });
  }
}

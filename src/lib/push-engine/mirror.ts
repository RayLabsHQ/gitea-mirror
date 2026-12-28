/**
 * The database aware side of the push engine.
 *
 * Mirrors the statuses, mirror jobs and activity rows the Gitea path
 * writes, so the dashboard, recovery and cleanup see a push target exactly
 * like a pull mirror. The git work itself lives in engine.ts.
 */
import { eq } from "drizzle-orm";
import { db, repositories } from "@/lib/db";
import type { Config, Repository } from "@/lib/db/schema";
import { holdInFlight } from "@/lib/in-flight-work";
import { createMirrorJob } from "@/lib/helpers";
import { isRateLimitError } from "@/lib/rate-limit-gate";
import { recordRateLimitPause } from "@/lib/rate-limit-pause";
import { getGiteaRepoOwnerAsync } from "@/lib/gitea";
import {
  assertRepositoryMatchesConnectedSource,
  sourceConnectionFromSource,
} from "@/lib/source-providers";
import type { SourceRecord } from "@/lib/sources";
import {
  findSourceForRepository,
  listSources,
  sourceAccessToken,
} from "@/lib/sources";
import { buildSourceAuthPayload } from "@/lib/utils/mirror-source-auth";
import { parseGitHubAppCredentials } from "@/lib/github-app-credentials";
import {
  assertRepositoryMatchesConfiguredDestination,
  createPushTargetFromConfig,
  resolveDestinationIdentity,
  resolvePushDestinationKind,
} from "@/lib/destination-connection";
import { DESTINATION_PROVIDER_LABELS } from "@/lib/destination-kinds";
import { repoStatusEnum } from "@/types/Repository";
import { checkSourcePrivacy, recordMirrorMadePrivate } from "@/lib/source-visibility";
import { recordSyncedSteps } from "@/lib/change-detection";
import { syncOptionsKey } from "@/lib/change-detection-options";
import { parseRepositoryMetadataState, serializeRepositoryMetadataState } from "@/lib/metadata-state";
import { resolveMirrorOptionsForRepository } from "@/lib/utils/mirror-overrides";
import { runPushMirror, type PushMirrorOutcome } from "./engine";
import type { GitCredentials } from "./git";
import { clonePathForRepository } from "./paths";
import { settleSharedClone } from "./shared-clone";
import type { PushTarget } from "./targets/types";

export type PushMirrorMode = "mirror" | "sync";

export interface PushMirrorRepositoryOptions {
  config: Partial<Config>;
  repository: Repository;
  /** "mirror" for the first push, "sync" for later ones. Picks statuses and the job type. */
  mode?: PushMirrorMode;
  /** Test hook: use this target instead of the one built from the config. */
  target?: PushTarget;
}

/** Split a recorded `owner/name` mirror location. */
export function parseMirroredLocation(location: string | null | undefined): { owner: string; name: string } | null {
  const trimmed = (location || "").trim();
  const slash = trimmed.lastIndexOf("/");
  if (slash <= 0 || slash === trimmed.length - 1) return null;
  return { owner: trimmed.slice(0, slash), name: trimmed.slice(slash + 1) };
}

/**
 * The credentials git uses to fetch from the source, from the repository's
 * own source row. Sources are loaded once per push by the caller and passed
 * down so batches never query per repository.
 */
export async function resolveSourceCredentials(
  config: Partial<Config>,
  repository: Repository,
  sources: SourceRecord[]
): Promise<GitCredentials | null> {
  const source = findSourceForRepository(repository, sources);
  if (!source) return null;
  const connection = sourceConnectionFromSource(source, { userId: config.userId });
  const payload = buildSourceAuthPayload({
    provider: connection.provider,
    token: await sourceAccessToken(source),
    username: source.provider === "github" && parseGitHubAppCredentials(connection.token) ? "x-access-token" : connection.username,
    repositoryOwner: repository.owner,
  });
  if (!("auth_username" in payload) || !payload.auth_password) return null;
  return { username: payload.auth_username, token: payload.auth_password };
}

/** Private on the target unless the source repository is public and visibility is preserved. */
export function resolveTargetPrivacy(config: Partial<Config>, repository: Repository): boolean {
  if (repository.isPrivate || repository.visibility === "private" || repository.visibility === "internal") {
    return true;
  }
  const preserve = config.giteaConfig?.preserveVisibility ?? true;
  if (preserve) return false;
  return config.giteaConfig?.visibility === "private";
}

export async function pushMirrorRepository({
  config,
  repository,
  mode,
  target,
}: PushMirrorRepositoryOptions): Promise<PushMirrorOutcome> {
  if (!config.userId || !config.giteaConfig?.url || !config.giteaConfig?.token) {
    throw new Error("A destination URL and token are required.");
  }
  if (!config.giteaConfig.defaultOwner) {
    throw new Error("The destination account name is required.");
  }

  // Recorded with the code step: a push after this is picked up next run (#740).
  const startedAt = new Date();
  const kind = resolvePushDestinationKind(config);
  const label = DESTINATION_PROVIDER_LABELS[kind];
  const destination = resolveDestinationIdentity(config);

  // Never send another host's token in either direction: the repository
  // must come from one of the connected sources, and its own source's
  // credentials are used below.
  const sources = await listSources(config.userId);
  assertRepositoryMatchesConnectedSource({ repository, sources });
  assertRepositoryMatchesConfiguredDestination({ repository, config });

  const recorded = parseMirroredLocation(repository.mirroredLocation);
  const effectiveMode: PushMirrorMode = mode ?? (recorded ? "sync" : "mirror");
  const owner = recorded?.owner ?? (await getGiteaRepoOwnerAsync({ config, repository }));
  const name = recorded?.name ?? repository.name;
  const location = `${owner}/${name}`;
  const busyStatus = effectiveMode === "mirror" ? "mirroring" : "syncing";
  const doneStatus = effectiveMode === "mirror" ? "mirrored" : "synced";
  const jobType = effectiveMode === "mirror" ? "mirror" : "sync";
  const logPrefix = `[Push ${label}] ${repository.fullName}:`;

  await db
    .update(repositories)
    .set({
      status: repoStatusEnum.parse(busyStatus),
      mirroredLocation: location,
      destinationProvider: destination.provider,
      destinationUrl: destination.url,
      updatedAt: new Date(),
    })
    .where(eq(repositories.id, repository.id!));

  await createMirrorJob({
    kind: jobType,
    userId: config.userId,
    repositoryId: repository.id,
    repositoryName: repository.name,
    message:
      effectiveMode === "mirror"
        ? `Started mirroring repository: ${repository.name}`
        : `Started syncing repository: ${repository.name}`,
    details: `Repository ${repository.fullName} is being pushed to ${label} at ${location}.`,
    status: busyStatus,
    jobType,
  });

  const release = holdInFlight(repository.id);
  try {
    await settleSharedClone(repository);
    const outcome = await runPushMirror({
      clonePath: clonePathForRepository(repository),
      sourceCloneUrl: repository.cloneUrl,
      sourceCredentials: await resolveSourceCredentials(config, repository, sources),
      target: target ?? createPushTargetFromConfig(config),
      owner,
      name,
      isPrivate: resolveTargetPrivacy(config, repository),
      sourceIsPrivate: () =>
        checkSourcePrivacy({
          repository,
          source: findSourceForRepository(repository, sources),
          userId: config.userId,
          config,
          onError: "stored",
        }),
      description: repository.description,
      defaultBranch: repository.defaultBranch,
      log: (message) => console.log(`${logPrefix} ${message}`),
    });

    const finalLocation = `${outcome.targetRepository.owner}/${outcome.targetRepository.name}`;
    // A push target only has the code: scheduled syncs skip it until the
    // source gets another push (#740). Never fails the push it follows.
    let metadata = repository.metadata ?? null;
    try {
      const state = parseRepositoryMetadataState(repository.metadata);
      state.changeDetection = recordSyncedSteps(state.changeDetection, {
        optionsKey: syncOptionsKey({
          config,
          options: await resolveMirrorOptionsForRepository({ config, repository }),
          location: finalLocation,
        }),
        startedAt,
        succeeded: ["code", "other"],
        failed: [],
      });
      metadata = serializeRepositoryMetadataState(state);
    } catch (error) {
      console.debug(`${logPrefix} could not record the synced steps: ${error instanceof Error ? error.message : String(error)}`);
    }
    await db
      .update(repositories)
      .set({
        status: repoStatusEnum.parse(doneStatus),
        updatedAt: new Date(),
        lastMirrored: new Date(),
        errorMessage: null,
        metadata,
        mirroredLocation: finalLocation,
        destinationProvider: destination.provider,
        destinationUrl: destination.url,
      })
      .where(eq(repositories.id, repository.id!));

    if (outcome.madePrivate) {
      await recordMirrorMadePrivate({ userId: config.userId, repository, location: finalLocation });
    }

    const summary =
      outcome.cloned || outcome.targetRepository.created
        ? `first push of ${outcome.refsAfter.size} refs`
        : outcome.pushed
          ? `${outcome.changedRefs} ref(s) updated`
          : "already up to date";
    await createMirrorJob({
      kind: jobType,
      userId: config.userId,
      repositoryId: repository.id,
      repositoryName: repository.name,
      message:
        effectiveMode === "mirror"
          ? `Successfully mirrored repository: ${repository.name}`
          : `Successfully synced repository: ${repository.name}`,
      details: `Repository ${repository.fullName} was pushed to ${label} at ${finalLocation} (${summary}${
        outcome.batches ? `, in ${outcome.batches} batches` : ""
      }).`,
      status: doneStatus,
      jobType,
    });

    return outcome;
  } catch (error) {
    if (isRateLimitError(error)) {
      // Not a failure: the repository goes back to where it was (#660).
      await recordRateLimitPause({ userId: config.userId, repository, action: jobType, error });
      throw error;
    }

    const message = error instanceof Error ? error.message : "Unknown error";
    console.error(`${logPrefix} failed: ${message}`);

    await db
      .update(repositories)
      .set({
        status: repoStatusEnum.parse("failed"),
        updatedAt: new Date(),
        errorMessage: message,
      })
      .where(eq(repositories.id, repository.id!));

    await createMirrorJob({
      kind: jobType,
      userId: config.userId,
      repositoryId: repository.id,
      repositoryName: repository.name,
      message:
        effectiveMode === "mirror"
          ? `Failed to mirror repository: ${repository.name}`
          : `Failed to sync repository: ${repository.name}`,
      details: `Repository ${repository.fullName} could not be pushed to ${label}. Error: ${message}`,
      status: "failed",
      jobType,
    });

    throw new Error(
      effectiveMode === "mirror" ? `Failed to mirror repository: ${message}` : `Failed to sync repository: ${message}`
    );
  } finally {
    release();
  }
}

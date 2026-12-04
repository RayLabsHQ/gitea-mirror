/**
 * One background mirror pass over a set of repositories.
 *
 * "Mirror" on the Repositories page and "Mirror User" on a watched account end
 * up here, so the jobs, the retries and the concurrency behave the same
 * whatever started the batch. The call returns once the pass is queued; the
 * caller answers right away and progress arrives over the usual job events.
 */
import type { Octokit } from "@octokit/rest";
import { createGitHubAppClient } from "@/lib/github-app-client";
import { isGitHubAppCredential } from "@/lib/github-app-credentials";
import type { Config, repositories } from "@/lib/db/schema";
import type { SourceRecord } from "@/lib/sources";
import {
  decryptSourceToken,
  findSourceForRepository,
  listSources,
  resolveGitHubApiBaseUrl,
} from "@/lib/sources";
import { db, configs } from "@/lib/db";
import { eq, sql } from "drizzle-orm";
import { createGitHubClient, createPublicGitHubClient } from "@/lib/github";
import { getGiteaRepoOwnerAsync } from "@/lib/gitea";
import { mirrorRepositoryToDestination } from "@/lib/mirror-dispatch";
import { repoStatusEnum, repositoryVisibilityEnum } from "@/types/Repository";
import { processWithResilience } from "@/lib/utils/concurrency";
import { runInBackground } from "@/lib/utils/background-task";

type RepositoryRow = typeof repositories.$inferSelect;

/** The active configuration used to mirror, or null when the account has none. */
export async function loadConfigForMirror(userId: string): Promise<Config | null> {
  // Prefer active and most-recently-updated to avoid picking a stale inactive
  // stub when multiple rows exist (see issue #271).
  const [config] = await db
    .select()
    .from(configs)
    .where(eq(configs.userId, userId))
    .orderBy(sql`${configs.isActive} DESC`, sql`${configs.updatedAt} DESC`)
    .limit(1);

  return config ?? null;
}

/**
 * Mirror these repositories on the configured destination, in the background.
 * Repositories from different sources each get a client built from their own
 * source, never one client for the whole batch.
 */
export function mirrorRepositoriesInBackground({
  userId,
  config,
  repos,
}: {
  userId: string;
  config: Config;
  repos: RepositoryRow[];
}): void {
  runInBackground("Mirror", async () => {
    // Only GitHub sources need an API client while mirroring (metadata).
    // Other hosts get code-only mirrors through Gitea.
    const sources = await listSources(userId);
    const octokitForSource = (source: SourceRecord | null): Octokit | null => {
      if (!source || source.provider !== "github") return null;
      const token = decryptSourceToken(source.token);
      if (isGitHubAppCredential(token)) {
        return createGitHubAppClient(token, { userId, apiBaseUrl: resolveGitHubApiBaseUrl(source.url) });
      }
      // A tokenless GitHub source still gets an anonymous public client
      // (60 req/hr) so public-repo metadata mirrors; an empty token must
      // never reach createGitHubClient, which would send `auth: ""`.
      return token
        ? createGitHubClient(
            token,
            userId,
            source.username || undefined,
            resolveGitHubApiBaseUrl(source.url)
          )
        : createPublicGitHubClient(resolveGitHubApiBaseUrl(source.url));
    };

    // Define the concurrency limit - adjust based on API rate limits
    const CONCURRENCY_LIMIT = 3;

    // Process repositories in parallel with resilience to container restarts
    await processWithResilience(
      repos,
      async (repo) => {
        // Prepare repository data
        const repoData = {
          ...repo,
          status: repoStatusEnum.parse("imported"),
          organization: repo.organization ?? undefined,
          lastMirrored: repo.lastMirrored ?? undefined,
          errorMessage: repo.errorMessage ?? undefined,
          forkedFrom: repo.forkedFrom ?? undefined,
          visibility: repositoryVisibilityEnum.parse(repo.visibility),
          mirroredLocation: repo.mirroredLocation || "",
        };

        // Log the start of mirroring
        console.log(`Starting mirror for repository: ${repo.name}`);

        const repoSource = findSourceForRepository(repo, sources);

        // Determine where the repository should be mirrored (with organization overrides)
        const owner = await getGiteaRepoOwnerAsync({
          config,
          repository: repoData,
          sourceUsername: repoSource?.username,
        });

        console.debug(`Repository ${repo.name} will be mirrored to owner: ${owner}`);

        // For single-org strategy, or when mirroring to an org,
        // use the org mirroring function to ensure proper organization handling
        const mirrorStrategy = config.githubConfig?.mirrorStrategy ||
          (config.giteaConfig?.preserveOrgStructure ? "preserve" : "flat-user");

        const shouldUseOrgMirror =
          owner !== config.giteaConfig?.defaultOwner || // Different owner means org
          mirrorStrategy === "single-org"; // Single-org strategy always uses org

        // Gitea and Forgejo receive a pull mirror; GitHub and GitLab are
        // pushed by the engine. The dispatcher picks the path.
        await mirrorRepositoryToDestination({
          config,
          octokit: octokitForSource(repoSource),
          repository: repoData,
          orgName: shouldUseOrgMirror ? owner : undefined,
        });

        return repo;
      },
      {
        userId: config.userId || "",
        jobType: "mirror",
        getItemId: (repo) => repo.id,
        getItemName: (repo) => repo.name,
        concurrencyLimit: CONCURRENCY_LIMIT,
        maxRetries: 2,
        retryDelay: 2000,
        checkpointInterval: 5, // Checkpoint every 5 repositories to reduce event frequency
        onProgress: (completed, total, result) => {
          const percentComplete = Math.round((completed / total) * 100);
          console.debug(
            `Mirroring progress: ${percentComplete}% (${completed}/${total})`
          );

          if (result) {
            console.log(`Successfully mirrored repository: ${result.name}`);
          }
        },
        onRetry: (repo, error, attempt) => {
          console.warn(
            `Retrying repository ${repo.name} (attempt ${attempt}): ${error.message}`
          );
        },
      }
    );

    console.log("All repository mirroring tasks completed");
  });
}

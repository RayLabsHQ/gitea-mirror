import type { APIRoute } from "astro";
import type { SourceRecord } from "@/lib/sources";
import { createGitHubAppClient } from "@/lib/github-app-client";
import { isGitHubAppCredential } from "@/lib/github-app-credentials";
import {
  decryptSourceToken,
  findSourceForRepository,
  listSources,
  resolveGitHubApiBaseUrl,
} from "@/lib/sources";
import { db, configs, repositories } from "@/lib/db";
import { and, eq, inArray, sql } from "drizzle-orm";
import { checkRepoLocation, getGiteaRepoOwnerAsync } from "@/lib/gitea";
import { mirrorRepositoryToDestination, syncRepositoryOnDestination } from "@/lib/mirror-dispatch";
import { wasSkippedAsInFlight } from "@/lib/utils/in-flight-skip";
import { usesPushEngine } from "@/lib/destination-connection";
import { createGitHubClient, createPublicGitHubClient } from "@/lib/github";
import { repoStatusEnum, repositoryVisibilityEnum } from "@/types/Repository";
import type { RetryRepoRequest, RetryRepoResponse } from "@/types/retry";
import { processWithRetry } from "@/lib/utils/concurrency";
import { runInBackground } from "@/lib/utils/background-task";
import { createMirrorJob } from "@/lib/helpers";
import { createSecureErrorResponse } from "@/lib/utils";
import { requireAuthenticatedUserId } from "@/lib/auth-guards";
import { holdBackBlockedRepositories } from "@/lib/organization-block";
import { leaveRepositoryQueue, queueRepositories } from "@/lib/repository-queue";

export const POST: APIRoute = async ({ request, locals }) => {
  try {
    const authResult = await requireAuthenticatedUserId({ request, locals });
    if ("response" in authResult) return authResult.response;
    const userId = authResult.userId;

    const body: RetryRepoRequest = await request.json();
    const { repositoryIds } = body;

    if (!repositoryIds || !Array.isArray(repositoryIds)) {
      return new Response(
        JSON.stringify({
          success: false,
          message: "repositoryIds are required.",
        }),
        { status: 400, headers: { "Content-Type": "application/json" } }
      );
    }

    if (repositoryIds.length === 0) {
      return new Response(
        JSON.stringify({
          success: false,
          message: "No repository IDs provided.",
        }),
        { status: 400, headers: { "Content-Type": "application/json" } }
      );
    }

    // Fetch user config — prefer active and most-recently-updated to avoid picking
    // a stale inactive stub when multiple rows exist (see issue #271).
    const configResult = await db
      .select()
      .from(configs)
      .where(eq(configs.userId, userId))
      .orderBy(sql`${configs.isActive} DESC`, sql`${configs.updatedAt} DESC`)
      .limit(1);

    const config = configResult[0];

    if (!config || !config.giteaConfig?.token) {
      return new Response(
        JSON.stringify({ error: "Missing destination configuration." }),
        { status: 400, headers: { "Content-Type": "application/json" } }
      );
    }

    // Fetch repositories
    const listedRepos = await db
      .select()
      .from(repositories)
      .where(
        and(
          eq(repositories.userId, userId),
          inArray(repositories.id, repositoryIds)
        )
      );

    if (!listedRepos.length) {
      return new Response(
        JSON.stringify({ error: "No repositories found for the given IDs." }),
        { status: 404, headers: { "Content-Type": "application/json" } }
      );
    }

    // A blocked organization's name belongs to another account now, so its
    // repositories' clone URLs would pull that account's repositories (#714).
    const repos = await holdBackBlockedRepositories(listedRepos, userId, "Retry");
    if (repos instanceof Response) return repos;

    // Start background retry with parallel processing
    runInBackground("Retry", async () => {
      // Only GitHub sources need an API client while mirroring (metadata).
      // Other hosts get code-only mirrors through Gitea. The retried
      // repositories can come from different sources, so the client is
      // built per repository from its own source.
      const sources = await listSources(userId);
      const octokitForSource = (source: SourceRecord | null) => {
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

      // Waiting repositories show as queued (#733).
      const leaveQueue = queueRepositories(
        config.userId,
        repos.map((repo) => repo.id),
        "mirror"
      );
      // Process repositories in parallel with retry capability
      try {
        await processWithRetry(
          repos,
          async (repo) => {
            leaveRepositoryQueue(config.userId, repo.id);
            // Prepare repository data
            const visibility = repositoryVisibilityEnum.parse(repo.visibility);
            const status = repoStatusEnum.parse(repo.status);
            const repoData = {
              ...repo,
              visibility,
              status,
              organization: repo.organization ?? undefined,
              lastMirrored: repo.lastMirrored ?? undefined,
              errorMessage: repo.errorMessage ?? undefined,
              forkedFrom: repo.forkedFrom ?? undefined,
              mirroredLocation: repo.mirroredLocation || "",
            };

            const repoSource = findSourceForRepository(repo, sources);
            const octokit = octokitForSource(repoSource);

            // Log the start of retry operation
            console.log(`Starting retry for repository: ${repo.name}`);

            // Create a mirror job entry to track progress
            await createMirrorJob({
              userId: config.userId || "",
              repositoryId: repo.id,
              repositoryName: repo.name,
              message: `Started retry operation for repository: ${repo.name}`,
              details: `Repository ${repo.name} is now in the retry queue.`,
              status: "imported",
            });

            if (usesPushEngine(config)) {
              // A push target: the engine clones or fetches, then pushes, and
              // creates the target repository itself when it is missing.
              await mirrorRepositoryToDestination({ config, octokit, repository: repoData });
              console.log(`Pushed repo: ${repo.name}`);
              return repo;
            }

            // Determine if the repository exists in Gitea (with organization overrides)
            let owner = await getGiteaRepoOwnerAsync({
              config,
              repository: repoData,
              sourceUsername: repoSource?.username,
            });

            // Where it was mirrored first: after a change of strategy the
            // mirror stays where it is until Move, and looking only where
            // the new strategy puts it mirrored it again there (#757).
            const { present } = await checkRepoLocation({
              config,
              repository: repoData,
              expectedOwner: owner,
            });

            if (present) {
              // If the repository exists, sync it
              const outcome = await syncRepositoryOnDestination({ config, repository: repoData });
              // Another run owns it: skipped, not synced (#744).
              if (wasSkippedAsInFlight(outcome)) return null;
              console.log(`Synced existing repo: ${repo.name}`);
            } else {
              // If the repository doesn't exist, mirror it. GitHub sources
              // pass their own client (anonymous for tokenless public ones);
              // other hosts mirror code-only with a null client.
              console.log(`Importing repo: ${repo.name} to owner: ${owner}`);

              // For single-org strategy, or when mirroring to an org,
              // use the org mirroring function to ensure proper organization handling
              const mirrorStrategy = config.githubConfig?.mirrorStrategy || 
                (config.giteaConfig?.preserveOrgStructure ? "preserve" : "flat-user");
            
              const shouldUseOrgMirror = 
                owner !== config.giteaConfig?.defaultOwner || // Different owner means org
                mirrorStrategy === "single-org"; // Single-org strategy always uses org

              const outcome = await mirrorRepositoryToDestination({
                config,
                octokit,
                repository: {
                  ...repoData,
                  status: repoStatusEnum.parse("imported"),
                },
                orgName: shouldUseOrgMirror ? owner : undefined,
              });
              if (wasSkippedAsInFlight(outcome)) return null;
            }

            return repo;
          },
          {
            concurrencyLimit: CONCURRENCY_LIMIT,
            maxRetries: 2,
            retryDelay: 2000,
            onProgress: (completed, total, result) => {
              const percentComplete = Math.round((completed / total) * 100);
              console.debug(`Retry progress: ${percentComplete}% (${completed}/${total})`);

              if (result) {
                console.log(`Successfully processed repository: ${result.name}`);
              }
            },
            onRetry: (repo, error, attempt) => {
              console.warn(`Retrying repository ${repo.name} (attempt ${attempt}): ${error.message}`);
            }
          }
        );
      } finally {
        leaveQueue();
      }

      console.log("All repository retry tasks completed");
    });

    const responsePayload: RetryRepoResponse = {
      success: true,
      message: "Retry job (sync/mirror) started.",
      repositories: repos.map((repo) => ({
        ...repo,
        status: repoStatusEnum.parse(repo.status),
        organization: repo.organization ?? undefined,
        lastMirrored: repo.lastMirrored ?? undefined,
        errorMessage: repo.errorMessage ?? undefined,
        forkedFrom: repo.forkedFrom ?? undefined,
        visibility: repositoryVisibilityEnum.parse(repo.visibility),
      })),
    };

    return new Response(JSON.stringify(responsePayload), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  } catch (err) {
    return createSecureErrorResponse(err, "repository retry", 500);
  }
};

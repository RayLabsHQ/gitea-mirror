import type { APIRoute } from "astro";
import type { Octokit } from "@octokit/rest";
import { createGitHubAppClient } from "@/lib/github-app-client";
import { isGitHubAppCredential } from "@/lib/github-app-credentials";
import type { Repository } from "@/lib/db/schema";
import type { SourceRecord } from "@/lib/sources";
import {
  decryptSourceToken,
  findSourceForRepository,
  listSources,
  resolveGitHubApiBaseUrl,
} from "@/lib/sources";
import type { MirrorOrgRequest, MirrorOrgResponse } from "@/types/mirror";
import { db, configs, organizations } from "@/lib/db";
import { and, eq, inArray, sql } from "drizzle-orm";
import { createGitHubClient, createPublicGitHubClient } from "@/lib/github";
import { mirrorGitHubOrgToGitea } from "@/lib/gitea";
import { repoStatusEnum } from "@/types/Repository";
import { type MembershipRole } from "@/types/organizations";
import { createSecureErrorResponse } from "@/lib/utils";
import { processWithResilience } from "@/lib/utils/concurrency";
import { runInBackground } from "@/lib/utils/background-task";
import { v4 as uuidv4 } from "uuid";
import { requireAuthenticatedUserId } from "@/lib/auth-guards";
import { isBlockReason } from "@/lib/organization-block";

export const POST: APIRoute = async ({ request, locals }) => {
  try {
    const authResult = await requireAuthenticatedUserId({ request, locals });
    if ("response" in authResult) return authResult.response;
    const userId = authResult.userId;

    const body: MirrorOrgRequest = await request.json();
    const { organizationIds } = body;

    if (!organizationIds || !Array.isArray(organizationIds)) {
      return new Response(
        JSON.stringify({
          success: false,
          message: "organizationIds are required.",
        }),
        { status: 400, headers: { "Content-Type": "application/json" } }
      );
    }

    if (organizationIds.length === 0) {
      return new Response(
        JSON.stringify({
          success: false,
          message: "No organization IDs provided.",
        }),
        { status: 400, headers: { "Content-Type": "application/json" } }
      );
    }

    // Fetch config — prefer active and most-recently-updated to avoid picking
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
        JSON.stringify({ error: "Config missing for the user or destination token." }),
        { status: 400, headers: { "Content-Type": "application/json" } }
      );
    }

    // Fetch organizations
    const orgs = await db
      .select()
      .from(organizations)
      .where(
        and(
          eq(organizations.userId, userId),
          inArray(organizations.id, organizationIds)
        )
      );

    if (!orgs.length) {
      return new Response(
        JSON.stringify({ error: "No organizations found for the given IDs." }),
        { status: 404, headers: { "Content-Type": "application/json" } }
      );
    }

    // A blocked organization's name belongs to another account now, so its
    // stored clone URLs could pull that account's repositories (#714). It
    // keeps its status and reason until re-discovery clears the block.
    const mirrorableOrgs = orgs.filter((org) => !isBlockReason(org.errorMessage));
    if (mirrorableOrgs.length === 0) {
      return new Response(
        JSON.stringify({
          success: false,
          error: orgs.map((org) => org.errorMessage).join(" "),
        }),
        { status: 409, headers: { "Content-Type": "application/json" } }
      );
    }

    // Fire async mirroring without blocking response, using parallel processing with resilience
    runInBackground("Org mirror", async () => {
      if (!config.giteaConfig?.token) {
        throw new Error("Destination token is missing in config.");
      }

      // Only GitHub sources need an API client while mirroring (metadata).
      // Other hosts get code-only mirrors through Gitea. An organization is
      // shared across sources, so its repositories can come from different
      // hosts: the resolver hands each one a client built from its own
      // source instead of one client for the whole batch.
      const sources = await listSources(userId);
      const resolveRepositoryOctokit = (repository: Repository): Octokit | null => {
        const source = findSourceForRepository(repository, sources);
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
      // Using a lower concurrency for organizations since each org might contain many repos
      const CONCURRENCY_LIMIT = 2;

      // Generate a batch ID to group related organizations
      const batchId = uuidv4();

      // Process organizations in parallel with resilience to container restarts
      await processWithResilience(
        mirrorableOrgs,
        async (org) => {
          // Prepare organization data
          const orgData = {
            ...org,
            status: repoStatusEnum.parse("imported"),
            membershipRole: org.membershipRole as MembershipRole,
            lastMirrored: org.lastMirrored ?? undefined,
            errorMessage: org.errorMessage ?? undefined,
          };

          // Log the start of mirroring
          console.log(`Starting mirror for organization: ${org.name}`);

          // Mirror the organization
          await mirrorGitHubOrgToGitea({
            config,
            octokit: null,
            resolveRepositoryOctokit,
            organization: orgData,
          });

          return org;
        },
        {
          userId: config.userId || "",
          jobType: "mirror",
          batchId,
          getItemId: (org) => org.id,
          getItemName: (org) => org.name,
          concurrencyLimit: CONCURRENCY_LIMIT,
          maxRetries: 2,
          retryDelay: 3000,
          checkpointInterval: 1, // Checkpoint after each organization
          onProgress: (completed, total, result) => {
            const percentComplete = Math.round((completed / total) * 100);
            console.debug(`Organization mirroring progress: ${percentComplete}% (${completed}/${total})`);

            if (result) {
              console.log(`Successfully mirrored organization: ${result.name}`);
            }
          },
          onRetry: (org, error, attempt) => {
            console.warn(`Retrying organization ${org.name} (attempt ${attempt}): ${error.message}`);
          }
        }
      );

      console.log("All organization mirroring tasks completed");
    });

    const responsePayload: MirrorOrgResponse = {
      success: true,
      message: "Mirror job started.",
      organizations: mirrorableOrgs.map((org) => ({
        ...org,
        status: repoStatusEnum.parse(org.status),
        membershipRole: org.membershipRole as MembershipRole,
        lastMirrored: org.lastMirrored ?? undefined,
        errorMessage: org.errorMessage ?? undefined,
      })),
    };

    // Immediate response
    return new Response(JSON.stringify(responsePayload), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  } catch (error) {
    return createSecureErrorResponse(error, "mirror organization", 500);
  }
};

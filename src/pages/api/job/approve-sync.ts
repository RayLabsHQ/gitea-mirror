import type { APIRoute } from "astro";
import { db, configs, repositories } from "@/lib/db";
import { and, eq, inArray, sql } from "drizzle-orm";
import { repositoryVisibilityEnum, repoStatusEnum } from "@/types/Repository";
import { syncGiteaRepoEnhanced } from "@/lib/gitea-enhanced";
import { withRepositoryLog } from "@/lib/log-context";
import { createSecureErrorResponse } from "@/lib/utils";
import { requireAuthenticatedUserId } from "@/lib/auth-guards";
import { createPreSyncBundleBackup, snapshotTarget } from "@/lib/repo-backup";
import { createMirrorJob } from "@/lib/helpers";
import { isRateLimitError } from "@/lib/rate-limit-gate";
import { holdInFlight } from "@/lib/in-flight-work";
import { runInBackground } from "@/lib/utils/background-task";
import { holdBackBlockedRepositories } from "@/lib/organization-block";

interface ApproveSyncRequest {
  repositoryIds: string[];
  action: "approve" | "dismiss";
}

export const POST: APIRoute = async ({ request, locals }) => {
  try {
    const authResult = await requireAuthenticatedUserId({ request, locals });
    if ("response" in authResult) return authResult.response;
    const userId = authResult.userId;

    const body: ApproveSyncRequest = await request.json();
    const { repositoryIds, action } = body;

    if (!repositoryIds || !Array.isArray(repositoryIds) || repositoryIds.length === 0) {
      return new Response(
        JSON.stringify({ success: false, message: "repositoryIds are required." }),
        { status: 400, headers: { "Content-Type": "application/json" } },
      );
    }

    if (action !== "approve" && action !== "dismiss") {
      return new Response(
        JSON.stringify({ success: false, message: "action must be 'approve' or 'dismiss'." }),
        { status: 400, headers: { "Content-Type": "application/json" } },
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
    if (!config) {
      return new Response(
        JSON.stringify({ success: false, message: "No configuration found." }),
        { status: 400, headers: { "Content-Type": "application/json" } },
      );
    }

    // Fetch repos — only those in pending-approval status
    const repos = await db
      .select()
      .from(repositories)
      .where(
        and(
          eq(repositories.userId, userId),
          eq(repositories.status, "pending-approval"),
          inArray(repositories.id, repositoryIds),
        ),
      );

    if (!repos.length) {
      return new Response(
        JSON.stringify({ success: false, message: "No pending-approval repositories found for the given IDs." }),
        { status: 404, headers: { "Content-Type": "application/json" } },
      );
    }

    if (action === "dismiss") {
      // Reset status to "synced" so repos resume normal schedule
      for (const repo of repos) {
        await db
          .update(repositories)
          .set({
            status: "synced",
            errorMessage: null,
            updatedAt: new Date(),
          })
          .where(eq(repositories.id, repo.id));

        await createMirrorJob({
          kind: "force-push",
          userId,
          repositoryId: repo.id,
          repositoryName: repo.name,
          message: `Force-push alert dismissed for ${repo.name}`,
          details: "User dismissed the force-push alert. Repository will resume normal sync schedule.",
          status: "synced",
        });
      }

      return new Response(
        JSON.stringify({
          success: true,
          message: `Dismissed ${repos.length} repository alert(s).`,
          repositories: repos.map((repo) => ({
            ...repo,
            status: "synced",
            errorMessage: null,
          })),
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }

    // action === "approve": create backup first (safety), then trigger sync
    // A blocked organization's name belongs to another account now, so its
    // repositories' clone URLs would pull that account's repositories (#714).
    const approvable = await holdBackBlockedRepositories(repos, userId, "Approve sync");
    if (approvable instanceof Response) return approvable;

    // Claim the rows before the background work starts: one conditional UPDATE
    // per repository, so the status flips to "syncing" immediately (the UI asks
    // for that) without stealing a row that a mirror or sync already owns
    // (#417). The sync itself is then told the row is claimed.
    const claimedRepos: typeof repos = [];
    for (const repo of approvable) {
      const claimed = await db
        .update(repositories)
        .set({
          status: "syncing",
          errorMessage: null,
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(repositories.id, repo.id),
            eq(repositories.status, "pending-approval"),
          ),
        )
        .returning({ id: repositories.id });

      if (claimed.length > 0) {
        claimedRepos.push(repo);
      } else {
        console.log(
          `[ApproveSync] Skipping ${repo.name}: it is no longer waiting for approval (another run may have picked it up).`,
        );
      }
    }

    if (claimedRepos.length === 0) {
      return new Response(
        JSON.stringify({
          success: false,
          message: "No pending-approval repositories were available to sync.",
        }),
        { status: 409, headers: { "Content-Type": "application/json" } },
      );
    }

    // Process in background
    // They run one after another, so the last can wait for hours (#867).
    const releases = new Map(claimedRepos.map((repo) => [repo.id, holdInFlight(repo.id)]));
    runInBackground("Approve sync", async () => {
      for (const repo of claimedRepos) {
        try {
          const { getGiteaRepoOwnerAsync } = await import("@/lib/gitea");
          const repoOwner = await getGiteaRepoOwnerAsync({ config, repository: repo });
          const target = snapshotTarget(repo, repoOwner);

          // Always create a backup before approved sync for safety
          const cloneUrl = `${config.giteaConfig.url.replace(/\/$/, "")}/${target.owner}/${target.name}.git`;
          try {
            const backupResult = await createPreSyncBundleBackup({
              config,
              owner: target.owner,
              repoName: target.name,
              cloneUrl,
              force: true, // Bypass legacy gate — approval implies backup
              repository: repo,
              reason: "approval",
            });

            if (backupResult.bundlePath) {
              await createMirrorJob({
                kind: "snapshot",
                userId,
                repositoryId: repo.id,
                repositoryName: repo.name,
                message: `Safety snapshot created for ${repo.name}`,
                details: `Pre-approval snapshot at ${backupResult.bundlePath}.`,
                // The snapshot is done; the sync it was made for starts now, so
                // this must not announce the repository as synced.
                status: "synced",
                skipDuplicateEvent: true,
                skipNotification: true,
              });
            }
          } catch (backupError) {
            console.warn(
              `[ApproveSync] Backup failed for ${repo.name}, proceeding with sync: ${
                backupError instanceof Error ? backupError.message : String(backupError)
              }`,
            );
          }

          // Trigger sync — skip detection to avoid re-blocking
          const repoData = {
            ...repo,
            // Where the row was before the claim: a rate limit stop puts it
            // back here, so the approval is asked for again after the reset
            // (#660).
            status: repoStatusEnum.parse("pending-approval"),
            organization: repo.organization ?? undefined,
            lastMirrored: repo.lastMirrored ?? undefined,
            errorMessage: repo.errorMessage ?? undefined,
            forkedFrom: repo.forkedFrom ?? undefined,
            visibility: repositoryVisibilityEnum.parse(repo.visibility),
            mirroredLocation: repo.mirroredLocation || "",
          };

          await withRepositoryLog(repo.fullName, () =>
            syncGiteaRepoEnhanced({
              config,
              repository: repoData,
              skipForcePushDetection: true,
              // The row was claimed above, before this background task started.
              alreadyClaimed: true,
            }),
            // What it showed before that claim, for the Activity Log.
            "pending-approval"
          );
          console.log(`[ApproveSync] Sync completed for approved repository: ${repo.name}`);
        } catch (error) {
          // The sync logged the rate limit stop itself (#660).
          if (isRateLimitError(error)) continue;
          console.error(
            `[ApproveSync] Failed to sync approved repository ${repo.name}:`,
            error,
          );
        } finally {
          releases.get(repo.id)?.();
        }
      }
    });

    return new Response(
      JSON.stringify({
        success: true,
        message: `Approved sync for ${claimedRepos.length} repository(ies). Backup + sync started.`,
        repositories: claimedRepos.map((repo) => ({
          ...repo,
          status: "syncing",
          errorMessage: null,
        })),
      }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  } catch (error) {
    return createSecureErrorResponse(error, "approve-sync", 500);
  }
};

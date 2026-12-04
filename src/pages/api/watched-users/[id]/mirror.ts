import type { APIRoute } from "astro";
import { and, eq, inArray } from "drizzle-orm";
import { configs, db, repositories, watchedUsers } from "@/lib/db";
import { createSecureErrorResponse, jsonResponse } from "@/lib/utils";
import { requireAuthenticatedUserId } from "@/lib/auth-guards";
import { discoverWatchedUser, recordWatchedUserError } from "@/lib/user-discovery";
import { mirrorRepositoriesInBackground } from "@/lib/mirror-runner";

/** Statuses that still need a mirror. Everything else already has one. */
const MIRRORABLE_STATUSES = ["imported", "failed"];

/**
 * POST /api/watched-users/:id/mirror
 *
 * "Mirror User" on the card. Lists the account once so repositories published
 * since the last pass are included, then mirrors everything the watch brought
 * in that has no mirror yet. The git work runs in the background through the
 * same pass the Repositories page uses, so this answers right away.
 */
export const POST: APIRoute = async ({ request, locals, params }) => {
  let ownedWatchId: string | null = null;
  try {
    const authResult = await requireAuthenticatedUserId({ request, locals });
    if ("response" in authResult) return authResult.response;
    const userId = authResult.userId;

    const [watch] = await db
      .select()
      .from(watchedUsers)
      .where(and(eq(watchedUsers.id, params.id ?? ""), eq(watchedUsers.userId, userId)))
      .limit(1);
    if (!watch) {
      return jsonResponse({ data: { success: false, error: "Watched user not found" }, status: 404 });
    }
    ownedWatchId = watch.id;

    const [config] = await db
      .select()
      .from(configs)
      .where(and(eq(configs.userId, userId), eq(configs.isActive, true)))
      .limit(1);
    if (!config || !config.giteaConfig?.token) {
      return jsonResponse({
        data: { success: false, error: "No active configuration with a destination token found for this user" },
        status: 400,
      });
    }

    // List the account first. A failing listing must not stop the mirror of
    // what is already registered, so its reason goes on the row and the pass
    // continues with what the database holds.
    let discovery = null;
    try {
      discovery = await discoverWatchedUser({
        config,
        userId,
        watch,
        phase: "mirror",
        logPrefix: "[WatchedUserMirror]",
      });
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      console.warn(`[WatchedUserMirror] Listing ${watch.login} failed, mirroring what is registered: ${reason}`);
      await recordWatchedUserError(watch.id, reason).catch(() => {});
    }

    const repos = await db
      .select()
      .from(repositories)
      .where(
        and(
          eq(repositories.userId, userId),
          eq(repositories.watchedUserId, watch.id),
          inArray(repositories.status, MIRRORABLE_STATUSES)
        )
      );

    if (repos.length === 0) {
      const [fresh] = await db
        .select()
        .from(watchedUsers)
        .where(eq(watchedUsers.id, watch.id))
        .limit(1);
      return jsonResponse({
        data: {
          success: true,
          message: `Every repository of ${watch.login} is already mirrored`,
          queued: 0,
          discovery,
          watchedUser: fresh ?? watch,
        },
        status: 200,
      });
    }

    mirrorRepositoriesInBackground({ userId, config, repos });

    console.log(`Mirroring ${repos.length} repositories of watched user ${watch.login}`);

    return jsonResponse({
      data: {
        success: true,
        message: `Mirror started for ${repos.length} ${repos.length === 1 ? "repository" : "repositories"} of ${watch.login}`,
        queued: repos.length,
        discovery,
      },
      status: 200,
    });
  } catch (error) {
    if (ownedWatchId && error instanceof Error) {
      await recordWatchedUserError(ownedWatchId, error.message).catch(() => {});
    }
    return createSecureErrorResponse(error, "watched user mirror", 500);
  }
};

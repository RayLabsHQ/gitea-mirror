import type { APIRoute } from "astro";
import { and, eq } from "drizzle-orm";
import { configs, db, watchedUsers } from "@/lib/db";
import { createSecureErrorResponse, jsonResponse } from "@/lib/utils";
import { requireAuthenticatedUserId } from "@/lib/auth-guards";
import { discoverWatchedUser, recordWatchedUserError } from "@/lib/user-discovery";

/**
 * POST /api/watched-users/:id/discover
 *
 * Re-lists one watched account now, the same pass the scheduler runs. New
 * repositories are registered as `imported`; the mirror itself is left to the
 * existing auto-mirror and sync passes, so this call stays quick even for an
 * account with hundreds of repositories.
 */
export const POST: APIRoute = async ({ request, locals, params }) => {
  // Set once the row has been confirmed to belong to this account, so a
  // failure is never written onto someone else's watch.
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
    if (!config) {
      return jsonResponse({
        data: { success: false, error: "No active configuration found for this user" },
        status: 400,
      });
    }

    const result = await discoverWatchedUser({
      config,
      userId,
      watch,
      phase: "manual discovery",
      logPrefix: "[WatchedUser]",
    });

    const [fresh] = await db
      .select()
      .from(watchedUsers)
      .where(eq(watchedUsers.id, watch.id))
      .limit(1);

    return jsonResponse({
      data: { success: true, discovery: result, watchedUser: fresh ?? watch },
      status: 200,
    });
  } catch (error) {
    // A watch that cannot be read keeps its reason on the row, so the UI can
    // show it without re-running the failing call.
    if (ownedWatchId && error instanceof Error) {
      await recordWatchedUserError(ownedWatchId, error.message).catch(() => {});
    }
    return createSecureErrorResponse(error, "watched user discovery", 500);
  }
};

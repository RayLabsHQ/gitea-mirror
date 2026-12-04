import type { APIRoute } from "astro";
import { z } from "zod";
import { and, eq } from "drizzle-orm";
import { configs, db, watchedUsers } from "@/lib/db";
import { jsonResponse, createSecureErrorResponse } from "@/lib/utils";
import { requireAuthenticatedUserId } from "@/lib/auth-guards";
import { mirrorOverridesSchema } from "@/lib/db/schema";
import {
  addWatchedUser,
  discoverWatchedUser,
  InvalidWatchedUserLoginError,
  isValidDiscoveryInterval,
  UserListingsUnsupportedError,
  WatchedUserIsOrganizationError,
  WatchedUserNotFoundError,
} from "@/lib/user-discovery";

/**
 * What the UI sends to start watching someone. The account may be given as a
 * bare username or as a profile URL; both are accepted.
 */
const addBodySchema = z.object({
  user: z.string().min(1),
  sourceId: z.string().nullable().optional(),
  discoveryInterval: z.string().nullable().optional(),
  autoMirror: z.boolean().nullable().optional(),
  destinationOrg: z.string().nullable().optional(),
  mirrorOverrides: mirrorOverridesSchema.nullable().optional(),
});

/**
 * GET /api/watched-users
 *
 * Every watched account. The counts are what discovery last saw rather than a
 * live query, so the list stays cheap.
 */
export const GET: APIRoute = async ({ request, locals }) => {
  try {
    const authResult = await requireAuthenticatedUserId({ request, locals });
    if ("response" in authResult) return authResult.response;

    const rows = await db
      .select()
      .from(watchedUsers)
      .where(eq(watchedUsers.userId, authResult.userId));

    return jsonResponse({
      data: { success: true, watchedUsers: rows },
      status: 200,
    });
  } catch (error) {
    return createSecureErrorResponse(error, "watched user list", 500);
  }
};

/**
 * POST /api/watched-users
 *
 * Registers a public account and runs the first discovery straight away, so
 * the caller learns how many repositories were found instead of waiting for
 * the next scheduler pass. An account that is already watched answers 409,
 * like an organization added twice.
 */
export const POST: APIRoute = async ({ request, locals }) => {
  try {
    const authResult = await requireAuthenticatedUserId({ request, locals });
    if ("response" in authResult) return authResult.response;
    const userId = authResult.userId;

    const parsed = addBodySchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) {
      return jsonResponse({
        data: {
          success: false,
          error: "Invalid request body",
          details: parsed.error.issues.map((issue) => ({
            path: issue.path.join("."),
            message: issue.message,
          })),
        },
        status: 400,
      });
    }
    const body = parsed.data;
    const sourceId = body.sourceId?.trim() || null;
    const interval = body.discoveryInterval?.trim();
    if (interval && !isValidDiscoveryInterval(interval)) {
      return jsonResponse({
        data: {
          success: false,
          error: `Invalid discovery interval "${interval}". Use a duration like "30m" or "8h".`,
        },
        status: 400,
      });
    }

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

    if (sourceId) {
      const { listSources } = await import("@/lib/sources");
      const owned = (await listSources(userId)).some((source) => source.id === sourceId);
      if (!owned) {
        return jsonResponse({
          data: {
            success: false,
            error: `No source with id ${sourceId} belongs to this user`,
          },
          status: 400,
        });
      }
    }

    const { watch, created } = await addWatchedUser({
      userId,
      configId: config.id,
      login: body.user,
      sourceId,
    });

    if (!created) {
      return jsonResponse({
        data: {
          success: false,
          error: `You are already watching ${watch.login}.`,
          watchedUser: watch,
        },
        status: 409,
      });
    }

    // The settings that only make sense once the row exists are applied before
    // the first discovery, so the very first pass already honours them.
    const updates: Record<string, unknown> = {};
    if (body.discoveryInterval !== undefined) updates.discoveryInterval = interval || null;
    if (body.autoMirror !== undefined) updates.autoMirror = body.autoMirror;
    if (body.destinationOrg !== undefined) {
      updates.destinationOrg = body.destinationOrg?.trim() || null;
    }
    if (body.mirrorOverrides !== undefined) {
      updates.mirrorOverrides = body.mirrorOverrides ?? null;
    }

    let stored = watch;
    if (Object.keys(updates).length > 0) {
      await db.update(watchedUsers).set(updates).where(eq(watchedUsers.id, watch.id));
      const [row] = await db
        .select()
        .from(watchedUsers)
        .where(eq(watchedUsers.id, watch.id))
        .limit(1);
      stored = row ?? watch;
    }

    const discovery = await discoverWatchedUser({
      config,
      userId,
      watch: stored,
      phase: "initial discovery",
      logPrefix: "[WatchedUser]",
    });

    const [fresh] = await db
      .select()
      .from(watchedUsers)
      .where(eq(watchedUsers.id, watch.id))
      .limit(1);

    return jsonResponse({
      data: { success: true, watchedUser: fresh ?? stored, discovery },
      status: 201,
    });
  } catch (error) {
    if (
      error instanceof WatchedUserNotFoundError ||
      error instanceof WatchedUserIsOrganizationError
    ) {
      return jsonResponse({ data: { success: false, error: error.message }, status: 404 });
    }
    if (
      error instanceof InvalidWatchedUserLoginError ||
      error instanceof UserListingsUnsupportedError
    ) {
      return jsonResponse({ data: { success: false, error: error.message }, status: 400 });
    }
    return createSecureErrorResponse(error, "add watched user", 500);
  }
};

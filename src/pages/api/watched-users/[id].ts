import type { APIRoute } from "astro";
import { z } from "zod";
import { and, eq } from "drizzle-orm";
import { db, repositories, watchedUsers } from "@/lib/db";
import { createSecureErrorResponse, jsonResponse } from "@/lib/utils";
import { requireAuthenticatedUserId } from "@/lib/auth-guards";
import { mirrorOverridesSchema } from "@/lib/db/schema";
import { normalizeMirrorOverrides } from "@/lib/utils/mirror-overrides";
import { isValidDiscoveryInterval } from "@/lib/user-discovery";

/**
 * Partial update: a field is only written when the body carries it, so
 * changing the destination does not clobber the interval.
 */
const patchBodySchema = z.object({
  enabled: z.boolean().optional(),
  discoveryInterval: z.string().nullable().optional(),
  autoMirror: z.boolean().nullable().optional(),
  destinationOrg: z.string().nullable().optional(),
  mirrorOverrides: mirrorOverridesSchema.nullable().optional(),
  sourceId: z.string().nullable().optional(),
});

async function findOwnedWatch(userId: string, id: string | undefined) {
  if (!id) return null;
  const [row] = await db
    .select()
    .from(watchedUsers)
    .where(and(eq(watchedUsers.id, id), eq(watchedUsers.userId, userId)))
    .limit(1);
  return row ?? null;
}

/**
 * GET /api/watched-users/:id
 *
 * One watched account, so an integration watching a user does not have to
 * fetch every row.
 */
export const GET: APIRoute = async ({ request, locals, params }) => {
  try {
    const authResult = await requireAuthenticatedUserId({ request, locals });
    if ("response" in authResult) return authResult.response;

    const watch = await findOwnedWatch(authResult.userId, params.id);
    if (!watch) {
      return jsonResponse({ data: { success: false, error: "Watched user not found" }, status: 404 });
    }
    return jsonResponse({ data: { success: true, watchedUser: watch }, status: 200 });
  } catch (error) {
    return createSecureErrorResponse(error, "watched user fetch", 500);
  }
};

/**
 * PATCH /api/watched-users/:id
 *
 * Turns the watch on or off and sets its interval, destination, mirror options
 * or source pin. `null` clears a value, which returns it to the global setting.
 */
export const PATCH: APIRoute = async ({ request, locals, params }) => {
  try {
    const authResult = await requireAuthenticatedUserId({ request, locals });
    if ("response" in authResult) return authResult.response;
    const userId = authResult.userId;

    const watch = await findOwnedWatch(userId, params.id);
    if (!watch) {
      return jsonResponse({ data: { success: false, error: "Watched user not found" }, status: 404 });
    }

    const parsed = patchBodySchema.safeParse(await request.json().catch(() => null));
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

    if ("discoveryInterval" in body && body.discoveryInterval !== null && !isValidDiscoveryInterval(body.discoveryInterval)) {
      return jsonResponse({
        data: {
          success: false,
          error: `Invalid discovery interval "${body.discoveryInterval}". Use a duration like "30m" or "8h", or null to inherit the scheduler interval.`,
        },
        status: 400,
      });
    }

    const updates: Record<string, unknown> = { updatedAt: new Date() };
    if (body.enabled !== undefined) updates.enabled = body.enabled;
    if ("discoveryInterval" in body) {
      updates.discoveryInterval = body.discoveryInterval?.trim() || null;
    }
    if ("autoMirror" in body) updates.autoMirror = body.autoMirror;
    if ("destinationOrg" in body) updates.destinationOrg = body.destinationOrg?.trim() || null;
    if ("mirrorOverrides" in body) {
      updates.mirrorOverrides = normalizeMirrorOverrides(body.mirrorOverrides ?? null);
    }
    if ("sourceId" in body) {
      const nextSourceId = body.sourceId?.trim() || null;
      if (nextSourceId) {
        const { listSources } = await import("@/lib/sources");
        const owned = (await listSources(userId)).some((source) => source.id === nextSourceId);
        if (!owned) {
          return jsonResponse({
            data: { success: false, error: `No source with id ${nextSourceId} belongs to this user` },
            status: 400,
          });
        }
      }
      updates.sourceId = nextSourceId;
    }

    await db.update(watchedUsers).set(updates).where(eq(watchedUsers.id, watch.id));

    const [fresh] = await db
      .select()
      .from(watchedUsers)
      .where(eq(watchedUsers.id, watch.id))
      .limit(1);

    return jsonResponse({
      data: { success: true, message: "Watched user updated", watchedUser: fresh ?? null },
      status: 200,
    });
  } catch (error) {
    return createSecureErrorResponse(error, "Update watched user", 500);
  }
};

/**
 * DELETE /api/watched-users/:id
 *
 * Stops watching the account. The repositories it brought in are removed from
 * Gitea Mirror, as with an organization; nothing is removed from the
 * destination, so the mirrors keep serving the data already fetched.
 */
export const DELETE: APIRoute = async ({ request, locals, params }) => {
  try {
    const authResult = await requireAuthenticatedUserId({ request, locals });
    if ("response" in authResult) return authResult.response;
    const userId = authResult.userId;

    const watch = await findOwnedWatch(userId, params.id);
    if (!watch) {
      return jsonResponse({ data: { success: false, error: "Watched user not found" }, status: 404 });
    }

    await db.delete(repositories).where(eq(repositories.watchedUserId, watch.id));
    await db.delete(watchedUsers).where(eq(watchedUsers.id, watch.id));

    return jsonResponse({ data: { success: true }, status: 200 });
  } catch (error) {
    return createSecureErrorResponse(error, "Delete watched user", 500);
  }
};

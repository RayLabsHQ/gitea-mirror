import type { APIRoute } from "astro";
import { requireAuthenticatedUserId } from "@/lib/auth-guards";
import { z } from "zod";
import { moveInQueue, queuedRepositories } from "@/lib/repository-queue";
import { createSecureErrorResponse } from "@/lib/utils";

function queueResponse(userId: string, moved?: number) {
  return Response.json(
    { success: true, queued: queuedRepositories(userId), moved },
    { headers: { "Cache-Control": "no-store" } }
  );
}

/**
 * GET /api/repositories/queue (#733): the repositories waiting in a Sync,
 * Mirror or Retry batch or a scheduled run, next first. Work already
 * started shows as syncing or mirroring on the repository itself.
 */
export const GET: APIRoute = async ({ request, locals }) => {
  try {
    const auth = await requireAuthenticatedUserId({ request, locals });
    if ("response" in auth) return auth.response;
    return queueResponse(auth.userId);
  } catch (error) {
    return createSecureErrorResponse(error, "repository queue", 500);
  }
};

const moveSchema = z.object({
  ids: z.array(z.string().trim().min(1)).min(1),
  position: z.enum(["first", "last"]),
});

export const POST: APIRoute = async ({ request, locals }) => {
  try {
    const auth = await requireAuthenticatedUserId({ request, locals });
    if ("response" in auth) return auth.response;
    const body = moveSchema.safeParse(await request.json().catch(() => null));
    if (!body.success) {
      return Response.json({ success: false, error: "Expected repository ids and a position of first or last" }, { status: 400 });
    }
    const { ids, position } = body.data;
    return queueResponse(auth.userId, moveInQueue(auth.userId, ids, position));
  } catch (error) {
    return createSecureErrorResponse(error, "move repositories in queue", 500);
  }
};

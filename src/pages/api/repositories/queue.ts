import type { APIRoute } from "astro";
import { requireAuthenticatedUserId } from "@/lib/auth-guards";
import { queuedRepositories } from "@/lib/repository-queue";
import { createSecureErrorResponse } from "@/lib/utils";

/**
 * GET /api/repositories/queue (#733): the repositories waiting in a Sync,
 * Mirror or Retry batch or a scheduled run, next first. Work already
 * started shows as syncing or mirroring on the repository itself.
 */
export const GET: APIRoute = async ({ request, locals }) => {
  try {
    const auth = await requireAuthenticatedUserId({ request, locals });
    if ("response" in auth) return auth.response;
    return new Response(JSON.stringify({ success: true, queued: queuedRepositories(auth.userId) }), {
      status: 200,
      headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
    });
  } catch (error) {
    return createSecureErrorResponse(error, "repository queue", 500);
  }
};

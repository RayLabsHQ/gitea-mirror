import type { APIRoute } from "astro";
import { requireAuthenticatedUserId } from "@/lib/auth-guards";
import { readSourceRateLimits } from "@/lib/github-rate-limits";
import { listSources } from "@/lib/sources";
import { createSecureErrorResponse } from "@/lib/utils";

/**
 * How much of each GitHub source's REST and GraphQL budget is used this
 * hour, for the Sources card. Other source types have nothing to show.
 */
export const GET: APIRoute = async ({ request, locals }) => {
  try {
    const authResult = await requireAuthenticatedUserId({ request, locals });
    if ("response" in authResult) return authResult.response;
    const userId = authResult.userId;

    const sources = (await listSources(userId)).filter((source) => source.provider === "github");
    const rateLimits = await Promise.all(sources.map((source) => readSourceRateLimits(userId, source)));

    return new Response(JSON.stringify({ success: true, rateLimits }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  } catch (error) {
    return createSecureErrorResponse(error, "source rate limits fetch", 500);
  }
};

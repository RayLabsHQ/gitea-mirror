import type { APIRoute } from "astro";
import { z } from "zod";
import { requireAuthenticatedUserId } from "@/lib/auth-guards";
import { isInstanceOwner, ownerOnlyResponse, SERVER_LOG_OWNER_MESSAGE } from "@/lib/instance-owner";
import { clearServerLog, readServerLog } from "@/lib/server-log";
import { createSecureErrorResponse, jsonResponse } from "@/lib/utils";

const querySchema = z.object({
  /** Only lines after this one: what a page that is open asks for. */
  after: z.coerce.number().int().min(0).optional(),
  /** Only lines before this one: older pages. */
  before: z.coerce.number().int().min(0).optional(),
  limit: z.coerce.number().int().min(1).max(5000).default(1000),
});

/**
 * GET /api/server-log: the newest lines of the server log, from memory. The
 * log covers every account, so only the instance owner can read it.
 */
export const GET: APIRoute = async ({ request, locals }) => {
  try {
    const authResult = await requireAuthenticatedUserId({ request, locals });
    if ("response" in authResult) return authResult.response;
    if (!(await isInstanceOwner(authResult.userId))) return ownerOnlyResponse(SERVER_LOG_OWNER_MESSAGE);

    const parsed = querySchema.safeParse(Object.fromEntries(new URL(request.url).searchParams));
    if (!parsed.success) {
      return jsonResponse({ data: { success: false, error: "Invalid server log query" }, status: 400 });
    }
    return jsonResponse({ data: readServerLog(parsed.data) });
  } catch (error) {
    return createSecureErrorResponse(error, "Server log");
  }
};

/** DELETE /api/server-log: empty the log, in memory and on disk. The console's own log keeps its lines. */
export const DELETE: APIRoute = async ({ request, locals }) => {
  try {
    const authResult = await requireAuthenticatedUserId({ request, locals });
    if ("response" in authResult) return authResult.response;
    if (!(await isInstanceOwner(authResult.userId))) return ownerOnlyResponse(SERVER_LOG_OWNER_MESSAGE);

    clearServerLog(`User ${authResult.userId}`);
    return jsonResponse({ data: { success: true } });
  } catch (error) {
    return createSecureErrorResponse(error, "Clear server log");
  }
};

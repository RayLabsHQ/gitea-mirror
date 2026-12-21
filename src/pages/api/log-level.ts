import type { APIRoute } from "astro";
import { z } from "zod";
import { requireAuthenticatedUserId } from "@/lib/auth-guards";
import { isInstanceOwner, ownerOnlyResponse, SERVER_LOG_OWNER_MESSAGE } from "@/lib/instance-owner";
import { createSecureErrorResponse, jsonResponse } from "@/lib/utils";
import { chooseLogLevel, logLevelStatus } from "@/lib/log-level";

// The level is the server's, not the account's: it applies to the whole log
// until the server restarts, and LOG_LEVEL decides again after that (#717).
// So only the instance owner picks it, like they alone can read the log.

/** The level the log is written at, and what LOG_LEVEL asked for. */
export const GET: APIRoute = async ({ request, locals }) => {
  try {
    const authResult = await requireAuthenticatedUserId({ request, locals });
    if ("response" in authResult) return authResult.response;
    if (!(await isInstanceOwner(authResult.userId))) return ownerOnlyResponse(SERVER_LOG_OWNER_MESSAGE);
    return jsonResponse({ data: logLevelStatus() });
  } catch (error) {
    return createSecureErrorResponse(error, "Log level");
  }
};

const chooseSchema = z.object({
  // null goes back to what LOG_LEVEL gives.
  level: z.enum(["debug", "info", "warn", "error"]).nullable(),
});

/** Write the log at another level until the server restarts. */
export const POST: APIRoute = async ({ request, locals }) => {
  try {
    const authResult = await requireAuthenticatedUserId({ request, locals });
    if ("response" in authResult) return authResult.response;
    if (!(await isInstanceOwner(authResult.userId))) return ownerOnlyResponse(SERVER_LOG_OWNER_MESSAGE);

    const parsed = chooseSchema.safeParse(await request.json().catch(() => undefined));
    if (!parsed.success) {
      return jsonResponse({
        data: { success: false, error: 'Send { "level": "debug" | "info" | "warn" | "error" | null }.' },
        status: 400,
      });
    }
    return jsonResponse({ data: chooseLogLevel(parsed.data.level, `User ${authResult.userId}`) });
  } catch (error) {
    return createSecureErrorResponse(error, "Log level");
  }
};

import type { APIRoute } from "astro";
import { z } from "zod";
import { createSecureErrorResponse } from "@/lib/utils";
import { requireAuth } from "@/lib/utils/auth-helpers";
import { startStorageRefresh } from "@/lib/storage-refresh";

const bodySchema = z
  .object({
    /** Also remove the copies of uploads larger than the size limit for copies (#777). */
    removeCopiesOverLimit: z.boolean().optional(),
  })
  .strict();

/**
 * Refresh sizes: measure every mirror on the destination now. Starts a run in
 * the background, or reports the one already running, and answers with its
 * progress; GET /api/storage keeps reporting it until it ends. Only the
 * destination is read, except that `{ "removeCopiesOverLimit": true }` also
 * removes the copies of uploads over the size limit, checking each one's
 * original link on the source first.
 */
export const POST: APIRoute = async (context) => {
  try {
    const { user, response } = await requireAuth(context);
    if (response) return response;

    const raw = await context.request.text();
    let input: unknown = {};
    try {
      input = raw.trim() ? JSON.parse(raw) : {};
    } catch {
      input = null;
    }
    const parsed = bodySchema.safeParse(input);
    if (!parsed.success) {
      return new Response(JSON.stringify({ success: false, error: "The body must be empty or { \"removeCopiesOverLimit\": true }" }), {
        status: 400,
        headers: { "Content-Type": "application/json" },
      });
    }

    const result = await startStorageRefresh(user!.id, parsed.data);
    if (!result.ok) {
      return new Response(JSON.stringify({ success: false, error: result.error }), {
        status: result.status,
        headers: { "Content-Type": "application/json" },
      });
    }

    return new Response(JSON.stringify({ success: true, refresh: result.progress }), {
      status: 202,
      headers: { "Content-Type": "application/json" },
    });
  } catch (error) {
    return createSecureErrorResponse(error, "refresh storage sizes", 500);
  }
};

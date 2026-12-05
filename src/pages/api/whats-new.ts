import type { APIRoute } from "astro";
import { eq } from "drizzle-orm";
import { db, users } from "@/lib/db";
import { requireAuthenticatedUserId } from "@/lib/auth-guards";
import { createSecureErrorResponse, jsonResponse } from "@/lib/utils";
import { appVersion, knownAppVersion } from "@/lib/app-version";
import { loadReleases, whatsNewFor } from "@/lib/release-notes";
import { releaseNotesFiles } from "@/lib/release-notes-files";

const releases = loadReleases(releaseNotesFiles);

/** The releases this account has not seen yet, and the latest ones for the menu entry. */
export const GET: APIRoute = async ({ request, locals }) => {
  try {
    const authResult = await requireAuthenticatedUserId({ request, locals });
    if ("response" in authResult) return authResult.response;

    const [row] = await db
      .select({ lastSeenVersion: users.lastSeenVersion })
      .from(users)
      .where(eq(users.id, authResult.userId))
      .limit(1);
    return jsonResponse({
      data: whatsNewFor({ releases, current: appVersion(), lastSeen: row?.lastSeenVersion ?? null }),
    });
  } catch (error) {
    return createSecureErrorResponse(error, "What's new");
  }
};

/** The account has seen the running version's notes. */
export const POST: APIRoute = async ({ request, locals }) => {
  try {
    const authResult = await requireAuthenticatedUserId({ request, locals });
    if ("response" in authResult) return authResult.response;

    const version = knownAppVersion();
    if (version) {
      await db.update(users).set({ lastSeenVersion: version }).where(eq(users.id, authResult.userId));
    }
    return jsonResponse({ data: { lastSeenVersion: version } });
  } catch (error) {
    return createSecureErrorResponse(error, "What's new");
  }
};

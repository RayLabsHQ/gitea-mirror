import type { APIRoute } from "astro";
import { eq } from "drizzle-orm";
import { z } from "zod";
import { db, users } from "@/lib/db";
import { requireAuthenticatedUserId } from "@/lib/auth-guards";
import { createSecureErrorResponse, jsonResponse } from "@/lib/utils";
import { createGitHubClient } from "@/lib/github";
import { isGitHubAppCredential } from "@/lib/github-app-credentials";
import { decryptSourceToken, listSources, resolveGitHubApiBaseUrl } from "@/lib/sources";
import { GITHUB_LOGIN, bannerMinimized, bannerVisible, checkSponsorship, quietCheckDue, type GraphQL } from "@/lib/supporter";

const actionSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("snooze") }),
  z.object({ action: z.literal("hide") }),
  z.object({
    action: z.literal("check"),
    login: z.string().trim().regex(GITHUB_LOGIN).optional(),
    // The one check the app makes on its own, the first time the banner is due.
    quiet: z.boolean().optional(),
  }),
]);

/**
 * The account's tokens for github.com, where sponsorships live. GitHub App
 * installations act as the app, not a person, and Enterprise Server has no
 * sponsors, so neither can answer.
 */
async function githubTokens(userId: string): Promise<string[]> {
  const tokens = new Set<string>();
  for (const source of await listSources(userId)) {
    if (source.provider !== "github" || resolveGitHubApiBaseUrl(source.url)) continue;
    let token = "";
    try {
      token = decryptSourceToken(source.token);
    } catch {
      continue;
    }
    if (token && !isGitHubAppCredential(token)) tokens.add(token);
  }
  return [...tokens];
}

async function supporterRow(userId: string) {
  const [row] = await db
    .select({
      createdAt: users.createdAt,
      supporterSince: users.supporterSince,
      supporterLogin: users.supporterLogin,
      supporterSnoozedUntil: users.supporterSnoozedUntil,
      supporterCheckedAt: users.supporterCheckedAt,
    })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);
  return row;
}

/**
 * Whether to show the banner or the link in its place, and the supporter mark. quietCheck asks the
 * page to run the one check the app makes on its own before the banner
 * shows, so a past sponsor is thanked instead of asked.
 */
export const GET: APIRoute = async ({ request, locals }) => {
  try {
    const authResult = await requireAuthenticatedUserId({ request, locals });
    if ("response" in authResult) return authResult.response;

    const row = await supporterRow(authResult.userId);
    if (!row) return jsonResponse({ data: { error: "Account not found" }, status: 404 });
    const banner = bannerVisible(row);
    const minimized = bannerMinimized(row);
    const canCheck = banner || minimized ? (await githubTokens(authResult.userId)).length > 0 : false;
    const quietCheck = quietCheckDue(row, canCheck);
    return jsonResponse({
      data: {
        banner: banner && !quietCheck,
        minimized,
        quietCheck,
        supporter: row.supporterSince ? { login: row.supporterLogin, since: row.supporterSince } : null,
        canCheck,
      },
    });
  } catch (error) {
    return createSecureErrorResponse(error, "supporter status");
  }
};

/**
 * snooze: "Not now". hide: "I've sponsored" with no token to check, taken
 * on trust. check: asks GitHub, with `login` for another account.
 */
export const POST: APIRoute = async ({ request, locals }) => {
  try {
    const authResult = await requireAuthenticatedUserId({ request, locals });
    if ("response" in authResult) return authResult.response;
    const userId = authResult.userId;

    const parsed = actionSchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) return jsonResponse({ data: { error: "Invalid request" }, status: 400 });
    const body = parsed.data;

    if (body.action === "snooze") {
      await db.update(users).set({ supporterSnoozedUntil: new Date() }).where(eq(users.id, userId));
      return jsonResponse({ data: { minimized: true } });
    }

    if (body.action === "hide") {
      await db.update(users).set({ supporterSince: new Date(), supporterLogin: null }).where(eq(users.id, userId));
      return jsonResponse({ data: { hidden: true } });
    }

    if (body.quiet) {
      const row = await supporterRow(userId);
      if (!row || row.supporterCheckedAt || !bannerVisible(row)) return jsonResponse({ data: { result: "skipped" } });
    }
    const clients: GraphQL[] = (await githubTokens(userId)).map((token) => {
      const octokit = createGitHubClient(token, userId);
      return (query, variables) => octokit.graphql(query, variables);
    });
    if (clients.length === 0) {
      return jsonResponse({ data: { error: "No GitHub token is saved to check with" }, status: 409 });
    }
    // Recorded before asking, so a failing token cannot make every page ask again.
    await db.update(users).set({ supporterCheckedAt: new Date() }).where(eq(users.id, userId));
    const result = await checkSponsorship({ clients, login: body.login });
    if (result.result === "found") {
      await db
        .update(users)
        .set({ supporterSince: new Date(), supporterLogin: result.login })
        .where(eq(users.id, userId));
      console.log(`[Supporter] Found a sponsorship from @${result.login}${body.quiet ? " on the first check" : ""}`);
    }
    return jsonResponse({ data: result });
  } catch (error) {
    return createSecureErrorResponse(error, "supporter check");
  }
};

import type { APIRoute } from "astro";
import { db, repositories, organizations, configs } from "@/lib/db";
import { eq, count, and, sql, or, isNotNull } from "drizzle-orm";
import { jsonResponse, createSecureErrorResponse } from "@/lib/utils";
import { DASHBOARD_LIST_LIMIT, type DashboardApiResponse } from "@/types/dashboard";
import { parseActivityFilter } from "@/lib/activity-filter";
import { listRows } from "@/lib/activity-log";
import { requireAuthenticatedUserId } from "@/lib/auth-guards";

export const GET: APIRoute = async ({ request, locals }) => {
  try {
    const authResult = await requireAuthenticatedUserId({ request, locals });
    if ("response" in authResult) return authResult.response;
    const userId = authResult.userId;

    const [
      userRepos,
      userOrgs,
      activityPage,
      [userConfig],
      [{ value: repoCount }],
      [{ value: orgCount }],
      [{ value: mirroredCount }],
      [latestMirrored],
    ] = await Promise.all([
      db
        .select()
        .from(repositories)
        .where(eq(repositories.userId, userId))
        .orderBy(sql`${repositories.updatedAt} DESC`)
        .limit(DASHBOARD_LIST_LIMIT),
      db
        .select()
        .from(organizations)
        .where(eq(organizations.userId, userId))
        .orderBy(sql`${organizations.updatedAt} DESC`)
        .limit(10), // not really needed in the frontend but just in case
      // The Activity Log's own rows, so a run is one of them here too.
      listRows(userId, parseActivityFilter({}), { limit: DASHBOARD_LIST_LIMIT }),
      db
        .select()
        .from(configs)
        .where(eq(configs.userId, userId))
        .orderBy(sql`${configs.isActive} DESC`, sql`${configs.updatedAt} DESC`)
        .limit(1),
      db
        .select({ value: count() })
        .from(repositories)
        .where(eq(repositories.userId, userId)),
      db
        .select({ value: count() })
        .from(organizations)
        .where(eq(organizations.userId, userId)),
      db
        .select({ value: count() })
        .from(repositories)
        .where(
          and(
            eq(repositories.userId, userId),
            or(
              eq(repositories.status, "mirrored"),
              eq(repositories.status, "synced")
            )
          )
        ),
      db
        .select({ lastMirrored: repositories.lastMirrored })
        .from(repositories)
        .where(and(eq(repositories.userId, userId), isNotNull(repositories.lastMirrored)))
        .orderBy(sql`${repositories.lastMirrored} DESC`)
        .limit(1),
    ]);

    const scheduledRun = userConfig?.scheduleConfig.lastRun;
    const lastSync = latestMirrored?.lastMirrored && scheduledRun
      ? new Date(Math.max(+latestMirrored.lastMirrored, +new Date(scheduledRun)))
      : latestMirrored?.lastMirrored ?? scheduledRun ?? null;

    const successResponse: DashboardApiResponse = {
      success: true,
      message: "Dashboard data loaded successfully",
      repoCount: repoCount ?? 0,
      orgCount: orgCount ?? 0,
      mirroredCount: mirroredCount ?? 0,
      repositories: userRepos,
      organizations: userOrgs,
      activities: activityPage.activities,
      lastSync,
    };

    return jsonResponse({ data: successResponse });
  } catch (error) {
    return createSecureErrorResponse(error, "dashboard data fetch", 500);
  }
};

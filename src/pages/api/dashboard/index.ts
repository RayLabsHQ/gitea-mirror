import type { APIRoute } from "astro";
import { db, repositories, organizations, configs } from "@/lib/db";
import { eq, count, and, sql, isNotNull, notInArray } from "drizzle-orm";
import { jsonResponse, createSecureErrorResponse } from "@/lib/utils";
import { DASHBOARD_LIST_LIMIT, type DashboardApiResponse } from "@/types/dashboard";
import { parseActivityFilter } from "@/lib/activity-filter";
import { listRows } from "@/lib/activity-log";
import { requireAuthenticatedUserId } from "@/lib/auth-guards";
import { PUSH_DESTINATION_KINDS } from "@/lib/destination-kinds";
import { MIRROR_EXISTS_STATUSES } from "@/lib/repository-storage";
import { normalizeSourceProviderKind, type SourceProviderKind } from "@/lib/source-providers/kinds";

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
      repoCounts,
      [{ value: orgCount }],
      [latestMirrored],
      [stored],
    ] = await Promise.all([
      db
        .select()
        .from(repositories)
        .where(eq(repositories.userId, userId))
        // What failed first, then the latest.
        .orderBy(sql`${repositories.status} = 'failed' DESC`, sql`${repositories.updatedAt} DESC`)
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
        .select({ provider: repositories.sourceProvider, status: repositories.status, value: count() })
        .from(repositories)
        .where(eq(repositories.userId, userId))
        .groupBy(repositories.sourceProvider, repositories.status),
      db
        .select({ value: count() })
        .from(organizations)
        .where(eq(organizations.userId, userId)),
      db
        .select({ lastMirrored: repositories.lastMirrored })
        .from(repositories)
        .where(and(eq(repositories.userId, userId), isNotNull(repositories.lastMirrored)))
        .orderBy(sql`${repositories.lastMirrored} DESC`)
        .limit(1),
      // The Storage page's totals. GitHub and GitLab destinations are not measured.
      db
        .select({
          destinationSize: sql<number>`coalesce(sum(${repositories.destinationSize}), 0)`,
          releaseAssetsSize: sql<number>`coalesce(sum(${repositories.releaseAssetsSize}), 0)`,
          containerImagesSize: sql<number>`coalesce(sum(${repositories.containerImagesSize}), 0)`,
          issueAttachmentsSize: sql<number>`coalesce(sum(${repositories.issueAttachmentsSize}), 0)`,
        })
        .from(repositories)
        .where(and(eq(repositories.userId, userId), notInArray(repositories.destinationProvider, [...PUSH_DESTINATION_KINDS]))),
    ]);

    let repoCount = 0;
    let mirroredCount = 0;
    let failedCount = 0;
    let ignoredCount = 0;
    const perSource = new Map<SourceProviderKind, number>();
    for (const { provider, status, value } of repoCounts) {
      repoCount += value;
      if (MIRROR_EXISTS_STATUSES.has(status)) mirroredCount += value;
      if (status === "failed") failedCount += value;
      if (status === "ignored") ignoredCount += value;
      const kind = normalizeSourceProviderKind(provider);
      perSource.set(kind, (perSource.get(kind) ?? 0) + value);
    }

    const scheduledRun = userConfig?.scheduleConfig.lastRun;
    const lastSync = latestMirrored?.lastMirrored && scheduledRun
      ? new Date(Math.max(+latestMirrored.lastMirrored, +new Date(scheduledRun)))
      : latestMirrored?.lastMirrored ?? scheduledRun ?? null;

    const schedule = userConfig?.scheduleConfig;

    const successResponse: DashboardApiResponse = {
      success: true,
      message: "Dashboard data loaded successfully",
      repoCount,
      orgCount: orgCount ?? 0,
      mirroredCount,
      failedCount,
      ignoredCount,
      sources: [...perSource].map(([provider, repositories]) => ({ provider, repositories })).sort((a, b) => b.repositories - a.repositories),
      storage: stored,
      repositories: userRepos,
      organizations: userOrgs,
      activities: activityPage.activities,
      lastSync,
      nextSync: schedule?.enabled ? (schedule.nextRun ?? null) : null,
    };

    return jsonResponse({ data: successResponse });
  } catch (error) {
    return createSecureErrorResponse(error, "dashboard data fetch", 500);
  }
};

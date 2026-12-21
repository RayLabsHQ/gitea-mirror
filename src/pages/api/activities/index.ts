import type { APIRoute } from "astro";
import { z } from "zod";
import { and, eq, inArray, or, sql, type SQL } from "drizzle-orm";
import { db, mirrorJobs } from "@/lib/db";
import { createSecureErrorResponse } from "@/lib/utils";
import { activityStatusEnum } from "@/types/Repository";
import { requireAuthenticatedUserId } from "@/lib/auth-guards";
import {
  ACTIVITY_MAX_PAGE_SIZE,
  ACTIVITY_PAGE_SIZE,
  isActivityFilterActive,
  parseActivityFilter,
  type ActivityFilter,
} from "@/lib/activity-filter";
import { countLatestStatuses } from "@/lib/utils/activity-status";
import type { ActivityEntry, ActivitySummary } from "@/types/activities";

const querySchema = z.object({
  limit: z.coerce.number().int().min(1).max(ACTIVITY_MAX_PAGE_SIZE).default(ACTIVITY_PAGE_SIZE),
  // The timestamp (seconds) and rowid of the last entry of the previous page.
  before: z
    .string()
    .regex(/^\d{1,12}-\d{1,15}$/)
    .optional(),
  status: z.string().max(500).optional(),
  type: z.enum(["", "repository", "organization"]).optional(),
  name: z.string().max(500).optional(),
  q: z.string().max(200).optional(),
  repositoryId: z.string().max(200).optional(),
  summary: z.enum(["0", "1"]).optional(),
});

function escapeLike(text: string): string {
  return text.replace(/[\\%_]/g, (char) => `\\${char}`);
}

function filterConditions(userId: string, filter: ActivityFilter, repositoryId?: string): SQL[] {
  const conditions: SQL[] = [eq(mirrorJobs.userId, userId)];
  if (filter.statuses.length > 0) {
    conditions.push(
      inArray(mirrorJobs.status, filter.statuses as (typeof mirrorJobs.$inferSelect)["status"][]),
    );
  }
  if (filter.type === "repository") {
    conditions.push(sql`coalesce(${mirrorJobs.repositoryId}, '') <> ''`);
  } else if (filter.type === "organization") {
    conditions.push(sql`coalesce(${mirrorJobs.organizationId}, '') <> ''`);
  }
  if (filter.name) {
    conditions.push(
      or(eq(mirrorJobs.repositoryName, filter.name), eq(mirrorJobs.organizationName, filter.name))!,
    );
  }
  for (const term of filter.terms) {
    // LIKE ignores case for ASCII, as the page's own matching does.
    const pattern = `%${escapeLike(term)}%`;
    conditions.push(sql`(
      ${mirrorJobs.message} LIKE ${pattern} ESCAPE '\\'
      OR ${mirrorJobs.details} LIKE ${pattern} ESCAPE '\\'
      OR ${mirrorJobs.repositoryName} LIKE ${pattern} ESCAPE '\\'
      OR ${mirrorJobs.organizationName} LIKE ${pattern} ESCAPE '\\'
    )`);
  }
  if (repositoryId) conditions.push(eq(mirrorJobs.repositoryId, repositoryId));
  return conditions;
}

async function activitySummary(
  userId: string,
  filter: ActivityFilter,
  conditions: SQL[],
): Promise<ActivitySummary> {
  const statusRows = await db
    .select({ status: mirrorJobs.status, count: sql<number>`count(*)` })
    .from(mirrorJobs)
    .where(eq(mirrorJobs.userId, userId))
    .groupBy(mirrorJobs.status);
  const statusCounts: Record<string, number> = {};
  let total = 0;
  for (const row of statusRows) {
    statusCounts[row.status] = row.count;
    total += row.count;
  }

  // The chips show each repository's or organization's current state, which
  // is decided by its events of the newest second (see activity-status.ts).
  // Only those reach JavaScript. Restoring a snapshot (#810) says nothing about
  // the mirror it came from, so it does not count as its state.
  const subject = sql`coalesce(
    nullif(${mirrorJobs.repositoryId}, ''), nullif(${mirrorJobs.organizationId}, ''),
    nullif(${mirrorJobs.repositoryName}, ''), nullif(${mirrorJobs.organizationName}, '')
  )`;
  const newestRows = db.all<{
    status: string;
    ts: number;
    repositoryId: string | null;
    organizationId: string | null;
    repositoryName: string | null;
    organizationName: string | null;
  }>(sql`
    SELECT status, ts, repositoryId, organizationId, repositoryName, organizationName FROM (
      SELECT ${mirrorJobs.status} AS status, ${mirrorJobs.timestamp} AS ts, ${mirrorJobs}.rowid AS rid,
        ${mirrorJobs.repositoryId} AS repositoryId, ${mirrorJobs.organizationId} AS organizationId,
        ${mirrorJobs.repositoryName} AS repositoryName, ${mirrorJobs.organizationName} AS organizationName,
        max(${mirrorJobs.timestamp}) OVER (PARTITION BY ${subject}) AS newest
      FROM ${mirrorJobs}
      WHERE ${mirrorJobs.userId} = ${userId} AND ${mirrorJobs.jobType} <> 'restore'
    )
    WHERE ts = newest
    ORDER BY ts DESC, rid DESC
  `);
  const latestStatusCounts = Object.fromEntries(
    countLatestStatuses(newestRows.map((row) => ({ ...row, timestamp: row.ts * 1000 }))),
  );

  const nameRows = db.all<{ name: string }>(sql`
    SELECT ${mirrorJobs.repositoryName} AS name FROM ${mirrorJobs}
    WHERE ${mirrorJobs.userId} = ${userId} AND ${mirrorJobs.repositoryName} <> ''
    UNION
    SELECT ${mirrorJobs.organizationName} FROM ${mirrorJobs}
    WHERE ${mirrorJobs.userId} = ${userId} AND ${mirrorJobs.organizationName} <> ''
  `);

  let matching = total;
  if (isActivityFilterActive(filter)) {
    const [row] = await db
      .select({ count: sql<number>`count(*)` })
      .from(mirrorJobs)
      .where(and(...conditions));
    matching = row?.count ?? 0;
  }

  return {
    total,
    matching,
    statusCounts,
    latestStatusCounts,
    names: nameRows.map((row) => row.name),
  };
}

/**
 * GET /api/activities: the activity log, newest first, a page at a time.
 * Filters and search apply on the server, so they cover the whole log.
 */
export const GET: APIRoute = async ({ request, locals }) => {
  try {
    const authResult = await requireAuthenticatedUserId({ request, locals });
    if ("response" in authResult) return authResult.response;
    const userId = authResult.userId;

    const parsed = querySchema.safeParse(Object.fromEntries(new URL(request.url).searchParams));
    if (!parsed.success) {
      return new Response(
        JSON.stringify({ success: false, error: "Invalid activity query", issues: parsed.error.issues }),
        { status: 400, headers: { "Content-Type": "application/json" } },
      );
    }
    const query = parsed.data;
    const filter = parseActivityFilter(query);
    const conditions = filterConditions(userId, filter, query.repositoryId);

    const pageConditions = [...conditions];
    if (query.before) {
      const [seconds, rowid] = query.before.split("-").map(Number);
      // Timestamps are stored to the second; rowid keeps events written in
      // the same second newest first too (#454).
      pageConditions.push(sql`(${mirrorJobs.timestamp}, ${mirrorJobs}.rowid) < (${seconds}, ${rowid})`);
    }

    const rows = await db
      .select({
        id: mirrorJobs.id,
        userId: mirrorJobs.userId,
        repositoryId: mirrorJobs.repositoryId,
        repositoryName: mirrorJobs.repositoryName,
        organizationId: mirrorJobs.organizationId,
        organizationName: mirrorJobs.organizationName,
        details: mirrorJobs.details,
        status: mirrorJobs.status,
        message: mirrorJobs.message,
        timestamp: mirrorJobs.timestamp,
        jobType: mirrorJobs.jobType,
        batchId: mirrorJobs.batchId,
        totalItems: mirrorJobs.totalItems,
        completedItems: mirrorJobs.completedItems,
        inProgress: mirrorJobs.inProgress,
        startedAt: mirrorJobs.startedAt,
        completedAt: mirrorJobs.completedAt,
        lastCheckpoint: mirrorJobs.lastCheckpoint,
        cursorSeconds: sql<number>`${mirrorJobs.timestamp}`,
        cursorRowid: sql<number>`${mirrorJobs}.rowid`,
      })
      .from(mirrorJobs)
      .where(and(...pageConditions))
      .orderBy(sql`${mirrorJobs.timestamp} DESC, ${mirrorJobs}.rowid DESC`)
      .limit(query.limit + 1);

    const page = rows.slice(0, query.limit);
    const last = page.at(-1);
    const nextCursor =
      rows.length > query.limit && last ? `${last.cursorSeconds}-${last.cursorRowid}` : null;

    const activities: ActivityEntry[] = page.map((job) => ({
      id: job.id,
      userId: job.userId,
      repositoryId: job.repositoryId ?? undefined,
      repositoryName: job.repositoryName ?? undefined,
      organizationId: job.organizationId ?? undefined,
      organizationName: job.organizationName ?? undefined,
      // Job/activity statuses include the activity-only "warning" (see mirrorJobSchema).
      // repoStatusEnum only covers repository statuses, so parsing "warning" with
      // it threw a ZodError and turned the whole feed into a 500.
      status: activityStatusEnum.parse(job.status),
      details: job.details ?? undefined,
      message: job.message,
      timestamp: job.timestamp,
      jobType: job.jobType,
      batchId: job.batchId ?? undefined,
      totalItems: job.totalItems ?? undefined,
      completedItems: job.completedItems,
      inProgress: job.inProgress,
      startedAt: job.startedAt ?? undefined,
      completedAt: job.completedAt ?? undefined,
      lastCheckpoint: job.lastCheckpoint ?? undefined,
    }));

    // The first page carries the counts unless asked not to.
    const summary =
      !query.before && query.summary !== "0"
        ? await activitySummary(userId, filter, conditions)
        : undefined;

    return new Response(
      JSON.stringify({
        success: true,
        message: "Mirror job activities retrieved successfully.",
        activities,
        nextCursor,
        ...(summary ? { summary } : {}),
      }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  } catch (error) {
    return createSecureErrorResponse(error, "activities fetch", 500);
  }
};

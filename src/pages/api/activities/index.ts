import type { APIRoute } from "astro";
import { z } from "zod";
import { and, eq, sql, type SQL } from "drizzle-orm";
import { db, mirrorJobs } from "@/lib/db";
import { createSecureErrorResponse } from "@/lib/utils";
import { requireAuthenticatedUserId } from "@/lib/auth-guards";
import { isInstanceOwner } from "@/lib/instance-owner";
import {
  ACTIVITY_MAX_PAGE_SIZE,
  ACTIVITY_PAGE_SIZE,
  ACTIVITY_PERIOD_SECONDS,
  parseActivityFilter,
  type ActivityPeriod,
} from "@/lib/activity-filter";
import { ACTIVITY_KIND_GROUPS, type ActivityKindGroup } from "@/lib/activity-kinds";
import { entryConditions, listEntries, listRows, searchLog, summarizeRows } from "@/lib/activity-log";
import { countLatestStatuses } from "@/lib/utils/activity-status";
import type { ActivityApiResponse, ActivityRowsResponse, ActivitySummary } from "@/types/activities";

const KIND_GROUPS = Object.keys(ACTIVITY_KIND_GROUPS) as [ActivityKindGroup, ...ActivityKindGroup[]];
const PERIODS = Object.keys(ACTIVITY_PERIOD_SECONDS) as [ActivityPeriod, ...ActivityPeriod[]];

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
  kind: z.enum(["", ...KIND_GROUPS]).optional(),
  period: z.enum(["", ...PERIODS]).optional(),
  problems: z.enum(["", "0", "1"]).optional(),
  // "runs" gives a run one row that counts its repositories, as the page
  // shows it. The entries inside one are read with `run`.
  view: z.enum(["", "runs"]).optional(),
  run: z.string().max(200).optional(),
});

/** The counts that go with the plain list. The first condition is the user. */
async function activitySummary(
  userId: string,
  conditions: SQL[],
  terms: string[],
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

  // Each repository's or organization's current state is decided by its events of the newest second (see activity-status.ts).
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
  if (conditions.length > 1) {
    const [row] = await db
      .select({ count: sql<number>`count(*)` })
      .from(mirrorJobs)
      .where(and(...conditions));
    matching = row?.count ?? 0;
  }

  return {
    total,
    matching,
    similar: matching > 0 && searchLog(userId, terms).similar,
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
    const page = { limit: query.limit, before: query.before };
    // The first page carries the counts unless asked not to.
    const withSummary = !query.before && query.summary !== "0";

    let body: Omit<ActivityApiResponse, "success" | "message"> | Omit<ActivityRowsResponse, "success" | "message">;
    if (query.view === "runs") {
      body = {
        ...(await listRows(userId, filter, page)),
        ...(withSummary ? { summary: { ...(await summarizeRows(userId, filter)), canReadServerLog: await isInstanceOwner(userId) } } : {}),
      };
    } else {
      const conditions = entryConditions(userId, filter, { repositoryId: query.repositoryId, runId: query.run });
      body = {
        ...(await listEntries(conditions, page)),
        ...(withSummary ? { summary: await activitySummary(userId, conditions, filter.terms) } : {}),
      };
    }

    return new Response(
      JSON.stringify({
        success: true,
        message: "Mirror job activities retrieved successfully.",
        ...body,
      }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  } catch (error) {
    return createSecureErrorResponse(error, "activities fetch", 500);
  }
};

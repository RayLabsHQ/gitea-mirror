/**
 * Reads the Activity Log.
 *
 * `listEntries` is the plain list: every entry on its own, newest first.
 * `listRows` is what the page shows: a run is one row that counts its
 * repositories, and `entries of a run` are read with `listEntries({ runId })`
 * when it is opened.
 */
import { and, eq, inArray, notInArray, or, sql, type SQL } from "drizzle-orm";
import { db, mirrorJobs, organizations, repositories } from "@/lib/db";
import {
  ACTIVITY_KIND_GROUPS,
  PROBLEM_STATUSES,
  STARTED_STATUSES,
  type ActivityKind,
  type ActivityKindGroup,
} from "@/lib/activity-kinds";
import { ACTIVITY_PERIOD_SECONDS, type ActivityFilter } from "@/lib/activity-filter";
import { activeActivityRuns, isActivityRunActive, isActivityRunWaiting } from "@/lib/activity-run";
import { nameFinder } from "@/lib/fuzzy-search";
import { passProgressOf } from "@/lib/pass-progress";
import { activityStatusEnum } from "@/types/Repository";
import type { ActivityEntry, ActivityRow, ActivityRowsSummary, ActivityRunSummary } from "@/types/activities";

const MAX_FAILED_NAMES = 3;

function escapeLike(text: string): string {
  return text.replace(/[\\%_]/g, (char) => `\\${char}`);
}

/**
 * The words of the search, each somewhere in the entry or in the name of the
 * repository or organization it is about. Names are searched as on the other
 * pages, so "apigateway" finds api-gateway, and one that only comes close
 * counts when nothing in the whole log has the words. That looks past the
 * other filters: they must not change what a search means.
 */
export function searchLog(userId: string, terms: string[]): { conditions: SQL[]; similar: boolean } {
  if (terms.length === 0) return { conditions: [], similar: false };
  const findRepositories = nameFinder(
    db.select({ id: repositories.id, name: repositories.fullName }).from(repositories).where(eq(repositories.userId, userId)).all(),
    ({ name }) => name,
  );
  const findOrganizations = nameFinder(
    db.select({ id: organizations.id, name: organizations.name }).from(organizations).where(eq(organizations.userId, userId)).all(),
    ({ name }) => name,
  );
  const conditions = (similar: boolean) =>
    terms.map((term) => {
      // LIKE ignores case for ASCII.
      const pattern = `%${escapeLike(term)}%`;
      const ids = (found: { id: string }[]) => sql`(SELECT value FROM json_each(${JSON.stringify(found.map(({ id }) => id))}))`;
      return sql`(
        ${mirrorJobs.message} LIKE ${pattern} ESCAPE '\\'
        OR ${mirrorJobs.details} LIKE ${pattern} ESCAPE '\\'
        OR ${mirrorJobs.repositoryName} LIKE ${pattern} ESCAPE '\\'
        OR ${mirrorJobs.organizationName} LIKE ${pattern} ESCAPE '\\'
        OR ${mirrorJobs.repositoryId} IN ${ids(findRepositories([term], similar))}
        OR ${mirrorJobs.organizationId} IN ${ids(findOrganizations([term], similar))}
      )`;
    });

  const exact = conditions(false);
  const found = db
    .select({ id: mirrorJobs.id })
    .from(mirrorJobs)
    .where(and(eq(mirrorJobs.userId, userId), ...exact))
    .limit(1)
    .all();
  return found.length > 0 ? { conditions: exact, similar: false } : { conditions: conditions(true), similar: true };
}

/** Entries about the repository or organization called `name`, short or with its owner. */
function nameCondition(userId: string, name: string): SQL {
  const owned = db
    .select({ id: repositories.id })
    .from(repositories)
    .where(and(eq(repositories.userId, userId), eq(repositories.fullName, name)));
  return or(
    eq(mirrorJobs.repositoryName, name),
    eq(mirrorJobs.organizationName, name),
    inArray(mirrorJobs.repositoryId, owned),
  )!;
}

function kindCondition(group: ActivityKindGroup): SQL {
  return inArray(mirrorJobs.kind, [...ACTIVITY_KIND_GROUPS[group]] as ActivityKind[]);
}

function periodCondition(filter: ActivityFilter): SQL[] {
  if (!filter.period) return [];
  return [sql`${mirrorJobs.timestamp} >= ${Math.floor(Date.now() / 1000) - ACTIVITY_PERIOD_SECONDS[filter.period]}`];
}

function statusCondition(statuses: readonly string[]): SQL {
  return inArray(mirrorJobs.status, statuses as (typeof mirrorJobs.$inferSelect)["status"][]);
}

/** The conditions of the plain list. */
export function entryConditions(
  userId: string,
  filter: ActivityFilter,
  only: { repositoryId?: string; runId?: string } = {},
): SQL[] {
  const conditions: SQL[] = [eq(mirrorJobs.userId, userId)];
  if (filter.statuses.length > 0) conditions.push(statusCondition(filter.statuses));
  if (filter.type === "repository") {
    conditions.push(sql`coalesce(${mirrorJobs.repositoryId}, '') <> ''`);
  } else if (filter.type === "organization") {
    conditions.push(sql`coalesce(${mirrorJobs.organizationId}, '') <> ''`);
  }
  if (filter.name) conditions.push(nameCondition(userId, filter.name));
  if (filter.kind) conditions.push(kindCondition(filter.kind));
  if (filter.problems) conditions.push(statusCondition(PROBLEM_STATUSES));
  conditions.push(...periodCondition(filter), ...searchLog(userId, filter.terms).conditions);
  if (only.repositoryId) conditions.push(eq(mirrorJobs.repositoryId, only.repositoryId));
  if (only.runId) conditions.push(eq(mirrorJobs.batchId, only.runId));
  return conditions;
}

/** Entries that only say work started inside a run: the run itself shows that. */
const startedInRun = sql`(${mirrorJobs.batchId} IS NOT NULL AND ${statusCondition(STARTED_STATUSES)})`;

/**
 * The conditions of the page's rows, without the Problems switch.
 *
 * Normally a row is a run, or an entry that belongs to none. A sync held back
 * by a force push waits for the user, so it has its own row even when a run
 * came across it. Asked for one repository, or for something runs do along
 * the way such as snapshots, the entries themselves are the answer.
 */
function rowConditions(userId: string, filter: ActivityFilter, search: SQL[]): SQL[] {
  const conditions: SQL[] = [eq(mirrorJobs.userId, userId), ...periodCondition(filter)];
  const inRuns = !!filter.name || (!!filter.kind && filter.kind !== "sync" && filter.kind !== "mirror");
  if (filter.kind) conditions.push(kindCondition(filter.kind));

  if (inRuns) {
    conditions.push(sql`NOT ${startedInRun}`);
    if (filter.name) {
      conditions.push(nameCondition(userId, filter.name));
      // An organization's own run already has a row, with the same words.
      conditions.push(sql`(${mirrorJobs.organizationId} IS NULL OR NOT EXISTS (
        SELECT 1 FROM mirror_jobs AS run
        WHERE run.id = ${mirrorJobs.batchId} AND run.organization_id = ${mirrorJobs.organizationId}
      ))`);
    }
    conditions.push(...search);
    return conditions;
  }

  // Written out for idx_mirror_jobs_user_rows, which a bound value would miss.
  conditions.push(sql`(${mirrorJobs.batchId} IS NULL OR ${mirrorJobs.status} = 'pending-approval')`);
  if (search.length > 0) {
    // A run matches with its own words or those of a repository in it.
    const text = and(...search)!;
    const runs = db
      .select({ id: mirrorJobs.batchId })
      .from(mirrorJobs)
      .where(and(eq(mirrorJobs.userId, userId), sql`${mirrorJobs.batchId} IS NOT NULL`, text));
    conditions.push(or(text, inArray(mirrorJobs.id, runs))!);
  }
  return conditions;
}

/** A run still going gets its status at the end, so until then its entries tell. */
const problemCondition = sql`(
  ${statusCondition(PROBLEM_STATUSES)}
  OR (${mirrorJobs.startedAt} IS NOT NULL AND ${mirrorJobs.completedAt} IS NULL AND EXISTS (
    SELECT 1 FROM mirror_jobs AS entry WHERE entry.batch_id = mirror_jobs.id AND entry.status = 'failed'
  ))
)`;

const ENTRY_COLUMNS = {
  id: mirrorJobs.id,
  userId: mirrorJobs.userId,
  repositoryId: mirrorJobs.repositoryId,
  repositoryName: mirrorJobs.repositoryName,
  repositoryFullName: repositories.fullName,
  repositoryStatus: repositories.status,
  organizationId: mirrorJobs.organizationId,
  organizationName: mirrorJobs.organizationName,
  details: mirrorJobs.details,
  status: mirrorJobs.status,
  previousStatus: mirrorJobs.previousStatus,
  skippedItems: mirrorJobs.skippedItems,
  message: mirrorJobs.message,
  timestamp: mirrorJobs.timestamp,
  jobType: mirrorJobs.jobType,
  kind: mirrorJobs.kind,
  trigger: mirrorJobs.trigger,
  batchId: mirrorJobs.batchId,
  totalItems: mirrorJobs.totalItems,
  completedItems: mirrorJobs.completedItems,
  inProgress: mirrorJobs.inProgress,
  startedAt: mirrorJobs.startedAt,
  completedAt: mirrorJobs.completedAt,
  lastCheckpoint: mirrorJobs.lastCheckpoint,
  cursorSeconds: sql<number>`${mirrorJobs.timestamp}`,
  cursorRowid: sql<number>`${mirrorJobs}.rowid`,
};

export interface Page<T> {
  activities: T[];
  nextCursor: string | null;
}

/** One page, newest first. `before` is the `nextCursor` of the page above it. */
export async function listEntries(
  conditions: SQL[],
  { limit, before }: { limit: number; before?: string },
): Promise<Page<ActivityEntry>> {
  const where = [...conditions];
  if (before) {
    const [seconds, rowid] = before.split("-").map(Number);
    // Timestamps are stored to the second; rowid keeps events written in
    // the same second newest first too (#454).
    where.push(sql`(${mirrorJobs.timestamp}, ${mirrorJobs}.rowid) < (${seconds}, ${rowid})`);
  }

  const rows = await db
    .select(ENTRY_COLUMNS)
    .from(mirrorJobs)
    .leftJoin(repositories, eq(repositories.id, mirrorJobs.repositoryId))
    .where(and(...where))
    .orderBy(sql`${mirrorJobs.timestamp} DESC, ${mirrorJobs}.rowid DESC`)
    .limit(limit + 1);

  const page = rows.slice(0, limit);
  const last = page.at(-1);
  return {
    activities: page.map(({ cursorSeconds: _seconds, cursorRowid: _rowid, ...entry }) => ({
      ...entry,
      repositoryId: entry.repositoryId ?? undefined,
      repositoryName: entry.repositoryName ?? undefined,
      repositoryFullName: entry.repositoryFullName ?? undefined,
      repositoryStatus: entry.repositoryStatus ?? undefined,
      organizationId: entry.organizationId ?? undefined,
      organizationName: entry.organizationName ?? undefined,
      // Job/activity statuses include the activity-only "warning" (see mirrorJobSchema).
      // repoStatusEnum only covers repository statuses, so parsing "warning" with
      // it threw a ZodError and turned the whole feed into a 500.
      status: activityStatusEnum.parse(entry.status),
      previousStatus: entry.previousStatus ?? undefined,
      details: entry.details ?? undefined,
      kind: entry.kind ?? undefined,
      trigger: entry.trigger ?? undefined,
      batchId: entry.batchId ?? undefined,
      totalItems: entry.totalItems ?? undefined,
      startedAt: entry.startedAt ?? undefined,
      completedAt: entry.completedAt ?? undefined,
      lastCheckpoint: entry.lastCheckpoint ?? undefined,
      progress: (STARTED_STATUSES as readonly string[]).includes(entry.status) ? passProgressOf(entry.repositoryId, entry.batchId) : undefined,
    })),
    nextCursor: rows.length > limit && last ? `${last.cursorSeconds}-${last.cursorRowid}` : null,
  };
}

interface RunCounts {
  runId: string;
  repositories: number;
  organizations: number;
  done: number;
  failed: number;
  failedNames: string;
  warnings: number;
  pulled: number;
  unchanged: number;
  mirrored: number;
  heldBack: number;
  /** One of its repositories, for a run that has only one. */
  repositoryId: string | null;
  repositoryName: string | null;
  lastStatus: string;
  lastKind: ActivityKind | null;
  lastMessage: string;
  lastDetails: string | null;
  running: number;
}

/**
 * Count what came of each repository in these runs. Its last entry decides,
 * so a repository that failed and then worked on the second try is fine.
 */
function countRuns(runIds: string[]): Map<string, RunCounts> {
  if (runIds.length === 0) return new Map();
  const started = sql.join(STARTED_STATUSES.map((status) => sql`${status}`), sql`, `);
  const ids = sql.join(runIds.map((id) => sql`${id}`), sql`, `);
  // SQLite takes the plain columns from the row that holds the max(), so
  // `subjects` has the last entry of each repository. A window function says
  // the same and takes twice as long.
  const rows = db.all<RunCounts>(sql`
    WITH subjects AS (
      SELECT batch_id, status, kind, message, details, repository_id, repository_name,
        coalesce(nullif(repository_id, ''), nullif(repository_name, '')) AS subject,
        CASE WHEN coalesce(repository_id, repository_name, '') = '' THEN organization_id END AS organization,
        sum(status = 'warning' OR (status = 'failed' AND kind = 'snapshot')) > 0 AS warned,
        sum(in_progress) > 0 AS in_progress,
        max(timestamp * 1000000000 + rowid) AS newest
      FROM mirror_jobs
      WHERE batch_id IN (${ids})
      GROUP BY batch_id, subject, organization
    )
    SELECT batch_id AS runId,
      count(subject) AS repositories,
      count(organization) AS organizations,
      coalesce(sum(subject IS NOT NULL AND status NOT IN (${started})), 0) AS done,
      coalesce(sum(subject IS NOT NULL AND status = 'failed'), 0) AS failed,
      json_group_array(repository_name) FILTER (WHERE subject IS NOT NULL AND status = 'failed') AS failedNames,
      coalesce(sum(subject IS NOT NULL AND warned AND status <> 'failed'), 0) AS warnings,
      coalesce(sum(subject IS NOT NULL AND status = 'synced' AND kind = 'sync'), 0) AS pulled,
      coalesce(sum(subject IS NOT NULL AND status = 'synced' AND kind = 'sync-no-push'), 0) AS unchanged,
      coalesce(sum(subject IS NOT NULL AND status = 'mirrored'), 0) AS mirrored,
      coalesce(sum(subject IS NOT NULL AND status = 'pending-approval'), 0) AS heldBack,
      max(repository_id) AS repositoryId,
      max(repository_name) AS repositoryName,
      max(CASE WHEN subject IS NOT NULL THEN status END) AS lastStatus,
      max(CASE WHEN subject IS NOT NULL THEN kind END) AS lastKind,
      max(CASE WHEN subject IS NOT NULL THEN message END) AS lastMessage,
      max(CASE WHEN subject IS NOT NULL THEN details END) AS lastDetails,
      max(in_progress) AS running
    FROM subjects
    GROUP BY batch_id
  `);
  return new Map(rows.map((row) => [row.runId, row]));
}

/** The repository of runs with a single item, from the job's own list of items. */
function singleItems(runIds: string[]): Map<string, { id: string; name: string; fullName: string }> {
  if (runIds.length === 0) return new Map();
  const ids = sql.join(runIds.map((id) => sql`${id}`), sql`, `);
  const rows = db.all<{ runId: string; id: string; name: string; fullName: string }>(sql`
    SELECT job.id AS runId, repository.id AS id, repository.name AS name, repository.full_name AS fullName
    FROM mirror_jobs AS job
    JOIN repositories AS repository ON repository.id = json_extract(job.item_ids, '$[0]')
    WHERE job.id IN (${ids}) AND job.total_items = 1
  `);
  return new Map(rows.map(({ runId, ...repository }) => [runId, repository]));
}

function toRow(
  entry: ActivityEntry,
  counts: RunCounts | undefined,
  single: { id: string; name: string; fullName: string } | undefined,
): ActivityRow {
  if (entry.batchId) return entry;
  const inProgress = entry.inProgress || !!counts?.running || isActivityRunActive(entry.id);
  if (!counts && entry.totalItems == null) return { ...entry, inProgress };

  // A job that mirrors organizations counts those, and an import counts both,
  // so their repositories are the ones that have written something.
  const organizations = entry.organizationId ? 0 : (counts?.organizations ?? 0);
  const countsRepositories = !entry.organizationId && organizations === 0;
  const total = countsRepositories ? (entry.totalItems ?? counts?.repositories ?? 0) : (counts?.repositories ?? 0);
  const run: ActivityRunSummary = {
    total,
    ...(inProgress && !countsRepositories ? { totalOpen: true as const } : {}),
    ...(organizations > 0 ? { organizations } : {}),
    // The job counts every repository it is through with, also those another
    // run had already done, which write no entry.
    done: countsRepositories ? Math.max(entry.completedItems ?? 0, counts?.done ?? 0) : (counts?.done ?? 0),
    failed: counts?.failed ?? 0,
    failedNames: counts ? (JSON.parse(counts.failedNames) as string[]).slice(0, MAX_FAILED_NAMES) : [],
    warnings: counts?.warnings ?? 0,
    pulled: counts?.pulled ?? 0,
    unchanged: counts?.unchanged ?? 0,
    ...(entry.skippedItems ? { skipped: entry.skippedItems } : {}),
    mirrored: counts?.mirrored ?? 0,
    heldBack: counts?.heldBack ?? 0,
  };
  const row: ActivityRow = { ...entry, run, inProgress, ...(inProgress && isActivityRunWaiting(entry.id) ? { waiting: true as const } : {}) };
  if (total === 1 && countsRepositories) {
    row.repositoryId = single?.id ?? counts?.repositoryId ?? undefined;
    row.repositoryName = single?.name ?? counts?.repositoryName ?? undefined;
    row.repositoryFullName = single?.fullName;
    if (inProgress) row.progress = passProgressOf(row.repositoryId, entry.id);
    if (counts?.repositories === 1) {
      run.only = {
        status: activityStatusEnum.parse(counts.lastStatus),
        kind: counts.lastKind ?? undefined,
        message: counts.lastMessage,
        details: counts.lastDetails ?? undefined,
      };
    }
  }
  return row;
}

/** One page of the page's rows, newest first. */
export async function listRows(
  userId: string,
  filter: ActivityFilter,
  page: { limit: number; before?: string },
): Promise<Page<ActivityRow>> {
  const conditions = rowConditions(userId, filter, searchLog(userId, filter.terms).conditions);
  if (filter.problems) conditions.push(problemCondition);
  const { activities, nextCursor } = await listEntries(conditions, page);

  const runIds = activities.filter((entry) => !entry.batchId).map((entry) => entry.id);
  const counts = countRuns(runIds);
  const singles = singleItems(activities.filter((entry) => entry.totalItems === 1).map((entry) => entry.id));
  return {
    activities: activities.map((entry) => toRow(entry, counts.get(entry.id), singles.get(entry.id))),
    nextCursor,
  };
}

/** The numbers above the list, and the names its repository filter offers. */
export async function summarizeRows(userId: string, filter: ActivityFilter): Promise<Omit<ActivityRowsSummary, "canReadServerLog">> {
  const search = searchLog(userId, filter.terms);
  const [counts] = await db
    .select({
      all: sql<number>`count(*)`,
      problems: sql<number>`coalesce(sum(${problemCondition}), 0)`,
    })
    .from(mirrorJobs)
    .where(and(...rowConditions(userId, filter, search.conditions)));

  const names = db.all<{ name: string }>(sql`
    SELECT full_name AS name FROM repositories WHERE user_id = ${userId}
    UNION
    SELECT name FROM organizations WHERE user_id = ${userId}
    ORDER BY name COLLATE NOCASE
  `);

  const problems = counts?.problems ?? 0;
  const matching = filter.problems ? problems : (counts?.all ?? 0);
  return {
    matching,
    similar: search.similar && matching > 0,
    problems,
    names: names.map((row) => row.name),
  };
}

/**
 * Entries that can be deleted: all but the rows of runs still going and what
 * these have written so far. A job is resumed from its row after a restart
 * (#756), and without its row a run's later entries would show nowhere.
 */
export function notInRunGoingOn(userId: string): SQL {
  const jobs = db
    .select({ id: sql<string>`coalesce(${mirrorJobs.batchId}, ${mirrorJobs.id})` })
    .from(mirrorJobs)
    .where(and(eq(mirrorJobs.userId, userId), eq(mirrorJobs.inProgress, true)));
  const run = sql`coalesce(${mirrorJobs.batchId}, ${mirrorJobs.id})`;
  const active = activeActivityRuns();
  return and(notInArray(run, jobs), ...(active.length > 0 ? [notInArray(run, active)] : []))!;
}

/**
 * Delete a run's entries once its own row is gone, so none is left that no
 * run shows. Returns how many went.
 */
export async function deleteEntriesOfDeletedRuns(
  userId: string,
  tx: Pick<typeof db, "delete"> = db,
): Promise<number> {
  const deleted = await tx
    .delete(mirrorJobs)
    .where(
      and(
        eq(mirrorJobs.userId, userId),
        sql`${mirrorJobs.batchId} IS NOT NULL`,
        // A job that is still running is resumed from its row (#756).
        eq(mirrorJobs.inProgress, false),
        sql`NOT EXISTS (SELECT 1 FROM mirror_jobs AS run WHERE run.id = ${mirrorJobs.batchId})`,
      ),
    )
    .returning({ id: mirrorJobs.id });
  return deleted.length;
}

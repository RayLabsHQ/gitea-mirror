/**
 * Which destination issue holds each mirrored issue or pull request (#763).
 *
 * The issues and pull request passes need the destination's copy of every
 * item they work on, to update it instead of creating a second one. Gitea
 * cannot be asked for "the issue titled [PR #12]" reliably (its search goes
 * through an index that lags), so they used to read every issue of the
 * mirror, twice a sync. On a repository with 20,000 issues that is two reads
 * of about ten minutes each, even when nothing changed.
 *
 * A full read now also stores, per repository, the destination number of
 * each copy. An incremental pass then reads:
 * - the issues the destination changed since the last read, which include
 *   every issue this app created or edited since then, so the map catches up
 *   with them;
 * - the copies of the items it works on, one request each by number.
 *
 * It falls back to the full read whenever the map cannot be trusted: no map
 * yet or one read at another place, fewer issues in the destination than the
 * map holds, a copy missing or holding another item, or more lookups than the
 * full read would take. So it never matches against less than the full read
 * would; the one difference is that a title without a marker is only matched
 * when the destination changed it since the last read.
 */
import { and, eq, notInArray } from "drizzle-orm";
import type { BunSQLiteDatabase } from "drizzle-orm/bun-sqlite";
import { db } from "@/lib/db";
import { destinationIssueNumbers, repositories } from "@/lib/db/schema";
import { listDestinationPages } from "@/lib/destination-listing";
import { httpGet, HttpError } from "@/lib/http-client";
import {
  INCREMENTAL_SYNC_SAFETY_MARGIN_MS,
  type DestinationIssueIndexState,
  type MetadataPassPlan,
} from "@/lib/metadata-state";

export type MirroredIssueKind = "issue" | "pull_request";

export interface IssueIndexRow {
  sourceNumber: number;
  destinationNumber: number;
  incomplete: boolean;
}

export interface IssueIndexStore {
  load(repositoryId: string, kind: MirroredIssueKind): Promise<IssueIndexRow[]>;
  /** Replaces every row of this repository and kind. */
  replace(repositoryId: string, kind: MirroredIssueKind, rows: IssueIndexRow[]): Promise<void>;
  /** Adds or updates these rows. */
  upsert(repositoryId: string, kind: MirroredIssueKind, rows: IssueIndexRow[]): Promise<void>;
}

const INSERT_CHUNK = 500;

/** The map in a database. Each write is one transaction. */
export function issueIndexStore(database: BunSQLiteDatabase<any>): IssueIndexStore {
  return {
    async load(repositoryId, kind) {
      return database
        .select({
          sourceNumber: destinationIssueNumbers.sourceNumber,
          destinationNumber: destinationIssueNumbers.destinationNumber,
          incomplete: destinationIssueNumbers.incomplete,
        })
        .from(destinationIssueNumbers)
        .where(and(eq(destinationIssueNumbers.repositoryId, repositoryId), eq(destinationIssueNumbers.kind, kind)))
        .all();
    },
    async replace(repositoryId, kind, rows) {
      database.transaction((tx) => {
        tx.delete(destinationIssueNumbers)
          .where(and(eq(destinationIssueNumbers.repositoryId, repositoryId), eq(destinationIssueNumbers.kind, kind)))
          .run();
        for (let i = 0; i < rows.length; i += INSERT_CHUNK) {
          tx.insert(destinationIssueNumbers)
            .values(rows.slice(i, i + INSERT_CHUNK).map((row) => ({ repositoryId, kind, ...row })))
            .run();
        }
      });
    },
    async upsert(repositoryId, kind, rows) {
      if (rows.length === 0) return;
      database.transaction((tx) => {
        for (const row of rows) {
          tx.insert(destinationIssueNumbers)
            .values({ repositoryId, kind, ...row })
            .onConflictDoUpdate({
              target: [destinationIssueNumbers.repositoryId, destinationIssueNumbers.kind, destinationIssueNumbers.sourceNumber],
              set: { destinationNumber: row.destinationNumber, incomplete: row.incomplete },
            })
            .run();
        }
      });
    },
  };
}

export const databaseIssueIndexStore = issueIndexStore(db as BunSQLiteDatabase<any>);

/**
 * Deletes the rows of repositories that no longer exist, which the database
 * does not do by itself: SQLite enforces foreign keys only when asked to.
 * Returns how many rows went.
 */
export function removeOrphanedIssueNumbers(database: BunSQLiteDatabase<any> = db as BunSQLiteDatabase<any>): number {
  const result = database
    .delete(destinationIssueNumbers)
    .where(notInArray(destinationIssueNumbers.repositoryId, database.select({ id: repositories.id }).from(repositories)))
    .run() as unknown as { changes?: number } | undefined;
  return Number(result?.changes ?? 0);
}

/** Pages are asked for 100 at a time: Gitea pages by offset, so fewer pages is less work for it. */
const ISSUE_PAGE_SIZE = 100;
/** Lookups by number sent at once. */
const LOOKUP_CONCURRENCY = 5;

export interface DestinationIssues {
  /**
   * The destination's copies by source number: every one after a full read,
   * otherwise the ones asked for that exist and the ones the destination
   * changed since the last read.
   */
  bySourceNumber: Map<number, any>;
  /** Issues read that carry no marker of this kind. */
  unmarked: any[];
  /** How many copies of this kind the destination holds, as far as the map knows. */
  mappedCount: number;
  /** Whether every issue of the destination was read. */
  full: boolean;
  /**
   * To keep with the pass's watermark. Undefined when the map could not be
   * saved, so the next pass reads everything again.
   */
  state?: DestinationIssueIndexState;
}

export interface ReadDestinationIssuesOptions {
  baseUrl: string;
  token: string;
  owner: string;
  repo: string;
  /** Without one, nothing is stored and every read is full. */
  repositoryId?: string;
  kind: MirroredIssueKind;
  /** The source number a destination issue is the copy of, from its title. */
  sourceNumberOf: (issue: any) => number | null;
  /** Pull requests: whether a copy holds less than the full version (#629). */
  isIncomplete?: (issue: any) => boolean;
  /** Look up every incomplete copy too, so the pass can try it again. */
  loadIncomplete?: boolean;
  mode: MetadataPassPlan["mode"];
  /** From the watermark of the last completed pass. */
  previous?: DestinationIssueIndexState;
  /** Source numbers the pass works on. */
  wanted: Iterable<number>;
  /**
   * False when the last full pass found nothing to mirror (#621). Otherwise
   * an empty map means the destination was never read, so it is read in full.
   */
  expectMapped: boolean;
  /** Log prefix, such as "[Issues]". */
  label: string;
  store?: IssueIndexStore;
}

function locationOf(baseUrl: string, owner: string, repo: string): string {
  let host = baseUrl;
  try {
    host = new URL(baseUrl).host;
  } catch {
    // Keep the address as given.
  }
  return `${host}/${owner}/${repo}`.toLowerCase();
}

function rowFor(issue: any, sourceNumber: number, isIncomplete?: (issue: any) => boolean): IssueIndexRow | null {
  const destinationNumber = Number(issue?.number);
  if (!Number.isInteger(destinationNumber)) return null;
  return { sourceNumber, destinationNumber, incomplete: Boolean(isIncomplete?.(issue)) };
}

export async function readDestinationIssues(options: ReadDestinationIssuesOptions): Promise<DestinationIssues> {
  const {
    baseUrl,
    token,
    owner,
    repo,
    repositoryId,
    kind,
    sourceNumberOf,
    isIncomplete,
    loadIncomplete = false,
    mode,
    previous,
    wanted,
    expectMapped,
    label,
    store = databaseIssueIndexStore,
  } = options;
  const location = locationOf(baseUrl, owner, repo);
  const issuesUrl = `${baseUrl.replace(/\/+$/, "")}/api/v1/repos/${owner}/${repo}/issues`;
  const auth = { Authorization: `token ${token}` };
  const noun = kind === "issue" ? "issues" : "pull requests";

  // How many issues the destination holds, and its clock: the next read asks
  // for what changed after this moment, less a margin.
  const probe = await httpGet(`${issuesUrl}?state=all&limit=1&page=1`, auth);
  const totalHeader = Number(probe.headers.get("x-total-count") ?? NaN);
  const total = Number.isFinite(totalHeader) ? totalHeader : null;
  const dateHeader = Date.parse(probe.headers.get("date") ?? "");
  const readAt = new Date(Number.isFinite(dateHeader) ? dateHeader : Date.now()).toISOString();
  const maxPages = Math.max(1000, (total ?? 0) + 1);

  const listIssues = async (query: Record<string, string>) => {
    const listing = await listDestinationPages<any>({
      url: issuesUrl,
      token,
      query,
      pageSize: ISSUE_PAGE_SIZE,
      maxPages,
    });
    // A partial read would make items that are there look new.
    if (!listing.complete) {
      throw new Error(`Could not read the issues of ${owner}/${repo} in Gitea; nothing was copied, so nothing is copied twice`);
    }
    return listing.items;
  };

  const save = async (write: () => Promise<void>): Promise<boolean> => {
    try {
      await write();
      return true;
    } catch (error) {
      console.warn(
        `${label} Could not save which Gitea issue holds each of the ${noun} of ${owner}/${repo}; the next sync reads them all again: ${error instanceof Error ? error.message : String(error)}`
      );
      return false;
    }
  };

  const fullRead = async (reason: string): Promise<DestinationIssues> => {
    const startedAt = Date.now();
    console.debug(
      `${label} Reading ${total === null ? "every" : `all ${total}`} issue(s) of ${owner}/${repo} in Gitea to find the ${noun} already mirrored (${reason})`
    );
    const items = await listIssues({ state: "all" });
    const bySourceNumber = new Map<number, any>();
    const unmarked: any[] = [];
    for (const issue of items) {
      const sourceNumber = sourceNumberOf(issue);
      if (sourceNumber === null) unmarked.push(issue);
      else bySourceNumber.set(sourceNumber, issue);
    }
    const rows: IssueIndexRow[] = [];
    for (const [sourceNumber, issue] of bySourceNumber) {
      const row = rowFor(issue, sourceNumber, isIncomplete);
      if (row) rows.push(row);
    }
    const saved = repositoryId ? await save(() => store.replace(repositoryId, kind, rows)) : false;
    console.debug(
      `${label} Read ${items.length} issue(s) of ${owner}/${repo} in Gitea in ${((Date.now() - startedAt) / 1000).toFixed(1)}s: ${bySourceNumber.size} ${noun} already mirrored`
    );
    return {
      bySourceNumber,
      unmarked,
      mappedCount: bySourceNumber.size,
      full: true,
      state: saved ? { location, readAt } : undefined,
    };
  };

  if (mode === "full") return fullRead("full pass");
  if (!repositoryId) return fullRead("no repository record to keep a map for");
  if (!previous) return fullRead("no stored map of the mirrored items yet");
  if (previous.location !== location) return fullRead("the mirror is somewhere else now");

  let stored: IssueIndexRow[];
  try {
    stored = await store.load(repositoryId, kind);
  } catch {
    return fullRead("the stored map could not be read");
  }
  if (!Array.isArray(stored)) return fullRead("the stored map could not be read");
  if (stored.length === 0 && expectMapped) return fullRead(`the stored map holds no ${noun}`);
  if (total !== null && total < stored.length) {
    return fullRead(`Gitea holds ${total} issue(s), fewer than the ${stored.length} ${noun} mapped`);
  }

  const since = new Date(Date.parse(previous.readAt) - INCREMENTAL_SYNC_SAFETY_MARGIN_MS).toISOString();
  const changed = await listIssues({ state: "all", since });

  const rows = new Map(stored.map((row) => [row.sourceNumber, row]));
  const bySourceNumber = new Map<number, any>();
  const unmarked: any[] = [];
  const updates: IssueIndexRow[] = [];
  for (const issue of changed) {
    const sourceNumber = sourceNumberOf(issue);
    if (sourceNumber === null) {
      unmarked.push(issue);
      continue;
    }
    bySourceNumber.set(sourceNumber, issue);
    const row = rowFor(issue, sourceNumber, isIncomplete);
    if (row) {
      rows.set(sourceNumber, row);
      updates.push(row);
    }
  }

  const lookups = new Set<number>();
  for (const number of wanted) {
    if (rows.has(number) && !bySourceNumber.has(number)) lookups.add(number);
  }
  if (loadIncomplete) {
    for (const row of rows.values()) {
      if (row.incomplete && !bySourceNumber.has(row.sourceNumber)) lookups.add(row.sourceNumber);
    }
  }
  const fullReadPages = total === null ? Infinity : Math.ceil(total / ISSUE_PAGE_SIZE);
  if (lookups.size > fullReadPages) {
    return fullRead(`${lookups.size} ${noun} to look up, more requests than reading them all`);
  }

  // A copy that is gone or now holds something else means the map is out of
  // date in a way the changes did not show; only a full read is safe then.
  let mismatch: string | null = null;
  const queue = [...lookups].sort((a, b) => a - b);
  const worker = async () => {
    while (queue.length > 0 && mismatch === null) {
      const sourceNumber = queue.shift()!;
      const row = rows.get(sourceNumber)!;
      try {
        const response = await httpGet(`${issuesUrl}/${row.destinationNumber}`, auth);
        if (sourceNumberOf(response.data) !== sourceNumber) {
          mismatch = `Gitea issue #${row.destinationNumber} no longer holds #${sourceNumber}`;
          return;
        }
        bySourceNumber.set(sourceNumber, response.data);
        const fresh = rowFor(response.data, sourceNumber, isIncomplete);
        if (fresh && fresh.incomplete !== row.incomplete) {
          rows.set(sourceNumber, fresh);
          updates.push(fresh);
        }
      } catch (error) {
        if (error instanceof HttpError && error.status === 404) {
          mismatch = `Gitea issue #${row.destinationNumber}, the copy of #${sourceNumber}, is gone`;
          return;
        }
        throw error;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(LOOKUP_CONCURRENCY, queue.length) }, worker));
  if (mismatch !== null) return fullRead(mismatch);

  const saved = await save(() => store.upsert(repositoryId, kind, updates));
  console.debug(
    `${label} ${changed.length} issue(s) of ${owner}/${repo} changed in Gitea since ${since}; looked up ${lookups.size} of the ${rows.size} ${noun} mirrored by number`
  );
  return {
    bySourceNumber,
    unmarked,
    mappedCount: rows.size,
    full: false,
    state: saved ? { location, readAt } : undefined,
  };
}

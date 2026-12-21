/**
 * The Activity Log's filters, as the page's URL and the API's query carry
 * them. The API turns them into SQL (activity-log.ts).
 */
import {
  ACTIVITY_STATUSES,
  parseStatusFilter,
} from "@/lib/repository-status-filter";
import { ACTIVITY_KIND_GROUPS, type ActivityKindGroup } from "@/lib/activity-kinds";

/** Entries per page in the Activity Log. */
export const ACTIVITY_PAGE_SIZE = 100;
/** A row of the page can stand for a run of hundreds of repositories, so it asks for fewer. */
export const ACTIVITY_ROWS_PAGE_SIZE = 50;
/** The most entries one request may ask for. */
export const ACTIVITY_MAX_PAGE_SIZE = 1000;

const MAX_SEARCH_TERMS = 8;

const DAY_SECONDS = 24 * 60 * 60;
export const ACTIVITY_PERIOD_SECONDS = {
  "24h": DAY_SECONDS,
  "7d": 7 * DAY_SECONDS,
  "30d": 30 * DAY_SECONDS,
} as const;
export type ActivityPeriod = keyof typeof ACTIVITY_PERIOD_SECONDS;

export interface ActivityFilterParams {
  status?: string | null;
  type?: string | null;
  name?: string | null;
  q?: string | null;
  kind?: string | null;
  period?: string | null;
  problems?: string | null;
}

export interface ActivityFilter {
  statuses: string[];
  type: "" | "repository" | "organization";
  name: string;
  /** Lower case words. Each must appear in the message, details or name. */
  terms: string[];
  kind: ActivityKindGroup | "";
  /** Only what started in the last day, week or month. */
  period: ActivityPeriod | "";
  /** Only what failed or needs a look. */
  problems: boolean;
}

function oneOf<T extends string>(value: string | null | undefined, choices: Record<T, unknown>): T | "" {
  return value && Object.hasOwn(choices, value) ? (value as T) : "";
}

export function parseActivityFilter(params: ActivityFilterParams): ActivityFilter {
  const type = params.type === "repository" || params.type === "organization" ? params.type : "";
  const terms = [
    ...new Set(
      (params.q ?? "")
        .toLowerCase()
        .split(/\s+/)
        .filter(Boolean),
    ),
  ].slice(0, MAX_SEARCH_TERMS);
  return {
    statuses: parseStatusFilter(params.status, ACTIVITY_STATUSES),
    type,
    name: params.name?.trim() ?? "",
    terms,
    kind: oneOf(params.kind, ACTIVITY_KIND_GROUPS),
    period: oneOf(params.period, ACTIVITY_PERIOD_SECONDS),
    problems: params.problems === "1",
  };
}

export function isActivityFilterActive(filter: ActivityFilter): boolean {
  return (
    filter.statuses.length > 0 ||
    !!filter.type ||
    !!filter.name ||
    filter.terms.length > 0 ||
    !!filter.kind ||
    !!filter.period ||
    filter.problems
  );
}

/** The query string for these filters, with empty ones left out. */
export function activityQueryString(
  params: ActivityFilterParams,
  extra: Record<string, string | null | undefined> = {},
): string {
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries({ ...params, ...extra })) {
    const text = value?.trim();
    if (text) query.set(key, text);
  }
  return query.toString();
}

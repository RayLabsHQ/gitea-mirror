/**
 * The Activity Log's filters. The API turns them into SQL and the page uses
 * the same rules for events that arrive live, so both agree on what matches.
 */
import {
  ACTIVITY_STATUSES,
  matchesStatusFilter,
  parseStatusFilter,
} from "@/lib/repository-status-filter";

/** Entries per page in the Activity Log. */
export const ACTIVITY_PAGE_SIZE = 100;
/** The most entries one request may ask for. */
export const ACTIVITY_MAX_PAGE_SIZE = 1000;

const MAX_SEARCH_TERMS = 8;

/** The filters as the page's URL and the API's query carry them. */
export interface ActivityFilterParams {
  status?: string | null;
  type?: string | null;
  name?: string | null;
  q?: string | null;
}

export interface ActivityFilter {
  statuses: string[];
  type: "" | "repository" | "organization";
  name: string;
  /** Lower case words. Each must appear in the message, details or name. */
  terms: string[];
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
  };
}

export function isActivityFilterActive(filter: ActivityFilter): boolean {
  return filter.statuses.length > 0 || !!filter.type || !!filter.name || filter.terms.length > 0;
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

interface ActivityLike {
  status: string;
  message?: string | null;
  details?: string | null;
  repositoryId?: string | null;
  organizationId?: string | null;
  repositoryName?: string | null;
  organizationName?: string | null;
}

export function activityMatchesFilter(activity: ActivityLike, filter: ActivityFilter): boolean {
  if (!matchesStatusFilter(activity.status, filter.statuses)) return false;
  if (filter.type === "repository" && !activity.repositoryId) return false;
  if (filter.type === "organization" && !activity.organizationId) return false;
  if (
    filter.name &&
    activity.repositoryName !== filter.name &&
    activity.organizationName !== filter.name
  ) {
    return false;
  }
  if (filter.terms.length === 0) return true;
  const text = [
    activity.message,
    activity.details,
    activity.repositoryName,
    activity.organizationName,
  ]
    .filter(Boolean)
    .join("\n")
    .toLowerCase();
  return filter.terms.every((term) => text.includes(term));
}

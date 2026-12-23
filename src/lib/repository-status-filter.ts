/**
 * The status filters on the Repositories page (#580) and the Activity Log
 * (#611) hold several statuses. They are kept as one comma separated string
 * in the filter and the `status` URL parameter, so a link with a single
 * status, as before, still works. Every helper takes the list of statuses
 * the page offers; the Repositories list is the default.
 */

import type { ActivityStatus, RepoStatus } from "@/types/Repository";

/** Every repository status, in the order the filter lists them: the usual life of a mirror first. */
export const REPOSITORY_STATUSES: readonly RepoStatus[] = [
  "imported",
  "mirroring",
  "mirrored",
  "syncing",
  "synced",
  "failed",
  "pending-approval",
  "skipped",
  "ignored",
  "archived",
  "deleting",
  "deleted",
];

/**
 * Shown for a repository waiting in a Sync, Mirror or Retry batch or a
 * scheduled run (#733). Not a stored status: the row keeps its own, and
 * the Repositories page shows this in its place while it waits.
 */
export const QUEUED_STATUS = "queued";

/**
 * Shown for a repository whose last run finished but left some parts out
 * (#832). Not a stored status either: the row says "synced" or "mirrored"
 * and its error message names the parts.
 */
export const WARNING_STATUS = "warning";

/** What the Repositories filter offers: the repository statuses, with "queued" after the active ones and "warning" next to "failed". */
export const REPOSITORY_FILTER_STATUSES: readonly string[] = [
  "imported",
  "mirroring",
  "mirrored",
  "syncing",
  QUEUED_STATUS,
  "synced",
  "failed",
  WARNING_STATUS,
  "pending-approval",
  "skipped",
  "ignored",
  "archived",
  "deleting",
  "deleted",
];

/** Statuses of work under way, which a queued repository has left. */
export const BUSY_STATUSES: ReadonlySet<string> = new Set(["mirroring", "syncing", "deleting"]);

/**
 * The status a repository shows: "queued" while it waits, unless work on it
 * is under way, and "warning" when its last run left some parts out.
 */
export function displayStatus<S extends string>(
  { status, errorMessage }: { status: S; errorMessage?: string | null },
  queued = false,
): S | typeof QUEUED_STATUS | typeof WARNING_STATUS {
  if (queued && !BUSY_STATUSES.has(status)) return QUEUED_STATUS;
  return errorMessage && (status === "synced" || status === "mirrored") ? WARNING_STATUS : status;
}

/** What the Activity Log filter offers: the repository statuses, plus "warning", which only activities have. */
export const ACTIVITY_STATUSES: readonly ActivityStatus[] = [
  "imported",
  "mirroring",
  "mirrored",
  "syncing",
  "synced",
  "failed",
  "warning",
  "pending-approval",
  "skipped",
  "ignored",
  "archived",
  "deleting",
  "deleted",
];

/** The statuses in a filter value, known ones only, once each, in the list's order. */
export function parseStatusFilter<S extends string = RepoStatus>(
  value: string | null | undefined,
  statuses: readonly S[] = REPOSITORY_STATUSES as unknown as readonly S[]
): S[] {
  const wanted = new Set(
    (value ?? "")
      .split(",")
      .map((part) => part.trim().toLowerCase())
  );
  return statuses.filter((status) => wanted.has(status));
}

/** The filter value for a set of statuses; empty means no filter. */
export function formatStatusFilter(
  selected: Iterable<string>,
  statuses: readonly string[] = REPOSITORY_STATUSES
): string {
  return parseStatusFilter([...selected].join(","), statuses).join(",");
}

export function statusLabel(status: string): string {
  const words = status.replace(/-/g, " ");
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/** What the filter's button says. None or every status selected shows everything. */
export function statusFilterSummary(
  value: string | null | undefined,
  statuses: readonly string[] = REPOSITORY_STATUSES
): string {
  const selected = parseStatusFilter(value, statuses);
  const total = statuses.length;
  if (selected.length === 0 || selected.length === total) return "All statuses";
  if (selected.length === 1) return statusLabel(selected[0]);
  if (selected.length === total - 1) {
    const missing = statuses.find((status) => !selected.includes(status))!;
    return `All but ${statusLabel(missing)}`;
  }
  return `${selected.length} statuses`;
}

/** Whether the filter hides anything: picking every status is the same as picking none. */
export function isStatusFilterActive(
  value: string | null | undefined,
  statuses: readonly string[] = REPOSITORY_STATUSES
): boolean {
  const count = parseStatusFilter(value, statuses).length;
  return count > 0 && count < statuses.length;
}

/** Whether a row with this status passes the filter. */
export function matchesStatusFilter(status: string, selected: readonly string[]): boolean {
  return selected.length === 0 || selected.includes(status);
}

/**
 * The filter value after clicking one status on or off outside the list,
 * as the Activity Log's chips do. A filter that hides nothing starts empty,
 * so the first click shows just that status.
 */
export function toggleStatusFilter(
  value: string | null | undefined,
  status: string,
  statuses: readonly string[] = REPOSITORY_STATUSES
): string {
  const selected = new Set<string>(
    isStatusFilterActive(value, statuses) ? parseStatusFilter(value, statuses) : []
  );
  if (selected.has(status)) selected.delete(status);
  else selected.add(status);
  return formatStatusFilter(selected, statuses);
}

/** Rows per status, for the counts in the filter's list. */
export function countStatuses(rows: readonly { status: string }[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const { status } of rows) counts[status] = (counts[status] ?? 0) + 1;
  return counts;
}

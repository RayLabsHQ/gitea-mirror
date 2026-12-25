import { displayStatus, QUEUED_STATUS } from "@/lib/repository-status-filter";

/** Sort orders; each label is repositories.filter.sort.<labelKey>. */
export const REPOSITORY_SORT_OPTIONS = [
  { value: "imported-desc", labelKey: "importedDesc" },
  { value: "imported-asc", labelKey: "importedAsc" },
  { value: "updated-desc", labelKey: "updatedDesc" },
  { value: "updated-asc", labelKey: "updatedAsc" },
  { value: "mirrored-desc", labelKey: "mirroredDesc" },
  { value: "mirrored-asc", labelKey: "mirroredAsc" },
  { value: "name-asc", labelKey: "nameAsc" },
  { value: "name-desc", labelKey: "nameDesc" },
  { value: "owner-asc", labelKey: "ownerAsc" },
  { value: "owner-desc", labelKey: "ownerDesc" },
  { value: "organization-asc", labelKey: "organizationAsc" },
  { value: "organization-desc", labelKey: "organizationDesc" },
  { value: "status-asc", labelKey: "statusAsc" },
  { value: "status-desc", labelKey: "statusDesc" },
  { value: "source-asc", labelKey: "sourceAsc" },
  { value: "source-desc", labelKey: "sourceDesc" },
] as const;

export const QUEUE_FILTER: string = `mirroring,syncing,${QUEUED_STATUS}`;

/** The running and queued ones sort by status, which puts the next in the queue first, unless another order is picked. */
export function repositorySort(filter: { status?: string; sort?: string }): string {
  return filter.sort || (filter.status === QUEUE_FILTER ? "status-asc" : "imported-desc");
}

/** A status event can show a start before the next queue poll. */
export function waitingPosition(
  repo: { id?: string; status: string },
  positions: ReadonlyMap<string, number>,
): number | undefined {
  const position = positions.get(repo.id ?? "");
  return displayStatus(repo, position !== undefined) === QUEUED_STATUS ? position : undefined;
}

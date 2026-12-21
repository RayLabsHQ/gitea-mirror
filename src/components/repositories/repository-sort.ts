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

export const DEFAULT_REPOSITORY_SORT = "imported-desc";

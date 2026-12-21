import { memo, useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { useTranslations } from "use-intl";
import { SourceIcon, repositorySourceInfo } from "@/components/source/SourceIcon";
import { getRepositorySource } from "@/lib/source-providers/kinds";
import { DestinationIcon, destinationInfo } from "@/components/destination/DestinationIcon";
import {
  columnFilteringFeature,
  createFilteredRowModel,
  createSortedRowModel,
  filterFn_equalsString,
  filterFn_includesString,
  globalFilteringFeature,
  rowSortingFeature,
  tableFeatures,
  useTable,
  type ColumnDef,
  type ColumnFiltersState,
  type SortFn,
  type SortingState,
} from "@tanstack/react-table";
import { useVirtualizer } from "@tanstack/react-virtual";
import { ArrowDown, ArrowUp, ChevronsUpDown, Container, FlipHorizontal, GitFork, History, MoreVertical, RefreshCw, RotateCcw, Star, Lock, Ban, Check, ChevronDown, SlidersHorizontal, Trash2, X } from "lucide-react";
import type { MirrorOverrides, Repository } from "@/lib/db/schema";
import { Button } from "@/components/ui/button";
import { cn, formatLastSyncTime } from "@/lib/utils";
import { repositoryDestinationLink } from "@/lib/gitea-url";
import type { FilterParams } from "@/types/filter";
import { Skeleton } from "@/components/ui/skeleton";
import { useGiteaConfig } from "@/hooks/useGiteaConfig";
import { useMediaQuery } from "@/hooks/useMediaQuery";
import { usePageVirtualizer } from "@/hooks/usePageVirtualizer";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { toast } from "sonner";
import { InlineDestinationEditor, type DestinationUpdateOptions } from "./InlineDestinationEditor";
import { DestinationCombobox } from "./RepositoryComboboxes";
import { StatusFilter, useStatusLabel } from "./StatusFilter";
import {
  QUEUED_STATUS,
  REPOSITORY_FILTER_STATUSES,
  countStatuses,
  displayStatus,
  isStatusFilterActive,
  matchesStatusFilter,
  parseStatusFilter,
} from "@/lib/repository-status-filter";
import { MarqueeText, MarqueeTrigger } from "@/components/ui/marquee-text";
import { MirrorOverridesDialog } from "@/components/config/MirrorOverridesDialog";
import { SnapshotsDialog } from "@/components/snapshots/SnapshotsDialog";
import { isPushDestinationKind } from "@/lib/destination-kinds";
import {
  listContainerImageNames,
  mirrorOptionsToFlags,
  mirrorOverridesKind,
  normalizeIssueState,
  onlyNamedContainerImages,
  parseMirrorOverrides,
  normalizePrereleaseAssetLimit,
  normalizePrereleaseLimit,
  normalizeReleaseAssetLimit,
  normalizeReleaseLimit,
  normalizeReleaseTagPatterns,
  normalizeReleaseType,
  type MirrorOverrideKey,
} from "@/lib/utils/mirror-overrides";
import { Card, CardContent } from "@/components/ui/card";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Badge } from "@/components/ui/badge";
import { withBase } from "@/lib/base-path";
import { normalizeContainerImageLimit, normalizeContainerImageTags } from "@/lib/utils/container-image-settings";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";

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

/**
 * What each sort orders by: the table column, and whether the first click
 * on its header puts the newest first. The sort is kept in the URL as
 * `<field>-asc` or `<field>-desc` (#773).
 */
const SORT_FIELDS = {
  imported: { column: "importedAt", descFirst: true },
  updated: { column: "updatedAt", descFirst: true },
  mirrored: { column: "lastMirrored", descFirst: true },
  name: { column: "name", descFirst: false },
  owner: { column: "owner", descFirst: false },
  organization: { column: "destinationOrganization", descFirst: false },
  status: { column: "status", descFirst: false },
  source: { column: "source", descFirst: false },
} as const;

type SortField = keyof typeof SORT_FIELDS;

function parseSort(sort: string | undefined): { field: SortField; desc: boolean } {
  const match = /^([a-z]+)-(asc|desc)$/.exec(sort ?? "");
  if (match && Object.hasOwn(SORT_FIELDS, match[1])) {
    return { field: match[1] as SortField, desc: match[2] === "desc" };
  }
  return { field: "imported", desc: true };
}

// The table only filters and sorts the list; the rows are drawn by hand.
const features = tableFeatures({
  columnFilteringFeature,
  globalFilteringFeature,
  rowSortingFeature,
  filteredRowModel: createFilteredRowModel(),
  sortedRowModel: createSortedRowModel(),
  filterFns: { equalsString: filterFn_equalsString, includesString: filterFn_includesString },
});

/** Text sorts ignore case and read numbers as numbers, so repo2 comes before repo10. */
const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
const sortText: SortFn<typeof features, Repository> = (a, b, columnId) =>
  collator.compare(a.getValue<string>(columnId), b.getValue<string>(columnId));

/** Host of the source a repository came from, so each host's repositories sort together. */
function sourceHost(repository: Repository): string {
  try {
    return new URL(getRepositorySource(repository).url).host.toLowerCase();
  } catch {
    return "";
  }
}

/** Statuses sort in the order the Status filter lists them. */
function statusRank(status: string): number {
  const index = REPOSITORY_FILTER_STATUSES.indexOf(status);
  return index === -1 ? REPOSITORY_FILTER_STATUSES.length : index;
}

interface RepositoryTableProps {
  repositories: Repository[];
  /** Organization name -> its destination override (#416). */
  organizationDestinations?: Record<string, string>;
  /** Repository id -> the destination owner/org the mirror will use. */
  destinationOwners?: Record<string, string>;
  /** The values of `destinationOwners`, sorted, for the destination filter. */
  destinationOptions?: string[];
  isLoading: boolean;
  filter: FilterParams;
  setFilter: (filter: FilterParams) => void;
  onMirror: ({ repoId }: { repoId: string }) => Promise<void>;
  onSync: ({ repoId }: { repoId: string }) => Promise<void>;
  onRetry: ({ repoId }: { repoId: string }) => Promise<void>;
  onSkip: ({ repoId, skip }: { repoId: string; skip: boolean }) => Promise<void>;
  loadingRepoIds: Set<string>;
  selectedRepoIds: Set<string>;
  onSelectionChange: (selectedIds: Set<string>) => void;
  onRefresh?: () => Promise<void>;
  onDelete?: (repoId: string) => void;
  onApproveSync?: ({ repoId }: { repoId: string }) => Promise<void>;
  onDismissSync?: ({ repoId }: { repoId: string }) => Promise<void>;
  /** Repositories waiting in a batch, shown as queued (#733). */
  queuedIds?: ReadonlySet<string>;
}

const NO_QUEUE: ReadonlySet<string> = new Set();
/** The status filter that lists the running batches' repositories. */
const QUEUE_FILTER = `mirroring,syncing,${QUEUED_STATUS}`;

/** The badge colours of a shown status. */
function statusBadgeClass(status: string): string {
  switch (status) {
    case "imported":
      return "bg-yellow-500/10 text-yellow-600 hover:bg-yellow-500/20 dark:text-yellow-400";
    case "mirrored":
    case "synced":
      return "bg-green-500/10 text-green-600 hover:bg-green-500/20 dark:text-green-400";
    case "mirroring":
    case "syncing":
      return "bg-blue-500/10 text-blue-600 hover:bg-blue-500/20 dark:text-blue-400";
    case QUEUED_STATUS:
      return "bg-blue-500/5 text-blue-600/80 hover:bg-blue-500/10 dark:text-blue-400/80";
    case "failed":
      return "bg-red-500/10 text-red-600 hover:bg-red-500/20 dark:text-red-400";
    case "ignored":
      return "bg-gray-500/10 text-gray-600 hover:bg-gray-500/20 dark:text-gray-400";
    case "skipped":
      return "bg-orange-500/10 text-orange-600 hover:bg-orange-500/20 dark:text-orange-400";
    case "pending-approval":
      return "bg-amber-500/10 text-amber-600 hover:bg-amber-500/20 dark:text-amber-400";
    default:
      return "bg-muted hover:bg-muted/80";
  }
}

function getTimestamp(value: Date | string | null | undefined): number {
  if (!value) return 0;
  const timestamp = new Date(value).getTime();
  return Number.isNaN(timestamp) ? 0 : timestamp;
}

function getTableSorting(sortOrder: string | undefined): SortingState {
  const { field, desc } = parseSort(sortOrder);
  const column = SORT_FIELDS[field].column;
  // Rows that tie, such as one owner's repositories, follow by name.
  const ties = [
    { id: "name", desc: false },
    { id: "fullName", desc: false },
  ].filter((tie) => tie.id !== column);
  return [{ id: column, desc }, ...ties];
}

export default function RepositoryTable({
  repositories,
  organizationDestinations,
  destinationOwners,
  destinationOptions = [],
  isLoading,
  filter,
  setFilter,
  onMirror,
  onSync,
  onRetry,
  onSkip,
  loadingRepoIds,
  selectedRepoIds,
  onSelectionChange,
  onRefresh,
  onDelete,
  onApproveSync,
  onDismissSync,
  queuedIds = NO_QUEUE,
}: RepositoryTableProps) {
  const t = useTranslations("repositories.table");
  const tFilter = useTranslations("repositories.filter");
  const tActions = useTranslations("repositories.actions");
  const tCommon = useTranslations("common");
  const tSnapshots = useTranslations("snapshots");
  const statusLabel = useStatusLabel();
  const lastSelectedIndexRef = useRef<number | null>(null);
  const { giteaConfig, advancedOptions, mirrorOptions } = useGiteaConfig();
  // Snapshots exist for Gitea and Forgejo mirrors, once there is a mirror.
  const snapshotsFor = (repo: Repository) =>
    Boolean(repo.id) &&
    !isPushDestinationKind(giteaConfig?.provider ?? "gitea") &&
    (Boolean(repo.mirroredLocation) || repo.status !== "imported");
  const [overridesTarget, setOverridesTarget] = useState<Repository | null>(null);
  // Whose snapshots the Snapshots dialog shows (#810).
  const [snapshotsTarget, setSnapshotsTarget] = useState<Repository | null>(null);
  // Organization-tier overrides for the repo being edited, so the dialog's
  // "Inherit" hint reflects global -> org rather than global alone.
  const [orgOverrides, setOrgOverrides] = useState<MirrorOverrides | null>(null);
  const [orgOverridesLoading, setOrgOverridesLoading] = useState(false);

  useEffect(() => {
    const orgName = overridesTarget?.organization;

    // Personal repos have no org tier to fetch.
    if (!overridesTarget || !orgName) {
      setOrgOverrides(null);
      setOrgOverridesLoading(false);
      return;
    }

    let cancelled = false;
    setOrgOverridesLoading(true);
    setOrgOverrides(null);

    (async () => {
      try {
        const response = await fetch(
          `${withBase("/api/organizations/mirror-overrides")}?name=${encodeURIComponent(orgName)}`
        );
        if (!response.ok) throw new Error("Failed to load organization overrides");
        const data = await response.json();
        if (!cancelled) setOrgOverrides(data.mirrorOverrides ?? null);
      } catch {
        // Degrade to the global values rather than blocking the dialog.
        if (!cancelled) setOrgOverrides(null);
      } finally {
        if (!cancelled) setOrgOverridesLoading(false);
      }
    })();

    // Ignore a late response for a repo the user already navigated away from.
    return () => {
      cancelled = true;
    };
  }, [overridesTarget]);

  // Global defaults with the organization tier layered on top.
  // The globals come from mirrorOptions, not giteaConfig: /api/config reshapes
  // the mirror flags on the way out and does not put them on giteaConfig.
  const inheritedMirrorOptions = useMemo(() => {
    const globals = mirrorOptionsToFlags(mirrorOptions);

    if (!orgOverrides) return globals;

    for (const key of Object.keys(globals) as MirrorOverrideKey[]) {
      const orgValue = orgOverrides[key];
      if (typeof orgValue === "boolean") globals[key] = orgValue;
    }
    const orgReleaseLimit = normalizeReleaseLimit(orgOverrides.releaseLimit);
    if (orgReleaseLimit !== undefined) globals.releaseLimit = orgReleaseLimit;
    const orgReleaseAssetLimit = normalizeReleaseAssetLimit(orgOverrides.releaseAssetLimit);
    if (orgReleaseAssetLimit !== undefined) globals.releaseAssetLimit = orgReleaseAssetLimit;
    const orgPrereleaseLimit = normalizePrereleaseLimit(orgOverrides.prereleaseLimit);
    if (orgPrereleaseLimit !== undefined) globals.prereleaseLimit = orgPrereleaseLimit;
    const orgPrereleaseAssetLimit = normalizePrereleaseAssetLimit(orgOverrides.prereleaseAssetLimit);
    if (orgPrereleaseAssetLimit !== undefined) globals.prereleaseAssetLimit = orgPrereleaseAssetLimit;
    const orgReleaseType = normalizeReleaseType(orgOverrides.releaseType);
    if (orgReleaseType !== undefined) globals.releaseType = orgReleaseType;
    const orgIncludeTags = normalizeReleaseTagPatterns(orgOverrides.releaseIncludeTags);
    if (orgIncludeTags !== undefined) globals.releaseIncludeTags = orgIncludeTags;
    const orgExcludeTags = normalizeReleaseTagPatterns(orgOverrides.releaseExcludeTags);
    if (orgExcludeTags !== undefined) globals.releaseExcludeTags = orgExcludeTags;
    const orgIssueState = normalizeIssueState(orgOverrides.mirrorIssueState);
    if (orgIssueState !== undefined) globals.mirrorIssueState = orgIssueState;
    // The organization's container image options (#694); empty lists are not pins.
    const orgImageLimit = normalizeContainerImageLimit(orgOverrides.containerImageLimit);
    if (orgImageLimit !== undefined) globals.containerImageLimit = orgImageLimit;
    const orgKeepTags = normalizeContainerImageTags(orgOverrides.containerImageKeepTags);
    if (orgKeepTags && orgKeepTags.length > 0) globals.containerImageKeepTags = orgKeepTags;
    const orgSkipTags = normalizeReleaseTagPatterns(orgOverrides.containerImageSkipTags);
    if (orgSkipTags !== undefined) globals.containerImageSkipTags = orgSkipTags;
    return globals;
  }, [mirrorOptions, orgOverrides]);

  const handleUpdateMirrorOverrides = async (
    repoId: string,
    overrides: MirrorOverrides | null
  ) => {
    const response = await fetch(`${withBase("/api/repositories")}/${repoId}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ mirrorOverrides: overrides }),
    });

    if (!response.ok) {
      const errorData = await response.json();
      throw new Error(errorData.error || t("mirrorOptionsUpdateFailed"));
    }

    if (onRefresh) {
      await onRefresh();
    }
  };

  const handleUpdateDestination = async (
    repoId: string,
    newDestination: string | null,
    options?: DestinationUpdateOptions
  ) => {
    if (options?.moveMirror) {
      // Transfer the mirror on the destination and record where it went (issue #400).
      const response = await fetch(`${withBase("/api/repositories")}/${repoId}/move-mirror`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ destinationOrg: newDestination }),
      });
      const data = (await response.json().catch(() => ({}))) as {
        success?: boolean;
        error?: string;
        transfer?: { outcome: string; message: string };
      };
      if (!response.ok || !data.success) {
        throw new Error(data.error || t("moveFailed"));
      }
      const message = data.transfer?.message ?? t("destinationUpdated");
      if (data.transfer?.outcome === "pending") {
        toast.info(message);
      } else {
        toast.success(message);
      }
      if (onRefresh) {
        await onRefresh();
      }
      return;
    }

    // Call API to update repository destination
    const response = await fetch(`${withBase("/api/repositories")}/${repoId}`, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        destinationOrg: newDestination,
      }),
    });

    if (!response.ok) {
      const errorData = await response.json();
      throw new Error(errorData.error || t("updateFailed"));
    }

    // Refresh repositories data
    if (onRefresh) {
      await onRefresh();
    }
  };

  // The configured destination: drives the icon, label and tooltips of the target links.
  const destination = destinationInfo(giteaConfig);

  // The repository's page on the destination its mirror is on, with that
  // destination's icon and name. Only repositories that have been or are
  // being mirrored have one.
  const getDestinationLink = (repository: Repository): DestinationLink => {
    const validStatuses = ['mirroring', 'mirrored', 'syncing', 'synced', 'archived'];
    // Before the mirror records its location, the owner the mirror resolves
    // to stands in for it (#764).
    const owner =
      (repository.id ? destinationOwners?.[repository.id] : undefined) ||
      repository.organization ||
      repository.owner;
    const link = repositoryDestinationLink(
      repository,
      giteaConfig,
      repository.mirroredLocation || `${owner}/${repository.name}`
    );
    return {
      ...destinationInfo({ provider: link.provider }),
      url: validStatuses.includes(repository.status) ? link.url : null,
    };
  };

  const hasAnyFilter = [
    filter.searchTerm,
    isStatusFilterActive(filter.status, REPOSITORY_FILTER_STATUSES) ? filter.status : "",
    filter.owner,
    filter.organization,
    filter.destinationOrganization,
    filter.hasOverrides,
    // val?.toString() is undefined for an unset filter, and undefined !== ""
    // is true, so this used to report a filter on a completely clean view.
  ].some((val) => (val ?? "").toString().trim() !== "");

  const columnFilters = useMemo<ColumnFiltersState>(() => {
    const next: ColumnFiltersState = [];

    const statuses = parseStatusFilter(filter.status, REPOSITORY_FILTER_STATUSES);
    if (statuses.length > 0) {
      next.push({ id: "status", value: statuses });
    }

    if (filter.owner) {
      next.push({ id: "owner", value: filter.owner });
    }

    if (filter.organization) {
      next.push({ id: "organization", value: filter.organization });
    }

    if (filter.destinationOrganization) {
      next.push({
        id: "destinationOrganization",
        value: filter.destinationOrganization,
      });
    }

    if (filter.hasOverrides) {
      next.push({ id: "hasOverrides", value: filter.hasOverrides });
    }

    return next;
  }, [
    filter.status,
    filter.owner,
    filter.organization,
    filter.destinationOrganization,
    filter.hasOverrides,
  ]);

  const sorting = useMemo(() => getTableSorting(filter.sort), [filter.sort]);

  const columns = useMemo<ColumnDef<typeof features, Repository>[]>(
    () => [
      {
        id: "fullName",
        accessorFn: (row) => row.fullName,
        sortFn: sortText,
      },
      {
        id: "name",
        accessorFn: (row) => row.name,
        sortFn: sortText,
        enableGlobalFilter: false,
        enableColumnFilter: false,
      },
      {
        id: "owner",
        accessorFn: (row) => row.owner,
        filterFn: "equalsString",
        sortFn: sortText,
      },
      {
        id: "organization",
        accessorFn: (row) => row.organization ?? "",
        filterFn: "equalsString",
      },
      {
        id: "destinationOrganization",
        accessorFn: (row) =>
          row.id ? destinationOwners?.[row.id] ?? "" : "",
        filterFn: "equalsString",
        sortFn: sortText,
        enableGlobalFilter: false,
      },
      {
        id: "status",
        // "queued" while the row waits in a batch (#733).
        accessorFn: (row) => displayStatus(row.status, Boolean(row.id && queuedIds.has(row.id))),
        // Any of the picked statuses (#580).
        filterFn: (row, columnId, value: string[]) => matchesStatusFilter(row.getValue<string>(columnId), value),
        sortFn: (a, b, columnId) =>
          statusRank(a.getValue<string>(columnId)) - statusRank(b.getValue<string>(columnId)),
      },
      {
        id: "hasOverrides",
        // Image names alone add images and override nothing (#693).
        accessorFn: (row) =>
          mirrorOverridesKind(row.mirrorOverrides) === "custom" ? "overridden" : "default",
        filterFn: "equalsString",
        enableGlobalFilter: false,
      },
      {
        id: "importedAt",
        accessorFn: (row) => getTimestamp(row.importedAt),
        enableGlobalFilter: false,
        enableColumnFilter: false,
      },
      {
        id: "updatedAt",
        accessorFn: (row) => getTimestamp(row.updatedAt),
        enableGlobalFilter: false,
        enableColumnFilter: false,
      },
      {
        id: "lastMirrored",
        accessorFn: (row) => getTimestamp(row.lastMirrored),
        enableGlobalFilter: false,
        enableColumnFilter: false,
      },
      {
        // The source's host: GitLab, each Gitea host and GitHub each sit
        // together (#773).
        id: "source",
        accessorFn: (row) => sourceHost(row),
        sortFn: sortText,
        enableGlobalFilter: false,
        enableColumnFilter: false,
      },
    ],
    [destinationOwners, queuedIds]
  );

  const table = useTable({
    features,
    data: repositories,
    columns,
    state: {
      globalFilter: filter.searchTerm ?? "",
      columnFilters,
      sorting,
    },
  });

  // The row model only changes with the data, filters or sort, so the list
  // keeps its identity across other renders.
  const rowModel = table.getRowModel();
  const visibleRepositories = useMemo(
    () => rowModel.rows.map((row) => row.original),
    [rowModel]
  );

  // Repositories per status, for the status filter's list.
  const statusCounts = useMemo(
    () =>
      countStatuses(
        repositories.map((repo) => ({ status: displayStatus(repo.status, Boolean(repo.id && queuedIds.has(repo.id))) }))
      ),
    [repositories, queuedIds]
  );

  const inProgressCount = (statusCounts.mirroring ?? 0) + (statusCounts.syncing ?? 0);
  const queuedCount = statusCounts[QUEUED_STATUS] ?? 0;

  // Only the layout on screen is rendered: a hidden list still built every
  // card. The cards are virtualized against the page scroll like the rows.
  const isDesktop = useMediaQuery("(min-width: 1024px)");
  // A new getItemKey makes the virtualizer re-measure every card.
  const getCardKey = useCallback(
    (index: number) => visibleRepositories[index]?.id ?? index,
    [visibleRepositories]
  );
  const { listRef: cardListRef, virtualizer: cardVirtualizer } = usePageVirtualizer({
    count: isDesktop ? 0 : visibleRepositories.length,
    estimateSize: () => 280,
    getItemKey: getCardKey,
  });

  // Selection handlers
  const handleSelectAll = (checked: boolean) => {
    lastSelectedIndexRef.current = null;
    if (checked) {
      const allIds = new Set(
        visibleRepositories
          .map((repo) => repo.id)
          .filter((id): id is string => !!id)
      );
      onSelectionChange(allIds);
    } else {
      onSelectionChange(new Set());
    }
  };

  const handleSelectRepo = (repoId: string, checked: boolean, index?: number) => {
    const newSelection = new Set(selectedRepoIds);
    if (checked) {
      newSelection.add(repoId);
    } else {
      newSelection.delete(repoId);
    }
    onSelectionChange(newSelection);
    if (index !== undefined) {
      lastSelectedIndexRef.current = index;
    }
  };

  const handleShiftRangeSelect = (currentIndex: number) => {
    const lastIndex = lastSelectedIndexRef.current;
    if (lastIndex === null) {
      const repo = visibleRepositories[currentIndex];
      if (repo?.id) {
        const newSelection = new Set(selectedRepoIds);
        newSelection.add(repo.id);
        onSelectionChange(newSelection);
        lastSelectedIndexRef.current = currentIndex;
      }
      return;
    }
    const start = Math.min(lastIndex, currentIndex);
    const end = Math.max(lastIndex, currentIndex);
    const newSelection = new Set(selectedRepoIds);
    for (let i = start; i <= end; i++) {
      const id = visibleRepositories[i]?.id;
      if (id) newSelection.add(id);
    }
    onSelectionChange(newSelection);
    lastSelectedIndexRef.current = currentIndex;
  };

  const isAllSelected =
    visibleRepositories.length > 0 &&
    visibleRepositories.every((repo) => repo.id && selectedRepoIds.has(repo.id));

  // What every desktop row shares. Rows re-render when the table does, but a
  // scroll only renders the rows coming into view.
  const rowContext: RepositoryRowContext = {
    giteaConfig,
    destination,
    getDestinationLink,
    onSelect: handleSelectRepo,
    onShiftSelect: handleShiftRangeSelect,
    onUpdateDestination: handleUpdateDestination,
    onEditMirrorOptions: setOverridesTarget,
    onOpenSnapshots: (repo) => (snapshotsFor(repo) ? () => setSnapshotsTarget(repo) : undefined),
    onMirror,
    onSync,
    onRetry,
    onSkip,
    onDelete,
    onApproveSync,
    onDismissSync,
  };

  // Mobile card layout for repository. A render function rather than a
  // component declared in here, which React would remount on every render.
  const renderRepositoryCard = (repo: Repository, index: number) => {
    const isLoading = repo.id ? loadingRepoIds.has(repo.id) : false;
    // A queued repository is on its way: its Mirror, Sync or Retry would
    // only queue it twice (#733).
    const queued = Boolean(repo.id && queuedIds.has(repo.id));
    const shownStatus = displayStatus(repo.status, queued);
    const isSelected = repo.id ? selectedRepoIds.has(repo.id) : false;
    const destinationLink = getDestinationLink(repo);

    return (
      <Card>
        <CardContent className="p-4">
          <div className="flex flex-col gap-3">
            {/* Header: checkbox, name, Custom badge and menu share one
                vertically centered row, so the name sits at the same height
                whether or not the badge is present. Secondary badges get
                their own row below, indented to the name. */}
            <div className="space-y-1.5">
              <div className="flex items-center gap-3">
                <div
                  className="flex shrink-0 items-center"
                  onClickCapture={(e) => {
                    if (e.shiftKey && repo.id) {
                      e.stopPropagation();
                      handleShiftRangeSelect(index);
                    }
                  }}
                >
                  <Checkbox
                    checked={isSelected}
                    onCheckedChange={(checked) => repo.id && handleSelectRepo(repo.id, checked as boolean, index)}
                    className="h-5 w-5"
                    aria-label={t("selectRepo", { name: repo.name })}
                  />
                </div>
                <h3 className="min-w-0 flex-1 truncate text-base font-medium">{repo.name}</h3>
                <MirrorOptionsBadge overrides={repo.mirrorOverrides} variant="card" />
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <Button variant="ghost" size="icon" className="h-8 w-8 shrink-0" disabled={isLoading}>
                      <MoreVertical className="h-4 w-4" />
                    </Button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end">
                    <DropdownMenuItem onClick={() => setOverridesTarget(repo)}>
                      <SlidersHorizontal className="h-4 w-4 mr-2" />
                      {t("mirrorOptions")}
                    </DropdownMenuItem>
                    {snapshotsFor(repo) && (
                      <DropdownMenuItem onClick={() => setSnapshotsTarget(repo)}>
                        <History className="h-4 w-4 mr-2" />
                        {tSnapshots("menuItem")}
                      </DropdownMenuItem>
                    )}
                  </DropdownMenuContent>
                </DropdownMenu>
              </div>
              {(repo.isPrivate || repo.isForked || repo.isStarred) && (
                <div className="flex flex-wrap items-center gap-2 pl-8">
                  {repo.isPrivate && <Badge variant="secondary" className="text-xs h-5"><Lock className="h-3 w-3 mr-1" />{tCommon("private")}</Badge>}
                  {repo.isForked && <Badge variant="secondary" className="text-xs h-5"><GitFork className="h-3 w-3 mr-1" />{tCommon("fork")}</Badge>}
                  {repo.isStarred && <Badge variant="secondary" className="text-xs h-5"><Star className="h-3 w-3 mr-1" />{tCommon("starred")}</Badge>}
                </div>
              )}
            </div>

            {/* Details: owner/org/destination on the left, status and last
                sync stacked on the right so the row's width is used. */}
            <div className="flex items-start justify-between gap-3">
              <div className="min-w-0 flex-1 space-y-1 text-sm text-muted-foreground">
                <div className="flex items-center gap-2">
                  <span className="text-xs font-medium uppercase tracking-wider text-muted-foreground">{t("cardOwner")}</span>
                  <span className="truncate">{repo.owner}</span>
                </div>
                {repo.organization && (
                  <div className="flex items-center gap-2">
                    <span className="text-xs font-medium uppercase tracking-wider text-muted-foreground">{t("cardOrg")}</span>
                    <span className="truncate">{repo.organization}</span>
                  </div>
                )}
                {repo.destinationOrg && (
                  <div className="flex items-center gap-2">
                    <span className="text-xs font-medium uppercase tracking-wider text-muted-foreground">{t("cardDest")}</span>
                    <span className="truncate">{repo.destinationOrg}</span>
                  </div>
                )}
              </div>
              <div className="flex shrink-0 flex-col items-end gap-1">
                <Badge className={statusBadgeClass(shownStatus)} variant="secondary">
                  {statusLabel(shownStatus)}
                </Badge>
                <span className="text-xs text-muted-foreground">
                  {formatLastSyncTime(repo.lastMirrored ?? null)}
                </span>
              </div>
            </div>

            {/* Actions */}
            <div className="flex flex-col gap-2">
              {/* Primary action button */}
              {(repo.status === "imported" || repo.status === "failed") && (
                <Button
                  size="default"
                  variant="default"
                  onClick={() => repo.id && onMirror({ repoId: repo.id })}
                  disabled={isLoading || queued}
                  className="w-full h-10"
                >
                  {isLoading ? (
                    <>
                      <FlipHorizontal className="h-4 w-4 mr-2 animate-spin" />
                      {t("mirroring")}
                    </>
                  ) : (
                    <>
                      <FlipHorizontal className="h-4 w-4 mr-2" />
                      {t("mirrorRepository")}
                    </>
                  )}
                </Button>
              )}
              {(repo.status === "mirrored" || repo.status === "synced") && (
                <Button
                  size="default"
                  variant="outline"
                  onClick={() => repo.id && onSync({ repoId: repo.id })}
                  disabled={isLoading || queued}
                  className="w-full h-10"
                >
                  {isLoading ? (
                    <>
                      <RefreshCw className="h-4 w-4 mr-2 animate-spin" />
                      {t("syncing")}
                    </>
                  ) : (
                    <>
                      <RefreshCw className="h-4 w-4 mr-2" />
                      {t("syncRepository")}
                    </>
                  )}
                </Button>
              )}
              {repo.status === "failed" && (
                <Button
                  size="default"
                  variant="destructive"
                  onClick={() => repo.id && onRetry({ repoId: repo.id })}
                  disabled={isLoading || queued}
                  className="w-full h-10"
                >
                  {isLoading ? (
                    <>
                      <RotateCcw className="h-4 w-4 mr-2 animate-spin" />
                      {t("retrying")}
                    </>
                  ) : (
                    <>
                      <RotateCcw className="h-4 w-4 mr-2" />
                      {t("retryMirror")}
                    </>
                  )}
                </Button>
              )}
              {repo.status === "pending-approval" && (
                <div className="flex gap-2 w-full">
                  <Button
                    size="default"
                    variant="default"
                    onClick={() => repo.id && onApproveSync?.({ repoId: repo.id })}
                    disabled={isLoading}
                    className="flex-1 h-10"
                  >
                    {isLoading ? (
                      <>
                        <Check className="h-4 w-4 mr-2 animate-spin" />
                        {t("approving")}
                      </>
                    ) : (
                      <>
                        <Check className="h-4 w-4 mr-2" />
                        {t("approveSync")}
                      </>
                    )}
                  </Button>
                  <Button
                    size="default"
                    variant="outline"
                    onClick={() => repo.id && onDismissSync?.({ repoId: repo.id })}
                    disabled={isLoading}
                    className="flex-1 h-10"
                  >
                    <X className="h-4 w-4 mr-2" />
                    {tActions("dismiss")}
                  </Button>
                </div>
              )}

              {/* Ignore/Include button */}
              {repo.status === "ignored" ? (
                <Button
                  size="default"
                  variant="outline"
                  onClick={() => repo.id && onSkip({ repoId: repo.id, skip: false })}
                  disabled={isLoading}
                  className="w-full h-10"
                >
                  <Check className="h-4 w-4 mr-2" />
                  {t("includeRepository")}
                </Button>
              ) : (
                <Button
                  size="default"
                  variant="ghost"
                  onClick={() => repo.id && onSkip({ repoId: repo.id, skip: true })}
                  disabled={isLoading}
                  className="w-full h-10"
                >
                  <Ban className="h-4 w-4 mr-2" />
                  {t("ignoreRepository")}
                </Button>
              )}

              {/* External links */}
              <div className="flex gap-2">
                <Button variant="outline" size="default" className="flex-1 h-10 min-w-0" asChild>
                  <a
                    href={repo.url}
                    target="_blank"
                    rel="noopener noreferrer"
                    title={t("viewOn", { platform: repositorySourceInfo(repo).label })}
                    className="flex items-center justify-center gap-2"
                  >
                    <SourceIcon provider={repositorySourceInfo(repo).provider} className="h-4 w-4 flex-shrink-0" />
                    <span className="text-xs">{repositorySourceInfo(repo).label}</span>
                  </a>
                </Button>
                {destinationLink.url ? (
                  <Button variant="outline" size="default" className="flex-1 h-10 min-w-0" asChild>
                    <a
                      href={destinationLink.url}
                      target="_blank"
                      rel="noopener noreferrer"
                      title={t("viewOn", { platform: destinationLink.label })}
                      className="flex items-center justify-center gap-2"
                    >
                      <DestinationIcon provider={destinationLink.provider} className="h-4 w-4 flex-shrink-0" />
                      <span className="text-xs">{destinationLink.label}</span>
                    </a>
                  </Button>
                ) : (
                  <Button variant="outline" size="default" disabled className="flex-1 h-10 min-w-0">
                    <DestinationIcon provider={destinationLink.provider} className="h-4 w-4" />
                    <span className="text-xs ml-2">{destinationLink.label}</span>
                  </Button>
                )}
              </div>
            </div>
          </div>
        </CardContent>
      </Card>
    );
  };

  // Clicking a header sorts by it, and clicking it again reverses the
  // order. The Sort menu shows the same choice (#773).
  const currentSort = parseSort(filter.sort);
  const handleSort = (field: SortField) => {
    const desc = currentSort.field === field ? !currentSort.desc : SORT_FIELDS[field].descFirst;
    setFilter({ ...filter, sort: `${field}-${desc ? "desc" : "asc"}` });
  };
  // The Actions column has one width for the header and every row, so no
  // row's buttons push the other columns out of line. It fits the longest
  // action label in the current language: icon, label and the arrow button.
  const actionsColumnStyle = useMemo(() => {
    const labels = [
      tActions("sync"),
      tActions("mirror"),
      tCommon("retry"),
      tActions("approve"),
      tActions("include"),
      tActions("ignore"),
    ];
    const longest = Math.max(...labels.map(labelWidthRem));
    // Status badges may wrap between words, so the Status column only needs
    // room for the longest word (badge text is smaller than button text). Its
    // minimum is marked important to win over the rows' [&>*]:min-w-0.
    const longestWord = Math.max(
      ...REPOSITORY_FILTER_STATUSES.flatMap((status) => statusLabel(status).split(/\s+/)).map(
        (word) => labelWidthRem(word) * 0.86
      )
    );
    return {
      "--actions-column": `${(longest + 7).toFixed(2)}rem`,
      "--status-column": `${(longestWord + 2.75).toFixed(2)}rem`,
    } as CSSProperties;
  }, [tActions, tCommon, statusLabel]);

  const headerCells = (
    <>
      <SortHeader field="name" sort={currentSort} onSort={handleSort} className="px-0 flex-[2.3]">
        {t("columns.repository")}
      </SortHeader>
      <SortHeader field="owner" sort={currentSort} onSort={handleSort} className="flex-[1]">
        {t("columns.owner")}
      </SortHeader>
      <SortHeader field="organization" sort={currentSort} onSort={handleSort} className="flex-[1]">
        {t("columns.organization")}
      </SortHeader>
      <SortHeader field="mirrored" sort={currentSort} onSort={handleSort} className="flex-[1]">
        {t("columns.lastMirrored")}
      </SortHeader>
      <SortHeader field="status" sort={currentSort} onSort={handleSort} className="flex-[1.2] min-w-[var(--status-column)]!">
        {t("columns.status")}
      </SortHeader>
      <div className="h-full p-3 text-sm font-medium hyphens-auto break-words flex-none w-[var(--actions-column)]">{t("columns.actions")}</div>
      <SortHeader
        field="source"
        sort={currentSort}
        onSort={handleSort}
        title={t("sortBySource")}
        className="flex-[0.8] text-center"
      >
        {t("columns.links")}
      </SortHeader>
    </>
  );

  /* Sits above the table in both the loading and loaded states so the
     controls do not appear and disappear as data arrives. */
  const filterRow = (
    <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
      <div className="flex items-center gap-2">
        <span className="text-sm text-muted-foreground">
          {hasAnyFilter
            ? t("showingCount", { visible: visibleRepositories.length, total: repositories.length })
            : tCommon("repositories", { count: repositories.length })}
        </span>
        {/* What is left of the running batches (#733); a click lists them. */}
        {(inProgressCount > 0 || queuedCount > 0) && (
          <Button
            variant="ghost"
            size="sm"
            className="h-8 px-2 text-sm font-normal text-muted-foreground"
            title={t("queueShow")}
            onClick={() => setFilter({ ...filter, status: QUEUE_FILTER as FilterParams["status"] })}
          >
            <RefreshCw className={cn("mr-1.5 h-3.5 w-3.5", inProgressCount > 0 && "animate-spin")} />
            {t("queueSummary", { active: inProgressCount, queued: queuedCount })}
          </Button>
        )}
        {hasAnyFilter && (
          <Button
            variant="ghost"
            size="sm"
            onClick={() =>
              setFilter({
                searchTerm: "",
                status: "",
                organization: "",
                destinationOrganization: "",
                owner: "",
                hasOverrides: "",
                sort: filter.sort || "imported-desc",
              })
            }
          >
            {tCommon("clearFilters")}
          </Button>
        )}
      </div>

      <div className="hidden flex-wrap items-center gap-2 lg:flex">
        {/* Here rather than beside the owner and organization filters, which
            leave no room for it at 1280px and below. */}
        <DestinationCombobox
          className="h-9"
          options={destinationOptions}
          value={filter.destinationOrganization || ""}
          onChange={(destinationOrganization: string) =>
            setFilter({ ...filter, destinationOrganization })
          }
        />

        <StatusFilter
          value={filter.status || ""}
          onChange={(status) => setFilter({ ...filter, status: status as FilterParams["status"] })}
          counts={statusCounts}
          statuses={REPOSITORY_FILTER_STATUSES}
        />

        <Select
          value={filter.hasOverrides || "all"}
          onValueChange={(value) =>
            setFilter({
              ...filter,
              hasOverrides:
                value === "all" ? "" : (value as "overridden" | "default"),
            })
          }
        >
          <SelectTrigger className="h-10 w-auto min-w-[170px]">
            <SelectValue placeholder={tFilter("allMirrorOptions")} />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">{tFilter("allMirrorOptions")}</SelectItem>
            <SelectItem value="overridden">{tFilter("customOptions")}</SelectItem>
            <SelectItem value="default">{tFilter("usingDefaults")}</SelectItem>
          </SelectContent>
        </Select>

        <Select
          value={filter.sort || "imported-desc"}
          onValueChange={(value) => setFilter({ ...filter, sort: value })}
        >
          <SelectTrigger className="h-10 w-auto min-w-[190px]">
            <SelectValue placeholder={tFilter("sortPlaceholder")} />
          </SelectTrigger>
          <SelectContent>
            {REPOSITORY_SORT_OPTIONS.map((option) => (
              <SelectItem key={option.value} value={option.value}>
                {tFilter(`sort.${option.labelKey}`)}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>
    </div>
  );

  return isLoading ? (
    <div>
      {filterRow}
      <div className="space-y-3 lg:space-y-0">
        {/* Mobile skeleton */}
        <div className="lg:hidden">
          {Array.from({ length: 5 }).map((_, i) => (
            <Card key={i} className="mb-3">
              <CardContent className="p-4">
                <div className="flex items-start gap-3">
                  <Skeleton className="h-4 w-4 mt-1" />
                  <div className="flex-1 space-y-3">
                    <Skeleton className="h-5 w-3/4" />
                    <Skeleton className="h-4 w-1/2" />
                    <Skeleton className="h-4 w-1/3" />
                    <div className="flex gap-2">
                      <Skeleton className="h-8 w-20" />
                      <Skeleton className="h-8 w-8" />
                    </div>
                  </div>
                </div>
              </CardContent>
            </Card>
          ))}
        </div>

        {/* Desktop skeleton */}
        <div className="hidden lg:block border rounded-md" style={actionsColumnStyle}>
          <div className="min-h-[45px] flex items-center justify-between border-b bg-muted/50 [&>*]:min-w-0">
            <div className="h-full p-3 flex items-center justify-center flex-[0.3]">
              <Skeleton className="h-4 w-4" />
            </div>
            {headerCells}
          </div>

          {Array.from({ length: 5 }).map((_, i) => (
            <div
              key={i}
              className="h-[65px] flex items-center justify-between border-b bg-transparent [&>*]:min-w-0"
            >
              <div className="h-full p-3 flex items-center justify-center flex-[0.3]">
                <Skeleton className="h-4 w-4" />
              </div>
              <div className="h-full p-3 flex-[2.3]">
                <Skeleton className="h-5 w-48" />
                <Skeleton className="h-3 w-24 mt-1" />
              </div>
              <div className="h-full p-3 flex-[1]">
                <Skeleton className="h-4 w-20" />
              </div>
              <div className="h-full p-3 flex-[1]">
                <Skeleton className="h-4 w-20" />
              </div>
              <div className="h-full p-3 flex-[1]">
                <Skeleton className="h-4 w-24" />
              </div>
              <div className="h-full p-3 flex-[1.2] min-w-[var(--status-column)]!">
                <Skeleton className="h-4 w-16" />
              </div>
              <div className="h-full p-3 flex-none w-[var(--actions-column)]">
                <Skeleton className="h-8 w-20" />
              </div>
              <div className="h-full p-3 flex-[0.8] flex items-center justify-center gap-1">
                <Skeleton className="h-8 w-8" />
                <Skeleton className="h-8 w-8" />
              </div>
            </div>
          ))}
        </div>
      </div>
    </div>
  ) : (
    <div className="flex h-full min-h-0 flex-col">
      {filterRow}

      {visibleRepositories.length === 0 ? (
        <div className="text-center py-8">
          <p className="text-muted-foreground">
            {hasAnyFilter ? t("noMatches") : t("noRepositories")}
          </p>
        </div>
      ) : (
        <div className="flex min-h-0 flex-1 flex-col">
          {/* Mobile card view: flows in the page scroll rather than its own. */}
          {!isDesktop && (
          <div className="lg:hidden pb-20">
            {/* Select all checkbox */}
            <div className="flex items-center gap-3 mb-3 p-3 bg-muted/50 rounded-md">
              <Checkbox
                checked={isAllSelected}
                onCheckedChange={handleSelectAll}
                aria-label={t("selectAllAria")}
                className="h-5 w-5"
              />
              <span className="text-sm font-medium">
                {t("selectAllCount", { count: visibleRepositories.length })}
              </span>
            </div>

            {/* Repository cards, only the ones near the viewport */}
            <div ref={cardListRef} className="relative" style={{ height: cardVirtualizer.getTotalSize() }}>
              {cardVirtualizer.getVirtualItems().map((item) => {
                const repo = visibleRepositories[item.index];
                if (!repo) return null;
                return (
                  <div
                    key={item.key}
                    data-index={item.index}
                    ref={cardVirtualizer.measureElement}
                    className="absolute left-0 top-0 w-full pb-3"
                    style={{ transform: `translateY(${item.start - cardVirtualizer.options.scrollMargin}px)` }}
                  >
                    {renderRepositoryCard(repo, item.index)}
                  </div>
                );
              })}
            </div>
          </div>
          )}

          {/* Desktop table view */}
          {isDesktop && (
          <div className="hidden lg:flex min-h-0 flex-1 flex-col border rounded-md" style={actionsColumnStyle}>
            {/* Table header */}
            <div className="min-h-[45px] flex items-center justify-between border-b bg-muted/50 [&>*]:min-w-0">
              <div className="h-full p-3 flex items-center justify-center flex-[0.3]">
                <Checkbox
                  checked={isAllSelected}
                  onCheckedChange={handleSelectAll}
                  aria-label={t("selectAllAria")}
                />
              </div>
              {headerCells}
            </div>

            <RepositoryTableRows
              repositories={visibleRepositories}
              selectedRepoIds={selectedRepoIds}
              loadingRepoIds={loadingRepoIds}
              queuedIds={queuedIds}
              organizationDestinations={organizationDestinations}
              destinationOwners={destinationOwners}
              context={rowContext}
            />
          </div>
          )}
        </div>
      )}

      <MirrorOverridesDialog
        open={!!overridesTarget}
        onOpenChange={(open) => {
          if (!open) setOverridesTarget(null);
        }}
        targetKind="repository"
        targetName={overridesTarget?.fullName ?? ""}
        targetId={overridesTarget?.id ?? null}
        value={overridesTarget?.mirrorOverrides ?? null}
        inheritedFrom={inheritedMirrorOptions}
        inheritedLoading={orgOverridesLoading}
        isStarred={!!overridesTarget?.isStarred}
        starredCodeOnly={!!advancedOptions?.starredCodeOnly}
        destinationProvider={giteaConfig?.provider}
        sourceProvider={overridesTarget?.sourceProvider}
        inheritedScope={overridesTarget?.organization ? "organization" : "global"}
        onSave={async (overrides) => {
          if (overridesTarget?.id) {
            await handleUpdateMirrorOverrides(overridesTarget.id, overrides);
          }
        }}
      />

      <SnapshotsDialog
        open={!!snapshotsTarget}
        onOpenChange={(open) => {
          if (!open) setSnapshotsTarget(null);
        }}
        repository={snapshotsTarget?.id ? { id: snapshotsTarget.id, fullName: snapshotsTarget.fullName } : null}
      />
    </div>
  );
}

/** A column header that sorts the table by its field; a second click reverses it (#773). */
function SortHeader({
  field,
  sort,
  onSort,
  title,
  className,
  children,
}: {
  field: SortField;
  sort: { field: SortField; desc: boolean };
  onSort: (field: SortField) => void;
  title?: string;
  className?: string;
  children: ReactNode;
}) {
  const active = sort.field === field;
  const Icon = active ? (sort.desc ? ArrowDown : ArrowUp) : ChevronsUpDown;
  return (
    <div className={cn("h-full p-3 text-sm font-medium hyphens-auto break-words", className)}>
      <button
        type="button"
        onClick={() => onSort(field)}
        title={title}
        className="group -mx-1 inline-flex cursor-pointer items-center gap-1 rounded-sm px-1 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        {children}
        <Icon
          aria-hidden
          className={cn(
            "h-3.5 w-3.5 shrink-0",
            active
              ? "text-foreground"
              : "text-muted-foreground opacity-0 group-hover:opacity-100 group-focus-visible:opacity-100"
          )}
        />
      </button>
    </div>
  );
}

/** A repository's link to its mirror, and the destination that mirror is on. */
type DestinationLink = ReturnType<typeof destinationInfo> & { url: string | null };

/** Rough width of a button label in rem at text-sm, for the Actions column. */
function labelWidthRem(label: string): number {
  let width = 0;
  for (const char of label) {
    const code = char.codePointAt(0) ?? 0;
    // CJK is about a full em wide; Cyrillic and capitals a bit wider than
    // Latin lower case.
    width +=
      code >= 0x2e80 ? 0.9 : char !== char.toLowerCase() || (code >= 0x400 && code < 0x530) ? 0.6 : 0.5;
  }
  return width;
}

type RepositoryRowContext = {
  giteaConfig: ReturnType<typeof useGiteaConfig>["giteaConfig"];
  destination: ReturnType<typeof destinationInfo>;
  getDestinationLink: (repository: Repository) => DestinationLink;
  onSelect: (repoId: string, checked: boolean, index: number) => void;
  onShiftSelect: (index: number) => void;
  onUpdateDestination: (
    repoId: string,
    newDestination: string | null,
    options?: DestinationUpdateOptions
  ) => Promise<void>;
  onEditMirrorOptions: (repository: Repository) => void;
  /** Opens a repository's snapshots, when it can have any. */
  onOpenSnapshots: (repository: Repository) => (() => void) | undefined;
} & Pick<
  RepositoryTableProps,
  "onMirror" | "onSync" | "onRetry" | "onSkip" | "onDelete" | "onApproveSync" | "onDismissSync"
>;

/**
 * The desktop table body. It owns the virtualizer so a scroll renders only
 * this list, not the filters and header above it, and the rows are memoized so
 * only the ones scrolling into view render.
 */
function RepositoryTableRows({
  repositories,
  selectedRepoIds,
  loadingRepoIds,
  queuedIds,
  organizationDestinations,
  destinationOwners,
  context,
}: {
  repositories: Repository[];
  selectedRepoIds: Set<string>;
  loadingRepoIds: Set<string>;
  queuedIds: ReadonlySet<string>;
  organizationDestinations?: Record<string, string>;
  destinationOwners?: Record<string, string>;
  context: RepositoryRowContext;
}) {
  const scrollRef = useRef<HTMLDivElement>(null);
  // A new getItemKey makes the virtualizer re-measure every row, so it only
  // changes with the list.
  const getItemKey = useCallback(
    (index: number) => repositories[index]?.id ?? index,
    [repositories]
  );
  const virtualizer = useVirtualizer({
    count: repositories.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => 65,
    overscan: 5,
    getItemKey,
  });

  return (
    <div ref={scrollRef} className="flex min-h-0 flex-1 flex-col overflow-y-auto">
      <div
        style={{
          height: `${virtualizer.getTotalSize()}px`,
          position: "relative",
        }}
      >
        {virtualizer.getVirtualItems().map((virtualRow) => {
          const repo = repositories[virtualRow.index];
          if (!repo) return null;
          return (
            <RepositoryTableRow
              key={virtualRow.key}
              repo={repo}
              index={virtualRow.index}
              start={virtualRow.start}
              measureRef={virtualizer.measureElement}
              selected={repo.id ? selectedRepoIds.has(repo.id) : false}
              loading={loadingRepoIds.has(repo.id ?? "")}
              queued={Boolean(repo.id && queuedIds.has(repo.id))}
              organizationDestination={
                repo.organization ? organizationDestinations?.[repo.organization] : undefined
              }
              resolvedDestination={repo.id ? destinationOwners?.[repo.id] : undefined}
              context={context}
            />
          );
        })}
      </div>
    </div>
  );
}

const RepositoryTableRow = memo(function RepositoryTableRow({
  repo,
  index,
  start,
  measureRef,
  selected,
  loading,
  queued,
  organizationDestination,
  resolvedDestination,
  context,
}: {
  repo: Repository;
  index: number;
  start: number;
  measureRef: (element: HTMLDivElement | null) => void;
  selected: boolean;
  loading: boolean;
  /** Waiting in a batch (#733): shown as queued, with its action held. */
  queued: boolean;
  organizationDestination?: string;
  resolvedDestination?: string;
  context: RepositoryRowContext;
}) {
  const t = useTranslations("repositories.table");
  const tCommon = useTranslations("common");
  const statusLabel = useStatusLabel();
  const shownStatus = displayStatus(repo.status, queued);
  return (
      <div
              ref={measureRef}
        style={{
          position: "absolute",
          top: 0,
          left: 0,
          transform: `translateY(${start}px)`,
          width: "100%",
        }}
        data-index={index}
        className="h-[65px] flex items-center justify-between bg-transparent border-b hover:bg-muted/50 [&>*]:min-w-0"
      >
        {/* Checkbox */}
        <div
          className="h-full p-3 flex items-center justify-center flex-[0.3]"
          onClickCapture={(e) => {
            if (e.shiftKey && repo.id) {
              e.stopPropagation();
              context.onShiftSelect(index);
            }
          }}
        >
          <Checkbox
            checked={selected}
            onCheckedChange={(checked) => repo.id && context.onSelect(repo.id, !!checked, index)}
            aria-label={t("selectRepo", { name: repo.name })}
          />
        </div>

        {/* Repository */}
        <MarqueeTrigger className="h-full py-3 flex items-center gap-2 flex-[2.3] min-w-0">
          <div className="flex-1 min-w-0">
            <div className="font-medium flex items-center gap-1 min-w-0">
              <MarqueeText>{repo.name}</MarqueeText>
              {repo.isStarred && (
                <Star className="h-3 w-3 shrink-0 fill-yellow-500 text-yellow-500" />
              )}
            </div>
            <MarqueeText className="text-xs text-muted-foreground">
              {repo.fullName}
            </MarqueeText>
          </div>
          {repo.isPrivate && (
            <span className="ml-2 shrink-0 rounded-full bg-muted px-2 py-0.5 text-xs">
              {tCommon("private")}
            </span>
          )}
          {repo.isForked && (
            <span className="ml-2 shrink-0 rounded-full bg-muted px-2 py-0.5 text-xs">
              {tCommon("fork")}
            </span>
          )}
          <MirrorOptionsBadge overrides={repo.mirrorOverrides} variant="row" />
        </MarqueeTrigger>
        {/* Owner */}
        <div className="h-full p-3 flex items-center flex-[1]">
          <p className="text-sm min-w-0 truncate">{repo.owner}</p>
        </div>

        {/* Organization */}
        <div className="h-full p-3 flex items-center flex-[1]">
          <InlineDestinationEditor
            repository={repo}
            giteaConfig={context.giteaConfig}
            organizationDestination={organizationDestination}
            resolvedDestination={resolvedDestination}
            onUpdate={context.onUpdateDestination}
            isUpdating={loading}
          />
        </div>

        {/* Last Mirrored */}
        <div className="h-full p-3 flex items-center flex-[1]">
          <p className="text-sm min-w-0 break-words">
            {formatLastSyncTime(repo.lastMirrored ?? null)}
          </p>
        </div>

        {/* Status */}
        <div className="h-full p-3 flex items-center flex-[1.2] min-w-[var(--status-column)]!">
          {shownStatus === "failed" && repo.errorMessage ? (
            <TooltipProvider>
              <Tooltip>
                <TooltipTrigger asChild>
                  <Badge
                    variant="destructive"
                    className="cursor-help whitespace-normal text-center leading-tight"
                  >
                    {statusLabel(repo.status)}
                  </Badge>
                </TooltipTrigger>
                <TooltipContent className="max-w-xs">
                  <p className="text-sm">{repo.errorMessage}</p>
                </TooltipContent>
              </Tooltip>
            </TooltipProvider>
          ) : (
            <Badge className={cn(statusBadgeClass(shownStatus), "whitespace-normal text-center leading-tight")} variant="secondary">
              {statusLabel(shownStatus)}
            </Badge>
          )}
        </div>
        {/* Actions */}
        <div className="h-full p-3 flex items-center justify-start flex-none w-[var(--actions-column)]">
          <RepoActionButton
            repo={{ id: repo.id ?? "", status: repo.status }}
            isLoading={loading}
            queued={queued}
            onMirror={() => context.onMirror({ repoId: repo.id ?? "" })}
            onSync={() => context.onSync({ repoId: repo.id ?? "" })}
            onRetry={() => context.onRetry({ repoId: repo.id ?? "" })}
            onSkip={(skip) => context.onSkip({ repoId: repo.id ?? "", skip })}
            onDelete={context.onDelete && repo.id ? () => context.onDelete?.(repo.id as string) : undefined}
            onApproveSync={context.onApproveSync ? () => context.onApproveSync?.({ repoId: repo.id ?? "" }) : undefined}
            onDismissSync={context.onDismissSync ? () => context.onDismissSync?.({ repoId: repo.id ?? "" }) : undefined}
            onEditMirrorOptions={repo.id ? () => context.onEditMirrorOptions(repo) : undefined}
            onOpenSnapshots={context.onOpenSnapshots(repo)}
          />
        </div>
        {/* Links */}
        <div className="h-full p-3 flex items-center justify-center gap-x-2 flex-[0.8]">
          {(() => {
            const link = context.getDestinationLink(repo);

            // Determine tooltip based on status and configuration
            let tooltip: string;
            const destination = link.label;
            if (!context.giteaConfig?.url) {
              tooltip = t("destinationNotConfigured", { destination });
            } else if (repo.status === 'imported') {
              tooltip = t("notYetMirrored", { destination });
            } else if (repo.status === 'failed') {
              tooltip = t("mirroringFailed");
            } else if (repo.status === 'mirroring') {
              tooltip = t("beingMirrored", { destination });
            } else if (link.url) {
              tooltip = t("viewOn", { platform: destination });
            } else {
              tooltip = t("destinationUnavailable", { destination });
            }

            return link.url ? (
              <Button variant="ghost" size="icon" asChild>
                <a
                  href={link.url}
                  target="_blank"
                  rel="noopener noreferrer"
                  title={tooltip}
                >
                  <DestinationIcon provider={link.provider} className="h-4 w-4" />
                </a>
              </Button>
            ) : (
              <Button variant="ghost" size="icon" disabled title={tooltip}>
                <DestinationIcon provider={link.provider} className="h-4 w-4" />
              </Button>
            );
          })()}
          <Button variant="ghost" size="icon" asChild>
            <a
              href={repo.url}
              target="_blank"
              rel="noopener noreferrer"
              title={t("viewOn", { platform: repositorySourceInfo(repo).label })}
            >
              <SourceIcon provider={repositorySourceInfo(repo).provider} className="h-4 w-4" />
            </a>
          </Button>
        </div>
      </div>
  );
});

/**
 * What a repository's Mirror options amount to (#693): "Custom" when it
 * changes options it would otherwise inherit, "Images" when all it sets is
 * Image names, which add images to copy and override nothing.
 */
function MirrorOptionsBadge({
  overrides,
  variant,
}: {
  overrides: Repository["mirrorOverrides"];
  variant: "card" | "row";
}) {
  const t = useTranslations("repositories.table");
  const kind = mirrorOverridesKind(overrides);
  if (!kind) return null;
  const names = listContainerImageNames(overrides).join(", ");
  // Only what is set: whether the images get copied depends on the
  // Container images option this badge does not resolve.
  const description =
    kind === "custom"
      ? names
        ? t("customOptionsWithImages", { names })
        : t("customOptionsDescription")
      : names
        ? t(onlyNamedContainerImages(parseMirrorOverrides(overrides)) ? "imageNamesOnly" : "imageNames", { names })
        : "";
  const label = kind === "custom" ? t("badgeCustom") : t("badgeImages");
  const Icon = kind === "custom" ? SlidersHorizontal : Container;

  // Focusable, so the tooltip opens from the keyboard too.
  const trigger =
    variant === "card" ? (
      <Badge variant="outline" className="h-6 shrink-0 text-xs" tabIndex={0}>
        <Icon className="h-3 w-3" />
        {label}
      </Badge>
    ) : (
      <span
        tabIndex={0}
        className={cn(
          "ml-2 shrink-0 rounded-full px-2 py-0.5 text-xs outline-none focus-visible:ring-2 focus-visible:ring-ring/50",
          kind === "custom" ? "bg-amber-500/10 text-amber-600 dark:text-amber-400" : "bg-muted"
        )}
      >
        {label}
      </span>
    );
  return (
    <TooltipProvider>
      <Tooltip>
        <TooltipTrigger asChild>{trigger}</TooltipTrigger>
        <TooltipContent className="max-w-xs">{description}</TooltipContent>
      </Tooltip>
    </TooltipProvider>
  );
}

function RepoActionButton({
  repo,
  isLoading,
  queued = false,
  onMirror,
  onSync,
  onRetry,
  onSkip,
  onDelete,
  onApproveSync,
  onDismissSync,
  onEditMirrorOptions,
  onOpenSnapshots,
}: {
  repo: { id: string; status: string };
  isLoading: boolean;
  /** Waiting in a batch (#733): the primary action is held, like a running one. */
  queued?: boolean;
  onMirror: () => void;
  onSync: () => void;
  onRetry: () => void;
  onSkip: (skip: boolean) => void;
  onDelete?: () => void;
  onApproveSync?: () => void;
  onDismissSync?: () => void;
  onEditMirrorOptions?: () => void;
  onOpenSnapshots?: () => void;
}) {
  const t = useTranslations("repositories.table");
  const tSnapshots = useTranslations("snapshots");
  const tActions = useTranslations("repositories.actions");
  const tCommon = useTranslations("common");
  // For pending-approval repos, Approve with the other choices under the
  // arrow, the same shape as the other rows.
  if (repo.status === "pending-approval") {
    return (
      <DropdownMenu>
        <div className="flex w-full">
          <Button
            disabled={isLoading}
            onClick={onApproveSync}
            className="min-w-0 flex-1 justify-start rounded-r-none"
          >
            <Check className="h-4 w-4 mr-1" />
            {tActions("approve")}
          </Button>
          <DropdownMenuTrigger asChild>
            <Button
              disabled={isLoading}
              className="rounded-l-none px-2 border-l border-primary-foreground/20"
              aria-label={tSnapshots("moreActions")}
            >
              <ChevronDown className="h-4 w-4" />
            </Button>
          </DropdownMenuTrigger>
        </div>
        <DropdownMenuContent align="end">
          <DropdownMenuItem onClick={onDismissSync}>
            <X className="h-4 w-4 mr-2" />
            {tActions("dismiss")}
          </DropdownMenuItem>
          {onEditMirrorOptions && (
            <DropdownMenuItem onClick={onEditMirrorOptions}>
              <SlidersHorizontal className="h-4 w-4 mr-2" />
              {t("mirrorOptions")}
            </DropdownMenuItem>
          )}
          {onOpenSnapshots && (
            <DropdownMenuItem onClick={onOpenSnapshots}>
              <History className="h-4 w-4 mr-2" />
              {tSnapshots("menuItem")}
            </DropdownMenuItem>
          )}
        </DropdownMenuContent>
      </DropdownMenu>
    );
  }

  // For ignored repos, show an "Include" action
  if (repo.status === "ignored") {
    return (
      <Button
        variant="outline"
        disabled={isLoading}
        onClick={() => onSkip(false)}
        className="w-full justify-start"
      >
        <Check className="h-4 w-4 mr-1" />
        {tActions("include")}
      </Button>
    );
  }

  // For actionable statuses, show action + dropdown for skip
  let primaryLabel = "";
  let primaryIcon = <></>;
  let primaryOnClick = () => {};
  let primaryDisabled = isLoading || queued;
  let primaryTooltip: string | undefined;
  let showPrimaryAction = true;

  if (repo.status === "failed") {
    primaryLabel = tCommon("retry");
    primaryIcon = <RotateCcw className="h-4 w-4" />;
    primaryOnClick = onRetry;
  } else if (["mirrored", "synced", "syncing", "archived"].includes(repo.status)) {
    primaryLabel = tActions("sync");
    primaryIcon = <RefreshCw className="h-4 w-4" />;
    primaryOnClick = onSync;
    primaryDisabled ||= repo.status === "syncing";
    // Archived mirrors are left out of automatic syncs, so this button is the
    // way to refresh one. The Archived badge already marks the row; the label
    // stays "Sync" so the column lines up with the other rows.
    if (repo.status === "archived") {
      primaryTooltip = t("archivedSyncTooltip");
    }
  } else if (["imported", "mirroring"].includes(repo.status)) {
    primaryLabel = tActions("mirror");
    primaryIcon = <FlipHorizontal className="h-4 w-4" />;
    primaryOnClick = onMirror;
    primaryDisabled ||= repo.status === "mirroring";
  } else {
    showPrimaryAction = false;
  }

  // If there's no primary action, just show ignore button
  if (!showPrimaryAction) {
    return (
      <Button
        variant="ghost"
        disabled={isLoading}
        onClick={() => onSkip(true)}
        className="w-full justify-start"
      >
        <Ban className="h-4 w-4 mr-1" />
        {tActions("ignore")}
      </Button>
    );
  }

  const primaryButton = (
    <Button
      variant="ghost"
      disabled={primaryDisabled}
      onClick={primaryOnClick}
      className="min-w-0 flex-1 justify-start rounded-r-none"
    >
      {isLoading ? (
        <>
          <RefreshCw className="h-4 w-4 animate-spin mr-1" />
          {primaryLabel}
        </>
      ) : (
        <>
          {primaryIcon}
          <span className="ml-1 truncate">{primaryLabel}</span>
        </>
      )}
    </Button>
  );

  // Show primary action with dropdown for additional actions
  return (
    <DropdownMenu>
      {/* Fills the Actions column, so every row's buttons share their edges. */}
      <div className="flex w-full">
        {primaryTooltip ? (
          <TooltipProvider>
            <Tooltip>
              <TooltipTrigger asChild>{primaryButton}</TooltipTrigger>
              <TooltipContent>{primaryTooltip}</TooltipContent>
            </Tooltip>
          </TooltipProvider>
        ) : (
          primaryButton
        )}
        <DropdownMenuTrigger asChild>
          <Button
            variant="ghost"
            disabled={isLoading}
            className="rounded-l-none px-2 border-l"
          >
            <ChevronDown className="h-4 w-4" />
          </Button>
        </DropdownMenuTrigger>
      </div>
      <DropdownMenuContent align="end">
        {onEditMirrorOptions && (
          <DropdownMenuItem onClick={onEditMirrorOptions}>
            <SlidersHorizontal className="h-4 w-4 mr-2" />
            {t("mirrorOptions")}
          </DropdownMenuItem>
        )}
        {onOpenSnapshots && (
          <DropdownMenuItem onClick={onOpenSnapshots}>
            <History className="h-4 w-4 mr-2" />
            {tSnapshots("menuItem")}
          </DropdownMenuItem>
        )}
        <DropdownMenuItem onClick={() => onSkip(true)}>
          <Ban className="h-4 w-4 mr-2" />
          {t("ignoreRepository")}
        </DropdownMenuItem>
        {onDelete && (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuItem
              className="text-destructive focus:text-destructive"
              onClick={onDelete}
            >
              <Trash2 className="h-4 w-4 mr-2" />
              {t("deleteFromMirror")}
            </DropdownMenuItem>
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

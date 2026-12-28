import { memo, useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { useTranslations } from "use-intl";
import { SourceIcon, repositorySourceInfo } from "@/components/source/SourceIcon";
import { getRepositorySource } from "@/lib/source-providers/kinds";
import { DestinationIcon, destinationInfo } from "@/components/destination/DestinationIcon";
import {
  columnFilteringFeature,
  createFilteredRowModel,
  createSortedRowModel,
  filterFn_equalsString,
  rowSortingFeature,
  tableFeatures,
  useTable,
  type ColumnDef,
  type ColumnFiltersState,
  type SortFn,
  type SortingState,
} from "@tanstack/react-table";
import { useVirtualizer } from "@tanstack/react-virtual";
import { ArrowDownToLine, ArrowUpToLine, Container, FlipHorizontal, GitFork, History, Lock, RefreshCw, RotateCcw, Star, Ban, Check, SlidersHorizontal, Trash2, X } from "lucide-react";
import type { MirrorOverrides, Repository } from "@/lib/db/schema";
import { cn } from "@/lib/utils";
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
import { LastChecked, lastCheckedAt } from "./LastChecked";
import { useStatusLabel } from "./StatusFilter";
import { MirrorNewButton } from "@/components/list/ListToolbar";
import { PhoneRowDetails } from "@/components/list/PhoneRowDetails";
import { RowActions, linkIconClass } from "@/components/list/RowActions";
import { SortHeader } from "@/components/list/SortHeader";
import { actionsColumnWidth, statusColumnWidth } from "@/components/list/column-widths";
import { QUEUE_FILTER, repositorySort, waitingPosition } from "./repository-sort";
import { BulkActionBar, QueueButton, RepositoryToolbar, type BulkAction } from "./RepositoryToolbar";
import {
  QUEUED_STATUS,
  REPOSITORY_FILTER_STATUSES,
  WARNING_STATUS,
  countStatuses,
  displayStatus,
  isStatusFilterActive,
  matchesStatusFilter,
  parseStatusFilter,
} from "@/lib/repository-status-filter";
import { fuzzySearch } from "@/lib/fuzzy-search";
import { MarqueeText, MarqueeTrigger } from "@/components/ui/marquee-text";
import { MirrorOverridesDialog } from "@/components/config/MirrorOverridesDialog";
import { ReconcileDialog } from "./ReconcileDialog";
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
import { Badge } from "@/components/ui/badge";
import { statusBadgeClass } from "@/components/repositories/status-badge";
import { withBase } from "@/lib/base-path";
import { normalizeContainerImageLimit, normalizeContainerImageTags } from "@/lib/utils/container-image-settings";
import {
  DropdownMenuItem,
  DropdownMenuSeparator,
} from "@/components/ui/dropdown-menu";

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
  rowSortingFeature,
  filteredRowModel: createFilteredRowModel(),
  sortedRowModel: createSortedRowModel(),
  filterFns: { equalsString: filterFn_equalsString },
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
  ownerOptions?: string[];
  /** What can be done with the selected repositories. */
  bulkActions: BulkAction[];
  /** Whether Mirror new takes this repository. */
  isNew: (repository: Repository) => boolean;
  onMirrorNew: (repositoryIds: string[]) => void;
  onAdd: () => void;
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
  queuePositions: ReadonlyMap<string, number>;
  onMoveQueue: (ids: string[], position: "first" | "last") => Promise<void>;
}

function getTimestamp(value: Date | string | null | undefined): number {
  if (!value) return 0;
  const timestamp = new Date(value).getTime();
  return Number.isNaN(timestamp) ? 0 : timestamp;
}

function getTableSorting(sortOrder: string | undefined): SortingState {
  const { field, desc } = parseSort(sortOrder);
  const column = SORT_FIELDS[field].column;
  // Rows that tie, such as one owner's repositories, follow by name. Queued
  // ones follow by their place in the queue, the next one first (#862).
  const ties = [
    ...(column === "status" ? [{ id: "queuePosition", desc: false }] : []),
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
  ownerOptions = [],
  bulkActions,
  isNew,
  onMirrorNew,
  onAdd,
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
  queuePositions,
  onMoveQueue,
}: RepositoryTableProps) {
  const t = useTranslations("repositories.table");
  const tActions = useTranslations("repositories.actions");
  const tToolbar = useTranslations("repositories.toolbar");
  const tCommon = useTranslations("common");
  const statusLabel = useStatusLabel();
  const lastSelectedIndexRef = useRef<number | null>(null);
  const { giteaConfig, advancedOptions, mirrorOptions } = useGiteaConfig();
  // Snapshots exist for Gitea and Forgejo mirrors, once there is a mirror.
  const snapshotsFor = (repo: Repository) =>
    Boolean(repo.id) &&
    !isPushDestinationKind(giteaConfig?.provider ?? "gitea") &&
    (Boolean(repo.mirroredLocation) || repo.status !== "imported");
  const [overridesTarget, setOverridesTarget] = useState<Repository | null>(null);
  const [reconcileOpen, setReconcileOpen] = useState(false);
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

  const sortOrder = repositorySort(filter);
  const sorting = useMemo(() => getTableSorting(sortOrder), [sortOrder]);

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
      },
      {
        id: "queuePosition",
        // Only orders the queued rows of a sort by status; the others tie.
        accessorFn: (row) => waitingPosition(row, queuePositions) ?? 0,
        sortFn: (a, b, columnId) => a.getValue<number>(columnId) - b.getValue<number>(columnId),
      },
      {
        id: "status",
        // "queued" while the row waits in a batch (#733).
        accessorFn: (row) => displayStatus(row, Boolean(row.id && queuePositions.has(row.id))),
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
      },
      {
        id: "importedAt",
        accessorFn: (row) => getTimestamp(row.importedAt),
        enableColumnFilter: false,
      },
      {
        id: "updatedAt",
        accessorFn: (row) => getTimestamp(row.updatedAt),
        enableColumnFilter: false,
      },
      {
        id: "lastMirrored",
        accessorFn: lastCheckedAt,
        enableColumnFilter: false,
      },
      {
        // The source's host: GitLab, each Gitea host and GitHub each sit
        // together (#773).
        id: "source",
        accessorFn: (row) => sourceHost(row),
        sortFn: sortText,
        enableColumnFilter: false,
      },
    ],
    [destinationOwners, queuePositions]
  );

  const search = useMemo(() => fuzzySearch(repositories, filter.searchTerm, (repo) => repo.fullName), [repositories, filter.searchTerm]);

  // TanStack caches accessor values by data identity. A poll can change
  // both the status filter and the order without changing any repository.
  const tableRows = useMemo(() => search.rows.slice(), [search.rows, queuePositions]);
  const table = useTable({
    features,
    data: tableRows,
    columns,
    state: {
      columnFilters,
      sorting,
    },
  });

  // The row model only changes with the data, filters or sort, so the list
  // keeps its identity across other renders.
  const rowModel = table.getRowModel();
  const sortedRepositories = useMemo(
    () => rowModel.rows.map((row) => row.original),
    [rowModel]
  );
  // The queue moves every few seconds. While a row's menu is open the rows
  // stay where they are, so nothing slides away under the pointer.
  const [heldRows, setHeldRows] = useState<{ menuOf: string; ids: string[] } | null>(null);
  const visibleRepositories = useMemo(() => {
    if (!heldRows) return sortedRepositories;
    const byId = new Map(repositories.map((repo) => [repo.id ?? "", repo]));
    return heldRows.ids.flatMap((id) => byId.get(id) ?? []);
  }, [heldRows, sortedRepositories, repositories]);
  const holdRows = (repoId: string, open: boolean) =>
    setHeldRows((held) =>
      open ? { menuOf: repoId, ids: visibleRepositories.map((repo) => repo.id ?? "") } : held?.menuOf === repoId ? null : held
    );

  // Repositories per status, for the status filter's list.
  const statusCounts = useMemo(
    () =>
      countStatuses(
        repositories.map((repo) => ({ status: displayStatus(repo, Boolean(repo.id && queuePositions.has(repo.id))) }))
      ),
    [repositories, queuePositions]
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
    estimateSize: () => 81,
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
    onMoveQueue,
    queueSize: queuePositions.size,
    onMenuOpenChange: holdRows,
  };

  // A row on a phone. A render function rather than a component declared in
  // here, which React would remount on every render.
  const renderPhoneRow = (repo: Repository, index: number) => {
    const position = queuePositions.get(repo.id ?? "");
    const shownStatus = displayStatus(repo, position !== undefined);
    return (
      <div className="flex items-start gap-3 border-b py-3 ps-3 pe-1">
        <div
          className="flex h-6 shrink-0 items-center"
          onClickCapture={(e) => {
            if (e.shiftKey && repo.id) {
              e.stopPropagation();
              handleShiftRangeSelect(index);
            }
          }}
        >
          <Checkbox
            checked={repo.id ? selectedRepoIds.has(repo.id) : false}
            onCheckedChange={(checked) => repo.id && handleSelectRepo(repo.id, checked as boolean, index)}
            className="h-5 w-5"
            aria-label={t("selectRepo", { name: repo.name })}
          />
        </div>
        <div className="min-w-0 flex-1">
          <div className="flex items-start">
            <div className="min-w-0 flex-1">
              <div className="flex min-w-0 items-center gap-1.5">
                <h3 className="truncate font-medium">{repo.name}</h3>
                <RepositoryMarks repo={repo} />
              </div>
              <p className="truncate text-xs text-muted-foreground">{repo.fullName}</p>
            </div>
            <RepoActions
              repo={repo}
              compact
              isLoading={repo.id ? loadingRepoIds.has(repo.id) : false}
              position={shownStatus === QUEUED_STATUS ? position : undefined}
              context={rowContext}
            />
          </div>
          <PhoneRowDetails
            status={<RepositoryStatus repo={repo} shownStatus={shownStatus} position={position} />}
            time={<LastChecked repo={repo} compact />}
          >
            <DestinationIcon provider={destination.provider} className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
            <InlineDestinationEditor
              className="min-w-0"
              repository={repo}
              giteaConfig={giteaConfig}
              organizationDestination={repo.organization ? organizationDestinations?.[repo.organization] : undefined}
              resolvedDestination={repo.id ? destinationOwners?.[repo.id] : undefined}
              onUpdate={handleUpdateDestination}
              isUpdating={repo.id ? loadingRepoIds.has(repo.id) : false}
            />
          </PhoneRowDetails>
        </div>
      </div>
    );
  };

  // Clicking a header sorts by it, and clicking it again reverses the
  // order. The Sort menu shows the same choice (#773).
  const currentSort = parseSort(sortOrder);
  const handleSort = (field: SortField) => {
    // Its row is somewhere else in the new order, so a Shift click starts over.
    lastSelectedIndexRef.current = null;
    const desc = currentSort.field === field ? !currentSort.desc : SORT_FIELDS[field].descFirst;
    setFilter({ ...filter, sort: `${field}-${desc ? "desc" : "asc"}` });
  };
  // The Actions column has one width for the header and every row, so no
  // row's buttons push the other columns out of line.
  const actionsColumnStyle = useMemo(() => {
    const actions = [tActions("sync"), tActions("mirror"), tCommon("retry"), tActions("approve"), tActions("include"), tActions("ignore")];
    return {
      "--actions-column": actionsColumnWidth(actions),
      // Marked important on the cells to win over the rows' [&>*]:min-w-0.
      "--status-column": statusColumnWidth(REPOSITORY_FILTER_STATUSES.map(statusLabel)),
    } as CSSProperties;
  }, [tActions, tCommon, statusLabel]);

  const headerCells = (
    <>
      <SortHeader field="name" sort={currentSort} onSort={handleSort} className="px-0 flex-[2.3]">
        {t("columns.repository")}
      </SortHeader>
      <SortHeader field="organization" sort={currentSort} onSort={handleSort} className="flex-[1.6]">
        {t("columns.destination")}
      </SortHeader>
      <SortHeader field="status" sort={currentSort} onSort={handleSort} className="flex-[1] min-w-[var(--status-column)]!">
        {t("columns.status")}
      </SortHeader>
      <SortHeader field="mirrored" sort={currentSort} onSort={handleSort} className="flex-[1.2]">
        {t("columns.lastMirrored")}
      </SortHeader>
      <div className="p-3 text-sm font-medium flex-none w-[var(--actions-column)]">{t("columns.actions")}</div>
    </>
  );

  const newIds = visibleRepositories.filter(isNew).flatMap((repo) => (repo.id ? [repo.id] : []));
  const toolbarProps = {
    filter,
    setFilter,
    isDesktop,
    total: repositories.length,
    visible: visibleRepositories.length,
    similar: search.similar,
    statusCounts,
    ownerOptions,
    destinationOptions,
    running: inProgressCount,
    queued: queuedCount,
    onShowQueue: () => setFilter({ ...filter, status: QUEUE_FILTER as FilterParams["status"] }),
    onAdd,
    // GitHub and GitLab destinations have no mirrors of their own to compare.
    onReconcile: isPushDestinationKind(giteaConfig?.provider ?? "gitea") ? undefined : () => setReconcileOpen(true),
  };
  const mirrorNew = (className?: string) => (
    <MirrorNewButton
      count={newIds.length}
      label={tToolbar("mirrorNew", { count: newIds.length })}
      onClick={() => onMirrorNew(newIds)}
      disabled={isLoading || loadingRepoIds.size > 0}
      className={className}
    />
  );

  const selectAll = (
    <Checkbox
      checked={isAllSelected}
      onCheckedChange={handleSelectAll}
      aria-label={t("selectAllAria")}
      className={isDesktop ? undefined : "h-5 w-5"}
    />
  );
  const bulkBar = selectedRepoIds.size > 0 && (
    <BulkActionBar
      count={selectedRepoIds.size}
      actions={bulkActions}
      compact={!isDesktop && bulkActions.filter((action) => action.primary).length > 1}
      onClear={() => onSelectionChange(new Set())}
      disabled={loadingRepoIds.size > 0}
    />
  );

  return (
    <div className="flex h-full min-h-0 flex-col gap-4">
      <RepositoryToolbar {...toolbarProps} action={isDesktop && mirrorNew()} />

      {isLoading ? (
        <div className="overflow-hidden rounded-md border" style={actionsColumnStyle}>
          <div className="hidden h-11 items-center border-b bg-muted/50 lg:flex [&>*]:min-w-0">
            <div className="flex w-11 flex-none justify-center">
              <Skeleton className="h-4 w-4" />
            </div>
            {headerCells}
          </div>
          {Array.from({ length: 8 }, (_, index) => (
            <div key={index} className="flex h-20 items-center gap-4 border-b px-3.5 last:border-b-0 lg:h-[53px]">
              <Skeleton className="h-4 w-4" />
              <div className="flex-1 space-y-1.5">
                <Skeleton className="h-4 w-44" />
                <Skeleton className="h-3 w-28" />
              </div>
              <Skeleton className="h-5 w-20" />
            </div>
          ))}
        </div>
      ) : visibleRepositories.length === 0 ? (
        <div className="text-center py-8">
          <p className="text-muted-foreground">
            {hasAnyFilter ? t("noMatches") : t("noRepositories")}
          </p>
        </div>
      ) : !isDesktop ? (
        // Flows in the page scroll rather than its own.
        <div className="rounded-md border">
          <div className="sticky top-0 z-10 flex h-12 items-center gap-3 rounded-t-md border-b bg-muted ps-3 pe-1">
            {selectAll}
            {bulkBar || (
              <>
                <span className="min-w-0 flex-1 truncate text-sm font-medium">{tCommon("selectAll")}</span>
                <QueueButton {...toolbarProps} className="h-9" />
                {mirrorNew("mr-1.5 h-8")}
              </>
            )}
          </div>
          {/* Only the rows near the viewport. */}
          <div ref={cardListRef} className="relative" style={{ height: cardVirtualizer.getTotalSize() }}>
            {cardVirtualizer.getVirtualItems().map((item) => {
              const repo = visibleRepositories[item.index];
              if (!repo) return null;
              return (
                <div
                  key={item.key}
                  data-index={item.index}
                  ref={cardVirtualizer.measureElement}
                  className="absolute start-0 top-0 w-full"
                  style={{ transform: `translateY(${item.start - cardVirtualizer.options.scrollMargin}px)` }}
                >
                  {renderPhoneRow(repo, item.index)}
                </div>
              );
            })}
          </div>
        </div>
      ) : (
        <div className="flex min-h-0 flex-1 flex-col rounded-md border" style={actionsColumnStyle}>
          <div className="flex h-11 flex-none items-center border-b bg-muted/50 [&>*]:min-w-0">
            <div className="flex w-11 flex-none justify-center">{selectAll}</div>
            {headerCells}
          </div>
          <RepositoryTableRows
            repositories={visibleRepositories}
            selectedRepoIds={selectedRepoIds}
            loadingRepoIds={loadingRepoIds}
            queuePositions={queuePositions}
            organizationDestinations={organizationDestinations}
            destinationOwners={destinationOwners}
            context={rowContext}
          />
          {/* Below the rows: the titles above keep sorting, and no row moves when the selection starts. */}
          {bulkBar && <div className="flex h-11 flex-none items-center border-t bg-muted/50 ps-3.5">{bulkBar}</div>}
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

      <ReconcileDialog open={reconcileOpen} onOpenChange={setReconcileOpen} onApplied={onRefresh} />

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

/** A repository's link to its mirror, and the destination that mirror is on. */
type DestinationLink = ReturnType<typeof destinationInfo> & { url: string | null };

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
  queueSize: number;
  onMenuOpenChange: (repoId: string, open: boolean) => void;
} & Pick<
  RepositoryTableProps,
  "onMoveQueue" | "onMirror" | "onSync" | "onRetry" | "onSkip" | "onDelete" | "onApproveSync" | "onDismissSync"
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
  queuePositions,
  organizationDestinations,
  destinationOwners,
  context,
}: {
  repositories: Repository[];
  selectedRepoIds: Set<string>;
  loadingRepoIds: Set<string>;
  queuePositions: ReadonlyMap<string, number>;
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
    estimateSize: () => 53,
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
              position={queuePositions.get(repo.id ?? "")}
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
  position,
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
  /** Its place in the queue while it waits in a batch (#733): shown as queued, with its action held. */
  position?: number;
  organizationDestination?: string;
  resolvedDestination?: string;
  context: RepositoryRowContext;
}) {
  const t = useTranslations("repositories.table");
  const shownStatus = displayStatus(repo, position !== undefined);
  const link = context.getDestinationLink(repo);
  const linkTitle = destinationLinkTitle(t, context, repo, link);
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
        className={cn("flex h-[53px] items-center border-b hover:bg-muted/50 [&>*]:min-w-0", selected && "bg-muted/40")}
      >
        <div
          className="flex h-full w-11 flex-none items-center justify-center"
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

        {/* Repository, with the link to its page on the source */}
        <MarqueeTrigger className="flex flex-[2.3] items-center gap-1.5 min-w-0">
          <a
            href={repo.url}
            target="_blank"
            rel="noopener noreferrer"
            title={t("viewOn", { platform: repositorySourceInfo(repo).label })}
            className={linkIconClass}
          >
            <SourceIcon provider={repositorySourceInfo(repo).provider} className="h-4 w-4" />
          </a>
          <div className="min-w-0 flex-1">
            <div className="flex min-w-0 items-center gap-1.5 text-sm font-medium">
              <MarqueeText>{repo.name}</MarqueeText>
              <RepositoryMarks repo={repo} />
            </div>
            <MarqueeText className="text-xs text-muted-foreground">{repo.fullName}</MarqueeText>
          </div>
        </MarqueeTrigger>

        {/* Destination, with the link to the mirror */}
        <div className="flex flex-[1.6] items-center gap-1 px-3">
          {link.url ? (
            <a href={link.url} target="_blank" rel="noopener noreferrer" title={linkTitle} className={linkIconClass}>
              <DestinationIcon provider={link.provider} className="h-4 w-4" />
            </a>
          ) : (
            <span title={linkTitle} className={cn(linkIconClass, "opacity-40 hover:bg-transparent hover:text-muted-foreground")}>
              <DestinationIcon provider={link.provider} className="h-4 w-4" />
            </span>
          )}
          <InlineDestinationEditor
            className="min-w-0 flex-1"
            repository={repo}
            giteaConfig={context.giteaConfig}
            organizationDestination={organizationDestination}
            resolvedDestination={resolvedDestination}
            onUpdate={context.onUpdateDestination}
            isUpdating={loading}
          />
        </div>

        <div className="flex flex-[1] items-center px-3 min-w-[var(--status-column)]!">
          <RepositoryStatus repo={repo} shownStatus={shownStatus} position={position} />
        </div>

        <p className="line-clamp-2 flex-[1.2] px-3 text-sm leading-tight"><LastChecked repo={repo} /></p>

        <div className="flex-none w-[var(--actions-column)] px-3">
          <RepoActions repo={repo} isLoading={loading} position={shownStatus === QUEUED_STATUS ? position : undefined} context={context} />
        </div>
      </div>
  );
});

/** Starred, private, fork and mirror options, next to the name. */
function RepositoryMarks({ repo }: { repo: Repository }) {
  const tCommon = useTranslations("common");
  return (
    <>
      {repo.isStarred && (
        <span title={tCommon("starred")} className="shrink-0">
          <Star className="h-3 w-3 fill-yellow-500 text-yellow-500" />
          <span className="sr-only">{tCommon("starred")}</span>
        </span>
      )}
      {repo.isPrivate && (
        <span title={tCommon("private")} className="shrink-0 text-muted-foreground">
          <Lock className="h-3 w-3" />
          <span className="sr-only">{tCommon("private")}</span>
        </span>
      )}
      {repo.isForked && (
        <span title={tCommon("fork")} className="shrink-0 text-muted-foreground">
          <GitFork className="h-3 w-3" />
          <span className="sr-only">{tCommon("fork")}</span>
        </span>
      )}
      <MirrorOptionsBadge overrides={repo.mirrorOverrides} />
    </>
  );
}

/** The status badge; a failed one tells why. */
function RepositoryStatus({ repo, shownStatus, position }: { repo: Repository; shownStatus: string; position?: number }) {
  const t = useTranslations("repositories.table");
  const statusLabel = useStatusLabel();
  if (shownStatus === QUEUED_STATUS && position !== undefined) {
    const label = t("queuePosition", { position });
    return (
      <TooltipProvider>
        <Tooltip>
          <TooltipTrigger asChild>
            <Badge variant="secondary" tabIndex={0} className={cn(statusBadgeClass(shownStatus), "flex-wrap")}>
              {statusLabel(shownStatus)}
              <span className="tabular-nums text-muted-foreground" aria-label={label}>{position}</span>
            </Badge>
          </TooltipTrigger>
          <TooltipContent>{label}</TooltipContent>
        </Tooltip>
      </TooltipProvider>
    );
  }
  if ((shownStatus !== "failed" && shownStatus !== WARNING_STATUS) || !repo.errorMessage) {
    return (
      <Badge className={cn(statusBadgeClass(shownStatus), "whitespace-normal text-center leading-tight")} variant="secondary">
        {statusLabel(shownStatus)}
      </Badge>
    );
  }
  return (
    <TooltipProvider>
      <Tooltip>
        <TooltipTrigger asChild>
          <Badge
            variant={shownStatus === "failed" ? "destructive" : "secondary"}
            tabIndex={0}
            className={cn(shownStatus !== "failed" && statusBadgeClass(shownStatus), "cursor-help whitespace-normal text-center leading-tight")}
          >
            {statusLabel(shownStatus)}
          </Badge>
        </TooltipTrigger>
        <TooltipContent className="max-w-xs">
          <p className="text-sm">{repo.errorMessage}</p>
        </TooltipContent>
      </Tooltip>
    </TooltipProvider>
  );
}

/**
 * What a repository's Mirror options amount to (#693): "Custom" when it
 * changes options it would otherwise inherit, "Images" when all it sets is
 * Image names, which add images to copy and override nothing.
 */
function MirrorOptionsBadge({ overrides }: { overrides: Repository["mirrorOverrides"] }) {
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
  const trigger = (
    <span
      tabIndex={0}
      className={cn(
        "shrink-0 rounded-sm outline-none focus-visible:ring-2 focus-visible:ring-ring/50",
        kind === "custom" ? "text-amber-600 dark:text-amber-400" : "text-muted-foreground"
      )}
    >
      <Icon className="h-3 w-3" />
      <span className="sr-only">{label}</span>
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

/** Why the mirror's link leads nowhere, or where it leads. */
function destinationLinkTitle(
  t: ReturnType<typeof useTranslations<"repositories.table">>,
  context: RepositoryRowContext,
  repo: Repository,
  link: DestinationLink
): string {
  const destination = link.label;
  if (!context.giteaConfig?.url) return t("destinationNotConfigured", { destination });
  if (repo.status === "imported") return t("notYetMirrored", { destination });
  if (repo.status === "failed") return t("mirroringFailed");
  if (repo.status === "mirroring") return t("beingMirrored", { destination });
  return link.url ? t("viewOn", { platform: destination }) : t("destinationUnavailable", { destination });
}

/** A row's main action, and a menu with the rest. On a phone the action is its icon, and the links are in the menu. */
function RepoActions({
  repo,
  isLoading,
  position,
  compact = false,
  context,
}: {
  repo: Repository;
  isLoading: boolean;
  /** Set while it waits in a batch (#733): its Mirror, Sync or Retry would only queue it twice. */
  position?: number;
  compact?: boolean;
  context: RepositoryRowContext;
}) {
  const t = useTranslations("repositories.table");
  const tSnapshots = useTranslations("snapshots");
  const tActions = useTranslations("repositories.actions");
  const tCommon = useTranslations("common");
  const repoId = repo.id ?? "";
  const queued = position !== undefined;
  // Work on it can start while its menu is open. The moves then stay, turned
  // off, so the items below them do not slide up under the pointer.
  const [openedQueued, setOpenedQueued] = useState(false);
  const ignored = repo.status === "ignored";
  const pending = repo.status === "pending-approval";

  const ignore = { label: tActions("ignore"), icon: Ban, run: () => context.onSkip({ repoId, skip: true }), held: false, title: undefined };
  const action = pending
    ? { ...ignore, label: tActions("approve"), icon: Check, run: () => context.onApproveSync?.({ repoId }) }
    : ignored
      ? { ...ignore, label: tActions("include"), icon: Check, run: () => context.onSkip({ repoId, skip: false }) }
      : repo.status === "failed"
        ? { ...ignore, label: tCommon("retry"), icon: RotateCcw, run: () => context.onRetry({ repoId }), held: queued }
        : ["mirrored", "synced", "syncing", "archived"].includes(repo.status)
          ? {
              label: tActions("sync"),
              icon: RefreshCw,
              run: () => context.onSync({ repoId }),
              held: queued || repo.status === "syncing",
              // Archived mirrors are left out of automatic syncs, so this button is the way to refresh one.
              title: repo.status === "archived" ? t("archivedSyncTooltip") : undefined,
            }
          : ["imported", "mirroring"].includes(repo.status)
            ? { ...ignore, label: tActions("mirror"), icon: FlipHorizontal, run: () => context.onMirror({ repoId }), held: queued || repo.status === "mirroring" }
            : ignore;
  const openSnapshots = context.onOpenSnapshots(repo);
  const link = compact ? context.getDestinationLink(repo) : null;

  return (
    <RowActions
      action={action}
      disabled={isLoading || action.held}
      busy={isLoading || (action.held && !queued)}
      menuDisabled={isLoading}
      compact={compact}
      emphasized={pending}
      onMenuOpenChange={(open) => {
        setOpenedQueued(open && queued);
        context.onMenuOpenChange(repoId, open);
      }}
    >
        {link && (
          <>
            <DropdownMenuItem asChild>
              <a href={repo.url} target="_blank" rel="noopener noreferrer">
                <SourceIcon provider={repositorySourceInfo(repo).provider} className="h-4 w-4 me-2" />
                {t("viewOn", { platform: repositorySourceInfo(repo).label })}
              </a>
            </DropdownMenuItem>
            {link.url && (
              <DropdownMenuItem asChild>
                <a href={link.url} target="_blank" rel="noopener noreferrer">
                  <DestinationIcon provider={link.provider} className="h-4 w-4 me-2" />
                  {t("viewOn", { platform: link.label })}
                </a>
              </DropdownMenuItem>
            )}
            <DropdownMenuSeparator />
          </>
        )}
        {(queued || openedQueued) && (
          <>
            <DropdownMenuItem disabled={!queued || position === 1} onClick={() => void context.onMoveQueue([repoId], "first")}>
              <ArrowUpToLine className="h-4 w-4 me-2" />
              {t("queueFirst")}
            </DropdownMenuItem>
            <DropdownMenuItem disabled={!queued || position === context.queueSize} onClick={() => void context.onMoveQueue([repoId], "last")}>
              <ArrowDownToLine className="h-4 w-4 me-2" />
              {t("queueLast")}
            </DropdownMenuItem>
            <DropdownMenuSeparator />
          </>
        )}
        {pending && (
          <DropdownMenuItem onClick={() => void context.onDismissSync?.({ repoId })}>
            <X className="h-4 w-4 me-2" />
            {tActions("dismiss")}
          </DropdownMenuItem>
        )}
        <DropdownMenuItem onClick={() => context.onEditMirrorOptions(repo)}>
          <SlidersHorizontal className="h-4 w-4 me-2" />
          {t("mirrorOptions")}
        </DropdownMenuItem>
        {openSnapshots && (
          <DropdownMenuItem onClick={openSnapshots}>
            <History className="h-4 w-4 me-2" />
            {tSnapshots("menuItem")}
          </DropdownMenuItem>
        )}
        {!ignored && !pending && action.icon !== Ban && (
          <DropdownMenuItem onClick={() => void ignore.run()}>
            <Ban className="h-4 w-4 me-2" />
            {t("ignoreRepository")}
          </DropdownMenuItem>
        )}
        {context.onDelete && !pending && (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuItem className="text-destructive focus:text-destructive" onClick={() => context.onDelete?.(repoId)}>
              <Trash2 className="h-4 w-4 me-2" />
              {t("deleteFromMirror")}
            </DropdownMenuItem>
          </>
        )}
    </RowActions>
  );
}

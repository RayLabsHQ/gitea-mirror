import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { HardDrive, RefreshCw } from "lucide-react";
import { toast } from "sonner";
import { useTranslations } from "use-intl";
import { FilterField, ListFilters, ListSearch } from "@/components/list/ListToolbar";
import { useNavigation } from "@/components/layout/MainLayout";
import { OwnerCombobox } from "@/components/repositories/RepositoryComboboxes";
import { SnapshotsDialog } from "@/components/snapshots/SnapshotsDialog";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import { useAuth } from "@/hooks/useAuth";
import { useGiteaConfig } from "@/hooks/useGiteaConfig";
import { useLiveUpdates } from "@/hooks/useLiveUpdates";
import { useMediaQuery } from "@/hooks/useMediaQuery";
import { usePageInFocus } from "@/hooks/usePageInFocus";
import { fuzzySearch } from "@/lib/fuzzy-search";
import { buildGiteaWebUrl } from "@/lib/gitea-url";
import { readPageCache, writePageCache } from "@/lib/page-cache";
import type { StorageOverview } from "@/lib/repository-storage";
import type { SnapshotTotals } from "@/lib/snapshots";
import type { StorageRefreshProgress } from "@/lib/storage-refresh";
import { apiRequest, cn, showErrorToast } from "@/lib/utils";
import { measuredKinds, STORAGE_KINDS, useStorageKindText } from "./storage-kinds";
import { StorageSummary } from "./StorageSummary";
import { StorageList, StorageTable, type StorageRow, type StorageSort, type StorageSortField } from "./StorageTable";

type StorageApiResponse =
  | ({ success: true; refresh: StorageRefreshProgress | null; snapshots: SnapshotTotals | null } & StorageOverview)
  | { success: false; error?: string };

type RefreshApiResponse = { success: true; refresh: StorageRefreshProgress } | { success: false; error?: string };

type StoragePageCache = {
  overview: StorageOverview;
  refresh: StorageRefreshProgress | null;
  snapshots?: SnapshotTotals | null;
};

type View = "repositories" | "owners";

// While Refresh sizes runs, the page polls the overview for its progress.
const REFRESH_POLL_MS = 2000;

const page = "flex min-h-0 flex-col gap-4 lg:h-full";

/** Names ignore case and read numbers as numbers, so repo2 comes before repo10. */
const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

function sortRows(rows: StorageRow[], { field, desc }: StorageSort): StorageRow[] {
  const size = STORAGE_KINDS.find((kind) => kind.id === field)?.size ?? "total";
  const byName = (a: StorageRow, b: StorageRow) => collator.compare(a.name, b.name) || collator.compare(a.detail, b.detail);
  // What was never measured comes after what is empty.
  const compare = field === "name" ? byName : (a: StorageRow, b: StorageRow) => (a.sizes[size] ?? -1) - (b.sizes[size] ?? -1);
  return [...rows].sort((a, b) => (desc ? -compare(a, b) : compare(a, b)) || byName(a, b));
}

function RefreshSizesButton({
  refresh,
  starting,
  onClick,
  compact = false,
  className,
}: {
  refresh: StorageRefreshProgress | null;
  starting: boolean;
  onClick: () => void;
  /** Only the icon, and the numbers while it runs, for a phone's toolbar. */
  compact?: boolean;
  className?: string;
}) {
  const t = useTranslations("storage");
  const running = !!refresh?.running;
  const label = running ? t("measuring", { done: refresh.done, total: refresh.total }) : t("refreshSizes");
  return (
    <TooltipProvider>
      <Tooltip>
        <TooltipTrigger asChild>
          <Button
            variant="outline"
            className={cn("h-10 shrink-0", compact && "px-3", className)}
            onClick={onClick}
            disabled={running || starting}
            aria-label={compact ? label : undefined}
          >
            <RefreshCw className={cn("h-4 w-4", (running || starting) && "animate-spin")} />
            {!compact ? label : running && <span className="tabular-nums">{`${refresh.done}/${refresh.total}`}</span>}
          </Button>
        </TooltipTrigger>
        <TooltipContent className="max-w-xs">{t("refreshSizesTooltip")}</TooltipContent>
      </Tooltip>
    </TooltipProvider>
  );
}

/** A run that missed or could not read some mirrors ends with a warning. */
function announceRefresh(progress: StorageRefreshProgress, message: string) {
  if (progress.missing > 0 || progress.failed > 0) toast.warning(message);
  else toast.success(message);
}

function StorageSkeleton() {
  return (
    <div className={page}>
      <Skeleton className="h-48 shrink-0 rounded-xl lg:h-[118px]" />
      <Skeleton className="h-10 shrink-0" />
      <Skeleton className="h-96 lg:h-auto lg:flex-1" />
    </div>
  );
}

/**
 * Storage the mirrors take up on the destination (#479). Every number was
 * recorded by a sync from data it fetched anyway, so this page only reads the
 * database.
 */
export function Storage() {
  const t = useTranslations("storage");
  const tList = useTranslations("list");
  const tRepositories = useTranslations("repositories");
  const text = useStorageKindText();
  const { user } = useAuth();
  const { navigationKey } = useNavigation();
  const { giteaConfig } = useGiteaConfig();
  const isDesktop = useMediaQuery("(min-width: 1024px)");

  // What this page showed last time in this tab, shown again while it refreshes.
  const [cached] = useState(() => readPageCache<StoragePageCache>(user?.id, "storage", (last) => last.overview.totals.measured > 0));
  const [overview, setOverview] = useState<StorageOverview | null>(cached?.overview ?? null);
  const [refresh, setRefresh] = useState<StorageRefreshProgress | null>(cached?.refresh ?? null);
  const [snapshots, setSnapshots] = useState<SnapshotTotals | null>(cached?.snapshots ?? null);
  const [showingSnapshots, setShowingSnapshots] = useState(false);
  // True once there are numbers to show, from the cache or a fetch.
  const hasLoadedRef = useRef(!!cached);
  const [startingRefresh, setStartingRefresh] = useState(false);
  // Set once this page has seen a run going, so its end is announced once.
  const watchingRefreshRef = useRef(false);
  const [isLoading, setIsLoading] = useState(!cached);
  const [search, setSearch] = useState("");
  const [view, setView] = useState<View>("repositories");
  const [ownerFilter, setOwnerFilter] = useState("");
  const [sort, setSort] = useState<StorageSort>({ field: "total", desc: true });

  const fetchOverview = useCallback(
    async (isLiveRefresh = false) => {
      if (!user?.id) return;
      try {
        const response = await apiRequest<StorageApiResponse>("/storage", { method: "GET" });
        if (response.success) {
          hasLoadedRef.current = true;
          setOverview(response);
          setRefresh(response.refresh);
          setSnapshots(response.snapshots);
          if (response.refresh?.running) {
            watchingRefreshRef.current = true;
          } else if (watchingRefreshRef.current && response.refresh) {
            watchingRefreshRef.current = false;
            const { measured, missing, failed } = response.refresh;
            announceRefresh(response.refresh, t("refreshResult", { measured, missing, failed }));
          }
        } else if (!isLiveRefresh) {
          toast.error(response.error || t("fetchFailed"));
        }
      } catch (error) {
        if (!isLiveRefresh) {
          toast.error(error instanceof Error ? error.message : t("fetchFailed"));
        }
      } finally {
        if (!isLiveRefresh) setIsLoading(false);
      }
    },
    [user?.id, t]
  );

  useEffect(() => {
    // With numbers from the last visit on screen, refresh them in the
    // background instead of going back to the skeleton.
    const showingOverview = hasLoadedRef.current;
    if (!showingOverview) setIsLoading(true);
    fetchOverview(showingOverview);
  }, [fetchOverview, navigationKey]);

  useEffect(() => {
    if (overview) writePageCache<StoragePageCache>(user?.id, "storage", { overview, refresh, snapshots });
  }, [user?.id, overview, refresh, snapshots]);

  useLiveUpdates({ userId: user?.id, refresh: () => fetchOverview(true) });

  const isPageInFocus = usePageInFocus();

  useEffect(() => {
    if (!refresh?.running || !isPageInFocus) return;
    const timer = setInterval(() => fetchOverview(true), REFRESH_POLL_MS);
    return () => clearInterval(timer);
  }, [refresh?.running, isPageInFocus, fetchOverview]);

  const startRefresh = async () => {
    setStartingRefresh(true);
    try {
      const response = await apiRequest<RefreshApiResponse>("/storage/refresh", { method: "POST" });
      if (response.success) {
        watchingRefreshRef.current = true;
        setRefresh(response.refresh);
      } else {
        toast.error(response.error || t("refreshStartFailed"));
      }
    } catch (error) {
      showErrorToast(error, toast);
    } finally {
      setStartingRefresh(false);
    }
  };

  const show = useCallback((next: View) => {
    setView(next);
    setSearch("");
  }, []);

  const allRows = useMemo<StorageRow[]>(() => {
    if (!overview) return [];
    if (view === "owners") {
      return overview.owners.map((sizes) => ({
        id: sizes.owner,
        name: sizes.owner || t("unknownOwner"),
        detail: t("ownerRepos", { count: sizes.repositories }),
        sizes,
        onOpen: sizes.owner
          ? () => {
              show("repositories");
              setOwnerFilter(sizes.owner);
            }
          : undefined,
      }));
    }
    return overview.repositories.map((repository) => {
      const { id, fullName, location, owner } = repository;
      const name = location || fullName;
      return {
        id,
        name: name.slice(name.lastIndexOf("/") + 1),
        detail: !owner ? t("fromSource", { fullName }) : location === fullName ? owner : t("ownerFrom", { owner, fullName }),
        sizes: repository,
        repository,
        url: location ? buildGiteaWebUrl(giteaConfig, location) : null,
      };
    });
  }, [overview, view, giteaConfig, show, t]);

  const { rows, similar } = useMemo(() => {
    const ofOwner =
      view === "repositories" && ownerFilter
        ? allRows.filter(({ repository }) => repository?.owner === ownerFilter)
        : allRows;
    // A mirror goes by its name on the destination and by its source's.
    const found = fuzzySearch(ofOwner, search, ({ name, repository }) =>
      repository ? [repository.fullName, repository.location] : name
    );
    return { rows: sortRows(found.rows, sort), similar: found.similar };
  }, [allRows, view, ownerFilter, search, sort]);

  const kinds = useMemo(() => (overview ? measuredKinds(overview) : []), [overview]);
  const owners = useMemo(() => (overview?.owners ?? []).map(({ owner }) => owner).filter(Boolean), [overview]);

  if (isLoading || !overview) return <StorageSkeleton />;

  if (overview.totals.measured === 0) {
    return (
      <Card>
        <CardContent className="flex flex-col items-center justify-center py-16 text-center">
          <HardDrive className="h-10 w-10 text-muted-foreground mb-4" />
          <h3 className="text-lg font-medium">{t("emptyTitle")}</h3>
          <p className="text-sm text-muted-foreground mt-1 max-w-md">{t("emptyDescription")}</p>
          <RefreshSizesButton refresh={refresh} starting={startingRefresh} onClick={startRefresh} className="mt-6" />
        </CardContent>
      </Card>
    );
  }

  const byOwner = view === "owners";
  const nameColumn = byOwner ? t("columnOwner") : t("columnRepository");
  const emptyMessage = byOwner ? tRepositories("combobox.noOwners") : t("noMatch");
  const filtered = search.trim() !== "" || (!byOwner && ownerFilter !== "");
  const sortBy = (field: StorageSortField, desc = field !== "name") => setSort({ field, desc });

  const viewSwitch = (
    <Tabs value={view} onValueChange={(next) => show(next as View)}>
      <TabsList className={isDesktop ? "h-10" : "h-9"}>
        {(["repositories", "owners"] as const).map((value) => (
          <TabsTrigger key={value} value={value} className={cn("cursor-pointer", isDesktop ? "h-8" : "h-7 px-2.5")}>
            {value === "owners" ? t("viewOwners") : t("viewRepositories")}
          </TabsTrigger>
        ))}
      </TabsList>
    </Tabs>
  );

  return (
    <div className={page}>
      <StorageSummary
        totals={overview.totals}
        kinds={kinds}
        snapshots={snapshots}
        onOpenSnapshots={() => setShowingSnapshots(true)}
      />
      <SnapshotsDialog
        open={showingSnapshots}
        onOpenChange={setShowingSnapshots}
        repository={null}
        largestFirst
        onDeleted={() => fetchOverview(true)}
      />

      <div className="flex items-center gap-2">
        {isDesktop && viewSwitch}
        <ListSearch
          value={search}
          onChange={setSearch}
          placeholder={byOwner ? t("searchOwnersPlaceholder") : t("searchPlaceholder")}
          count={
            similar
              ? tList("similar", { count: rows.length })
              : filtered
                ? tList("countOf", { visible: rows.length, total: allRows.length })
                : allRows.length
          }
          countHint={similar ? tList("similarHint") : undefined}
          onClear={
            filtered
              ? () => {
                  setSearch("");
                  setOwnerFilter("");
                }
              : undefined
          }
        />
        {!byOwner && isDesktop && (
          <OwnerCombobox options={owners} value={ownerFilter} onChange={setOwnerFilter} className="lg:min-w-40 lg:max-w-50" />
        )}
        {!byOwner && !isDesktop && (
          <ListFilters isDesktop={false} title={t("filterTitle")} picked={ownerFilter ? 1 : 0}>
            <FilterField label={t("columnOwner")}>
              <OwnerCombobox options={owners} value={ownerFilter} onChange={setOwnerFilter} />
            </FilterField>
          </ListFilters>
        )}
        <RefreshSizesButton refresh={refresh} starting={startingRefresh} onClick={startRefresh} compact={!isDesktop} />
      </div>

      {isDesktop ? (
        <StorageTable
          listKey={JSON.stringify([view, ownerFilter, search, sort])}
          rows={rows}
          kinds={kinds}
          nameColumn={nameColumn}
          emptyMessage={emptyMessage}
          sort={sort}
          onSort={(field) => (field === sort.field ? sortBy(field, !sort.desc) : sortBy(field))}
        />
      ) : (
        <StorageList
          rows={rows}
          kinds={kinds}
          emptyMessage={emptyMessage}
          sort={sort}
          header={
            <>
              {viewSwitch}
              <Select value={sort.field} onValueChange={(field) => sortBy(field as StorageSortField)}>
                <SelectTrigger
                  className="min-w-0 border-0 bg-transparent font-medium text-muted-foreground shadow-none dark:bg-transparent"
                  aria-label={tRepositories("toolbar.sort")}
                >
                  <SelectValue />
                </SelectTrigger>
                <SelectContent align="end">
                  <SelectItem value="total">{t("columnTotal")}</SelectItem>
                  <SelectItem value="name">{nameColumn}</SelectItem>
                  {kinds.map((kind) => (
                    <SelectItem key={kind.id} value={kind.id}>
                      {text.name(kind)}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </>
          }
        />
      )}
    </div>
  );
}

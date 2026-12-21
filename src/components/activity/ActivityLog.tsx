import { useCallback, useEffect, useMemo, useState } from "react";
import { ChevronDown, Download, Filter, RefreshCw, Search } from "lucide-react";
import { toast } from "sonner";
import { useTranslations } from "use-intl";
import { Button } from "@/components/ui/button";
import {
  Drawer,
  DrawerClose,
  DrawerContent,
  DrawerDescription,
  DrawerFooter,
  DrawerHeader,
  DrawerTitle,
  DrawerTrigger,
} from "@/components/ui/drawer";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { useAuth } from "@/hooks/useAuth";
import { useFilterParams } from "@/hooks/useFilterParams";
import { useMediaQuery } from "@/hooks/useMediaQuery";
import {
  ACTIVITY_PERIOD_SECONDS,
  isActivityFilterActive,
  parseActivityFilter,
  type ActivityFilterParams,
  type ActivityPeriod,
} from "@/lib/activity-filter";
import { ACTIVITY_KIND_GROUPS, type ActivityKindGroup } from "@/lib/activity-kinds";
import { apiRequest, cn, formatDate, showErrorToast } from "@/lib/utils";
import { downloadText } from "@/lib/utils/download-text";
import type { ActivityEntry } from "@/types/activities";
import type { RetryRepoRequest, RetryRepoResponse } from "@/types/retry";
import { ActivityNameCombobox } from "./ActivityNameCombobox";
import { ActivityTable } from "./ActivityTable";
import { ServerLog } from "./ServerLog";
import { fetchEntries, useActivityRows } from "./useActivityRows";

/** Typing in the search box asks the server once the typing pauses. */
const SEARCH_DELAY_MS = 300;
const SERVER_LOG_TAB = "server-log";

const KIND_GROUPS = Object.keys(ACTIVITY_KIND_GROUPS) as ActivityKindGroup[];
const PERIODS = Object.keys(ACTIVITY_PERIOD_SECONDS) as ActivityPeriod[];
const NO_FILTERS = { searchTerm: "", kind: "", name: "", period: "", problems: "", status: "", type: "" } as const;

const CSV_COLUMNS: ReadonlyArray<[header: string, value: (entry: ActivityEntry) => string | null | undefined]> = [
  // Machine data: the column names stay English in every language.
  // ISO 8601: no comma to split the column, sorts as text, and reads the same in every locale.
  ["Timestamp", (entry) => new Date(entry.timestamp).toISOString()], // i18n-ignore
  ["Message", (entry) => entry.message], // i18n-ignore
  ["Status", (entry) => entry.status], // i18n-ignore
  ["Repository", (entry) => entry.repositoryName], // i18n-ignore
  ["Organization", (entry) => entry.organizationName], // i18n-ignore
  ["Details", (entry) => entry.details], // i18n-ignore
];

function toCsv(entries: ActivityEntry[]): string {
  const cell = (value: string | null | undefined) =>
    value && /[,"\n]/.test(value) ? `"${value.replace(/"/g, '""')}"` : (value ?? "");
  return [
    CSV_COLUMNS.map(([header]) => header).join(","),
    ...entries.map((entry) => CSV_COLUMNS.map(([, value]) => cell(value(entry))).join(",")),
  ].join("\n");
}

/** The two halves of the list: everything, or only what failed or needs a look. */
function ProblemsSwitch({ on, problems, onChange }: { on: boolean; problems: number; onChange: (on: boolean) => void }) {
  const t = useTranslations("activity");
  const tCommon = useTranslations("common");
  const choice = (selected: boolean) =>
    cn(
      "inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-md px-3 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
      selected ? "bg-background text-foreground shadow" : "hover:text-foreground",
    );
  return (
    <div className="inline-flex h-9 items-center rounded-lg bg-muted p-1 text-sm font-medium text-muted-foreground">
      <button type="button" aria-pressed={!on} className={choice(!on)} onClick={() => onChange(false)}>
        {tCommon("all")}
      </button>
      <button type="button" aria-pressed={on} className={choice(on)} onClick={() => onChange(true)}>
        {t("problems")} <span className="tabular-nums">{problems}</span>
      </button>
    </div>
  );
}

export function ActivityLog() {
  const t = useTranslations("activity");
  const tCommon = useTranslations("common");
  const tList = useTranslations("list");
  const { user } = useAuth();
  const isDesktop = useMediaQuery("(min-width: 1024px)");
  const { filter, setFilter } = useFilterParams({ ...NO_FILTERS, tab: "" });
  const tab = filter.tab === SERVER_LOG_TAB ? SERVER_LOG_TAB : "activity";
  const [logRepository, setLogRepository] = useState("");

  // The search box filters on the server, so it waits for a pause in typing.
  const [search, setSearch] = useState(filter.searchTerm ?? "");
  useEffect(() => {
    const timer = setTimeout(() => setSearch(filter.searchTerm ?? ""), SEARCH_DELAY_MS);
    return () => clearTimeout(timer);
  }, [filter.searchTerm]);

  const params = useMemo<ActivityFilterParams>(
    () => ({
      q: search,
      kind: filter.kind,
      name: filter.name,
      period: filter.period,
      problems: filter.problems === "1" ? "1" : "",
    }),
    [search, filter.kind, filter.name, filter.period, filter.problems],
  );
  const list = useActivityRows(params);
  const { refresh, summary } = list;

  const openServerLog = useCallback(
    (repository: string) => {
      setLogRepository(repository);
      setFilter((before) => ({ ...before, tab: SERVER_LOG_TAB }));
    },
    [setFilter],
  );

  const retry = useCallback(
    async (repositoryIds: string[]) => {
      if (!user?.id) return;
      try {
        const data: RetryRepoRequest = { userId: user.id, repositoryIds };
        const response = await apiRequest<RetryRepoResponse>("/job/retry-repo", { method: "POST", data });
        if (!response.success) throw new Error(response.error);
        toast.success(t("retrying", { count: repositoryIds.length }));
        await refresh({ quiet: true });
      } catch (error) {
        showErrorToast(error, toast);
      }
    },
    [user?.id, t, refresh],
  );

  // Every entry the filters match, as they were written, not only the rows on screen.
  const exportAs = async (format: "csv" | "json") => {
    const toastId = toast.loading(tCommon("loading"));
    try {
      const entries = await fetchEntries(params);
      if (!entries.length) {
        toast.error(t("noneToExport"));
      } else if (format === "csv") {
        downloadText(toCsv(entries), "text/csv;charset=utf-8", "activity_log_export", "csv");
        toast.success(t("csvExported"));
      } else {
        const json = entries.map((entry) => ({ ...entry, formattedTime: formatDate(entry.timestamp) }));
        downloadText(JSON.stringify(json, null, 2), "application/json", "activity_log_export", "json");
        toast.success(t("jsonExported"));
      }
    } catch (error) {
      showErrorToast(error, toast);
    } finally {
      toast.dismiss(toastId);
    }
  };

  const tabs = (
    <Tabs value={tab} onValueChange={(next) => setFilter((before) => ({ ...before, tab: next === SERVER_LOG_TAB ? next : "" }))}>
      <TabsList className="h-10 w-full lg:w-auto">
        <TabsTrigger value="activity" className="h-8 cursor-pointer max-lg:flex-1">
          {t("tabActivity")}
        </TabsTrigger>
        <TabsTrigger value={SERVER_LOG_TAB} className="h-8 cursor-pointer max-lg:flex-1">
          {t("tabServerLog")}
        </TabsTrigger>
      </TabsList>
    </Tabs>
  );

  const page = "flex h-full min-h-0 flex-col gap-y-4 lg:gap-y-8";
  if (tab === SERVER_LOG_TAB) {
    return (
      <div className={page}>
        <ServerLog tabs={tabs} isDesktop={isDesktop} repository={logRepository} onRepositoryChange={setLogRepository} />
      </div>
    );
  }

  const kindSelect = (className: string) => (
    <Select value={filter.kind || "all"} onValueChange={(kind) => setFilter((before) => ({ ...before, kind: kind === "all" ? "" : kind }))}>
      <SelectTrigger className={className} aria-label={t("filterKind")}>
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        <SelectItem value="all">{t("allKinds")}</SelectItem>
        {KIND_GROUPS.map((kind) => (
          <SelectItem key={kind} value={kind}>
            {t(`kind.${kind}`)}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
  const nameSelect = (className: string) => (
    <ActivityNameCombobox
      names={summary?.names ?? []}
      value={filter.name || ""}
      onChange={(name) => setFilter((before) => ({ ...before, name }))}
      className={className}
    />
  );
  const periodSelect = (className: string) => (
    <Select value={filter.period || "all"} onValueChange={(period) => setFilter((before) => ({ ...before, period: period === "all" ? "" : period }))}>
      <SelectTrigger className={className} aria-label={t("filterPeriod")}>
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        <SelectItem value="all">{t("anyTime")}</SelectItem>
        {PERIODS.map((period) => (
          <SelectItem key={period} value={period}>
            {t(`period.${period}`)}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );

  const filterCount = [filter.kind, filter.name, filter.period].filter(Boolean).length;
  const filtersOn = isActivityFilterActive(parseActivityFilter(params));
  const clearFilters = () => setFilter((before) => ({ ...before, ...NO_FILTERS }));

  return (
    <div className={page}>
      <div className="flex w-full flex-col gap-4 lg:flex-row lg:items-center">
        {tabs}
        <div className="flex min-w-0 flex-1 items-center gap-2 lg:gap-4">
          <div className="relative min-w-0 flex-1">
            <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
            <input
              type="text"
              placeholder={t("searchPlaceholder")}
              className="h-10 w-full rounded-md border border-input bg-background pl-10 pr-3 text-sm shadow-sm transition-colors placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              value={filter.searchTerm}
              onChange={(event) => setFilter((before) => ({ ...before, searchTerm: event.target.value }))}
            />
          </div>

          <Drawer>
            <DrawerTrigger asChild>
              <Button variant="outline" size="icon" className="relative h-10 w-10 shrink-0 lg:hidden" title={tCommon("filters")}>
                <Filter className="h-4 w-4" />
                <span className="sr-only">{tCommon("filters")}</span>
                {filterCount > 0 && (
                  <span className="absolute -right-1 -top-1 flex h-5 w-5 items-center justify-center rounded-full bg-primary text-[10px] font-medium text-primary-foreground">
                    {filterCount}
                  </span>
                )}
              </Button>
            </DrawerTrigger>
            <DrawerContent className="max-h-[85vh]">
              <DrawerHeader className="text-left">
                <DrawerTitle className="text-lg font-semibold">{t("filterTitle")}</DrawerTitle>
                <DrawerDescription>{t("filterDescription")}</DrawerDescription>
              </DrawerHeader>
              <div className="space-y-4 overflow-y-auto px-4 pb-2">
                {kindSelect("h-10 w-full")}
                {nameSelect("h-10 w-full")}
                {periodSelect("h-10 w-full")}
              </div>
              <DrawerFooter className="gap-2">
                <DrawerClose asChild>
                  <Button>{t("applyFilters")}</Button>
                </DrawerClose>
                {filterCount > 0 && (
                  <Button variant="outline" onClick={() => setFilter((before) => ({ ...before, kind: "", name: "", period: "" }))}>
                    {tCommon("clearFilters")}
                  </Button>
                )}
              </DrawerFooter>
            </DrawerContent>
          </Drawer>

          <Button variant="outline" size="icon" onClick={() => void refresh()} title={t("refresh")} className="h-10 w-10 shrink-0">
            <RefreshCw className="h-4 w-4" />
            <span className="sr-only">{t("refresh")}</span>
          </Button>

          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button variant="outline" className="h-10 shrink-0 max-lg:w-10 max-lg:px-0" title={tCommon("export")}>
                <Download className="h-4 w-4" />
                <span className="max-lg:sr-only">{tCommon("export")}</span>
                <ChevronDown className="h-4 w-4 max-lg:hidden" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              <DropdownMenuItem onClick={() => void exportAs("csv")}>{t("exportCsv")}</DropdownMenuItem>
              <DropdownMenuItem onClick={() => void exportAs("json")}>{t("exportJson")}</DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </div>

      <div className="flex min-h-0 flex-1 flex-col">
        <div className="mb-3 flex items-center justify-between gap-4">
          <div className="flex items-center gap-4 max-lg:flex-1 max-lg:justify-between">
            <ProblemsSwitch
              on={params.problems === "1"}
              problems={summary?.problems ?? 0}
              onChange={(on) => setFilter((before) => ({ ...before, problems: on ? "1" : "" }))}
            />
            <p className="text-sm text-muted-foreground" title={summary?.similar ? tList("similarHint") : undefined}>
              {summary && (summary.similar ? tList("similar", { count: summary.matching }) : t("count", { count: summary.matching }))}
            </p>
            {isDesktop && filtersOn && (
              <Button variant="ghost" size="sm" onClick={clearFilters}>
                {tCommon("clearFilters")}
              </Button>
            )}
          </div>
          {isDesktop && (
            <div className="flex items-center gap-2">
              {kindSelect("h-9 w-[170px]")}
              {nameSelect("h-9 lg:w-[220px]")}
              {periodSelect("h-9 w-[150px]")}
            </div>
          )}
        </div>

        {list.isLoading ? (
          <div className="overflow-hidden rounded-md border">
            {Array.from({ length: 6 }, (_, index) => (
              <div key={index} className="flex h-[65px] items-center gap-4 border-b px-4 last:border-b-0">
                <div className="flex-1 space-y-2">
                  <Skeleton className="h-4 w-40" />
                  <Skeleton className="h-3 w-64 max-w-full" />
                </div>
                <Skeleton className="h-5 w-20" />
              </div>
            ))}
          </div>
        ) : list.rows.length === 0 ? (
          <div className="flex flex-col items-center justify-center py-12 text-center">
            <RefreshCw className="mb-4 h-12 w-12 text-muted-foreground" />
            <h3 className="text-lg font-medium">{t("emptyTitle")}</h3>
            <p className="mb-4 mt-1 max-w-md text-sm text-muted-foreground">
              {params.problems === "1" && !params.q && !filterCount
                ? t("emptyProblems")
                : filtersOn
                  ? t("emptyFiltered")
                  : t("emptyNone")}
            </p>
            {filtersOn && (
              <Button variant="outline" onClick={clearFilters}>
                {tCommon("clearFilters")}
              </Button>
            )}
          </div>
        ) : (
          <ActivityTable
            rows={list.rows}
            isDesktop={isDesktop}
            isStale={list.isStale}
            hasMore={list.hasMore}
            isLoadingMore={list.isLoadingMore}
            loadMoreFailed={list.loadMoreFailed}
            onLoadMore={list.loadMore}
            onRetryLoadMore={list.retryLoadMore}
            actions={{ onRetry: retry, onServerLog: summary?.canReadServerLog ? openServerLog : undefined }}
          />
        )}
      </div>
    </div>
  );
}

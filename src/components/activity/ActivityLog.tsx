import { useCallback, useEffect, useState, useRef, useMemo, type ReactNode } from 'react';
import { Button } from '@/components/ui/button';
import { ChevronDown, Download, RefreshCw, Search, Trash2, Filter, StopCircle } from 'lucide-react';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '../ui/dropdown-menu';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '../ui/dialog';
import { apiRequest, cn, formatDate, showErrorToast } from '@/lib/utils';
import { readPageCache, writePageCache } from '@/lib/page-cache';
import { useAuth } from '@/hooks/useAuth';
import type { MirrorJob } from '@/lib/db/schema';
import type { ActivityApiResponse, ActivityEntry, ActivitySummary } from '@/types/activities';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '../ui/select';
import type { ActivityStatus } from '@/types/Repository';
import { StatusFilter, useStatusFilterSummary } from '@/components/repositories/StatusFilter';
import {
  ACTIVITY_STATUSES,
  isStatusFilterActive,
  parseStatusFilter,
  toggleStatusFilter,
} from '@/lib/repository-status-filter';
import {
  ACTIVITY_MAX_PAGE_SIZE,
  ACTIVITY_PAGE_SIZE,
  activityMatchesFilter,
  activityQueryString,
  parseActivityFilter,
  type ActivityFilterParams,
} from '@/lib/activity-filter';
import ActivityList, { STATUS_PRESENTATION } from './ActivityList';
import { ActivityNameCombobox } from './ActivityNameCombobox';
import { useSSE } from '@/hooks/useSEE';
import { useFilterParams } from '@/hooks/useFilterParams';
import { toast } from 'sonner';
import { useTranslations } from 'use-intl';
import { useLiveRefresh } from '@/hooks/useLiveRefresh';
import { useConfigStatus } from '@/hooks/useConfigStatus';
import { useNavigation } from '@/components/layout/MainLayout';
import { withBase } from '@/lib/base-path';
import {
  Drawer,
  DrawerClose,
  DrawerContent,
  DrawerDescription,
  DrawerFooter,
  DrawerHeader,
  DrawerTitle,
  DrawerTrigger,
} from '@/components/ui/drawer';

type ActivityRow = ActivityEntry & { _rowKey: string };

/** What the page showed last time in this tab, for the filters it had. */
interface ActivityPageCache {
  key: string;
  rows: ActivityRow[];
  nextCursor: string | null;
  summary: ActivitySummary | null;
}

/** Typing in the search box asks the server once the typing pauses. */
const SEARCH_DELAY_MS = 300;
/** After a live event, how long to wait before reading the counts again. */
const LIVE_EVENT_REFRESH_MS = 3000;

function rowKey(job: ActivityEntry): string {
  const baseId = job.id || `temp-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  return `${baseId}-${new Date(job.timestamp).getTime()}`;
}

function toRow(job: ActivityEntry | MirrorJob): ActivityRow {
  // Live events carry the whole job; its item id lists are never shown.
  const { itemIds: _itemIds, completedItemIds: _completedItemIds, ...entry } = job as MirrorJob;
  return { ...entry, _rowKey: rowKey(entry) };
}

export function ActivityLog() {
  const statusSummary = useStatusFilterSummary();
  const t = useTranslations('activity');
  const tCommon = useTranslations('common');
  const { user } = useAuth();
  const { registerRefreshCallback, isLiveEnabled } = useLiveRefresh();
  const { isFullyConfigured } = useConfigStatus();
  const { navigationKey } = useNavigation();

  const { filter, setFilter } = useFilterParams({
    searchTerm: '',
    status: '',
    type: '',
    name: '',
  });

  // The search box filters on the server, so it waits for a pause in typing.
  const [searchQuery, setSearchQuery] = useState(filter.searchTerm ?? '');
  useEffect(() => {
    const timer = setTimeout(() => setSearchQuery(filter.searchTerm ?? ''), SEARCH_DELAY_MS);
    return () => clearTimeout(timer);
  }, [filter.searchTerm]);

  // The filters the list is asked for. The key names them, so a response for
  // filters that have since changed is dropped.
  const query = useMemo(() => {
    const params: ActivityFilterParams = {
      status: filter.status,
      type: filter.type,
      name: filter.name,
      q: searchQuery.trim(),
    };
    return { key: JSON.stringify(params), params, filter: parseActivityFilter(params) };
  }, [filter.status, filter.type, filter.name, searchQuery]);
  const queryRef = useRef(query);
  useEffect(() => {
    queryRef.current = query;
  }, [query]);

  // What this page showed last time in this tab, shown again while it
  // refreshes, as long as the filters are the same.
  const [cached] = useState(() => {
    const entry = readPageCache<ActivityPageCache>(user?.id, 'activity-log');
    return entry?.key === query.key ? entry : undefined;
  });
  const [rows, setRows] = useState<ActivityRow[]>(cached?.rows ?? []);
  const [nextCursor, setNextCursor] = useState<string | null>(cached?.nextCursor ?? null);
  const [summary, setSummary] = useState<ActivitySummary | null>(cached?.summary ?? null);
  // The filters the rows on screen were loaded for.
  const [listKey, setListKey] = useState<string | null>(cached?.key ?? null);
  const [isInitialLoading, setIsInitialLoading] = useState(false);
  const [isLoadingMore, setIsLoadingMore] = useState(false);
  const [loadMoreFailed, setLoadMoreFailed] = useState(false);
  // True once there are rows to show, from the cache or a fetch.
  const hasLoadedRef = useRef(!!cached);
  const [showCleanupDialog, setShowCleanupDialog] = useState(false);
  const [showCancelPendingDialog, setShowCancelPendingDialog] = useState(false);
  const [isCancelPendingLoading, setIsCancelPendingLoading] = useState(false);

  // Read by the loaders, which must not wait for a render to see them.
  const rowsRef = useRef(rows);
  const listKeyRef = useRef(listKey);
  const nextCursorRef = useRef(nextCursor);
  useEffect(() => {
    rowsRef.current = rows;
  }, [rows]);
  const firstPageSeq = useRef(0);
  const loadingFirstPage = useRef(false);
  const loadingMore = useRef(false);

  // Ref to track if component is mounted to prevent state updates after unmount
  const isMountedRef = useRef(true);

  useEffect(() => {
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  const requestPage = useCallback(
    (params: ActivityFilterParams, extra: Record<string, string | null | undefined>) =>
      apiRequest<ActivityApiResponse>(`/activities?${activityQueryString(params, extra)}`, {
        method: 'GET',
      }),
    [],
  );

  /* ---------------------------- first page ---------------------------- */

  // Replaces the list with the newest page for the current filters.
  const loadFirstPage = useCallback(
    async ({ skeleton = false, quiet = false }: { skeleton?: boolean; quiet?: boolean } = {}) => {
      if (!user?.id) return false;
      const seq = ++firstPageSeq.current;
      const { key, params } = queryRef.current;
      loadingFirstPage.current = true;
      if (skeleton) setIsInitialLoading(true);

      try {
        const res = await requestPage(params, { limit: String(ACTIVITY_PAGE_SIZE) });
        if (seq !== firstPageSeq.current || !isMountedRef.current) return false;
        if (!res.success) {
          if (!quiet) showErrorToast(res.message ?? t('fetchFailed'), toast);
          return false;
        }
        hasLoadedRef.current = true;
        listKeyRef.current = key;
        nextCursorRef.current = res.nextCursor;
        setListKey(key);
        setRows(res.activities.map(toRow));
        setNextCursor(res.nextCursor);
        setSummary(res.summary ?? null);
        setLoadMoreFailed(false);
        return true;
      } catch (err) {
        if (seq === firstPageSeq.current && isMountedRef.current && !quiet) {
          showErrorToast(err, toast);
        }
        return false;
      } finally {
        if (seq === firstPageSeq.current) {
          loadingFirstPage.current = false;
          if (isMountedRef.current) setIsInitialLoading(false);
        }
      }
    },
    [user?.id, t, requestPage],
  );

  // Reads the newest page again and folds it into the list, keeping the
  // pages already loaded below it. Used by live refresh and after live events.
  const refreshHead = useCallback(async () => {
    if (!user?.id || loadingFirstPage.current) return;
    const { key, params } = queryRef.current;
    if (listKeyRef.current !== key) return;

    try {
      const res = await requestPage(params, { limit: String(ACTIVITY_PAGE_SIZE) });
      if (
        !res.success ||
        !isMountedRef.current ||
        loadingFirstPage.current ||
        listKeyRef.current !== key ||
        queryRef.current.key !== key
      ) {
        return;
      }

      const current = rowsRef.current;
      const known = new Set(current.map((row) => row.id));
      // A whole page of new entries means more arrived than one page holds:
      // there would be a gap, so start over from the top.
      if (current.length > 0 && res.nextCursor && !res.activities.some((a) => known.has(a.id))) {
        await loadFirstPage({ quiet: true });
        return;
      }

      const fetched = new Map(res.activities.map((a) => [a.id, a]));
      setRows((prev) => {
        const present = new Set(prev.map((row) => row.id));
        const fresh = res.activities.filter((a) => !present.has(a.id)).map(toRow);
        const updated = prev.map((row) => {
          const next = fetched.get(row.id);
          return next ? { ...next, _rowKey: row._rowKey } : row;
        });
        return [...fresh, ...updated];
      });
      if (current.length === 0) {
        nextCursorRef.current = res.nextCursor;
        setNextCursor(res.nextCursor);
      }
      if (res.summary) setSummary(res.summary);
    } catch {
      // Live refresh stays quiet; the next one tries again.
    }
  }, [user?.id, requestPage, loadFirstPage]);

  /* ----------------------------- next page ---------------------------- */

  const loadMore = useCallback(async () => {
    const cursor = nextCursorRef.current;
    const { key, params } = queryRef.current;
    if (!cursor || loadingMore.current || loadingFirstPage.current || listKeyRef.current !== key) {
      return;
    }
    loadingMore.current = true;
    setIsLoadingMore(true);

    try {
      const res = await requestPage(params, {
        limit: String(ACTIVITY_PAGE_SIZE),
        before: cursor,
      });
      if (
        !isMountedRef.current ||
        listKeyRef.current !== key ||
        nextCursorRef.current !== cursor ||
        loadingFirstPage.current
      ) {
        return;
      }
      if (!res.success) {
        setLoadMoreFailed(true);
        return;
      }
      setRows((prev) => {
        const present = new Set(prev.map((row) => row.id));
        return [...prev, ...res.activities.filter((a) => !present.has(a.id)).map(toRow)];
      });
      nextCursorRef.current = res.nextCursor;
      setNextCursor(res.nextCursor);
      setLoadMoreFailed(false);
    } catch {
      if (isMountedRef.current) setLoadMoreFailed(true);
    } finally {
      loadingMore.current = false;
      if (isMountedRef.current) setIsLoadingMore(false);
    }
  }, [requestPage]);

  const retryLoadMore = useCallback(() => {
    setLoadMoreFailed(false);
    loadMore();
  }, [loadMore]);

  /* ----------------------------- live events --------------------------- */

  const liveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => () => {
      if (liveTimer.current) clearTimeout(liveTimer.current);
    },
    [],
  );

  const handleNewMessage = useCallback(
    (data: MirrorJob) => {
      if (!isMountedRef.current) return;
      const incoming = toRow(data);

      setRows((prev) => {
        // Check if this activity already exists to prevent duplicates
        const existingIndex = prev.findIndex(
          (activity) =>
            activity.id === incoming.id ||
            (activity.repositoryId === incoming.repositoryId &&
              activity.organizationId === incoming.organizationId &&
              activity.message === incoming.message &&
              Math.abs(
                new Date(activity.timestamp).getTime() - new Date(incoming.timestamp).getTime(),
              ) < 1000),
        );

        if (existingIndex !== -1) {
          // Update existing activity instead of adding duplicate
          const updated = [...prev];
          updated[existingIndex] = { ...incoming, _rowKey: prev[existingIndex]._rowKey };
          return updated;
        }

        // A new entry joins the top only when it passes the filters on screen.
        if (!activityMatchesFilter(incoming, queryRef.current.filter)) return prev;
        return [incoming, ...prev];
      });

      // The counts come from the server. With live refresh on they are read
      // again every few seconds anyway; otherwise read them once things settle.
      if (!isLiveEnabled && !liveTimer.current) {
        liveTimer.current = setTimeout(() => {
          liveTimer.current = null;
          refreshHead();
        }, LIVE_EVENT_REFRESH_MS);
      }
    },
    [isLiveEnabled, refreshHead],
  );

  const { connected } = useSSE({
    userId: user?.id,
    onMessage: handleNewMessage,
  });

  /* ------------------------- initial fetch --------------------------- */

  useEffect(() => {
    // With rows from the last visit, or for other filters, on screen, refresh
    // them in the background instead of going back to the skeleton.
    const showingRows = hasLoadedRef.current;
    loadFirstPage({ skeleton: !showingRows, quiet: showingRows && listKeyRef.current === query.key });
  }, [loadFirstPage, query.key, navigationKey]); // Include navigationKey to trigger on navigation

  useEffect(() => {
    if (hasLoadedRef.current && listKey) {
      writePageCache<ActivityPageCache>(user?.id, 'activity-log', {
        key: listKey,
        rows,
        nextCursor,
        summary,
      });
    }
  }, [user?.id, listKey, rows, nextCursor, summary]);

  // Register with global live refresh system
  useEffect(() => {
    // Only register for live refresh if configuration is complete
    // Activity logs can exist from previous runs, but new activities won't be generated without config
    if (!isFullyConfigured) {
      return;
    }

    const unregister = registerRefreshCallback(() => {
      refreshHead();
    });

    return unregister;
  }, [registerRefreshCallback, refreshHead, isFullyConfigured]);

  /* ---------------------------- exporting ---------------------------- */

  // Every page, so the file holds the whole log. It uses the filters but not
  // the search text.
  const fetchForExport = async (): Promise<ActivityEntry[]> => {
    const params: ActivityFilterParams = {
      status: filter.status,
      type: filter.type,
      name: filter.name,
    };
    const entries: ActivityEntry[] = [];
    let before: string | null = null;
    do {
      const res: ActivityApiResponse = await requestPage(params, {
        limit: String(ACTIVITY_MAX_PAGE_SIZE),
        summary: '0',
        before,
      });
      if (!res.success) throw new Error(res.message ?? t('fetchFailed'));
      entries.push(...res.activities);
      before = res.nextCursor;
    } while (before);
    return entries;
  };

  const exportAs = async (format: 'csv' | 'json') => {
    const toastId = toast.loading(tCommon('loading'));
    let entries: ActivityEntry[];
    try {
      entries = await fetchForExport();
    } catch (error) {
      toast.dismiss(toastId);
      showErrorToast(error, toast);
      return;
    }
    toast.dismiss(toastId);
    if (!entries.length) return toast.error(t('noneToExport'));
    if (format === 'csv') exportAsCSV(entries);
    else exportAsJSON(entries);
  };

  const exportAsCSV = (entries: ActivityEntry[]) => {
    // Machine data: the column names stay English in every language.
    const headers = [
      'Timestamp', // i18n-ignore
      'Message', // i18n-ignore
      'Status', // i18n-ignore
      'Repository', // i18n-ignore
      'Organization', // i18n-ignore
      'Details', // i18n-ignore
    ];

    const escape = (v: string | null | undefined) =>
      v && /[,"\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v ?? '';

    const csv = [
      headers.join(','),
      ...entries.map((a) =>
        [
          // ISO 8601: no comma to split the column, sorts as text, and reads
          // the same in every locale.
          new Date(a.timestamp).toISOString(),
          escape(a.message),
          a.status,
          escape(a.repositoryName),
          escape(a.organizationName),
          escape(a.details),
        ].join(','),
      ),
    ].join('\n');

    downloadFile(csv, 'text/csv;charset=utf-8;', 'activity_log_export.csv');
    toast.success(t('csvExported'));
  };

  const exportAsJSON = (entries: ActivityEntry[]) => {
    const json = JSON.stringify(
      entries.map((a) => ({
        ...a,
        formattedTime: formatDate(a.timestamp),
      })),
      null,
      2,
    );

    downloadFile(json, 'application/json', 'activity_log_export.json');
    toast.success(t('jsonExported'));
  };

  const downloadFile = (
    content: string,
    mime: string,
    filename: string,
  ): void => {
    const date = new Date().toISOString().slice(0, 10); // yyyy-mm-dd
    const link = document.createElement('a');
    link.href = URL.createObjectURL(new Blob([content], { type: mime }));
    link.download = filename.replace('.', `_${date}.`);
    link.click();
  };

  const handleCleanupClick = () => {
    setShowCleanupDialog(true);
  };

  const confirmCleanup = async () => {
    if (!user?.id) return;

    try {
      setIsInitialLoading(true);
      setShowCleanupDialog(false);

      const response = await fetch(withBase('/api/activities/cleanup'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ userId: user.id }),
      });

      if (!response.ok) {
        const errorData = await response.json().catch(() => ({ error: t('unknownErrorOccurred') }));
        throw new Error(errorData.error || `HTTP ${response.status}: ${response.statusText}`);
      }

      const res = await response.json();

      if (res.success) {
        // Jobs still running are kept (#756), so read the list again.
        await loadFirstPage();
        toast.success(
          t('cleanupSuccess', {
            jobs: res.result.mirrorJobsDeleted,
            events: res.result.eventsDeleted,
          }),
        );
      } else {
        showErrorToast(res.error || t('cleanupFailed'), toast);
      }
    } catch (error) {
      console.error('Error cleaning up activities:', error);
      showErrorToast(error, toast);
    } finally {
      setIsInitialLoading(false);
    }
  };

  const cancelCleanup = () => {
    setShowCleanupDialog(false);
  };

  const confirmCancelPending = async () => {
    if (!user?.id) return;

    try {
      setIsCancelPendingLoading(true);
      setShowCancelPendingDialog(false);

      const response = await fetch(withBase('/api/job/cancel-pending'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
      });

      if (!response.ok) {
        const errorData = await response.json().catch(() => ({ error: t('unknownErrorOccurred') }));
        throw new Error(errorData.error || `HTTP ${response.status}: ${response.statusText}`);
      }

      const res = await response.json();

      if (res.success) {
        toast.success(res.message);
        // Refresh to show the new activity log entry
        await loadFirstPage();
      } else {
        showErrorToast(res.error || t('cancelPendingFailed'), toast);
      }
    } catch (error) {
      console.error('Error cancelling pending mirrors:', error);
      showErrorToast(error, toast);
    } finally {
      setIsCancelPendingLoading(false);
    }
  };

  // Counts the current state of each repository or organization, not every
  // event: a repo that failed and then synced is only "synced". Counted over
  // the whole log so the chips stay put when one is clicked.
  const statusCounts = useMemo(
    () => new Map(Object.entries(summary?.latestStatusCounts ?? {})),
    [summary],
  );

  // Most actionable first, and only statuses that actually occurred.
  const statChips = ['failed', 'warning', 'syncing', 'mirroring', 'imported', 'synced', 'mirrored']
    .filter((status) => (statusCounts.get(status) ?? 0) > 0)
    .slice(0, 4);

  // Events per status, so the number beside a status in the filter is the
  // number of rows ticking it shows.
  const eventCounts = summary?.statusCounts ?? {};
  const totalCount = summary?.total ?? rows.length;
  const matchingCount = summary?.matching ?? rows.length;
  const statusFilterActive = isStatusFilterActive(filter.status, ACTIVITY_STATUSES);
  const selectedStatuses = parseStatusFilter(filter.status, ACTIVITY_STATUSES);
  const setStatusFilter = (status: string) =>
    setFilter((p) => ({ ...p, status: status as ActivityStatus | '' }));

  const hasActiveFilters = !!(statusFilterActive || filter.type || filter.name);
  const activeFilterCount = [statusFilterActive, filter.type, filter.name].filter(Boolean).length;

  // Clear all filters
  const typeLabel = (type: string) =>
    type === 'repository'
      ? t('typeRepository')
      : type === 'organization'
        ? t('typeOrganization')
        : t('allTypes');
  const muted = (chunks: ReactNode) => (
    <span className="text-muted-foreground">{chunks}</span>
  );

  const clearFilters = () => {
    setFilter({
      searchTerm: filter.searchTerm,
      status: '',
      type: '',
      name: '',
    });
  };

  /* ------------------------------ UI ------------------------------ */

  return (
    <div className='flex h-full min-h-0 flex-col gap-y-4 sm:gap-y-8'>
      {/* Mobile: Search bar with filter and action buttons */}
      <div className="flex flex-col gap-2 lg:hidden">
        <div className="flex items-center gap-2 w-full">
          <div className="relative flex-grow">
            <Search className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground" />
            <input
              type="text"
              placeholder={t('searchPlaceholder')}
              className="pl-10 pr-3 h-10 w-full rounded-md border border-input bg-background text-sm shadow-sm transition-colors placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              value={filter.searchTerm}
              onChange={(e) =>
                setFilter((prev) => ({ ...prev, searchTerm: e.target.value }))
              }
            />
          </div>
          
          {/* Mobile Filter Drawer */}
          <Drawer>
            <DrawerTrigger asChild>
              <Button 
                variant="outline" 
                size="icon" 
                className="relative h-10 w-10 shrink-0"
              >
                <Filter className="h-4 w-4" />
                {activeFilterCount > 0 && (
                  <span className="absolute -top-1 -right-1 flex h-5 w-5 items-center justify-center rounded-full bg-primary text-[10px] font-medium text-primary-foreground">
                    {activeFilterCount}
                  </span>
                )}
              </Button>
            </DrawerTrigger>
            <DrawerContent className="max-h-[85vh]">
              <DrawerHeader className="text-left">
                <DrawerTitle className="text-lg font-semibold">{t('filterTitle')}</DrawerTitle>
                <DrawerDescription className="text-sm text-muted-foreground">
                  {t('filterDescription')}
                </DrawerDescription>
              </DrawerHeader>
              
              <div className="px-4 py-6 space-y-6 overflow-y-auto">
                {/* Active filters summary */}
                {hasActiveFilters && (
                  <div className="flex items-center justify-between p-3 bg-muted/50 rounded-lg">
                    <span className="text-sm font-medium">
                      {t('filtersActive', { count: activeFilterCount })}
                    </span>
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={clearFilters}
                      className="h-7 px-2 text-xs"
                    >
                      {t('clearAll')}
                    </Button>
                  </div>
                )}

                {/* Status Filter */}
                <div className="space-y-2">
                  <label className="text-sm font-medium flex items-center gap-2">
                    {t.rich('byStatus', { muted })}
                    {statusFilterActive && (
                      <span className="ml-auto text-xs text-muted-foreground">
                        {statusSummary(filter.status, ACTIVITY_STATUSES)}
                      </span>
                    )}
                  </label>
                  <StatusFilter
                    value={filter.status || ''}
                    onChange={setStatusFilter}
                    counts={eventCounts}
                    statuses={ACTIVITY_STATUSES}
                  />
                </div>

                {/* Type Filter */}
                <div className="space-y-2">
                  <label className="text-sm font-medium flex items-center gap-2">
                    {t.rich('byType', { muted })}
                    {filter.type && (
                      <span className="ml-auto text-xs text-muted-foreground">
                        {typeLabel(filter.type)}
                      </span>
                    )}
                  </label>
                  <Select
                    value={filter.type || 'all'}
                    onValueChange={(v) =>
                      setFilter((p) => ({ ...p, type: v === 'all' ? '' : v }))
                    }
                  >
                    <SelectTrigger className="w-full h-10">
                      <SelectValue placeholder={t('allTypes')} />
                    </SelectTrigger>
                    <SelectContent>
                      {['all', 'repository', 'organization'].map((type) => (
                        <SelectItem key={type} value={type}>
                          <span className="flex items-center gap-2">
                            {type !== 'all' && (
                              <span className={`h-2 w-2 rounded-full ${
                                type === 'repository' ? 'bg-blue-500' : 'bg-purple-500'
                              }`} />
                            )}
                            {typeLabel(type)}
                          </span>
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>

                {/* Name Filter */}
                <div className="space-y-2">
                  <label className="text-sm font-medium flex items-center gap-2">
                    {t.rich('byName', { muted })}
                    {filter.name && (
                      <span className="ml-auto text-xs text-muted-foreground">
                        {t('nameSelected')}
                      </span>
                    )}
                  </label>
                  <ActivityNameCombobox
                    names={summary?.names ?? []}
                    value={filter.name || ''}
                    onChange={(name) => setFilter((p) => ({ ...p, name }))}
                  />
                </div>
              </div>
              
              <DrawerFooter className="gap-2 px-4 pt-2 pb-4 border-t">
                <DrawerClose asChild>
                  <Button className="w-full" size="sm">
                    {t('applyFilters')}
                  </Button>
                </DrawerClose>
                <DrawerClose asChild>
                  <Button variant="outline" className="w-full" size="sm">
                    {tCommon('cancel')}
                  </Button>
                </DrawerClose>
              </DrawerFooter>
            </DrawerContent>
          </Drawer>
          
          
          <Button
            variant="outline"
            size="icon"
            onClick={() => loadFirstPage()}
            title={t('refresh')}
            className="h-10 w-10 shrink-0"
          >
            <RefreshCw className="h-4 w-4" />
          </Button>
          
          <Button
            variant="outline"
            size="icon"
            onClick={() => setShowCancelPendingDialog(true)}
            title={t('stopPending')}
            className="text-amber-600 hover:text-amber-600 h-10 w-10 shrink-0"
            disabled={isCancelPendingLoading}
          >
            <StopCircle className="h-4 w-4" />
          </Button>

          <Button
            variant="outline"
            size="icon"
            onClick={handleCleanupClick}
            title={t('clearHistory')}
            className="text-destructive hover:text-destructive h-10 w-10 shrink-0"
          >
            <Trash2 className="h-4 w-4" />
          </Button>
        </div>
      </div>

      {/* Desktop: Original layout */}
      <div className="hidden lg:flex lg:flex-row lg:items-center lg:gap-4 lg:w-full">
        {/* search input */}
        <div className="relative flex-1">
          <Search className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground" />
          <input
            type="text"
            placeholder={t('searchPlaceholder')}
            className="pl-10 pr-3 h-10 w-full rounded-md border border-input bg-background text-sm shadow-sm transition-colors placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            value={filter.searchTerm}
            onChange={(e) =>
              setFilter((prev) => ({
                ...prev,
                searchTerm: e.target.value,
              }))
            }
          />
        </div>

        {/* Action buttons */}
        <div className="flex items-center gap-2 ml-auto">
          {/* export dropdown */}
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button variant="outline" size="sm" className="h-10">
                <Download className="h-4 w-4 mr-2" />
                {tCommon('export')}
                <ChevronDown className="h-4 w-4 ml-1" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              <DropdownMenuItem onClick={() => exportAs('csv')}>
                {t('exportCsv')}
              </DropdownMenuItem>
              <DropdownMenuItem onClick={() => exportAs('json')}>
                {t('exportJson')}
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>

          {/* refresh */}
          <Button
            variant="outline"
            size="icon"
            onClick={() => loadFirstPage()}
            title={t('refresh')}
            className="h-10 w-10"
          >
            <RefreshCw className="h-4 w-4" />
          </Button>

          {/* stop pending mirrors */}
          <Button
            variant="outline"
            size="icon"
            onClick={() => setShowCancelPendingDialog(true)}
            title={t('stopPending')}
            className="text-amber-600 hover:text-amber-600 h-10 w-10"
            disabled={isCancelPendingLoading}
          >
            <StopCircle className="h-4 w-4" />
          </Button>

          {/* clear activity history */}
          <Button
            variant="outline"
            size="icon"
            onClick={handleCleanupClick}
            title={t('clearHistory')}
            className="text-destructive hover:text-destructive h-10 w-10"
          >
            <Trash2 className="h-4 w-4" />
          </Button>
        </div>
      </div>

      {/* Desktop: filters on their own row so the search box keeps its width.
          When the chips and the filters do not fit side by side, the filters
          move to a line of their own, on the right, instead of each group
          breaking in the middle. */}
      <div className="hidden lg:flex lg:flex-wrap lg:items-center lg:justify-between lg:gap-3">
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-sm text-muted-foreground">
            {matchingCount === totalCount
              ? t('count', { count: totalCount })
              : t('showing', {
                  visible: matchingCount,
                  total: totalCount,
                })}
          </span>
          {statChips.map((status) => {
            const { Icon, short, tone, wash, spin } = STATUS_PRESENTATION[status];
            const isActive = statusFilterActive && selectedStatuses.includes(status as ActivityStatus);
            const count = statusCounts.get(status) ?? 0;
            const shortLabel = t(`statusShort.${short}`);
            return (
              <button
                key={status}
                type="button"
                aria-pressed={isActive}
                title={t(isActive ? 'chipRemoveTitle' : 'chipAddTitle', {
                  count,
                  status: shortLabel,
                })}
                onClick={() =>
                  setFilter((p) => ({
                    ...p,
                    status: toggleStatusFilter(p.status, status, ACTIVITY_STATUSES) as ActivityStatus | '',
                  }))
                }
                className={cn(
                  'flex cursor-pointer items-center gap-1.5 rounded-full px-2.5 py-1 text-xs transition-colors',
                  wash,
                  tone,
                  isActive
                    ? 'ring-1 ring-current'
                    : 'opacity-80 hover:opacity-100',
                )}
              >
                <Icon className={cn('h-3 w-3', spin && 'animate-spin')} />
                {t('chip', { count, status: shortLabel })}
              </button>
            );
          })}
          {hasActiveFilters && (
            <Button variant="ghost" size="sm" onClick={clearFilters}>
              {tCommon('clearFilters')}
            </Button>
          )}
        </div>

        <div className="ml-auto flex flex-wrap items-center gap-2">
          {/* status filter: any number of statuses (#611) */}
          <StatusFilter
            value={filter.status || ''}
            onChange={setStatusFilter}
            counts={eventCounts}
            statuses={ACTIVITY_STATUSES}
          />

          {/* type select */}
          <Select
            value={filter.type || 'all'}
            onValueChange={(v) =>
              setFilter((p) => ({ ...p, type: v === 'all' ? '' : v }))
            }
          >
            <SelectTrigger className="w-auto min-w-[140px] h-10">
              <SelectValue placeholder={t('allTypes')} />
            </SelectTrigger>
            <SelectContent>
              {['all', 'repository', 'organization'].map((type) => (
                <SelectItem key={type} value={type}>
                  <span className="flex items-center gap-2">
                    {type !== 'all' && (
                      <span className={`h-2 w-2 rounded-full ${
                        type === 'repository' ? 'bg-blue-500' : 'bg-purple-500'
                      }`} />
                    )}
                    {typeLabel(type)}
                  </span>
                </SelectItem>
              ))}
            </SelectContent>
          </Select>

        {/* repo/org name combobox */}
        <ActivityNameCombobox
          names={summary?.names ?? []}
          value={filter.name || ''}
          onChange={(name) => setFilter((p) => ({ ...p, name }))}
        />
        </div>
      </div>

      {/* activity list */}
      <ActivityList
        className="min-h-0 flex-1"
        activities={rows}
        isLoading={isInitialLoading || (!connected && !hasLoadedRef.current)}
        isStale={listKey !== query.key}
        hasMore={!!nextCursor}
        isLoadingMore={isLoadingMore}
        loadMoreFailed={loadMoreFailed}
        onLoadMore={loadMore}
        onRetryLoadMore={retryLoadMore}
        filter={filter}
        setFilter={setFilter}
      />

      {/* cleanup confirmation dialog */}
      <Dialog open={showCleanupDialog} onOpenChange={setShowCleanupDialog}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t('cleanupTitle')}</DialogTitle>
            <DialogDescription>
              {t.rich('cleanupDescription', {
                strong: (chunks) => <strong>{chunks}</strong>,
              })}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={cancelCleanup}>
              {tCommon('cancel')}
            </Button>
            <Button
              variant="destructive"
              onClick={confirmCleanup}
              disabled={isInitialLoading}
            >
              {isInitialLoading ? t('clearing') : t('clearHistoryButton')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* cancel pending mirrors confirmation dialog */}
      <Dialog open={showCancelPendingDialog} onOpenChange={setShowCancelPendingDialog}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t('stopPendingTitle')}</DialogTitle>
            <DialogDescription>
              {t.rich('stopPendingDescription', {
                strong: (chunks) => <strong>{chunks}</strong>,
              })}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setShowCancelPendingDialog(false)}>
              {tCommon('cancel')}
            </Button>
            <Button
              variant="default"
              className="bg-amber-600 hover:bg-amber-700"
              onClick={confirmCancelPending}
              disabled={isCancelPendingLoading}
            >
              {isCancelPendingLoading ? t('stopping') : t('stopPendingTitle')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Mobile FAB for Export - only visible on mobile */}
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button 
            className="fixed bottom-4 right-4 rounded-full h-12 w-12 shadow-lg p-0 z-10 lg:hidden"
            variant="default"
          >
            <Download className="h-6 w-6" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" side="top" className="mb-2">
          <DropdownMenuItem onClick={() => exportAs('csv')}>
            {t('exportCsv')}
          </DropdownMenuItem>
          <DropdownMenuItem onClick={() => exportAs('json')}>
            {t('exportJson')}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
}

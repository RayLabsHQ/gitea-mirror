import { countLatestStatuses } from '@/lib/utils/activity-status';
import { useCallback, useEffect, useState, useRef, useMemo, type ReactNode } from 'react';
import Fuse from 'fuse.js';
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
  DialogTrigger,
} from '../ui/dialog';
import { apiRequest, cn, formatDate, showErrorToast } from '@/lib/utils';
import { readPageCache, writePageCache } from '@/lib/page-cache';
import { useAuth } from '@/hooks/useAuth';
import type { MirrorJob } from '@/lib/db/schema';
import type { ActivityApiResponse } from '@/types/activities';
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
  countStatuses,
  isStatusFilterActive,
  matchesStatusFilter,
  parseStatusFilter,
  toggleStatusFilter,
} from '@/lib/repository-status-filter';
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

type MirrorJobWithKey = MirrorJob & { _rowKey: string };

// Maximum number of activities to keep in memory to prevent performance issues
const MAX_ACTIVITIES = 1000;

// More robust key generation to prevent collisions
function genKey(job: MirrorJob, index?: number): string {
  const baseId = job.id || `temp-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const timestamp = job.timestamp instanceof Date ? job.timestamp.getTime() : new Date(job.timestamp).getTime();
  const indexSuffix = index !== undefined ? `-${index}` : '';
  return `${baseId}-${timestamp}${indexSuffix}`;
}

// Create a deep clone without structuredClone for better browser compatibility
function deepClone<T>(obj: T): T {
  if (obj === null || typeof obj !== 'object') return obj;
  if (obj instanceof Date) return new Date(obj.getTime()) as T;
  if (Array.isArray(obj)) return obj.map(item => deepClone(item)) as T;

  const cloned = {} as T;
  for (const key in obj) {
    if (Object.prototype.hasOwnProperty.call(obj, key)) {
      cloned[key] = deepClone(obj[key]);
    }
  }
  return cloned;
}

export function ActivityLog() {
  const statusSummary = useStatusFilterSummary();
  const t = useTranslations('activity');
  const tCommon = useTranslations('common');
  const { user } = useAuth();
  const { registerRefreshCallback, isLiveEnabled } = useLiveRefresh();
  const { isFullyConfigured } = useConfigStatus();
  const { navigationKey } = useNavigation();

  // What this page showed last time in this tab, shown again while it refreshes.
  const [cached] = useState(() => readPageCache<MirrorJobWithKey[]>(user?.id, 'activity-log'));
  const [activities, setActivities] = useState<MirrorJobWithKey[]>(cached ?? []);
  const [isInitialLoading, setIsInitialLoading] = useState(false);
  // True once there are rows to show, from the cache or a fetch.
  const hasLoadedRef = useRef(!!cached);
  const [showCleanupDialog, setShowCleanupDialog] = useState(false);
  const [showCancelPendingDialog, setShowCancelPendingDialog] = useState(false);
  const [isCancelPendingLoading, setIsCancelPendingLoading] = useState(false);

  // Ref to track if component is mounted to prevent state updates after unmount
  const isMountedRef = useRef(true);

  useEffect(() => {
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  const { filter, setFilter } = useFilterParams({
    searchTerm: '',
    status: '',
    type: '',
    name: '',
  });

  /* ----------------------------- SSE hook ----------------------------- */

  const handleNewMessage = useCallback((data: MirrorJob) => {
    if (!isMountedRef.current) return;

    setActivities((prev) => {
      // Create a deep clone of the new activity
      const clonedData = deepClone(data);

      // Check if this activity already exists to prevent duplicates
      const existingIndex = prev.findIndex(activity =>
        activity.id === clonedData.id ||
        (activity.repositoryId === clonedData.repositoryId &&
         activity.organizationId === clonedData.organizationId &&
         activity.message === clonedData.message &&
         Math.abs(new Date(activity.timestamp).getTime() - new Date(clonedData.timestamp).getTime()) < 1000)
      );

      if (existingIndex !== -1) {
        // Update existing activity instead of adding duplicate
        const updated = [...prev];
        updated[existingIndex] = {
          ...clonedData,
          _rowKey: prev[existingIndex]._rowKey, // Keep the same key
        };
        return updated;
      }

      // Add new activity with unique key
      const withKey: MirrorJobWithKey = {
        ...clonedData,
        _rowKey: genKey(clonedData, prev.length),
      };

      // Limit the number of activities to prevent memory issues
      const newActivities = [withKey, ...prev];
      return newActivities.slice(0, MAX_ACTIVITIES);
    });
  }, []);

  const { connected } = useSSE({
    userId: user?.id,
    onMessage: handleNewMessage,
  });

  /* ------------------------- initial fetch --------------------------- */

  const fetchActivities = useCallback(async (isLiveRefresh = false) => {
    if (!user?.id) return false;

    try {
      // Set appropriate loading state based on refresh type
      if (!isLiveRefresh) {
        setIsInitialLoading(true);
      }

      const res = await apiRequest<ActivityApiResponse>(
        `/activities?userId=${user.id}`,
        { method: 'GET' },
      );

      if (!res.success) {
        // Only show error toast for manual refreshes to avoid spam during live updates
        if (!isLiveRefresh) {
          showErrorToast(res.message ?? t('fetchFailed'), toast);
        }
        return false;
      }

      // Process activities with robust cloning and unique keys
      const data: MirrorJobWithKey[] = res.activities.map((activity, index) => {
        const clonedActivity = deepClone(activity);
        return {
          ...clonedActivity,
          _rowKey: genKey(clonedActivity, index),
        };
      });

      // Sort by timestamp (newest first) to ensure consistent ordering
      data.sort((a, b) => {
        const timeA = new Date(a.timestamp).getTime();
        const timeB = new Date(b.timestamp).getTime();
        return timeB - timeA;
      });

      if (isMountedRef.current) {
        hasLoadedRef.current = true;
        setActivities(data);
      }
      return true;
    } catch (err) {
      if (isMountedRef.current) {
        // Only show error toast for manual refreshes to avoid spam during live updates
        if (!isLiveRefresh) {
          showErrorToast(err, toast);
        }
      }
      return false;
    } finally {
      if (isMountedRef.current && !isLiveRefresh) {
        setIsInitialLoading(false);
      }
    }
  }, [user?.id, t]); // Only depend on user.id, not entire user object

  useEffect(() => {
    // With rows from the last visit on screen, refresh them in the background
    // instead of going back to the skeleton.
    const showingRows = hasLoadedRef.current;
    if (!showingRows) setIsInitialLoading(true);
    fetchActivities(showingRows);
  }, [fetchActivities, navigationKey]); // Include navigationKey to trigger on navigation

  useEffect(() => {
    if (hasLoadedRef.current) writePageCache(user?.id, 'activity-log', activities);
  }, [user?.id, activities]);

  // Register with global live refresh system
  useEffect(() => {
    // Only register for live refresh if configuration is complete
    // Activity logs can exist from previous runs, but new activities won't be generated without config
    if (!isFullyConfigured) {
      return;
    }

    const unregister = registerRefreshCallback(() => {
      fetchActivities(true); // Live refresh
    });

    return unregister;
  }, [registerRefreshCallback, fetchActivities, isFullyConfigured]);

  /* ---------------------- filtering + exporting ---------------------- */

  const applyLightFilter = (list: MirrorJobWithKey[]) => {
    // Any number of statuses, comma separated (#611); one, as older links have it, still works.
    const statuses = parseStatusFilter(filter.status, ACTIVITY_STATUSES);
    return list.filter((a) => {
      if (!matchesStatusFilter(a.status, statuses)) return false;

      if (filter.type === 'repository' && !a.repositoryId) return false;
      if (filter.type === 'organization' && !a.organizationId) return false;

      if (
        filter.name &&
        a.repositoryName !== filter.name &&
        a.organizationName !== filter.name
      ) {
        return false;
      }

      return true;
    });
  };

  // The search used to run again inside ActivityList over the list this had
  // already filtered. Doing all of it here means one pass, and the count below
  // matches exactly what the list renders.
  const visibleActivities = useMemo(() => {
    const rows = applyLightFilter(activities);
    if (!filter.searchTerm) return rows;

    const fuse = new Fuse(rows, {
      keys: ['message', 'details', 'organizationName', 'repositoryName'],
      threshold: 0.3,
    });
    return fuse.search(filter.searchTerm).map((r) => r.item);
  }, [activities, filter]);

  const exportAsCSV = () => {
    const rows = applyLightFilter(activities);
    if (!rows.length) return toast.error(t('noneToExport'));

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
      v && /[,\"\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v ?? '';

    const csv = [
      headers.join(','),
      ...rows.map((a) =>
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

  const exportAsJSON = () => {
    const rows = applyLightFilter(activities);
    if (!rows.length) return toast.error(t('noneToExport'));

    const json = JSON.stringify(
      rows.map((a) => ({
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
        await fetchActivities(false);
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
        await fetchActivities(false);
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

  // Check if any filters are active
  // Counts the current state of each repository or organization, not every
  // event: a repo that failed and then synced is only "synced". Taken from
  // the unfiltered set so the chips stay put when one is clicked.
  const statusCounts = useMemo(() => countLatestStatuses(activities), [activities]);

  // Most actionable first, and only statuses that actually occurred.
  const statChips = ['failed', 'warning', 'syncing', 'mirroring', 'imported', 'synced', 'mirrored']
    .filter((status) => (statusCounts.get(status) ?? 0) > 0)
    .slice(0, 4);

  // Events per status, so the number beside a status in the filter is the
  // number of rows ticking it shows.
  const eventCounts = useMemo(() => countStatuses(activities), [activities]);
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
                    activities={activities}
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
            onClick={() => fetchActivities(false)}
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
              <DropdownMenuItem onClick={exportAsCSV}>
                {t('exportCsv')}
              </DropdownMenuItem>
              <DropdownMenuItem onClick={exportAsJSON}>
                {t('exportJson')}
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>

          {/* refresh */}
          <Button
            variant="outline"
            size="icon"
            onClick={() => fetchActivities(false)}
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
            {visibleActivities.length === activities.length
              ? t('count', { count: activities.length })
              : t('showing', {
                  visible: visibleActivities.length,
                  total: activities.length,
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
          activities={activities}
          value={filter.name || ''}
          onChange={(name) => setFilter((p) => ({ ...p, name }))}
        />
        </div>
      </div>

      {/* activity list */}
      <ActivityList
        className="min-h-0 flex-1"
        activities={visibleActivities}
        isLoading={isInitialLoading || (!connected && !hasLoadedRef.current)}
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
          <DropdownMenuItem onClick={exportAsCSV}>
            {t('exportCsv')}
          </DropdownMenuItem>
          <DropdownMenuItem onClick={exportAsJSON}>
            {t('exportJson')}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
}

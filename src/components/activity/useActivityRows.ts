import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { useTranslations } from "use-intl";
import { useAuth } from "@/hooks/useAuth";
import { useConfigStatus } from "@/hooks/useConfigStatus";
import { useLiveRefresh } from "@/hooks/useLiveRefresh";
import { useSSE } from "@/hooks/useSEE";
import { useNavigation } from "@/components/layout/MainLayout";
import {
  ACTIVITY_MAX_PAGE_SIZE,
  ACTIVITY_ROWS_PAGE_SIZE,
  activityQueryString,
  type ActivityFilterParams,
} from "@/lib/activity-filter";
import { readPageCache, writePageCache } from "@/lib/page-cache";
import { apiRequest, showErrorToast } from "@/lib/utils";
import type { ActivityApiResponse, ActivityEntry, ActivityRow, ActivityRowsResponse, ActivityRowsSummary } from "@/types/activities";

/** What the page showed last time in this tab, for the filters it had. */
interface ActivityPageCache {
  key: string;
  rows: ActivityRow[];
  nextCursor: string | null;
  summary: ActivityRowsSummary | null;
}

const CACHE_PAGE = "activity-log";
/** Events come in bursts while a run goes on; the list is read once per this long. */
const EVENT_REFRESH_MS = 2000;
const ROOM_FOR_NEW = 10;

/**
 * Fold the newest page into the list on screen. Rows below that page stay as
 * they were loaded. Returns null when nothing on screen is in the page: more
 * arrived than one page holds, and joining the two would leave a gap.
 */
export function mergeNewestPage(
  current: ActivityRow[],
  page: { activities: ActivityRow[]; nextCursor: string | null },
): ActivityRow[] | null {
  if (!page.nextCursor) return page.activities;
  const fetched = new Set(page.activities.map((row) => row.id));
  const lastKnown = current.findLastIndex((row) => fetched.has(row.id));
  if (lastKnown === -1) return null;
  return [...page.activities, ...current.slice(lastKnown + 1)];
}

/** Rows that can still change: work going on, and what waits for an answer or a retry. */
const canChange = (row: ActivityRow) =>
  row.inProgress || row.status === "failed" || row.status === "warning" || row.status === "pending-approval";

/**
 * How many rows a refresh asks for: whole pages, down to the last row that can
 * still change, with room for the new ones above it. `all` is for the Refresh
 * button, which reads again everything that is on screen.
 */
export function rowsToRefresh(rows: ActivityRow[], all: boolean): number {
  const upTo = (all ? rows.length : rows.findLastIndex(canChange) + 1) + ROOM_FOR_NEW;
  const pages = Math.max(1, Math.ceil(upTo / ACTIVITY_ROWS_PAGE_SIZE));
  return Math.min(pages * ACTIVITY_ROWS_PAGE_SIZE, ACTIVITY_MAX_PAGE_SIZE);
}

/** The rows for these filters, kept up to date, a page at a time. */
export function useActivityRows(params: ActivityFilterParams) {
  const t = useTranslations("activity");
  const { user } = useAuth();
  const { registerRefreshCallback } = useLiveRefresh();
  const { isFullyConfigured } = useConfigStatus();
  const { navigationKey } = useNavigation();

  // Names the filters, so a response for filters that have since changed is dropped.
  const key = activityQueryString(params);
  const keyRef = useRef(key);
  keyRef.current = key;

  const [cached] = useState(() => {
    const entry = readPageCache<ActivityPageCache>(user?.id, CACHE_PAGE);
    return entry?.key === key ? entry : undefined;
  });
  const [list, setList] = useState<ActivityPageCache | null>(cached ?? null);
  const listRef = useRef(list);
  const show = useCallback((next: ActivityPageCache) => {
    listRef.current = next;
    setList(next);
  }, []);

  const [failed, setFailed] = useState(false);
  const [isLoadingMore, setIsLoadingMore] = useState(false);
  const [loadMoreFailed, setLoadMoreFailed] = useState(false);
  // Only the newest request for the first page counts, and it wins over a next page.
  const firstPageSeq = useRef(0);
  const loadingMore = useRef(false);

  const requestPage = useCallback(
    (filters: string, extra: Record<string, string | null>) =>
      apiRequest<ActivityRowsResponse>(
        `/activities?${[filters, activityQueryString({}, { view: "runs", limit: String(ACTIVITY_ROWS_PAGE_SIZE), ...extra })].filter(Boolean).join("&")}`,
      ),
    [],
  );

  /** Reads the newest rows. Those already loaded below them stay. */
  const refresh = useCallback(
    async ({ quiet = false }: { quiet?: boolean } = {}) => {
      if (!user?.id) return;
      const seq = ++firstPageSeq.current;
      const filters = keyRef.current;
      try {
        const known = listRef.current?.key === filters ? listRef.current.rows : [];
        const res = await requestPage(filters, { limit: String(rowsToRefresh(known, !quiet)) });
        if (seq !== firstPageSeq.current || filters !== keyRef.current) return;
        if (!res.success) throw new Error(res.message);
        const current = listRef.current?.key === filters ? listRef.current : null;
        const rows = current && mergeNewestPage(current.rows, res);
        const hasBelow = !!rows && rows.length > res.activities.length;
        show({
          key: filters,
          rows: rows ?? res.activities,
          nextCursor: hasBelow ? current!.nextCursor : res.nextCursor,
          summary: res.summary ?? current?.summary ?? null,
        });
        setFailed(false);
        setLoadMoreFailed(false);
      } catch (error) {
        if (seq !== firstPageSeq.current) return;
        setFailed(true);
        if (!quiet) showErrorToast(error instanceof Error ? error : t("fetchFailed"), toast);
      }
    },
    [user?.id, requestPage, show, t],
  );

  const loadMore = useCallback(async () => {
    const current = listRef.current;
    if (!current?.nextCursor || current.key !== keyRef.current || loadingMore.current) return;
    loadingMore.current = true;
    setIsLoadingMore(true);
    try {
      const res = await requestPage(current.key, { before: current.nextCursor });
      if (!res.success) throw new Error(res.message);
      const latest = listRef.current;
      if (latest?.key !== current.key || latest.nextCursor !== current.nextCursor) return;
      const known = new Set(latest.rows.map((row) => row.id));
      show({ ...latest, rows: [...latest.rows, ...res.activities.filter((row) => !known.has(row.id))], nextCursor: res.nextCursor });
      setLoadMoreFailed(false);
    } catch {
      setLoadMoreFailed(true);
    } finally {
      loadingMore.current = false;
      setIsLoadingMore(false);
    }
  }, [requestPage, show]);

  // The first page, again when the filters change or the page is opened again.
  // With rows for these filters on screen it is a refresh behind them.
  useEffect(() => {
    void refresh({ quiet: listRef.current?.key === key });
  }, [refresh, key, navigationKey]);

  useEffect(() => {
    if (list) writePageCache<ActivityPageCache>(user?.id, CACHE_PAGE, list);
  }, [user?.id, list]);

  // Every entry the server writes arrives as an event. It says that something
  // changed; what the rows look like now is read from the server.
  const eventTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => void (eventTimer.current && clearTimeout(eventTimer.current)), []);
  useSSE({
    userId: user?.id,
    onMessage: () => {
      eventTimer.current ??= setTimeout(() => {
        eventTimer.current = null;
        void refresh({ quiet: true });
      }, EVENT_REFRESH_MS);
    },
  });

  useEffect(() => {
    if (!isFullyConfigured) return;
    return registerRefreshCallback(() => void refresh({ quiet: true }));
  }, [registerRefreshCallback, refresh, isFullyConfigured]);

  return {
    rows: list?.rows ?? [],
    summary: list?.summary ?? null,
    isLoading: !list && !failed,
    /** The rows are for filters that have since changed. */
    isStale: !!list && list.key !== key,
    hasMore: !!list?.nextCursor,
    isLoadingMore,
    loadMoreFailed,
    loadMore,
    retryLoadMore: useCallback(() => {
      setLoadMoreFailed(false);
      void loadMore();
    }, [loadMore]),
    refresh,
  };
}

/** Every entry for these filters, one per event as they were written. */
export async function fetchEntries(params: ActivityFilterParams & { run?: string }): Promise<ActivityEntry[]> {
  const entries: ActivityEntry[] = [];
  let before: string | null = null;
  do {
    const res: ActivityApiResponse = await apiRequest<ActivityApiResponse>(
      `/activities?${activityQueryString(params, { limit: String(ACTIVITY_MAX_PAGE_SIZE), summary: "0", before })}`,
    );
    if (!res.success) throw new Error(res.message);
    entries.push(...res.activities);
    before = res.nextCursor;
  } while (before);
  return entries;
}

import { useCallback, useEffect, useRef, useState } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import { ChevronRight, Loader2 } from "lucide-react";
import { useTranslations } from "use-intl";
import { listComma } from "@/i18n/format-locale";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Drawer,
  DrawerClose,
  DrawerContent,
  DrawerDescription,
  DrawerFooter,
  DrawerHeader,
  DrawerTitle,
} from "@/components/ui/drawer";
import { useStatusLabel } from "@/components/repositories/StatusFilter";
import { usePageVirtualizer } from "@/hooks/usePageVirtualizer";
import { usePageInFocus } from "@/hooks/usePageInFocus";
import { useTimeFormat } from "@/hooks/useTimeFormat";
import { cn, formatDate, formatLastSyncTime } from "@/lib/utils";
import type { ActivityRow } from "@/types/activities";
import { ActivityDetails, type ActivityActions } from "./ActivityDetails";
import { ProgressBar } from "./ProgressBar";
import {
  activityBadge,
  activityDuration,
  activityLine,
  activityPercent,
  activitySubject,
  activityTitle,
  formatElapsed,
} from "./activity-text";

/** Rows from the end of the list at which the next page is asked for. */
const LOAD_MORE_THRESHOLD = 20;

/** The columns' shares of the width, in the header and in every row. */
const COLUMN = {
  open: "flex w-12 shrink-0 justify-center",
  activity: "flex min-w-0 flex-[2.7] items-center pe-3",
  repository: "flex min-w-0 flex-[1.5] items-center px-3",
  status: "flex min-w-0 flex-[0.9] items-center px-3",
  duration: "flex min-w-0 flex-[0.7] items-center px-3",
  when: "flex min-w-0 flex-[0.8] items-center px-3",
};

interface ActivityTableProps {
  rows: ActivityRow[];
  isDesktop: boolean;
  /** The rows are for filters that have since changed and are reloading. */
  isStale: boolean;
  hasMore: boolean;
  isLoadingMore: boolean;
  loadMoreFailed: boolean;
  onLoadMore: () => void;
  onRetryLoadMore: () => void;
  actions: ActivityActions;
}

function StatusBadge({ row }: { row: ActivityRow }) {
  const t = useTranslations("activity");
  const { label, variant, className } = activityBadge(row, t, useStatusLabel());
  return (
    <Badge variant={variant} className={cn("max-w-full", className)}>
      <span className="truncate">{label}</span>
    </Badge>
  );
}

/** How long a run took; one still going counts up. */
function Duration({ row }: { row: ActivityRow }) {
  // Out of focus the page does not hear when the run ends, so the clock stops too.
  const running = usePageInFocus() && !!row.inProgress && !!row.startedAt;
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!running) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [running]);
  const ms = activityDuration(row, now);
  return ms === null ? null : <span className="truncate tabular-nums">{formatElapsed(ms)}</span>;
}

/** Ask for the next page as the end of the loaded rows comes into view. */
function useLoadMore(lastVisible: number, { rows, hasMore, isLoadingMore, loadMoreFailed, isStale, onLoadMore }: ActivityTableProps) {
  useEffect(() => {
    if (!hasMore || isLoadingMore || loadMoreFailed || isStale) return;
    if (lastVisible >= rows.length - LOAD_MORE_THRESHOLD) onLoadMore();
  }, [lastVisible, rows.length, hasMore, isLoadingMore, loadMoreFailed, isStale, onLoadMore]);
}

function MoreRows({ loadMoreFailed, onRetryLoadMore }: ActivityTableProps) {
  const tCommon = useTranslations("common");
  return (
    <div className="flex items-center justify-center gap-2 py-3 text-xs text-muted-foreground">
      {loadMoreFailed ? (
        <Button variant="outline" size="sm" onClick={onRetryLoadMore}>
          {tCommon("retry")}
        </Button>
      ) : (
        <>
          <Loader2 className="h-3.5 w-3.5 animate-spin" />
          {tCommon("loading")}
        </>
      )}
    </div>
  );
}

function DesktopTable(props: ActivityTableProps) {
  const { rows, actions } = props;
  const t = useTranslations("activity");
  const tCommon = useTranslations("common");
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set());
  const toggle = (id: string) =>
    setOpen((before) => {
      const next = new Set(before);
      if (!next.delete(id)) next.add(id);
      return next;
    });

  const parentRef = useRef<HTMLDivElement>(null);
  const getItemKey = useCallback((index: number) => rows[index]?.id ?? index, [rows]);
  const virtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => parentRef.current,
    estimateSize: () => 65,
    getItemKey,
    overscan: 5,
  });
  const items = virtualizer.getVirtualItems();
  useLoadMore(items.at(-1)?.index ?? -1, props);

  return (
    <div
      className={cn("flex min-h-0 flex-col overflow-hidden rounded-md border transition-opacity", props.isStale && "opacity-60")}
      aria-busy={props.isStale || props.isLoadingMore}
    >
      <div className="flex min-h-[45px] shrink-0 items-center border-b bg-muted/50 text-sm font-medium">
        <div className={COLUMN.open} />
        <div className={COLUMN.activity}>{t("columnActivity")}</div>
        <div className={COLUMN.repository}>{t("columnRepository")}</div>
        <div className={COLUMN.status}>{tCommon("status")}</div>
        <div className={COLUMN.duration}>{t("columnDuration")}</div>
        <div className={COLUMN.when}>{t("columnWhen")}</div>
      </div>
      <div ref={parentRef} className="min-h-0 flex-1 overflow-y-auto">
        <div className="relative w-full" style={{ height: virtualizer.getTotalSize() }}>
          {items.map((item) => {
            const row = rows[item.index]!;
            const isOpen = open.has(row.id);
            // The table's own border closes the last row.
            const isLast = !props.hasMore && item.index === rows.length - 1;
            const title = activityTitle(row, t);
            const line = activityLine(row, t);
            return (
              <div
                key={item.key}
                data-index={item.index}
                ref={virtualizer.measureElement}
                className="absolute start-0 top-0 w-full"
                style={{ transform: `translateY(${item.start}px)` }}
              >
                <div
                  onClick={() => toggle(row.id)}
                  className={cn(
                    "flex h-[65px] cursor-pointer items-center text-sm transition-colors hover:bg-muted/50",
                    isOpen ? "bg-muted/30" : !isLast && "border-b",
                  )}
                >
                  <div className={COLUMN.open}>
                    <button
                      type="button"
                      aria-expanded={isOpen}
                      aria-label={t("openRow", { title })}
                      className="cursor-pointer rounded-sm p-1 text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    >
                      <ChevronRight className={cn("h-4 w-4 transition-transform", isOpen ? "rotate-90" : "rtl:rotate-180")} />
                    </button>
                  </div>
                  <div className={COLUMN.activity}>
                    <div className="min-w-0 flex-1">
                      <p className="truncate text-base font-medium">{title}</p>
                      {line && (
                        <p className="truncate text-xs tabular-nums text-muted-foreground" title={line}>
                          {line}
                        </p>
                      )}
                      <ProgressBar key={row.progress?.step} value={activityPercent(row)} className="mt-1" />
                    </div>
                  </div>
                  <div className={COLUMN.repository}>
                    <p className="truncate">{activitySubject(row, t)}</p>
                  </div>
                  <div className={COLUMN.status}>
                    <StatusBadge row={row} />
                  </div>
                  <div className={COLUMN.duration}>
                    <Duration row={row} />
                  </div>
                  <div className={COLUMN.when}>
                    <span className="truncate" title={formatDate(row.timestamp)}>
                      {formatLastSyncTime(row.timestamp)}
                    </span>
                  </div>
                </div>
                {isOpen && (
                  <div className={cn("bg-muted/30 pb-3 ps-12 pe-3", !isLast && "border-b")}>
                    <ActivityDetails row={row} actions={actions} />
                  </div>
                )}
              </div>
            );
          })}
        </div>
        {props.hasMore && <MoreRows {...props} />}
      </div>
    </div>
  );
}

/** One row as a card's worth of lines; the rest opens in a sheet from the bottom. */
function PhoneList(props: ActivityTableProps) {
  const { rows, actions } = props;
  const t = useTranslations("activity");
  const tCommon = useTranslations("common");
  const [openId, setOpenId] = useState<string | null>(null);
  const [sheetOpen, setSheetOpen] = useState(false);
  const openRow = rows.find((row) => row.id === openId);

  const getItemKey = useCallback((index: number) => rows[index]?.id ?? index, [rows]);
  const { listRef, virtualizer } = usePageVirtualizer({ count: rows.length, estimateSize: () => 97, getItemKey });
  const items = virtualizer.getVirtualItems();
  useLoadMore(items.at(-1)?.index ?? -1, props);

  return (
    <div className={cn("transition-opacity", props.isStale && "opacity-60")} aria-busy={props.isStale || props.isLoadingMore}>
      <div className="overflow-hidden rounded-md border">
        <div ref={listRef} className="relative" style={{ height: virtualizer.getTotalSize() }}>
          {items.map((item) => {
            const row = rows[item.index]!;
            const line = activityLine(row, t);
            return (
              <button
                key={item.key}
                type="button"
                data-index={item.index}
                ref={virtualizer.measureElement}
                onClick={() => {
                  setOpenId(row.id);
                  setSheetOpen(true);
                }}
                className={cn(
                  "absolute start-0 top-0 flex w-full flex-col gap-1 p-3 text-start active:bg-muted/50",
                  item.index < rows.length - 1 && "border-b",
                )}
                style={{ transform: `translateY(${item.start - virtualizer.options.scrollMargin}px)` }}
              >
                <span className="flex w-full items-center gap-2">
                  <span className="min-w-0 flex-1 truncate font-medium">{activityTitle(row, t)}</span>
                  <StatusBadge row={row} />
                </span>
                {line && <span className="line-clamp-2 break-words text-sm text-muted-foreground">{line}</span>}
                <ProgressBar key={row.progress?.step} value={activityPercent(row)} className="my-1 max-w-none" />
                <span className="flex w-full justify-between gap-3 text-sm">
                  <span className="truncate">{activitySubject(row, t)}</span>
                  <span className="shrink-0 text-muted-foreground">{formatLastSyncTime(row.timestamp)}</span>
                </span>
              </button>
            );
          })}
        </div>
      </div>
      {props.hasMore && <MoreRows {...props} />}

      <Drawer open={sheetOpen && !!openRow} onOpenChange={setSheetOpen}>
        <DrawerContent className="max-h-[85vh]">
          {openRow && (
            <>
              <DrawerHeader className="text-start">
                <div className="flex items-center gap-2">
                  <DrawerTitle className="min-w-0 truncate text-lg font-semibold">{activityTitle(openRow, t)}</DrawerTitle>
                  <StatusBadge row={openRow} />
                </div>
                <DrawerDescription className="text-start">
                  {[activitySubject(openRow, t), formatDate(openRow.timestamp)].filter(Boolean).join(listComma())}
                  {openRow.startedAt && (openRow.completedAt || openRow.inProgress) && (
                    <>
                      , <Duration row={openRow} />
                    </>
                  )}
                </DrawerDescription>
              </DrawerHeader>
              <div className="min-h-0 overflow-y-auto px-4">
                <ActivityDetails
                  key={openRow.id}
                  row={openRow}
                  actions={{
                    ...actions,
                    onServerLog:
                      actions.onServerLog &&
                      ((repository) => {
                        setSheetOpen(false);
                        actions.onServerLog!(repository);
                      }),
                  }}
                />
              </div>
              <DrawerFooter>
                <DrawerClose asChild>
                  <Button variant="outline">{tCommon("close")}</Button>
                </DrawerClose>
              </DrawerFooter>
            </>
          )}
        </DrawerContent>
      </Drawer>
    </div>
  );
}

export function ActivityTable(props: ActivityTableProps) {
  // Re-render timestamps when the user changes the 12h/24h preference.
  useTimeFormat();
  return props.isDesktop ? <DesktopTable {...props} /> : <PhoneList {...props} />;
}

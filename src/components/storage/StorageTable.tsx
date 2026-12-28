import { useCallback, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import { ExternalLink, Info } from "lucide-react";
import { useTranslations } from "use-intl";
import { SortHeader } from "@/components/list/SortHeader";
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
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import { usePageVirtualizer } from "@/hooks/usePageVirtualizer";
import type { StorageOwner, StorageRepository } from "@/lib/repository-storage";
import { cn, formatLastSyncTime } from "@/lib/utils";
import { formatBytes } from "@/lib/utils/format-bytes";
import { formatDateTime } from "@/lib/utils/time-format";
import { percent, SplitBar, useStorageKindText, type StorageKind } from "./storage-kinds";

/** A repository, or an owner with everything it has. */
export interface StorageRow {
  id: string;
  name: string;
  detail: string;
  sizes: StorageRepository | StorageOwner;
  /** The repository, and where the destination shows it. */
  repository?: StorageRepository;
  url?: string | null;
  /** Shows an owner's repositories. Missing when the owner is not known. */
  onOpen?: () => void;
}

export type StorageSortField = "name" | "total" | StorageKind["id"];
export interface StorageSort {
  field: StorageSortField;
  desc: boolean;
}

interface StorageTableProps {
  rows: StorageRow[];
  kinds: StorageKind[];
  nameColumn: string;
  emptyMessage: string;
  sort: StorageSort;
  onSort: (field: StorageSortField) => void;
}

// Repositories where release assets are at least half the space, and enough
// of it to matter, get a hint about the release limit.
const RELEASE_HEAVY_SHARE = 0.5;
const RELEASE_HEAVY_MIN_BYTES = 50_000_000;

function isReleaseHeavy({ repository }: StorageRow): boolean {
  const assets = repository?.releaseAssetsSize ?? 0;
  return assets >= RELEASE_HEAVY_MIN_BYTES && assets >= repository!.total * RELEASE_HEAVY_SHARE;
}

const largestTotal = (rows: StorageRow[]) => rows.reduce((largest, { sizes }) => Math.max(largest, sizes.total), 0);

/** One row's bar. All rows share a scale, so the largest one is the longest. */
function RowBar({ row, max, first, className }: { row: StorageRow; max: number; first: StorageSortField; className?: string }) {
  const { total } = row.sizes;
  return (
    <div className={cn("rounded-full bg-muted", className)}>
      {total > 0 && (
        <div className="h-full" style={{ width: `${Math.max(1, (total / max) * 100)}%` }}>
          <SplitBar sizes={row.sizes} first={first} className="h-full rounded-full" />
        </div>
      )}
    </div>
  );
}

/** "-" is not measured, or nothing to measure; "0 B" was measured and is empty. */
function Size({ bytes }: { bytes: number | null }) {
  if (bytes) return formatBytes(bytes);
  return <span className="text-muted-foreground">{bytes === null ? "-" : formatBytes(0)}</span>;
}

// The bar has a column where there is room for one, and a line of its own below the numbers otherwise.
const GRID =
  "grid items-center gap-x-3 px-3.5 grid-cols-[minmax(0,1fr)_repeat(var(--kinds),6.25rem)_5rem] @4xl:grid-cols-[minmax(0,1.5fr)_minmax(0,1fr)_repeat(var(--kinds),6.25rem)_5rem]";

/** The table, which scrolls by itself so that its header and the totals stay in view. */
export function StorageTable({
  listKey,
  rows,
  kinds,
  nameColumn,
  emptyMessage,
  sort,
  onSort,
}: StorageTableProps & {
  /** Which list this is. Another one starts at its top, while new sizes for the same one leave it where it is. */
  listKey: string;
}) {
  const t = useTranslations("storage");
  const text = useStorageKindText();
  const parentRef = useRef<HTMLDivElement>(null);
  const getItemKey = useCallback((index: number) => rows[index]?.id ?? index, [rows]);
  const virtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => parentRef.current,
    estimateSize: () => 57,
    getItemKey,
    overscan: 5,
  });
  useLayoutEffect(() => {
    if (parentRef.current) parentRef.current.scrollTop = 0;
  }, [listKey]);
  const max = largestTotal(rows);
  const columns = { "--kinds": kinds.length } as CSSProperties;

  return (
    <TooltipProvider>
      <div
        className="@container flex min-h-60 flex-col overflow-hidden rounded-md border"
        style={columns}
        data-testid="storage-table"
      >
        <div className={cn(GRID, "h-[45px] shrink-0 overflow-hidden border-b bg-muted/50 [scrollbar-gutter:stable]")}>
          <SortHeader field="name" sort={sort} onSort={onSort} className="min-w-0 px-0">
            {nameColumn}
          </SortHeader>
          <div className="hidden @4xl:block" />
          {kinds.map((kind) => (
            <SortHeader key={kind.id} field={kind.id} sort={sort} onSort={onSort} align="end" className="min-w-0 px-0">
              {text.name(kind)}
            </SortHeader>
          ))}
          <SortHeader field="total" sort={sort} onSort={onSort} align="end" className="min-w-0 px-0">
            {t("columnTotal")}
          </SortHeader>
        </div>

        {rows.length === 0 && <p className="p-6 text-center text-sm text-muted-foreground">{emptyMessage}</p>}

        <div ref={parentRef} className="min-h-0 flex-1 overflow-y-auto [scrollbar-gutter:stable]">
          <div className="relative" style={{ height: virtualizer.getTotalSize() }}>
            {virtualizer.getVirtualItems().map((item) => {
              const row = rows[item.index]!;
              const { repository, sizes } = row;
              return (
                <div
                  key={item.key}
                  data-index={item.index}
                  ref={virtualizer.measureElement}
                  data-testid="storage-row"
                  className={cn(
                    GRID,
                    "absolute start-0 top-0 min-h-14 w-full gap-y-2 py-2 text-sm hover:bg-muted/50",
                    item.index < rows.length - 1 && "border-b"
                  )}
                  style={{ transform: `translateY(${item.start}px)` }}
                >
                  <div className="min-w-0">
                    <RowName row={row} />
                    <p className="truncate text-xs text-muted-foreground" title={row.detail}>
                      {row.detail}
                    </p>
                  </div>
                  <RowBar
                    first={sort.field}
                    row={row}
                    max={max}
                    className="order-last col-span-full h-1.5 @4xl:order-none @4xl:col-span-1 @4xl:h-2"
                  />
                  {kinds.map((kind) => {
                    const count = repository && kind.count && repository[kind.count];
                    return (
                      <div
                        key={kind.id}
                        className="flex items-center justify-end gap-1.5 whitespace-nowrap tabular-nums"
                        title={count ? text.detail(kind, count) : undefined}
                      >
                        {kind.id === "releases" && isReleaseHeavy(row) && (
                          <Tooltip>
                            <TooltipTrigger asChild>
                              <Info className="h-3.5 w-3.5 shrink-0 text-amber-500" aria-label={t("releaseHeavyLabel")} />
                            </TooltipTrigger>
                            <TooltipContent className="max-w-xs">
                              {t("releaseHeavyTooltip", { percent: percent(sizes.releaseAssetsSize ?? 0, sizes.total) })}
                            </TooltipContent>
                          </Tooltip>
                        )}
                        <Size bytes={sizes[kind.size]} />
                      </div>
                    );
                  })}
                  <div
                    className="whitespace-nowrap text-end font-semibold tabular-nums"
                    title={repository?.checkedAt ? `${t("columnChecked")}: ${formatDateTime(repository.checkedAt)}` : undefined}
                  >
                    {formatBytes(sizes.total)}
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      </div>
    </TooltipProvider>
  );
}

function RowName({ row }: { row: StorageRow }) {
  const t = useTranslations("storage");
  if (row.onOpen) {
    return (
      <button
        type="button"
        onClick={row.onOpen}
        title={t("showRepositories", { owner: row.name })}
        // The button covers the whole row.
        className="block max-w-full cursor-pointer truncate font-medium after:absolute after:inset-0 focus-visible:outline-none focus-visible:after:ring-2 focus-visible:after:ring-inset focus-visible:after:ring-ring"
      >
        {row.name}
      </button>
    );
  }
  if (row.url) {
    return (
      <a
        href={row.url}
        target="_blank"
        rel="noopener noreferrer"
        className="block truncate font-medium hover:underline"
        title={t("openOnDestination", { location: row.repository!.location })}
      >
        {row.name}
      </a>
    );
  }
  return (
    <span className="block truncate font-medium" title={row.name}>
      {row.name}
    </span>
  );
}

/** The same rows on a phone, with the sizes in a sheet from the bottom. */
export function StorageList({ rows, kinds, emptyMessage, sort, header }: Omit<StorageTableProps, "nameColumn" | "onSort"> & { header: ReactNode }) {
  const [openId, setOpenId] = useState<string | null>(null);
  const [sheetOpen, setSheetOpen] = useState(false);
  const openRow = rows.find((row) => row.id === openId);
  const getItemKey = useCallback((index: number) => rows[index]?.id ?? index, [rows]);
  const { listRef, virtualizer } = usePageVirtualizer({ count: rows.length, estimateSize: () => 79, getItemKey });
  const max = largestTotal(rows);

  return (
    <div className="overflow-hidden rounded-md border" data-testid="storage-table">
      <div className="flex h-12 items-center justify-between gap-2 border-b bg-muted/50 ps-2">{header}</div>
      {rows.length === 0 && <p className="p-6 text-center text-sm text-muted-foreground">{emptyMessage}</p>}
      <div ref={listRef} className="relative" style={{ height: virtualizer.getTotalSize() }}>
        {virtualizer.getVirtualItems().map((item) => {
          const row = rows[item.index]!;
          return (
            <button
              key={item.key}
              type="button"
              data-index={item.index}
              ref={virtualizer.measureElement}
              data-testid="storage-row"
              onClick={
                row.onOpen ??
                (() => {
                  setOpenId(row.id);
                  setSheetOpen(true);
                })
              }
              className={cn(
                "absolute start-0 top-0 w-full px-3.5 py-2.5 text-start active:bg-muted/50",
                item.index < rows.length - 1 && "border-b"
              )}
              style={{ transform: `translateY(${item.start - virtualizer.options.scrollMargin}px)` }}
            >
              <span className="flex items-baseline justify-between gap-3">
                <span className="min-w-0 truncate font-medium">{row.name}</span>
                <span className="shrink-0 text-sm font-semibold tabular-nums">{formatBytes(row.sizes.total)}</span>
              </span>
              <span className="block truncate text-xs text-muted-foreground">{row.detail}</span>
              <RowBar row={row} max={max} first={sort.field} className="mt-2 h-1.5" />
            </button>
          );
        })}
      </div>

      <Drawer open={sheetOpen && !!openRow} onOpenChange={setSheetOpen}>
        <DrawerContent className="max-h-[85vh]">{openRow && <StorageDetails row={openRow} kinds={kinds} />}</DrawerContent>
      </Drawer>
    </div>
  );
}

function StorageDetails({ row, kinds }: { row: StorageRow; kinds: StorageKind[] }) {
  const t = useTranslations("storage");
  const tCommon = useTranslations("common");
  const text = useStorageKindText();
  const { repository, sizes } = row;

  return (
    <>
      <DrawerHeader className="text-start">
        <DrawerTitle className="truncate text-start text-lg font-semibold">{row.name}</DrawerTitle>
        <DrawerDescription className="break-words text-start">{row.detail}</DrawerDescription>
      </DrawerHeader>
      <div className="min-h-0 overflow-y-auto px-4 text-sm">
        <dl className="divide-y">
          {kinds.map((kind) => {
            const bytes = sizes[kind.size];
            const count = repository && kind.count && repository[kind.count];
            return (
              <div key={kind.id} className="flex items-center gap-2 py-2.5">
                <span className={cn("h-2.5 w-2.5 shrink-0 rounded-[3px]", kind.color)} />
                <dt className="min-w-0 flex-1 truncate">
                  {text.name(kind)}
                  {!!count && <span className="ms-2 text-muted-foreground">{text.detail(kind, count)}</span>}
                </dt>
                <dd className="whitespace-nowrap font-medium tabular-nums">
                  <Size bytes={bytes} />
                </dd>
                <dd className="w-10 text-end tabular-nums text-muted-foreground">
                  {bytes ? `${percent(bytes, sizes.total)}%` : ""}
                </dd>
              </div>
            );
          })}
          <div className="flex items-center gap-2 py-2.5 font-semibold">
            <dt className="flex-1">{t("columnTotal")}</dt>
            <dd className="me-12 tabular-nums">{formatBytes(sizes.total)}</dd>
          </div>
          {repository?.checkedAt && (
            <div className="flex items-center justify-between gap-2 py-2.5 text-muted-foreground">
              <dt>{t("columnChecked")}</dt>
              <dd title={formatDateTime(repository.checkedAt)}>{formatLastSyncTime(repository.checkedAt)}</dd>
            </div>
          )}
        </dl>
        {isReleaseHeavy(row) && (
          <p className="mt-1 flex gap-2 rounded-md bg-muted/50 p-3 text-muted-foreground">
            <Info className="mt-0.5 h-4 w-4 shrink-0 text-amber-500" />
            {t("releaseHeavyTooltip", { percent: percent(sizes.releaseAssetsSize ?? 0, sizes.total) })}
          </p>
        )}
      </div>
      <DrawerFooter>
        {row.url && (
          <Button asChild>
            <a href={row.url} target="_blank" rel="noopener noreferrer" title={t("openOnDestination", { location: repository!.location })}>
              <ExternalLink className="h-4 w-4" />
              {t("openMirror")}
            </a>
          </Button>
        )}
        <DrawerClose asChild>
          <Button variant="outline">{tCommon("close")}</Button>
        </DrawerClose>
      </DrawerFooter>
    </>
  );
}

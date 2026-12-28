import { ChevronRight, History, Info } from "lucide-react";
import { useTranslations } from "use-intl";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import type { StorageOverview } from "@/lib/repository-storage";
import type { SnapshotTotals } from "@/lib/snapshots";
import { cn } from "@/lib/utils";
import { formatBytes } from "@/lib/utils/format-bytes";
import { SplitBar, useStorageKindText, type StorageKind } from "./storage-kinds";

/**
 * The total and what it is made of, with the split as the lower edge. The
 * snapshots are on Gitea Mirror's own disk (#880), so they sit next to that
 * and not above the bar.
 */
export function StorageSummary({
  totals,
  kinds,
  snapshots,
  onOpenSnapshots,
}: {
  totals: StorageOverview["totals"];
  kinds: StorageKind[];
  snapshots: SnapshotTotals | null;
  onOpenSnapshots: () => void;
}) {
  const t = useTranslations("storage");
  const text = useStorageKindText();
  const complete = totals.measured >= totals.mirrored;

  return (
    <div className="@container shrink-0 overflow-hidden rounded-xl border bg-card text-card-foreground shadow-sm">
      <div className="@4xl:flex">
        <div className="min-w-0 @4xl:flex-1">
          <dl className="grid grid-cols-2 @2xl:flex">
            <div className="col-span-2 flex min-w-0 flex-wrap items-baseline gap-x-2.5 px-4 py-3 @2xl:flex-[1.15] @2xl:flex-col @2xl:flex-nowrap @2xl:px-5 @2xl:py-4">
              <dt className="order-2 flex min-w-0 items-center gap-1 text-sm font-medium @2xl:order-1 @2xl:max-w-full">
                <span className="truncate">{t("totalStored")}</span>
                <Popover>
                  <PopoverTrigger
                    className="-my-1 shrink-0 cursor-pointer rounded-sm p-1 text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    title={t("countedLabel")}
                  >
                    <Info className="h-3.5 w-3.5" />
                    <span className="sr-only">{t("countedLabel")}</span>
                  </PopoverTrigger>
                  <PopoverContent align="start" className="w-80 max-w-[calc(100vw-2rem)] text-sm">
                    {t("counted")}
                  </PopoverContent>
                </Popover>
              </dt>
              <dd className="order-1 whitespace-nowrap text-2xl font-bold tabular-nums tracking-tight @2xl:order-2 @2xl:mt-1">
                {formatBytes(totals.total)}
              </dd>
              <dd
                // On a phone only while some are missing: the search below has the number of mirrors.
                className={cn(
                  "order-3 text-[13px] text-muted-foreground max-@2xl:w-full @2xl:mt-0.5 @2xl:max-w-full @2xl:truncate",
                  complete && "hidden @2xl:block"
                )}
                title={complete ? undefined : t("measuredPending")}
              >
                {complete
                  ? t("mirrorCount", { count: totals.measured })
                  : t("measuredOf", { measured: totals.measured, mirrored: totals.mirrored })}
              </dd>
            </div>
            {kinds.map((kind, index) => (
              <div
                key={kind.id}
                className={cn(
                  "min-w-0 border-t px-4 py-2.5 @2xl:flex-1 @2xl:border-s @2xl:border-t-0 @2xl:py-4",
                  index % 2 === 1 && "border-s",
                  // The last of three has the row to itself on a phone.
                  index % 2 === 0 && index === kinds.length - 1 && "col-span-2"
                )}
              >
                <dt className="flex items-center gap-2 text-sm font-medium">
                  <span className={cn("h-2.5 w-2.5 shrink-0 rounded-[3px]", kind.color)} />
                  <span className="truncate">{text.name(kind)}</span>
                </dt>
                <dd className="mt-0.5 whitespace-nowrap text-lg font-bold tabular-nums tracking-tight @2xl:mt-1 @2xl:text-2xl">
                  {formatBytes(totals[kind.size])}
                </dd>
                <dd className="hidden truncate text-[13px] text-muted-foreground @2xl:mt-0.5 @2xl:block">
                  {text.detail(kind, kind.count ? totals[kind.count] : 0)}
                </dd>
              </div>
            ))}
          </dl>
          <SplitBar sizes={totals} />
        </div>
        {snapshots && (
          <button
            type="button"
            onClick={onOpenSnapshots}
            title={t("snapshotsHint")}
            className="group flex w-full cursor-pointer items-center gap-x-2.5 border-t px-4 py-3 text-start hover:bg-muted/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring @4xl:w-48 @4xl:shrink-0 @4xl:flex-col @4xl:items-stretch @4xl:border-s @4xl:border-t-0 @4xl:py-4"
          >
            <span className="flex min-w-0 items-center gap-2 text-sm font-medium">
              <History className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
              <span className="truncate">{t("snapshots")}</span>
              <ChevronRight className="rtl:rotate-180 ms-auto hidden h-4 w-4 shrink-0 text-muted-foreground transition-transform group-hover:translate-x-0.5 rtl:group-hover:-translate-x-0.5 @4xl:block" />
            </span>
            <span className="ms-auto whitespace-nowrap text-lg font-bold tabular-nums tracking-tight @4xl:ms-0 @4xl:mt-1 @4xl:text-2xl">
              {formatBytes(snapshots.size)}
            </span>
            <span className="hidden truncate text-[13px] text-muted-foreground @2xl:block @4xl:mt-0.5">
              {t("snapshotsDetail", { count: snapshots.count })}
            </span>
            <ChevronRight className="rtl:rotate-180 h-4 w-4 shrink-0 text-muted-foreground @4xl:hidden" />
          </button>
        )}
      </div>
    </div>
  );
}

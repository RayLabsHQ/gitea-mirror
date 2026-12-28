import * as React from "react";
import { ChevronDown } from "lucide-react";
import { useTranslations } from "use-intl";
import { listComma } from "@/i18n/format-locale";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Checkbox } from "@/components/ui/checkbox";
import { selectTriggerClassName } from "@/components/ui/select";
import { cn, getStatusColor } from "@/lib/utils";
import {
  REPOSITORY_STATUSES,
  formatStatusFilter,
  parseStatusFilter,
} from "@/lib/repository-status-filter";
import type { ActivityStatus } from "@/types/Repository";

/** A status's name in the interface language. */
export function useStatusLabel(): (status: string) => string {
  const tStatus = useTranslations("status");
  return React.useCallback((status: string) => tStatus(status as ActivityStatus), [tStatus]);
}

/**
 * What a status filter's button says, in the interface language: the
 * translated counterpart of statusFilterSummary from
 * @/lib/repository-status-filter. None or every status selected shows
 * everything.
 */
export function useStatusFilterSummary(labelOf?: (status: string) => string): (
  value: string | null | undefined,
  statuses?: readonly string[]
) => string {
  const t = useTranslations("repositories.statusFilter");
  const sharedLabel = useStatusLabel();
  const statusLabel = labelOf ?? sharedLabel;
  return React.useCallback(
    (value: string | null | undefined, statuses: readonly string[] = REPOSITORY_STATUSES) => {
      const selected = parseStatusFilter(value, statuses);
      const total = statuses.length;
      if (selected.length === 0 || selected.length === total) return t("allStatuses");
      if (selected.length === 1) return statusLabel(selected[0]);
      if (selected.length === total - 1) {
        const missing = statuses.find((status) => !selected.includes(status))!;
        return t("allBut", { status: statusLabel(missing) });
      }
      return t("someStatuses", { count: selected.length });
    },
    [t, statusLabel]
  );
}

/**
 * Status filter for the Repositories page (#580) and the Activity Log
 * (#611): any number of statuses, picked with checkboxes. Nothing picked
 * shows every row. The list stays open while boxes are toggled, so
 * "everything except Imported" is Select all, then one click.
 */
export function StatusFilter({
  value,
  onChange,
  counts,
  statuses = REPOSITORY_STATUSES,
  labelOf,
  className,
}: {
  /** Comma separated statuses, empty for all. */
  value: string;
  onChange: (value: string) => void;
  /** Rows per status, shown next to each. */
  counts?: Record<string, number>;
  /** The statuses to offer, in order; the repository statuses by default. */
  statuses?: readonly string[];
  /** What to call a status, when the page has its own word for one. */
  labelOf?: (status: string) => string;
  className?: string;
}) {
  const t = useTranslations("repositories.statusFilter");
  const tCommon = useTranslations("common");
  const sharedLabel = useStatusLabel();
  const statusLabel = labelOf ?? sharedLabel;
  const statusFilterSummary = useStatusFilterSummary(labelOf);
  const [open, setOpen] = React.useState(false);
  const selected = parseStatusFilter(value, statuses);
  const selectedSet = new Set<string>(selected);
  const showsEverything = selected.length === 0 || selected.length === statuses.length;

  const toggle = (status: string, checked: boolean) => {
    const next = new Set(selectedSet);
    if (checked) next.add(status);
    else next.delete(status);
    onChange(formatStatusFilter(next, statuses));
  };

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          aria-label={t("ariaLabel", { summary: statusFilterSummary(value, statuses) })}
          aria-expanded={open}
          title={showsEverything ? undefined : selected.map(statusLabel).join(listComma())}
          className={cn(selectTriggerClassName, "h-10 w-full lg:w-auto lg:min-w-[170px] lg:max-w-72", className)}
        >
          <span className="flex min-w-0 items-center gap-2">
            {/* Dots only while they show the whole selection; past three the text says enough. */}
            {!showsEverything && selected.length <= 3 && (
              <span className="flex shrink-0 items-center gap-1" aria-hidden="true">
                {selected.map((status) => (
                  <span key={status} className={cn("h-2 w-2 rounded-full", getStatusColor(status))} />
                ))}
              </span>
            )}
            <span className={cn("truncate", showsEverything && "text-muted-foreground")}>
              {statusFilterSummary(value, statuses)}
            </span>
          </span>
          <ChevronDown className="size-4 shrink-0 opacity-50" />
        </button>
      </PopoverTrigger>
      <PopoverContent align="start" className="w-[max(15rem,var(--radix-popover-trigger-width))] p-0">
        <div
          role="group"
          aria-label={t("groupLabel")}
          className="max-h-[calc(var(--radix-popover-content-available-height)-2.75rem)] overflow-y-auto p-1"
        >
          {statuses.map((status) => {
            const id = `status-filter-${status}`;
            const count = counts?.[status] ?? 0;
            return (
              <label
                key={status}
                htmlFor={id}
                className="flex cursor-pointer items-center gap-2.5 rounded-sm px-2 py-1.5 text-sm hover:bg-accent hover:text-accent-foreground"
              >
                <Checkbox
                  id={id}
                  checked={selectedSet.has(status)}
                  onCheckedChange={(checked) => toggle(status, checked === true)}
                />
                <span className={cn("h-2 w-2 shrink-0 rounded-full", getStatusColor(status))} />
                <span className="flex-1 truncate">{statusLabel(status)}</span>
                {counts && (
                  <span className={cn("text-xs tabular-nums", count === 0 ? "text-muted-foreground/50" : "text-muted-foreground")}>
                    {count}
                  </span>
                )}
              </label>
            );
          })}
        </div>
        <div className="flex items-center justify-between border-t p-1">
          <button
            type="button"
            className="rounded-sm px-2 py-1.5 text-sm text-muted-foreground hover:bg-accent hover:text-accent-foreground disabled:pointer-events-none disabled:opacity-50"
            onClick={() => onChange(formatStatusFilter(statuses, statuses))}
            disabled={selected.length === statuses.length}
          >
            {tCommon("selectAll")}
          </button>
          <button
            type="button"
            className="rounded-sm px-2 py-1.5 text-sm text-muted-foreground hover:bg-accent hover:text-accent-foreground disabled:pointer-events-none disabled:opacity-50"
            onClick={() => onChange("")}
            disabled={selected.length === 0}
          >
            {tCommon("clear")}
          </button>
        </div>
      </PopoverContent>
    </Popover>
  );
}

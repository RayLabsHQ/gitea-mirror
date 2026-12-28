import { useTranslations } from "use-intl";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import type { Repository } from "@/lib/db/schema";
import { formatLastSyncTime } from "@/lib/utils";

const time = (value: Date | string | null | undefined) => (value ? new Date(value).getTime() || 0 : 0);

/**
 * When the mirror was last known to match its source, in milliseconds: its
 * last sync, or a later scheduled check that found nothing to sync (#875).
 */
export function lastCheckedAt(repo: Pick<Repository, "lastMirrored" | "lastChecked">): number {
  return Math.max(time(repo.lastMirrored), time(repo.lastChecked));
}

/** That time. When it was only a check, pointing at it, or a tap on a phone, says when the last sync was. */
export function LastChecked({ repo, compact }: { repo: Pick<Repository, "lastMirrored" | "lastChecked">; compact?: boolean }) {
  const t = useTranslations("repositories.table");
  const at = lastCheckedAt(repo);
  const label = formatLastSyncTime(at ? new Date(at) : null);
  if (time(repo.lastChecked) <= time(repo.lastMirrored)) return label;

  const text = t("noChanges", { time: formatLastSyncTime(repo.lastMirrored ?? null) });
  if (compact) {
    return (
      <Popover>
        <PopoverTrigger className="rounded-sm outline-none focus-visible:ring-2 focus-visible:ring-ring/50">{label}</PopoverTrigger>
        <PopoverContent align="start" className="w-auto max-w-xs px-3 py-2 text-xs">
          {text}
        </PopoverContent>
      </Popover>
    );
  }
  return (
    <TooltipProvider>
      <Tooltip>
        <TooltipTrigger asChild>
          <span tabIndex={0} className="rounded-sm outline-none focus-visible:ring-2 focus-visible:ring-ring/50">
            {label}
          </span>
        </TooltipTrigger>
        <TooltipContent>{text}</TooltipContent>
      </Tooltip>
    </TooltipProvider>
  );
}

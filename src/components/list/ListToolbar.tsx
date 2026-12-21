import type { ReactNode } from "react";
import { Download, FlipHorizontal, MoreHorizontal, Plus, Search, SlidersHorizontal, X } from "lucide-react";
import { useTranslations } from "use-intl";
import { Button } from "@/components/ui/button";
import { Drawer, DrawerContent, DrawerDescription, DrawerHeader, DrawerTitle, DrawerTrigger } from "@/components/ui/drawer";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { withBase } from "@/lib/base-path";
import { cn } from "@/lib/utils";
import type { FilterParams } from "@/types/filter";

interface ListToolbarProps {
  isDesktop: boolean;
  searchTerm: string;
  onSearch: (searchTerm: string) => void;
  searchPlaceholder: string;
  /** Rows in the list, and those the filters leave. */
  total: number;
  visible: number;
  /** Nothing contains the search; the list shows what comes close. */
  similar: boolean;
  /** Whether anything is searched or filtered, and how to stop that. */
  filtered: boolean;
  onClear: () => void;
  /** The status filter: in the row on a desktop, with the other filters on a phone. */
  statusFilter: (className: string) => ReactNode;
  statusActive: boolean;
  /** The other filters, and how many of them are set. */
  filters: ReactNode;
  filtersSet: number;
  filtersTitle: string;
  addLabel: string;
  onAdd: () => void;
  /** API route of the CSV export. */
  exportPath: string;
  /** What is running, after the search. */
  progress?: ReactNode;
  /** The page's main action, at the end. */
  action?: ReactNode;
}

/** Everything above the list of the Repositories and Organizations pages, on one line. */
export function ListToolbar(props: ListToolbarProps) {
  const { isDesktop, total, visible, similar, filtered } = props;
  const t = useTranslations("list");
  const tCommon = useTranslations("common");
  const picked = props.filtersSet + (!isDesktop && props.statusActive ? 1 : 0);

  const filtersButton = (
    <Button variant="outline" className="h-10 shrink-0 px-3" title={isDesktop ? undefined : tCommon("filters")}>
      <SlidersHorizontal className="h-4 w-4" />
      <span className="max-lg:sr-only">{tCommon("filters")}</span>
      {picked > 0 && (
        <span className="flex h-5 min-w-5 items-center justify-center rounded-full bg-primary px-1 text-[11px] font-medium tabular-nums text-primary-foreground">
          {picked}
        </span>
      )}
    </Button>
  );

  return (
    <div className="flex items-center gap-2">
      <div className="relative min-w-0 flex-1">
        <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
        <input
          type="text"
          placeholder={props.searchPlaceholder}
          aria-label={props.searchPlaceholder}
          className={cn(
            "h-10 w-full text-ellipsis rounded-md border border-input bg-background pl-10 text-sm shadow-sm transition-colors placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
            filtered ? "pr-28" : "pr-14"
          )}
          value={props.searchTerm}
          onChange={(event) => props.onSearch(event.target.value)}
        />
        {/* How many the list shows, where the eye is while typing. */}
        <div className="absolute right-1.5 top-1/2 flex -translate-y-1/2 items-center gap-0.5 text-sm tabular-nums text-muted-foreground">
          <span className={cn("bg-background pl-1", !filtered && "pr-1.5")} role="status" title={similar ? t("similarHint") : undefined}>
            {similar ? t("similar", { count: visible }) : filtered ? t("countOf", { visible, total }) : total}
          </span>
          {filtered && (
            <Button variant="ghost" size="icon" className="h-7 w-7" title={tCommon("clearFilters")} onClick={props.onClear}>
              <X className="h-4 w-4" />
              <span className="sr-only">{tCommon("clearFilters")}</span>
            </Button>
          )}
        </div>
      </div>

      {isDesktop && props.progress}
      {isDesktop && props.statusFilter("lg:min-w-[9.5rem]")}
      {isDesktop ? (
        <Popover>
          <PopoverTrigger asChild>{filtersButton}</PopoverTrigger>
          <PopoverContent align="end" className="w-72 space-y-3">
            {props.filters}
          </PopoverContent>
        </Popover>
      ) : (
        <Drawer>
          <DrawerTrigger asChild>{filtersButton}</DrawerTrigger>
          <DrawerContent className="max-h-[85vh]">
            <DrawerHeader className="text-left">
              <DrawerTitle>{props.filtersTitle}</DrawerTitle>
              <DrawerDescription className="sr-only">{props.filtersTitle}</DrawerDescription>
            </DrawerHeader>
            <div className="space-y-4 overflow-y-auto px-4 pb-8">
              <FilterField label={tCommon("status")}>{props.statusFilter("w-full")}</FilterField>
              {props.filters}
            </div>
          </DrawerContent>
        </Drawer>
      )}

      {isDesktop && (
        <Button variant="outline" className="h-10 shrink-0 px-3" onClick={props.onAdd} title={props.addLabel}>
          <Plus className="h-4 w-4" />
          <span className="max-xl:sr-only">{tCommon("add")}</span>
        </Button>
      )}

      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button variant="outline" size="icon" className="h-10 w-10 shrink-0" title={t("moreActions")}>
            <MoreHorizontal className="h-4 w-4" />
            <span className="sr-only">{t("moreActions")}</span>
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          {!isDesktop && (
            <DropdownMenuItem onClick={props.onAdd}>
              <Plus className="h-4 w-4 mr-2" />
              {props.addLabel}
            </DropdownMenuItem>
          )}
          <DropdownMenuItem asChild>
            <a href={withBase(props.exportPath)} download>
              <Download className="h-4 w-4 mr-2" />
              {t("exportAll")}
            </a>
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>

      {props.action}
    </div>
  );
}

/** Mirrors what is on screen and has no mirror yet; there is no button when there is nothing. */
export function MirrorNewButton({
  count,
  label,
  onClick,
  disabled,
  compact = false,
  className,
}: {
  count: number;
  label: string;
  onClick: () => void;
  disabled: boolean;
  /** Only the icon and the number, for a phone's toolbar. */
  compact?: boolean;
  className?: string;
}) {
  if (count === 0) return null;
  return (
    <Button
      className={cn("h-10 shrink-0", compact && "px-3", className)}
      onClick={onClick}
      disabled={disabled}
      title={compact ? label : undefined}
      aria-label={compact ? label : undefined}
    >
      <FlipHorizontal className="h-4 w-4" />
      {compact ? count : label}
    </Button>
  );
}

export function FilterField({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="space-y-1.5">
      <p className="text-xs font-medium text-muted-foreground">{label}</p>
      {children}
    </div>
  );
}

/** Own mirror options or the defaults, for both pages. */
export function MirrorOptionsFilter({ value, onChange }: { value: FilterParams["hasOverrides"]; onChange: (value: FilterParams["hasOverrides"]) => void }) {
  const t = useTranslations("list");
  const tFilter = useTranslations("repositories.filter");
  return (
    <FilterField label={t("mirrorOptions")}>
      <Select value={value || "all"} onValueChange={(next) => onChange(next === "all" ? "" : (next as "overridden" | "default"))}>
        <SelectTrigger className="h-10 w-full">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value="all">{tFilter("allMirrorOptions")}</SelectItem>
          <SelectItem value="overridden">{tFilter("customOptions")}</SelectItem>
          <SelectItem value="default">{tFilter("usingDefaults")}</SelectItem>
        </SelectContent>
      </Select>
    </FilterField>
  );
}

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
  /** More of the menu, after the export. */
  menuItems?: ReactNode;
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

  return (
    <div className="flex items-center gap-2">
      <ListSearch
        value={props.searchTerm}
        onChange={props.onSearch}
        placeholder={props.searchPlaceholder}
        count={similar ? t("similar", { count: visible }) : filtered ? t("countOf", { visible, total }) : total}
        countHint={similar ? t("similarHint") : undefined}
        onClear={filtered ? props.onClear : undefined}
      />

      {isDesktop && props.progress}
      {isDesktop && props.statusFilter("lg:min-w-[9.5rem]")}
      <ListFilters isDesktop={isDesktop} title={props.filtersTitle} picked={picked}>
        {!isDesktop && <FilterField label={tCommon("status")}>{props.statusFilter("w-full")}</FilterField>}
        {props.filters}
      </ListFilters>

      {isDesktop && (
        <Button variant="outline" className="h-10 shrink-0 px-3" onClick={props.onAdd} title={props.addLabel}>
          <Plus className="h-4 w-4" />
          <span className="max-xl:sr-only">{tCommon("add")}</span>
        </Button>
      )}

      <ListMenu>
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
        {props.menuItems}
      </ListMenu>

      {props.action}
    </div>
  );
}

/** The search above a list, with how many rows it shows where the eye is while typing. */
export function ListSearch({
  value,
  onChange,
  placeholder,
  count,
  countHint,
  onClear,
}: {
  value: string;
  onChange: (value: string) => void;
  placeholder: string;
  count: ReactNode;
  countHint?: string;
  /** Stops the search and every filter. Missing when nothing is searched or filtered. */
  onClear?: () => void;
}) {
  const tCommon = useTranslations("common");
  return (
    <div className="relative min-w-0 flex-1">
      <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
      <input
        type="text"
        placeholder={placeholder}
        aria-label={placeholder}
        className={cn(
          "h-10 w-full text-ellipsis rounded-md border border-input bg-background pl-10 text-sm shadow-sm transition-colors placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
          onClear ? "pr-28" : "pr-14"
        )}
        value={value}
        onChange={(event) => onChange(event.target.value)}
      />
      <div className="absolute right-1.5 top-1/2 flex -translate-y-1/2 items-center gap-0.5 text-sm tabular-nums text-muted-foreground">
        <span className={cn("bg-background pl-1", !onClear && "pr-1.5")} role="status" title={countHint}>
          {count}
        </span>
        {onClear && (
          <Button variant="ghost" size="icon" className="h-7 w-7" title={tCommon("clearFilters")} onClick={onClear}>
            <X className="h-4 w-4" />
            <span className="sr-only">{tCommon("clearFilters")}</span>
          </Button>
        )}
      </div>
    </div>
  );
}

/** The filters that have no room in the row: a panel on a desktop, a sheet on a phone. */
export function ListFilters({
  isDesktop,
  title,
  picked,
  children,
}: {
  isDesktop: boolean;
  title: string;
  /** How many of them are set. */
  picked: number;
  children: ReactNode;
}) {
  const tCommon = useTranslations("common");
  const button = (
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
  if (isDesktop) {
    return (
      <Popover>
        <PopoverTrigger asChild>{button}</PopoverTrigger>
        <PopoverContent align="end" className="w-72 space-y-3">
          {children}
        </PopoverContent>
      </Popover>
    );
  }
  return (
    <Drawer>
      <DrawerTrigger asChild>{button}</DrawerTrigger>
      <DrawerContent className="max-h-[85vh]">
        <DrawerHeader className="text-left">
          <DrawerTitle>{title}</DrawerTitle>
          <DrawerDescription className="sr-only">{title}</DrawerDescription>
        </DrawerHeader>
        <div className="space-y-4 overflow-y-auto px-4 pb-8">{children}</div>
      </DrawerContent>
    </Drawer>
  );
}

/** The menu at the end of the row, for what is needed now and then. */
export function ListMenu({ children }: { children: ReactNode }) {
  const t = useTranslations("list");
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="outline" size="icon" className="h-10 w-10 shrink-0" title={t("moreActions")}>
          <MoreHorizontal className="h-4 w-4" />
          <span className="sr-only">{t("moreActions")}</span>
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">{children}</DropdownMenuContent>
    </DropdownMenu>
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

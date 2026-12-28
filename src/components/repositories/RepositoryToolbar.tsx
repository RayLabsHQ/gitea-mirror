import type { ReactNode } from "react";
import { GitCompare, LoaderCircle, MoreHorizontal, X } from "lucide-react";
import { useTranslations } from "use-intl";
import { FilterField, ListToolbar, MirrorOptionsFilter } from "@/components/list/ListToolbar";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { REPOSITORY_FILTER_STATUSES, isStatusFilterActive } from "@/lib/repository-status-filter";
import { cn } from "@/lib/utils";
import type { FilterParams } from "@/types/filter";
import { DestinationCombobox, OwnerCombobox } from "./RepositoryComboboxes";
import { StatusFilter } from "./StatusFilter";
import { repositorySort, REPOSITORY_SORT_OPTIONS } from "./repository-sort";

interface RepositoryToolbarProps {
  filter: FilterParams;
  setFilter: (filter: FilterParams) => void;
  isDesktop: boolean;
  /** Repositories in the list, and those the filters leave. */
  total: number;
  visible: number;
  /** Nothing contains the search; the list shows what comes close. */
  similar: boolean;
  statusCounts: Record<string, number>;
  ownerOptions: string[];
  destinationOptions: string[];
  /** Repositories the running batches are working on, and those waiting (#733). */
  running: number;
  queued: number;
  onShowQueue: () => void;
  /** Mirror new, on a desktop; on a phone it is above the list. */
  action?: ReactNode;
  onAdd: () => void;
  /** Opens the comparison with the destination, where there is one. */
  onReconcile?: () => void;
}

export function RepositoryToolbar({ filter, setFilter, statusCounts, ownerOptions, destinationOptions, onReconcile, ...props }: RepositoryToolbarProps) {
  const t = useTranslations("repositories.toolbar");
  const tReconcile = useTranslations("config.reconcile");
  const tPage = useTranslations("repositories.page");
  const tFilter = useTranslations("repositories.filter");
  const tColumns = useTranslations("repositories.table.columns");
  // A source organization is the owner of its repositories, so links with ?organization= show as the owner.
  const owner = filter.owner || filter.organization || "";
  const statusActive = isStatusFilterActive(filter.status, REPOSITORY_FILTER_STATUSES);
  const filtersSet = [owner, filter.destinationOrganization, filter.hasOverrides].filter(Boolean).length;

  return (
    <ListToolbar
      {...props}
      searchTerm={filter.searchTerm ?? ""}
      onSearch={(searchTerm) => setFilter({ ...filter, searchTerm })}
      searchPlaceholder={tPage("searchPlaceholder")}
      filtered={Boolean(filter.searchTerm) || statusActive || filtersSet > 0}
      onClear={() =>
        setFilter({
          searchTerm: "",
          status: "",
          organization: "",
          destinationOrganization: "",
          owner: "",
          hasOverrides: "",
          sort: filter.sort,
        })
      }
      statusActive={statusActive}
      statusFilter={(className) => (
        <StatusFilter
          value={filter.status || ""}
          onChange={(status) => setFilter({ ...filter, status: status as FilterParams["status"] })}
          counts={statusCounts}
          statuses={REPOSITORY_FILTER_STATUSES}
          className={className}
        />
      )}
      filtersSet={filtersSet}
      filtersTitle={tPage("filterTitle")}
      filters={
        <>
          <FilterField label={tColumns("owner")}>
            <OwnerCombobox
              className="w-full lg:w-full lg:max-w-none"
              options={ownerOptions}
              value={owner}
              onChange={(next) => setFilter({ ...filter, owner: next, organization: "" })}
            />
          </FilterField>
          <FilterField label={tColumns("destination")}>
            <DestinationCombobox
              className="w-full lg:w-full lg:max-w-none"
              options={destinationOptions}
              value={filter.destinationOrganization || ""}
              onChange={(destinationOrganization) => setFilter({ ...filter, destinationOrganization })}
            />
          </FilterField>
          <MirrorOptionsFilter value={filter.hasOverrides} onChange={(hasOverrides) => setFilter({ ...filter, hasOverrides })} />
          <div className="border-t pt-3">
            <FilterField label={t("sort")}>
              <Select
                value={repositorySort(filter)}
                onValueChange={(sort) => setFilter({ ...filter, sort })}
              >
                <SelectTrigger className="h-10 w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {REPOSITORY_SORT_OPTIONS.map((option) => (
                    <SelectItem key={option.value} value={option.value}>
                      {tFilter(`sort.${option.labelKey}`)}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </FilterField>
          </div>
        </>
      }
      addLabel={t("add")}
      exportPath="/api/repositories/export"
      menuItems={
        onReconcile && (
          <DropdownMenuItem onClick={onReconcile}>
            <GitCompare className="h-4 w-4 mr-2" />
            {tReconcile("title")}
          </DropdownMenuItem>
        )
      }
      progress={<QueueButton {...props} />}
    />
  );
}

/** What is left of the running batches (#733); a click lists them. */
export function QueueButton({ running, queued, onShowQueue, className }: Pick<RepositoryToolbarProps, "running" | "queued" | "onShowQueue"> & { className?: string }) {
  const t = useTranslations("repositories.table");
  if (running + queued === 0) return null;
  const summary = t("queueSummary", { active: running, queued });
  return (
    <Button
      variant="ghost"
      className={cn("h-10 shrink-0 px-2 font-normal tabular-nums text-muted-foreground", className)}
      title={`${summary}. ${t("queueShow")}`}
      onClick={onShowQueue}
    >
      <LoaderCircle className={cn("h-4 w-4", running > 0 && "animate-spin")} />
      <span className="xl:hidden">{running + queued}</span>
      <span className="max-xl:sr-only">{summary}</span>
    </Button>
  );
}

export interface BulkAction {
  key: string;
  label: string;
  icon: ReactNode;
  run: () => void;
  /** In the bar itself; the others are in its menu. */
  primary?: boolean;
  destructive?: boolean;
}

/** What can be done with the selection. Below the rows on a wide screen, in place of Select all on a narrow one, so the rows stay where they are. */
export function BulkActionBar({ count, actions, onClear, disabled, compact }: {
  count: number;
  actions: BulkAction[];
  onClear: () => void;
  disabled: boolean;
  compact: boolean;
}) {
  const t = useTranslations("list");
  const tToolbar = useTranslations("repositories.toolbar");
  const tCommon = useTranslations("common");
  // A mixed selection can otherwise push the menu off a phone screen.
  const menu = compact ? actions : actions.filter((action) => !action.primary);
  return (
    <div className="flex min-w-0 flex-1 items-center gap-1.5 pr-2">
      <span className="mr-1.5 truncate text-sm font-medium" role="status">
        {tCommon("selected", { count })}
      </span>
      {actions
        .filter((action) => action.primary && !compact)
        .map((action) => (
          <Button key={action.key} variant="outline" size="sm" onClick={action.run} disabled={disabled}>
            {action.icon}
            {action.label}
          </Button>
        ))}
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button variant="outline" size="icon" className="h-8 w-8 shrink-0" title={t("moreActions")} disabled={disabled}>
            <MoreHorizontal className="h-4 w-4" />
            <span className="sr-only">{t("moreActions")}</span>
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start">
          {menu.map((action) => (
            <DropdownMenuItem key={action.key} onClick={action.run} className={cn("gap-2", action.destructive && "text-destructive focus:text-destructive")}>
              {action.icon}
              {action.label}
            </DropdownMenuItem>
          ))}
        </DropdownMenuContent>
      </DropdownMenu>
      <Button variant="ghost" size="icon" className="ml-auto h-8 w-8 shrink-0" onClick={onClear} title={tToolbar("clearSelection")}>
        <X className="h-4 w-4" />
        <span className="sr-only">{tToolbar("clearSelection")}</span>
      </Button>
    </div>
  );
}

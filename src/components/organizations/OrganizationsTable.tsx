import type { CSSProperties } from "react";
import { Ban, Check, FlipHorizontal, Layers, RefreshCw, RotateCcw, SlidersHorizontal, Trash2 } from "lucide-react";
import { useTranslations } from "use-intl";
import { DestinationIcon, type destinationInfo } from "@/components/destination/DestinationIcon";
import { PhoneRowDetails } from "@/components/list/PhoneRowDetails";
import { RowActions, linkIconClass, type RowAction } from "@/components/list/RowActions";
import { actionsColumnWidth, statusColumnWidth } from "@/components/list/column-widths";
import { statusBadgeClass } from "@/components/repositories/status-badge";
import { SourceIcon } from "@/components/source/SourceIcon";
import { Badge } from "@/components/ui/badge";
import {
  DropdownMenuItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
} from "@/components/ui/dropdown-menu";
import { formatLocale, listComma } from "@/i18n/format-locale";
import { withBase } from "@/lib/base-path";
import type { Organization } from "@/lib/db/schema";
import type { OrganizationMoveResult } from "@/lib/destination-transfer";
import { sourceKindListsRepositories, type SourceProviderKind } from "@/lib/source-providers/kinds";
import { cn, formatLastSyncTime } from "@/lib/utils";
import { hasMirrorOverrides } from "@/lib/utils/mirror-overrides";
import type { SourceApiRecord } from "@/types/config";
import { MirrorDestinationEditor } from "./MirrorDestinationEditor";
import {
  ORGANIZATION_STATUSES,
  organizationKind,
  resolveOrganizationSource,
  useOrganizationStatusLabel,
  useRepositoryBreakdown,
  type OrganizationSourceInfo,
} from "./organization-presentation";

// Radix reserves the empty string as a value, so an organization that follows
// every source uses this one.
const EVERY_SOURCE = "every-source";

export interface OrganizationsTableProps {
  organizations: Organization[];
  isDesktop: boolean;
  loadingOrgIds: Set<string>;
  sources?: SourceApiRecord[];
  sourceProvider: SourceProviderKind;
  sourceUrl: string;
  destination: ReturnType<typeof destinationInfo>;
  getDestinationUrl: (org: Organization) => string | null;
  destinationLinkTooltip: (org: Organization, url: string | null) => string;
  defaultDestinationFor: (orgName: string) => string;
  onUpdateDestination: (orgId: string, destination: string | null) => Promise<void>;
  /** Absent when the destination cannot move repositories. */
  onMoveMirrors?: (orgId: string, destination: string | null, dryRun: boolean) => Promise<OrganizationMoveResult>;
  onUpdateSource: (orgId: string, sourceId: string | null) => Promise<void>;
  onMirror: (orgId: string) => void;
  onSync: (orgId: string) => void;
  onIgnore: (orgId: string, ignore: boolean) => void;
  onDelete: (orgId: string) => void;
  onEditMirrorOptions: (org: Organization) => void;
}

/** One row per organization, with the look of the Repositories page. */
export function OrganizationsTable(props: OrganizationsTableProps) {
  const t = useTranslations("organizations");
  const tCommon = useTranslations("common");
  const statusLabel = useOrganizationStatusLabel();
  const columns = {
    "--actions-column": actionsColumnWidth([t("table.mirror"), t("table.sync"), t("table.retry"), t("table.include")]),
    "--status-column": statusColumnWidth(ORGANIZATION_STATUSES.map(statusLabel)),
  } as CSSProperties;

  return (
    <div className="rounded-md border" style={columns} data-testid="organizations-table">
      {props.isDesktop && (
        // Stays at the top while the page scrolls.
        <div className="sticky top-0 z-10 rounded-t-md bg-background">
          <div className="flex h-11 items-center rounded-t-md border-b bg-muted/50 ps-2 text-sm font-medium [&>*]:min-w-0 [&>*]:truncate">
            <div className="flex-[2.2]">
              <span className="ps-[2.125rem]">{t("table.organization")}</span>
            </div>
            <div className="flex-[1.9] px-3">{t("table.destination")}</div>
            <div className="flex-[1.4] px-3">{t("table.repositories")}</div>
            <div className="flex-[1] px-3 min-w-[var(--status-column)]!">{tCommon("status")}</div>
            <div className="flex-[1.1] px-3">{t("table.lastMirrored")}</div>
            <div className="flex-none w-[var(--actions-column)] px-3">{tCommon("actions")}</div>
          </div>
        </div>
      )}
      {props.organizations.map((org) => (
        <OrganizationRow key={org.id ?? org.name} org={org} {...props} />
      ))}
    </div>
  );
}

function OrganizationRow({ org, ...props }: { org: Organization } & OrganizationsTableProps) {
  const { isDesktop, sources, destination, onMoveMirrors } = props;
  const t = useTranslations("organizations");
  const tCommon = useTranslations("common");
  const tRoles = useTranslations("organizations.roles");
  const statusLabel = useOrganizationStatusLabel();
  const describeBreakdown = useRepositoryBreakdown();
  const orgId = org.id ?? "";
  const isLoading = props.loadingOrgIds.has(orgId);
  const source = resolveOrganizationSource(org, sources, props.sourceProvider, props.sourceUrl);
  const destinationUrl = props.getDestinationUrl(org);
  const destinationTitle = props.destinationLinkTooltip(org, destinationUrl);
  const breakdown = describeBreakdown(org).join(listComma());
  const count = org.repositoryCount.toLocaleString(formatLocale());
  const failure = org.status === "failed" ? org.errorMessage : undefined;

  const facts = [
    org.kind === "user" ? t("kindUser") : tRoles(org.membershipRole),
    // Which source it follows only matters with several.
    sources && sources.length > 1 ? source.pinnedSource?.name ?? t("everySource") : "",
    source.isPublicOnlySource ? t("publicOnly") : "",
    isDesktop ? "" : tCommon("repositories", { count: org.repositoryCount }),
  ].filter(Boolean);

  const sourceLink = (
    <a
      href={`${source.sourceUrl}/${org.name}`}
      target="_blank"
      rel="noopener noreferrer"
      title={t("viewOn", { name: source.label })}
      className={linkIconClass}
    >
      <SourceIcon provider={source.provider} className="h-4 w-4" />
    </a>
  );
  const name = (
    <div className="min-w-0 flex-1">
      <div className="flex min-w-0 items-center gap-1.5">
        <a
          href={`${withBase("/repositories")}?organization=${encodeURIComponent(org.name || "")}`}
          className="truncate font-medium hover:underline lg:text-sm"
          title={t("table.showRepositories", { name: org.name })}
        >
          {org.name}
        </a>
        {hasMirrorOverrides(org.mirrorOverrides) && (
          <span title={t("customOptionsHint")} className="shrink-0 text-amber-600 dark:text-amber-400">
            <SlidersHorizontal className="h-3 w-3" />
            <span className="sr-only">{t("customOptions")}</span>
          </span>
        )}
      </div>
      {failure ? (
        <p className="truncate text-xs text-destructive" title={failure}>
          {failure}
        </p>
      ) : (
        <p className="truncate text-xs text-muted-foreground" title={source.isPublicOnlySource ? t("publicOnlyHint") : undefined}>
          {facts.join(listComma())}
        </p>
      )}
    </div>
  );
  const status = (
    <Badge className={cn(statusBadgeClass(org.status), "whitespace-normal text-center leading-tight")} variant="secondary" title={failure ?? undefined}>
      {statusLabel(org.status)}
    </Badge>
  );
  const lastMirrored = formatLastSyncTime(org.lastMirrored ?? null);
  const destinationEditor = (
    <MirrorDestinationEditor
      className={isDesktop ? "min-w-0 flex-1" : "min-w-0"}
      organizationName={org.name}
      currentDestination={org.destinationOrg ?? undefined}
      defaultDestination={props.defaultDestinationFor(org.name)}
      onUpdate={(next) => props.onUpdateDestination(orgId, next)}
      onMoveMirrors={onMoveMirrors ? (next, dryRun) => onMoveMirrors(orgId, next, dryRun) : undefined}
      destinationLabel={destination.label}
      isUpdating={isLoading}
    />
  );
  const actions = <OrganizationActions org={org} isLoading={isLoading} source={source} destinationUrl={destinationUrl} {...props} />;

  if (!isDesktop) {
    return (
      <div className="flex items-start gap-1.5 border-b py-3 ps-2 pe-1 last:border-b-0" data-testid="organization-row">
        {sourceLink}
        <div className="min-w-0 flex-1">
          <div className="flex items-start">
            {name}
            {actions}
          </div>
          <PhoneRowDetails status={status} time={lastMirrored}>
            <DestinationIcon provider={destination.provider} className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
            {destinationEditor}
          </PhoneRowDetails>
        </div>
      </div>
    );
  }

  return (
    <div className="flex h-[53px] items-center border-b ps-2 last:border-b-0 hover:bg-muted/50 [&>*]:min-w-0" data-testid="organization-row">
      <div className="flex flex-[2.2] items-center gap-1.5">
        {sourceLink}
        {name}
      </div>
      <div className="flex flex-[1.9] items-center gap-1 px-3">
        {destinationUrl ? (
          <a href={destinationUrl} target="_blank" rel="noopener noreferrer" title={destinationTitle} className={linkIconClass}>
            <DestinationIcon provider={destination.provider} className="h-4 w-4" />
          </a>
        ) : (
          <span title={destinationTitle} className={cn(linkIconClass, "opacity-40 hover:bg-transparent hover:text-muted-foreground")}>
            <DestinationIcon provider={destination.provider} className="h-4 w-4" />
          </span>
        )}
        {destinationEditor}
      </div>
      <div className="flex-[1.4] px-3">
        <p className="text-sm tabular-nums">{count}</p>
        <p className="truncate text-xs text-muted-foreground" title={breakdown}>
          {breakdown}
        </p>
      </div>
      <div className="flex flex-[1] items-center px-3 min-w-[var(--status-column)]!">{status}</div>
      <p className="line-clamp-2 flex-[1.1] px-3 text-sm leading-tight">{lastMirrored}</p>
      <div className="flex-none w-[var(--actions-column)] px-3">{actions}</div>
    </div>
  );
}

function OrganizationActions({
  org,
  isLoading,
  isDesktop,
  sources,
  source,
  destination,
  destinationUrl,
  onMirror,
  onSync,
  onIgnore,
  onDelete,
  onEditMirrorOptions,
  onUpdateSource,
}: { org: Organization; isLoading: boolean; source: OrganizationSourceInfo; destinationUrl: string | null } & OrganizationsTableProps) {
  const t = useTranslations("organizations");
  const orgId = org.id ?? "";
  const kind = organizationKind(org);
  const mirroring = org.status === "mirroring";
  const ignored = org.status === "ignored";

  const action: RowAction = ignored
    ? { label: t("table.include"), icon: Check, run: () => onIgnore(orgId, false) }
    : org.status === "failed"
      ? { label: t("table.retry"), icon: RotateCcw, run: () => onMirror(orgId) }
      : org.status === "mirrored" || (mirroring && org.lastMirrored)
        ? { label: t("table.sync"), icon: RefreshCw, run: () => onSync(orgId), title: t("table.resyncTitle") }
        : { label: t("table.mirror"), icon: FlipHorizontal, run: () => onMirror(orgId) };

  return (
    <RowActions
      action={action}
      disabled={isLoading || mirroring}
      busy={isLoading || mirroring}
      menuDisabled={isLoading || mirroring}
      compact={!isDesktop}
    >
      {!isDesktop && (
        <>
          <DropdownMenuItem asChild>
            <a href={`${source.sourceUrl}/${org.name}`} target="_blank" rel="noopener noreferrer">
              <SourceIcon provider={source.provider} className="h-4 w-4 me-2" />
              {t("viewOn", { name: source.label })}
            </a>
          </DropdownMenuItem>
          {destinationUrl && (
            <DropdownMenuItem asChild>
              <a href={destinationUrl} target="_blank" rel="noopener noreferrer">
                <DestinationIcon provider={destination.provider} className="h-4 w-4 me-2" />
                {t("viewOn", { name: destination.label })}
              </a>
            </DropdownMenuItem>
          )}
          <DropdownMenuSeparator />
        </>
      )}
      {org.status === "failed" && (
        <DropdownMenuItem onClick={() => onSync(orgId)}>
          <RefreshCw className="h-4 w-4 me-2" />
          {t("actions.sync", { kind })}
        </DropdownMenuItem>
      )}
      <DropdownMenuItem onClick={() => onEditMirrorOptions(org)}>
        <SlidersHorizontal className="h-4 w-4 me-2" />
        {t("actions.mirrorOptions")}
      </DropdownMenuItem>
      {sources && sources.length > 1 && (
        <DropdownMenuSub>
          <DropdownMenuSubTrigger className="gap-2">
            <Layers className="h-4 w-4 me-2 text-muted-foreground" />
            {t("sourceEditor.label")}
          </DropdownMenuSubTrigger>
          <DropdownMenuSubContent>
            <DropdownMenuRadioGroup
              value={source.pinnedSource?.id ?? EVERY_SOURCE}
              onValueChange={(next) => void onUpdateSource(orgId, next === EVERY_SOURCE ? null : next)}
            >
              <DropdownMenuRadioItem value={EVERY_SOURCE}>{t("everySource")}</DropdownMenuRadioItem>
              {sources
                // A plain git host has no organizations, so it cannot own one.
                .filter((candidate) => sourceKindListsRepositories(candidate.provider))
                .map((candidate) => (
                  <DropdownMenuRadioItem key={candidate.id} value={candidate.id}>
                    <SourceIcon provider={candidate.provider} className="h-3.5 w-3.5" />
                    {candidate.name}
                  </DropdownMenuRadioItem>
                ))}
            </DropdownMenuRadioGroup>
          </DropdownMenuSubContent>
        </DropdownMenuSub>
      )}
      {!ignored && (
        <DropdownMenuItem onClick={() => onIgnore(orgId, true)}>
          <Ban className="h-4 w-4 me-2" />
          {t("actions.ignore", { kind })}
        </DropdownMenuItem>
      )}
      <DropdownMenuSeparator />
      <DropdownMenuItem className="text-destructive focus:text-destructive" onClick={() => onDelete(orgId)}>
        <Trash2 className="h-4 w-4 me-2" />
        {t("actions.deleteFromMirror")}
      </DropdownMenuItem>
    </RowActions>
  );
}

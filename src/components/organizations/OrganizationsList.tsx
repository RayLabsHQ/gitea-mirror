import { useMemo, useState } from "react";
import { useTranslations } from "use-intl";
import { Building2, Plus } from "lucide-react";
import { toast } from "sonner";
import { MirrorOverridesDialog } from "@/components/config/MirrorOverridesDialog";
import { destinationInfo } from "@/components/destination/DestinationIcon";
import { FilterField, ListToolbar, MirrorNewButton, MirrorOptionsFilter } from "@/components/list/ListToolbar";
import { StatusFilter } from "@/components/repositories/StatusFilter";
import { Button } from "@/components/ui/button";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { getCachedConfig } from "@/hooks/useConfigStatus";
import { useGiteaConfig } from "@/hooks/useGiteaConfig";
import { useMediaQuery } from "@/hooks/useMediaQuery";
import { withBase } from "@/lib/base-path";
import type { MirrorOverrides, Organization } from "@/lib/db/schema";
import { destinationOwnerName } from "@/lib/destination-owner-name";
import type { OrganizationMoveResult } from "@/lib/destination-transfer";
import { fuzzySearch } from "@/lib/fuzzy-search";
import { buildGiteaWebUrl } from "@/lib/gitea-url";
import { countStatuses, isStatusFilterActive, matchesStatusFilter, parseStatusFilter } from "@/lib/repository-status-filter";
import {
  SOURCE_PROVIDER_LABELS,
  SOURCE_PROVIDER_ORG_NOUNS,
  normalizeSourceUrl,
  type SourceProviderKind,
} from "@/lib/source-providers/kinds";
import { hasMirrorOverrides, mirrorOptionsToFlags } from "@/lib/utils/mirror-overrides";
import type { SourceApiRecord } from "@/types/config";
import type { FilterParams } from "@/types/filter";
import { membershipRoleEnum, type MembershipRole } from "@/types/organizations";
import { OrganizationsTable } from "./OrganizationsTable";
import { ORGANIZATION_STATUSES, organizationSourceProvider, useOrganizationStatusLabel } from "./organization-presentation";

interface OrganizationListProps {
  organizations: Organization[];
  isLoading: boolean;
  filter: FilterParams;
  setFilter: (filter: FilterParams) => void;
  loadingOrgIds: Set<string>;
  onMirror: (orgIds: string[]) => void;
  /**
   * Re-sync an organization that has already been mirrored. Mirroring only
   * covers the first run (#429).
   */
  onSync: (orgId: string) => void;
  onIgnore: (orgId: string, ignore: boolean) => void;
  onDelete: (orgId: string) => void;
  onAdd: () => void;
  onRefresh: () => Promise<unknown>;
  sourceProvider?: SourceProviderKind;
  /** Normalized instance URL of the configured source; falls back to the cached config. */
  sourceUrl?: string;
  /** Connected sources; with more than one, each row shows and edits its own source. */
  sources?: SourceApiRecord[];
}

const NO_FILTERS: FilterParams = { searchTerm: "", membershipRole: "", status: "", hasOverrides: "" };

export function OrganizationList({
  organizations,
  isLoading,
  filter,
  setFilter,
  loadingOrgIds,
  onMirror,
  onSync,
  onIgnore,
  onDelete,
  onAdd,
  onRefresh,
  sourceProvider = "github",
  sourceUrl: sourceUrlProp,
  sources,
}: OrganizationListProps) {
  const t = useTranslations("organizations");
  const tCommon = useTranslations("common");
  const tRoles = useTranslations("organizations.roles");
  const statusLabel = useOrganizationStatusLabel();
  const isDesktop = useMediaQuery("(min-width: 1024px)");
  const { giteaConfig, mirrorOptions, advancedOptions } = useGiteaConfig();
  const [overridesTarget, setOverridesTarget] = useState<Organization | null>(null);

  const sourceUrl =
    sourceUrlProp ??
    normalizeSourceUrl(getCachedConfig()?.githubConfig?.url, sourceProvider);

  const handleUpdateMirrorOverrides = async (
    orgId: string,
    overrides: MirrorOverrides | null
  ) => {
    const response = await fetch(`${withBase("/api/organizations")}/${orgId}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ mirrorOverrides: overrides }),
    });

    if (!response.ok) {
      const errorData = await response.json();
      throw new Error(errorData.error || t("list.updateMirrorOptionsFailed"));
    }

    await onRefresh();
  };

  // Helper function to construct Gitea organization URL
  const getGiteaOrgUrl = (organization: Organization): string | null => {
    // Only provide Gitea links for organizations that have been mirrored
    const validStatuses = ['mirroring', 'mirrored'];
    if (!validStatuses.includes(organization.status || '')) {
      return null;
    }

    // Its own destination, or where the strategy puts its repositories
    const orgName =
      organization.destinationOrg || (organization.name ? defaultDestinationFor(organization.name) : "");
    if (!orgName) {
      return null;
    }

    return buildGiteaWebUrl(giteaConfig, orgName);
  };

  const handleUpdateDestination = async (orgId: string, newDestination: string | null) => {
    // Call API to update organization destination
    const response = await fetch(`${withBase("/api/organizations")}/${orgId}`, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        destinationOrg: newDestination,
      }),
    });

    if (!response.ok) {
      const errorData = await response.json();
      throw new Error(errorData.error || t("list.updateFailed"));
    }

    await onRefresh();
  };

  // Pin an organization to one source, or clear the pin with null (the org
  // then follows every connected source).
  const handleUpdateSource = async (orgId: string, sourceId: string | null) => {
    const response = await fetch(`${withBase("/api/organizations")}/${orgId}`, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ sourceId }),
    });

    if (!response.ok) {
      const errorData = await response.json();
      throw new Error(errorData.error || t("list.updateFailed"));
    }

    await onRefresh();
  };

  // Plan (dryRun) or perform the move of an organization's mirrors on the
  // destination when its destination changes (issue #400).
  const handleMoveMirrors = async (
    orgId: string,
    newDestination: string | null,
    dryRun: boolean
  ): Promise<OrganizationMoveResult> => {
    const response = await fetch(`${withBase("/api/organizations")}/${orgId}/move-mirrors`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ destinationOrg: newDestination, dryRun }),
    });
    const data = (await response.json().catch(() => ({}))) as Partial<OrganizationMoveResult> & {
      success?: boolean;
      error?: string;
    };
    if (!response.ok || !data.success || !data.plan) {
      throw new Error(data.error || t("moveMirrorsFailed"));
    }
    if (!dryRun) await onRefresh();
    return data as OrganizationMoveResult;
  };

  // GitHub and GitLab destinations are pushed to; only Gitea and Forgejo can transfer a repository.
  const destination = destinationInfo(giteaConfig);

  // Tooltip for the destination link of a row. Named after the configured
  // destination, so a Forgejo user is not told to view the org on Gitea (#430).
  const destinationLinkTooltip = (org: Organization, orgUrl: string | null): string => {
    if (!giteaConfig?.url) return t("list.destinationNotConfigured", { destination: destination.label });
    if (org.status === "imported") return t("list.notYetMirroredTo", { destination: destination.label });
    if (org.status === "failed") return t("list.mirroringFailed");
    if (org.status === "mirroring") return t("list.beingMirroredTo", { destination: destination.label });
    if (orgUrl) return t("viewOn", { name: destination.label });
    return t("list.destinationOrgUnavailable", { destination: destination.label });
  };

  // Where an organization's repositories land with no override, which is what
  // the mirror strategy produces for organization repositories (see
  // getGiteaRepoOwner in src/lib/gitea.ts). Only "preserve" and "mixed" make
  // that the organization's own name, so the editor cannot assume it (#416).
  // preserveOrgStructure is not consulted: the config API maps it from
  // preserveVisibility, so mirrorStrategy is the only reliable signal here.
  const defaultDestinationFor = (orgName: string): string => {
    const strategy = giteaConfig?.mirrorStrategy || "preserve";
    if (strategy === "single-org") {
      return giteaConfig?.organization || giteaConfig?.username || orgName;
    }
    if (strategy === "flat-user") {
      return giteaConfig?.username || orgName;
    }
    // The organization's own name, or the closest one the destination accepts (#771).
    return destinationOwnerName(orgName, giteaConfig?.provider, giteaConfig?.username || orgName);
  };

  const { rows, similar } = useMemo(() => {
    const statuses = parseStatusFilter(filter.status, ORGANIZATION_STATUSES);
    const filtered = organizations.filter(
      (org) =>
        matchesStatusFilter(org.status, statuses) &&
        (!filter.membershipRole || org.membershipRole === filter.membershipRole) &&
        (!filter.hasOverrides || hasMirrorOverrides(org.mirrorOverrides) === (filter.hasOverrides === "overridden"))
    );
    return fuzzySearch(filtered, filter.searchTerm, (org) => org.name);
  }, [organizations, filter]);

  const statusActive = isStatusFilterActive(filter.status, ORGANIZATION_STATUSES);
  const filtersSet = [filter.membershipRole, filter.hasOverrides].filter(Boolean).length;
  const filtered = Boolean(filter.searchTerm) || statusActive || filtersSet > 0;
  const newIds = rows.flatMap((org) => (org.status === "imported" && org.id ? [org.id] : []));

  return (
    <>
      <ListToolbar
        isDesktop={isDesktop}
        searchTerm={filter.searchTerm ?? ""}
        onSearch={(searchTerm) => setFilter({ ...filter, searchTerm })}
        searchPlaceholder={t("page.searchPlaceholder")}
        total={organizations.length}
        visible={rows.length}
        similar={similar}
        filtered={filtered}
        onClear={() => setFilter(NO_FILTERS)}
        statusActive={statusActive}
        statusFilter={(className) => (
          <StatusFilter
            value={filter.status || ""}
            onChange={(status) => setFilter({ ...filter, status: status as FilterParams["status"] })}
            counts={countStatuses(organizations)}
            statuses={ORGANIZATION_STATUSES}
            labelOf={statusLabel}
            className={className}
          />
        )}
        filtersSet={filtersSet}
        filtersTitle={t("page.filterTitle")}
        filters={
          <>
            <FilterField label={t("page.role")}>
              <Select
                value={filter.membershipRole || "all"}
                onValueChange={(role) => setFilter({ ...filter, membershipRole: role === "all" ? "" : (role as MembershipRole) })}
              >
                <SelectTrigger className="h-10 w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">{t("page.allRoles")}</SelectItem>
                  {membershipRoleEnum.options.map((role) => (
                    <SelectItem key={role} value={role}>
                      {tRoles(role)}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </FilterField>
            <MirrorOptionsFilter value={filter.hasOverrides} onChange={(hasOverrides) => setFilter({ ...filter, hasOverrides })} />
          </>
        }
        addLabel={t("list.addOrganization")}
        onAdd={onAdd}
        exportPath="/api/organizations/export"
        action={
          <MirrorNewButton
            count={newIds.length}
            label={t("page.mirrorNew", { count: newIds.length })}
            onClick={() => onMirror(newIds)}
            disabled={isLoading || loadingOrgIds.size > 0}
            compact={!isDesktop}
          />
        }
      />

      {isLoading ? (
        <div className="overflow-hidden rounded-md border">
          {Array.from({ length: 5 }, (_, index) => (
            <div key={index} className="flex h-[92px] items-center gap-4 border-b px-3.5 last:border-b-0 lg:h-[53px]">
              <Skeleton className="h-4 w-4" />
              <div className="flex-1 space-y-1.5">
                <Skeleton className="h-4 w-44" />
                <Skeleton className="h-3 w-28" />
              </div>
              <Skeleton className="h-5 w-20" />
            </div>
          ))}
        </div>
      ) : rows.length === 0 ? (
        <div className="flex flex-col items-center justify-center py-12 text-center">
          <Building2 className="h-12 w-12 text-muted-foreground mb-4" />
          <h3 className="text-lg font-medium">{t("list.emptyTitle")}</h3>
          <p className="text-sm text-muted-foreground mt-1 mb-4 max-w-md">
            {filtered
              ? t("list.emptyFiltered")
              : t("list.emptyHint", {
                  provider: SOURCE_PROVIDER_LABELS[sourceProvider],
                  noun: SOURCE_PROVIDER_ORG_NOUNS[sourceProvider],
                })}
          </p>
          {filtered ? (
            <Button variant="outline" onClick={() => setFilter(NO_FILTERS)}>
              {tCommon("clearFilters")}
            </Button>
          ) : (
            <Button onClick={onAdd}>
              <Plus className="h-4 w-4 mr-2" />
              {t("list.addOrganization")}
            </Button>
          )}
        </div>
      ) : (
        <OrganizationsTable
          organizations={rows}
          isDesktop={isDesktop}
          loadingOrgIds={loadingOrgIds}
          sources={sources}
          sourceProvider={sourceProvider}
          sourceUrl={sourceUrl}
          destination={destination}
          getDestinationUrl={getGiteaOrgUrl}
          destinationLinkTooltip={destinationLinkTooltip}
          defaultDestinationFor={defaultDestinationFor}
          onUpdateDestination={handleUpdateDestination}
          onMoveMirrors={destination.isPushTarget ? undefined : handleMoveMirrors}
          onUpdateSource={async (orgId, sourceId) => {
            try {
              await handleUpdateSource(orgId, sourceId);
            } catch (error) {
              toast.error(error instanceof Error ? error.message : t("sourceEditor.updateFailed"));
            }
          }}
          onMirror={(orgId) => onMirror([orgId])}
          onSync={onSync}
          onIgnore={onIgnore}
          onDelete={onDelete}
          onEditMirrorOptions={setOverridesTarget}
        />
      )}

      <MirrorOverridesDialog
        open={!!overridesTarget}
        onOpenChange={(open) => {
          if (!open) setOverridesTarget(null);
        }}
        targetKind="organization"
        targetName={overridesTarget?.name ?? ""}
        targetId={overridesTarget?.id ?? null}
        value={overridesTarget?.mirrorOverrides ?? null}
        destinationProvider={giteaConfig?.provider}
        sourceProvider={organizationSourceProvider(overridesTarget, sources)}
        inheritedFrom={{
          ...mirrorOptionsToFlags(mirrorOptions),
          skipForks: !!advancedOptions?.skipForks,
        }}
        inheritedScope="global"
        onSave={async (overrides) => {
          if (overridesTarget?.id) {
            await handleUpdateMirrorOverrides(overridesTarget.id, overrides);
          }
        }}
      />
    </>
  );
}

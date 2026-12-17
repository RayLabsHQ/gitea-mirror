import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { useTranslations } from "use-intl";
import { Button } from "@/components/ui/button";
import { Search, RefreshCw, FlipHorizontal, Filter, LoaderCircle, Trash2, Download, LayoutGrid, List } from "lucide-react";
import type { MirrorJob, Organization } from "@/lib/db/schema";
import { OrganizationList } from "./OrganizationsList";
import AddOrganizationDialog from "./AddOrganizationDialog";
import { useAuth } from "@/hooks/useAuth";
import { apiRequest, showErrorToast } from "@/lib/utils";
import { readPageCache, writePageCache } from "@/lib/page-cache";
import {
  membershipRoleEnum,
  type AddOrganizationApiRequest,
  type AddOrganizationApiResponse,
  type MembershipRole,
  type OrganizationsApiResponse,
} from "@/types/organizations";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "../ui/select";
import type { MirrorOrgRequest, MirrorOrgResponse } from "@/types/mirror";
import type { SyncOrgRequest, SyncOrgResponse } from "@/types/sync";
import type { SourceProviderKind } from "@/lib/source-providers/kinds";
import { useSSE } from "@/hooks/useSEE";
import { useFilterParams } from "@/hooks/useFilterParams";
import { toast } from "sonner";
import { invalidateConfigCache, useConfigStatus } from "@/hooks/useConfigStatus";
import { useNavigation } from "@/components/layout/MainLayout";
import { useLiveRefresh } from "@/hooks/useLiveRefresh";
import { withBase } from "@/lib/base-path";
import { useOrganizationsView } from "@/hooks/useOrganizationsView";
import type { OrganizationsViewMode } from "@/lib/utils/organizations-view";
import { cn } from "@/lib/utils";
import {
  Drawer,
  DrawerClose,
  DrawerContent,
  DrawerDescription,
  DrawerFooter,
  DrawerHeader,
  DrawerTitle,
  DrawerTrigger,
} from "@/components/ui/drawer";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";

/** Statuses with a shared label in status.*; any other value from the URL shows as it is. */
const STATUS_KEYS = [
  "imported",
  "mirroring",
  "mirrored",
  "failed",
  "skipped",
  "ignored",
  "deleting",
  "deleted",
  "syncing",
  "synced",
] as const;

function isStatusKey(value: string): value is (typeof STATUS_KEYS)[number] {
  return (STATUS_KEYS as readonly string[]).includes(value);
}

function isMembershipRole(value: string): value is MembershipRole {
  return (membershipRoleEnum.options as readonly string[]).includes(value);
}

/** The muted "By" in front of each filter label of the phone drawer. */
const filterLabelPrefix = (chunks: ReactNode) => (
  <span className="text-muted-foreground">{chunks}</span>
);

export function Organization() {
  const t = useTranslations("organizations");
  const tCommon = useTranslations("common");
  const tStatus = useTranslations("status");
  const tRoles = useTranslations("organizations.roles");
  const roleLabel = (role: string) => (isMembershipRole(role) ? tRoles(role) : role);
  const statusLabel = (status: string) => (isStatusKey(status) ? tStatus(status) : status);
  const { user } = useAuth();
  // What this page showed last time in this tab, shown again while it refreshes.
  const [cached] = useState(() => readPageCache<Organization[]>(user?.id, "organizations"));
  const [organizations, setOrganizations] = useState<Organization[]>(cached ?? []);
  const [isLoading, setIsLoading] = useState<boolean>(!cached);
  // True once there are organizations to show, from the cache or a fetch.
  const hasLoadedRef = useRef(!!cached);
  const [isDialogOpen, setIsDialogOpen] = useState<boolean>(false);
  // Cards or the compact list (#428); remembered per browser.
  const { view, setView } = useOrganizationsView();
  const { sourceProvider, sourceUrl, sources } = useConfigStatus();
  const { navigationKey } = useNavigation();
  const { registerRefreshCallback } = useLiveRefresh();
  const { filter, setFilter } = useFilterParams({
    searchTerm: "",
    membershipRole: "",
    status: "",
  });
  const [loadingOrgIds, setLoadingOrgIds] = useState<Set<string>>(new Set()); // this is used when the api actions are performed
  const [duplicateOrgCandidate, setDuplicateOrgCandidate] = useState<{
    org: string;
    role: MembershipRole;
    sourceId?: string;
    provider?: SourceProviderKind;
    sourceUrl?: string;
  } | null>(null);
  const [isDuplicateOrgDialogOpen, setIsDuplicateOrgDialogOpen] = useState(false);
  const [isProcessingDuplicateOrg, setIsProcessingDuplicateOrg] = useState(false);
  const [orgToDelete, setOrgToDelete] = useState<Organization | null>(null);
  const [isDeleteOrgDialogOpen, setIsDeleteOrgDialogOpen] = useState(false);
  const [isDeletingOrg, setIsDeletingOrg] = useState(false);

  // Create a stable callback using useCallback
  const handleNewMessage = useCallback((data: MirrorJob) => {
    // A "warning" entry is an activity alert, never an organization status.
    if (data.organizationId && data.status !== "warning") {
      // Events about an organization carry one of its statuses.
      const status = data.status as Organization["status"];
      setOrganizations((prevOrgs) =>
        prevOrgs.map((org) =>
          org.id === data.organizationId
            ? { ...org, status, details: data.details }
            : org
        )
      );
    }
  }, []);

  // Use the SSE hook
  const { connected } = useSSE({
    userId: user?.id,
    onMessage: handleNewMessage,
  });

  const fetchOrganizations = useCallback(async (isLiveRefresh = false) => {
    if (!user?.id) {
      return false;
    }

    try {
      if (!isLiveRefresh) {
        setIsLoading(true);
      }

      const response = await apiRequest<OrganizationsApiResponse>(
        `/github/organizations?userId=${user.id}`,
        {
          method: "GET",
        }
      );

      if (response.success) {
        hasLoadedRef.current = true;
        setOrganizations(response.organizations);
        return true;
      } else {
        if (!isLiveRefresh) {
          toast.error(response.error || t("page.fetchFailed"));
        }
        return false;
      }
    } catch (error) {
      if (!isLiveRefresh) {
        toast.error(
          error instanceof Error ? error.message : t("page.fetchFailed")
        );
      }
      return false;
    } finally {
      if (!isLiveRefresh) {
        setIsLoading(false);
      }
    }
  }, [user?.id]); // Only depend on user.id, not entire user object

  useEffect(() => {
    // With organizations from the last visit on screen, refresh them in the
    // background instead of going back to the skeleton.
    const showingRows = hasLoadedRef.current;
    if (!showingRows) setIsLoading(true);
    fetchOrganizations(showingRows);
  }, [fetchOrganizations, navigationKey]); // Include navigationKey to trigger on navigation

  useEffect(() => {
    if (hasLoadedRef.current) writePageCache(user?.id, "organizations", organizations);
  }, [user?.id, organizations]);

  // Register with global live refresh system
  useEffect(() => {
    const unregister = registerRefreshCallback(() => {
      fetchOrganizations(true); // Live refresh
    });

    return unregister;
  }, [registerRefreshCallback, fetchOrganizations]);

  const handleRefresh = async () => {
    const success = await fetchOrganizations(false);
    if (success) {
      toast.success(t("page.refreshed"));
    }
  };

  const handleMirrorOrg = async ({ orgId }: { orgId: string }) => {
    try {
      if (!user || !user.id) {
        return;
      }

      setLoadingOrgIds((prev) => new Set(prev).add(orgId));

      const reqPayload: MirrorOrgRequest = {
        userId: user.id,
        organizationIds: [orgId],
      };

      const response = await apiRequest<MirrorOrgResponse>("/job/mirror-org", {
        method: "POST",
        data: reqPayload,
      });

      if (response.success) {
        toast.success(t("page.mirrorStarted", { id: orgId }));

        setOrganizations((prevOrgs) =>
          prevOrgs.map((org) => {
            const updated = response.organizations.find((o) => o.id === org.id);
            return updated ? updated : org;
          })
        );

        // Refresh organization data to get updated repository breakdown
        // Use a small delay to allow the backend to process the mirroring request
        setTimeout(() => {
          fetchOrganizations(true);
        }, 1000);
      } else {
        toast.error(response.error || t("page.mirrorFailed"));
      }
    } catch (error) {
      toast.error(
        error instanceof Error ? error.message : t("page.mirrorFailed")
      );
    } finally {
      setLoadingOrgIds((prev) => {
        const newSet = new Set(prev);
        newSet.delete(orgId);
        return newSet;
      });
    }
  };

  // Re-sync an organization that is already mirrored: the Mirror button only
  // covers the first run, so this is the by-hand refresh (#429).
  const handleSyncOrg = async ({ orgId }: { orgId: string }) => {
    try {
      if (!user || !user.id) {
        return;
      }

      setLoadingOrgIds((prev) => new Set(prev).add(orgId));

      const reqPayload: SyncOrgRequest = { orgId };

      const response = await apiRequest<SyncOrgResponse>("/job/sync-org", {
        method: "POST",
        data: reqPayload,
      });

      if (response.success) {
        const mirror = response.queued?.mirror ?? 0;
        const sync = response.queued?.sync ?? 0;
        toast.success(
          mirror && sync
            ? t("page.syncStartedBoth", { mirror, sync })
            : mirror
              ? t("page.syncStartedMirror", { mirror })
              : sync
                ? t("page.syncStartedSync", { sync })
                : t("page.syncStartedChecking")
        );

        // Show the spinner right away; the card settles once the run reports back.
        setOrganizations((prevOrgs) =>
          prevOrgs.map((org) =>
            org.id === orgId ? { ...org, status: "mirroring" } : org
          )
        );

        // Refresh organization data to get updated repository breakdown
        // Use a small delay to allow the backend to process the sync request
        setTimeout(() => {
          fetchOrganizations(true);
        }, 1000);
      } else {
        toast.error(response.error || t("page.syncFailed"));
      }
    } catch (error) {
      toast.error(
        error instanceof Error ? error.message : t("page.syncFailed")
      );
    } finally {
      setLoadingOrgIds((prev) => {
        const newSet = new Set(prev);
        newSet.delete(orgId);
        return newSet;
      });
    }
  };

  const handleIgnoreOrg = async ({ orgId, ignore }: { orgId: string; ignore: boolean }) => {
    try {
      if (!user || !user.id) {
        return;
      }

      const org = organizations.find(o => o.id === orgId);
      
      // Check if organization is currently being processed
      if (ignore && org && (org.status === "mirroring")) {
        toast.warning(t("page.cannotIgnoreWhileMirroring"));
        return;
      }

      setLoadingOrgIds((prev) => new Set(prev).add(orgId));

      const newStatus = ignore ? "ignored" : "imported";
      
      // cascade: the organization's repositories follow it, so ignoring an
      // organization actually stops its mirrors from syncing (#429).
      const response = await apiRequest<{
        success: boolean;
        organization?: Organization;
        repositoriesChanged?: number;
        error?: string;
      }>(
        `/organizations/${orgId}/status`, 
        {
          method: "PATCH",
          data: { 
            status: newStatus, 
            userId: user.id,
            cascade: true,
          },
        }
      );

      if (response.success) {
        const changed = response.repositoriesChanged ?? 0;
        if (ignore) {
          toast.success(
            changed > 0 ? t("page.ignoredWithRepos", { count: changed }) : t("page.ignored")
          );
        } else {
          toast.success(
            changed > 0 ? t("page.includedWithRepos", { count: changed }) : t("page.included")
          );
        }
        
        // Update local state
        setOrganizations((prevOrgs) =>
          prevOrgs.map((org) =>
            org.id === orgId ? { ...org, status: newStatus } : org
          )
        );
      } else {
        toast.error(response.error || (ignore ? t("page.ignoreFailed") : t("page.includeFailed")));
      }
    } catch (error) {
      toast.error(
        error instanceof Error ? error.message : ignore ? t("page.ignoreError") : t("page.includeError")
      );
    } finally {
      setLoadingOrgIds((prev) => {
        const newSet = new Set(prev);
        newSet.delete(orgId);
        return newSet;
      });
    }
  };

  const handleAddOrganization = async ({
    org,
    role,
    force = false,
    sourceId,
    provider,
    sourceUrl,
  }: {
    org: string;
    role: MembershipRole;
    force?: boolean;
    sourceId?: string;
    provider?: SourceProviderKind;
    sourceUrl?: string;
  }) => {
    if (!user || !user.id) {
      return;
    }

    const trimmedOrg = org.trim();
    const normalizedOrg = trimmedOrg.toLowerCase();

    if (!trimmedOrg) {
      toast.error(t("page.invalidName"));
      throw new Error(t("page.invalidNameError"));
    }

    if (!force) {
      const alreadyExists = organizations.some(
        (existing) => existing.name?.trim().toLowerCase() === normalizedOrg
      );

      if (alreadyExists) {
        toast.warning(t("page.alreadyExistsToast"));
        setDuplicateOrgCandidate({ org: trimmedOrg, role, sourceId, provider, sourceUrl });
        setIsDuplicateOrgDialogOpen(true);
        throw new Error(t("page.alreadyExistsError"));
      }
    }

    try {
      setIsLoading(true);

      const reqPayload: AddOrganizationApiRequest = {
        userId: user.id,
        org: trimmedOrg,
        role,
        force,
        sourceId,
        provider,
        sourceUrl,
      };

      const response = await apiRequest<AddOrganizationApiResponse>(
        "/sync/organization",
        {
          method: "POST",
          data: reqPayload,
        }
      );

      if (response.success) {
        const message = force
          ? t("page.reusedExisting")
          : response.organization?.kind === "user"
            ? t("page.userAdded")
            : t("page.organizationAdded");
        toast.success(message);

        // Adding a public organization can create its tokenless source row;
        // drop the config cache so source-aware UI updates immediately.
        invalidateConfigCache();
        await fetchOrganizations(false);

        setFilter((prev) => ({
          ...prev,
          searchTerm: trimmedOrg,
        }));

        if (force) {
          setIsDuplicateOrgDialogOpen(false);
          setDuplicateOrgCandidate(null);
        }
      } else {
        showErrorToast(response.error || t("page.addFailed"), toast);
      }
    } catch (error) {
      showErrorToast(error, toast);
      throw error;
    } finally {
      setIsLoading(false);
    }
  };

  const handleConfirmDuplicateOrganization = async () => {
    if (!duplicateOrgCandidate) {
      return;
    }

    setIsProcessingDuplicateOrg(true);
    try {
      await handleAddOrganization({
        org: duplicateOrgCandidate.org,
        role: duplicateOrgCandidate.role,
        sourceId: duplicateOrgCandidate.sourceId,
        provider: duplicateOrgCandidate.provider,
        sourceUrl: duplicateOrgCandidate.sourceUrl,
        force: true,
      });
      setIsDialogOpen(false);
      setDuplicateOrgCandidate(null);
      setIsDuplicateOrgDialogOpen(false);
    } catch (error) {
      // Error already surfaced via toast
    } finally {
      setIsProcessingDuplicateOrg(false);
    }
  };

  const handleCancelDuplicateOrganization = () => {
    setIsDuplicateOrgDialogOpen(false);
    setDuplicateOrgCandidate(null);
  };

  const handleRequestDeleteOrganization = (orgId: string) => {
    const org = organizations.find((item) => item.id === orgId);
    if (!org) {
      toast.error(t("page.notFound"));
      return;
    }

    setOrgToDelete(org);
    setIsDeleteOrgDialogOpen(true);
  };

  const handleDeleteOrganization = async () => {
    if (!user || !user.id || !orgToDelete) {
      return;
    }

    setIsDeletingOrg(true);
    try {
      const response = await apiRequest<{ success: boolean; error?: string }>(
        `/organizations/${orgToDelete.id}`,
        {
          method: "DELETE",
        }
      );

      if (response.success) {
        toast.success(t("page.removed", { name: orgToDelete.name }));
        await fetchOrganizations(false);
      } else {
        showErrorToast(response.error || t("page.deleteFailed"), toast);
      }
    } catch (error) {
      showErrorToast(error, toast);
    } finally {
      setIsDeletingOrg(false);
      setIsDeleteOrgDialogOpen(false);
      setOrgToDelete(null);
    }
  };

  const handleMirrorAllOrgs = async () => {
    try {
      if (!user || !user.id || organizations.length === 0) {
        return;
      }

      // Filter out organizations that are already mirrored or ignored to avoid duplicate operations
      const eligibleOrgs = organizations.filter(
        (org) =>
          org.status !== "mirroring" && org.status !== "mirrored" && org.status !== "ignored" && org.id
      );

      if (eligibleOrgs.length === 0) {
        toast.info(t("page.noEligible"));
        return;
      }

      // Get all organization IDs
      const orgIds = eligibleOrgs.map((org) => org.id as string);

      // Set loading state for all organizations being mirrored
      setLoadingOrgIds((prev) => {
        const newSet = new Set(prev);
        orgIds.forEach((id) => newSet.add(id));
        return newSet;
      });

      const reqPayload: MirrorOrgRequest = {
        userId: user.id,
        organizationIds: orgIds,
      };

      const response = await apiRequest<MirrorOrgResponse>("/job/mirror-org", {
        method: "POST",
        data: reqPayload,
      });

      if (response.success) {
        toast.success(t("page.mirrorAllStarted", { count: orgIds.length }));
        setOrganizations((prevOrgs) =>
          prevOrgs.map((org) => {
            const updated = response.organizations.find((o) => o.id === org.id);
            return updated ? updated : org;
          })
        );
      } else {
        showErrorToast(response.error || t("page.mirrorAllFailed"), toast);
      }
    } catch (error) {
      showErrorToast(error, toast);
    } finally {
      // Reset loading states - we'll let the SSE updates handle status changes
      setLoadingOrgIds(new Set());
    }
  };

  // Check if any filters are active
  const hasActiveFilters = !!(filter.membershipRole || filter.status);
  const activeFilterCount = [filter.membershipRole, filter.status, filter.hasOverrides].filter(Boolean).length;

  // Clear all filters
  const clearFilters = () => {
    setFilter({
      searchTerm: filter.searchTerm,
      membershipRole: "",
      status: "",
      hasOverrides: "",
    });
  };

  return (
    <div className="flex flex-col gap-y-4 sm:gap-y-8">
      {/* Search and filters */}
      <div className="flex flex-col lg:flex-row items-start lg:items-center gap-2 lg:gap-4 w-full">
        {/* Mobile: Search bar with filter button */}
        <div className="flex items-center gap-2 w-full lg:hidden">
          <div className="relative flex-grow min-w-0">
            <Search className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground" />
            <input
              type="text"
              placeholder={t("page.searchPlaceholder")}
              className="pl-10 pr-3 h-10 w-full rounded-md border border-input bg-background text-sm shadow-sm transition-colors placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              value={filter.searchTerm}
              onChange={(e) =>
                setFilter((prev) => ({ ...prev, searchTerm: e.target.value }))
              }
            />
          </div>
          
          {/* Mobile Filter Drawer */}
          <Drawer>
            <DrawerTrigger asChild>
              <Button 
                variant="outline" 
                size="icon" 
                className="relative h-10 w-10 shrink-0"
              >
                <Filter className="h-4 w-4" />
                {activeFilterCount > 0 && (
                  <span className="absolute -top-1 -right-1 flex h-5 w-5 items-center justify-center rounded-full bg-primary text-[10px] font-medium text-primary-foreground">
                    {activeFilterCount}
                  </span>
                )}
              </Button>
            </DrawerTrigger>
            <DrawerContent className="max-h-[85vh]">
              <DrawerHeader className="text-left">
                <DrawerTitle className="text-lg font-semibold">{t("page.filterTitle")}</DrawerTitle>
                <DrawerDescription className="text-sm text-muted-foreground">
                  {t("page.filterDescription")}
                </DrawerDescription>
              </DrawerHeader>
              
              <div className="px-4 py-6 space-y-6 overflow-y-auto">
                {/* Active filters summary */}
                {hasActiveFilters && (
                  <div className="flex items-center justify-between p-3 bg-muted/50 rounded-lg">
                    <span className="text-sm font-medium">
                      {t("page.filtersActive", { count: activeFilterCount })}
                    </span>
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={clearFilters}
                      className="h-7 px-2 text-xs"
                    >
                      {t("page.clearAll")}
                    </Button>
                  </div>
                )}

                {/* Role Filter */}
                <div className="space-y-2">
                  <label className="text-sm font-medium flex items-center gap-2">
                    {t.rich("page.filterByRole", { muted: filterLabelPrefix })}
                    {filter.membershipRole && (
                      <span className="ml-auto text-xs text-muted-foreground">
                        {roleLabel(filter.membershipRole)}
                      </span>
                    )}
                  </label>
                  <Select
                    value={filter.membershipRole || "all"}
                    onValueChange={(value) =>
                      setFilter((prev) => ({
                        ...prev,
                        membershipRole: value === "all" ? "" : (value as MembershipRole),
                      }))
                    }
                  >
                    <SelectTrigger className="w-full h-10">
                      <SelectValue placeholder={t("page.allRoles")} />
                    </SelectTrigger>
                    <SelectContent>
                      {["all", ...membershipRoleEnum.options].map((role) => (
                        <SelectItem key={role} value={role}>
                          <span className="flex items-center gap-2">
                            {role !== "all" && (
                              <span className={`h-2 w-2 rounded-full ${
                                role === "admin" ? "bg-purple-500" : "bg-blue-500"
                              }`} />
                            )}
                            {role === "all" ? t("page.allRoles") : roleLabel(role)}
                          </span>
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>

                {/* Status Filter */}
                <div className="space-y-2">
                  <label className="text-sm font-medium flex items-center gap-2">
                    {t.rich("page.filterByStatus", { muted: filterLabelPrefix })}
                    {filter.status && (
                      <span className="ml-auto text-xs text-muted-foreground">
                        {statusLabel(filter.status)}
                      </span>
                    )}
                  </label>
                  <Select
                    value={filter.status || "all"}
                    onValueChange={(value) =>
                      setFilter((prev) => ({
                        ...prev,
                        status:
                          value === "all"
                            ? ""
                            : (value as
                                | ""
                                | "imported"
                                | "mirroring"
                                | "mirrored"
                                | "failed"
                                | "syncing"
                                | "synced"),
                      }))
                    }
                  >
                    <SelectTrigger className="w-full h-10">
                      <SelectValue placeholder={t("page.allStatuses")} />
                    </SelectTrigger>
                    <SelectContent>
                      {[
                        "all",
                        "imported",
                        "mirroring",
                        "mirrored",
                        "failed",
                        "syncing",
                        "synced",
                      ].map((status) => (
                        <SelectItem key={status} value={status}>
                          <span className="flex items-center gap-2">
                            {status !== "all" && (
                              <span className={`h-2 w-2 rounded-full ${
                                status === "synced" || status === "mirrored" ? "bg-green-500" :
                                status === "failed" ? "bg-red-500" :
                                status === "syncing" || status === "mirroring" ? "bg-blue-500" :
                                "bg-yellow-500"
                              }`} />
                            )}
                            {status === "all" ? t("page.allStatuses") : statusLabel(status)}
                          </span>
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>

                {/* Mirror Options Filter */}
                <div className="space-y-2">
                  <label className="text-sm font-medium flex items-center gap-2">
                    {t.rich("page.filterByMirrorOptions", { muted: filterLabelPrefix })}
                    {filter.hasOverrides && (
                      <span className="ml-auto text-xs text-muted-foreground">
                        {filter.hasOverrides === "overridden" ? t("page.custom") : tCommon("default")}
                      </span>
                    )}
                  </label>
                  <Select
                    value={filter.hasOverrides || "all"}
                    onValueChange={(value) =>
                      setFilter((prev) => ({
                        ...prev,
                        hasOverrides:
                          value === "all" ? "" : (value as "overridden" | "default"),
                      }))
                    }
                  >
                    <SelectTrigger className="w-full h-10">
                      <SelectValue placeholder={t("page.allOrganizations")} />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="all">{t("page.allOrganizations")}</SelectItem>
                      <SelectItem value="overridden">{t("customOptions")}</SelectItem>
                      <SelectItem value="default">{t("page.usingDefaults")}</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
              </div>
              
              <DrawerFooter className="gap-2 px-4 pt-2 pb-4 border-t">
                <DrawerClose asChild>
                  <Button className="w-full" size="sm">
                    {t("page.applyFilters")}
                  </Button>
                </DrawerClose>
                <DrawerClose asChild>
                  <Button variant="outline" className="w-full" size="sm">
                    {tCommon("cancel")}
                  </Button>
                </DrawerClose>
              </DrawerFooter>
            </DrawerContent>
          </Drawer>
          
          <OrganizationsViewToggle view={view} onChange={setView} compact />

          <Button
            variant="outline"
            size="icon"
            onClick={handleRefresh}
            title={t("page.refreshTitle")}
            className="h-10 w-10 shrink-0"
          >
            <RefreshCw className="h-4 w-4" />
          </Button>

          <Button
            asChild
            variant="outline"
            size="icon"
            title={t("page.exportTitle")}
            className="h-10 w-10 shrink-0"
          >
            <a href={withBase("/api/organizations/export")} download>
              <Download className="h-4 w-4" />
            </a>
          </Button>

          <Button
            variant="default"
            size="icon"
            onClick={handleMirrorAllOrgs}
            disabled={isLoading || loadingOrgIds.size > 0}
            title={t("page.mirrorAllTitle")}
            className="h-10 w-10 shrink-0"
          >
            <FlipHorizontal className="h-4 w-4" />
          </Button>
        </div>

        {/* Desktop: Original layout */}
        <div className="hidden lg:flex lg:flex-row lg:items-center lg:gap-4 lg:w-full">
          <div className="relative flex-grow">
            <Search className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground" />
            <input
              type="text"
              placeholder={t("page.searchPlaceholder")}
              className="pl-10 pr-3 h-10 w-full rounded-md border border-input bg-background text-sm shadow-sm transition-colors placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              value={filter.searchTerm}
              onChange={(e) =>
                setFilter((prev) => ({ ...prev, searchTerm: e.target.value }))
              }
            />
          </div>

          {/* Filter controls */}
          <div className="flex items-center gap-2">
            {/* Membership Role Filter */}
            <Select
              value={filter.membershipRole || "all"}
              onValueChange={(value) =>
                setFilter((prev) => ({
                  ...prev,
                  membershipRole: value === "all" ? "" : (value as MembershipRole),
                }))
              }
            >
              <SelectTrigger className="w-auto min-w-[140px] h-10">
                <SelectValue placeholder={t("page.allRoles")} />
              </SelectTrigger>
              <SelectContent>
                {["all", ...membershipRoleEnum.options].map((role) => (
                  <SelectItem key={role} value={role}>
                    <span className="flex items-center gap-2">
                      {role !== "all" && (
                        <span className={`h-2 w-2 rounded-full ${
                          role === "admin" ? "bg-purple-500" : "bg-blue-500"
                        }`} />
                      )}
                      {role === "all" ? t("page.allRoles") : roleLabel(role)}
                    </span>
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>

            {/* Status Filter */}
            <Select
              value={filter.status || "all"}
              onValueChange={(value) =>
                setFilter((prev) => ({
                  ...prev,
                  status:
                    value === "all"
                      ? ""
                      : (value as
                          | ""
                          | "imported"
                          | "mirroring"
                          | "mirrored"
                          | "failed"
                          | "syncing"
                          | "synced"),
                }))
              }
            >
              <SelectTrigger className="w-auto min-w-[140px] h-10">
                <SelectValue placeholder={t("page.allStatuses")} />
              </SelectTrigger>
              <SelectContent>
                {[
                  "all",
                  "imported",
                  "mirroring",
                  "mirrored",
                  "failed",
                  "syncing",
                  "synced",
                ].map((status) => (
                  <SelectItem key={status} value={status}>
                    <span className="flex items-center gap-2">
                      {status !== "all" && (
                        <span className={`h-2 w-2 rounded-full ${
                          status === "synced" || status === "mirrored" ? "bg-green-500" :
                          status === "failed" ? "bg-red-500" :
                          status === "syncing" || status === "mirroring" ? "bg-blue-500" :
                          "bg-yellow-500"
                        }`} />
                      )}
                      {status === "all" ? t("page.allStatuses") : statusLabel(status)}
                    </span>
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>

            {/* Mirror Options Filter */}
            <Select
              value={filter.hasOverrides || "all"}
              onValueChange={(value) =>
                setFilter((prev) => ({
                  ...prev,
                  hasOverrides:
                    value === "all" ? "" : (value as "overridden" | "default"),
                }))
              }
            >
              <SelectTrigger className="w-auto min-w-[170px] h-10">
                <SelectValue placeholder={t("page.allMirrorOptions")} />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">{t("page.allMirrorOptions")}</SelectItem>
                <SelectItem value="overridden">{t("customOptions")}</SelectItem>
                <SelectItem value="default">{t("page.usingDefaults")}</SelectItem>
              </SelectContent>
            </Select>
          </div>

          {/* Action buttons */}
          <div className="flex items-center gap-2 ml-auto">
            <OrganizationsViewToggle view={view} onChange={setView} />

            <Button
              variant="outline"
              size="icon"
              onClick={handleRefresh}
              title={t("page.refreshTitle")}
              className="h-10 w-10"
            >
              <RefreshCw className="h-4 w-4" />
            </Button>

            {/* CSV export of every tracked organization */}
            <Button
              asChild
              variant="outline"
              title={t("page.exportTitle")}
              className="h-10 whitespace-nowrap"
            >
              <a href={withBase("/api/organizations/export")} download>
                <Download className="h-4 w-4 xl:mr-2" />
                <span className="hidden xl:inline">{t("page.exportCsv")}</span>
              </a>
            </Button>

            <Button
              variant="default"
              onClick={handleMirrorAllOrgs}
              disabled={isLoading || loadingOrgIds.size > 0}
              className="h-10 px-4"
            >
              <FlipHorizontal className="h-4 w-4 mr-2" />
              {t("page.mirrorAll")}
            </Button>
          </div>
        </div>
      </div>

      <OrganizationList
        organizations={organizations}
        isLoading={isLoading || (!connected && !hasLoadedRef.current)}
        filter={filter}
        setFilter={setFilter}
        loadingOrgIds={loadingOrgIds}
        onMirror={handleMirrorOrg}
        onSync={handleSyncOrg}
        onIgnore={handleIgnoreOrg}
        onAddOrganization={() => setIsDialogOpen(true)}
        onDelete={handleRequestDeleteOrganization}
        onRefresh={async () => {
          await fetchOrganizations(false);
        }}
        sourceProvider={sourceProvider}
        sourceUrl={sourceUrl}
        sources={sources}
        view={view}
      />

      <AddOrganizationDialog
        onAddOrganization={handleAddOrganization}
        isDialogOpen={isDialogOpen}
        setIsDialogOpen={setIsDialogOpen}
        sourceProvider={sourceProvider}
        sourceUrl={sourceUrl}
        sources={sources}
      />

      <Dialog open={isDuplicateOrgDialogOpen} onOpenChange={(open) => {
        if (!open) {
          handleCancelDuplicateOrganization();
        }
      }}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t("page.duplicateTitle")}</DialogTitle>
            <DialogDescription>
              {t("page.duplicateDescription", {
                name: duplicateOrgCandidate?.org ?? t("page.thisOrganization"),
              })}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={handleCancelDuplicateOrganization} disabled={isProcessingDuplicateOrg}>
              {tCommon("cancel")}
            </Button>
            <Button onClick={handleConfirmDuplicateOrganization} disabled={isProcessingDuplicateOrg}>
              {isProcessingDuplicateOrg ? (
                <LoaderCircle className="h-4 w-4 animate-spin" />
              ) : (
                tCommon("continue")
              )}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={isDeleteOrgDialogOpen} onOpenChange={(open) => {
        if (!open) {
          setIsDeleteOrgDialogOpen(false);
          setOrgToDelete(null);
        }
      }}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t("page.deleteTitle")}</DialogTitle>
            <DialogDescription>
              {t("page.deleteDescription", { name: orgToDelete?.name ?? t("page.thisOrganization") })}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => {
              setIsDeleteOrgDialogOpen(false);
              setOrgToDelete(null);
            }} disabled={isDeletingOrg}>
              {tCommon("cancel")}
            </Button>
            <Button variant="destructive" onClick={handleDeleteOrganization} disabled={isDeletingOrg}>
              {isDeletingOrg ? (
                <LoaderCircle className="h-4 w-4 animate-spin" />
              ) : (
                <span className="flex items-center gap-2">
                  <Trash2 className="h-4 w-4" />
                  {tCommon("delete")}
                </span>
              )}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

/**
 * Cards or list switch for the Organizations page (#428). A segmented
 * pair of icon buttons so it sits next to the other toolbar icons. The
 * compact form is one button that flips to the other view, for the
 * narrow toolbar where every icon costs search box width.
 */
function OrganizationsViewToggle({
  view,
  onChange,
  compact = false,
}: {
  view: OrganizationsViewMode;
  onChange: (next: OrganizationsViewMode) => void;
  compact?: boolean;
}) {
  const t = useTranslations("organizations.page");
  const options: { value: OrganizationsViewMode; Icon: typeof LayoutGrid }[] = [
    { value: "cards", Icon: LayoutGrid },
    { value: "list", Icon: List },
  ];
  if (compact) {
    const next = options.find((option) => option.value !== view) ?? options[0];
    return (
      <Button
        type="button"
        variant="outline"
        size="icon"
        onClick={() => onChange(next.value)}
        title={t("switchView", { view: next.value })}
        aria-label={t("switchView", { view: next.value })}
        className="h-10 w-10 shrink-0"
        data-testid="organizations-view-toggle"
      >
        <next.Icon className="h-4 w-4" />
      </Button>
    );
  }
  return (
    <div
      role="radiogroup"
      aria-label={t("viewGroup")}
      className="flex items-center h-10 rounded-md border border-input bg-background shrink-0"
      data-testid="organizations-view-toggle"
    >
      {options.map(({ value, Icon }, index) => (
        <Button
          key={value}
          type="button"
          variant="ghost"
          size="icon"
          role="radio"
          aria-checked={view === value}
          aria-label={t("viewName", { view: value })}
          title={t("viewName", { view: value })}
          data-state={view === value ? "on" : "off"}
          onClick={() => onChange(value)}
          className={cn(
            "h-full w-10 rounded-none",
            index === 0 ? "rounded-l-md" : "rounded-r-md border-l border-input",
            view === value
              ? "bg-muted text-foreground hover:bg-muted"
              : "text-muted-foreground hover:text-foreground"
          )}
        >
          <Icon className="h-4 w-4" />
        </Button>
      ))}
    </div>
  );
}

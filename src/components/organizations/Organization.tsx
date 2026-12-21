import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslations } from "use-intl";
import { Button } from "@/components/ui/button";
import { LoaderCircle, Trash2 } from "lucide-react";
import type { MirrorJob, Organization } from "@/lib/db/schema";
import { OrganizationList } from "./OrganizationsList";
import AddOrganizationDialog from "./AddOrganizationDialog";
import { useAuth } from "@/hooks/useAuth";
import { apiRequest, showErrorToast } from "@/lib/utils";
import { readPageCache, writePageCache } from "@/lib/page-cache";
import type {
  AddOrganizationApiRequest,
  AddOrganizationApiResponse,
  MembershipRole,
  OrganizationsApiResponse,
} from "@/types/organizations";
import type { MirrorOrgRequest, MirrorOrgResponse } from "@/types/mirror";
import type { SyncOrgRequest, SyncOrgResponse } from "@/types/sync";
import type { SourceProviderKind } from "@/lib/source-providers/kinds";
import { useLiveUpdates } from "@/hooks/useLiveUpdates";
import { useFilterParams } from "@/hooks/useFilterParams";
import { toast } from "sonner";
import { invalidateConfigCache, useConfigStatus } from "@/hooks/useConfigStatus";
import { useNavigation } from "@/components/layout/MainLayout";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";

export function Organization() {
  const t = useTranslations("organizations");
  const tCommon = useTranslations("common");
  const { user } = useAuth();
  // What this page showed last time in this tab, shown again while it refreshes.
  const [cached] = useState(() => readPageCache<Organization[]>(user?.id, "organizations"));
  const [organizations, setOrganizations] = useState<Organization[]>(cached ?? []);
  const [isLoading, setIsLoading] = useState<boolean>(!cached);
  // True once there are organizations to show, from the cache or a fetch.
  const hasLoadedRef = useRef(!!cached);
  const [isDialogOpen, setIsDialogOpen] = useState<boolean>(false);
  const { sourceProvider, sourceUrl, sources } = useConfigStatus();
  const { navigationKey } = useNavigation();
  const { filter, setFilter } = useFilterParams({
    searchTerm: "",
    membershipRole: "",
    status: "",
    hasOverrides: "",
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

  const { connected } = useLiveUpdates({
    userId: user?.id,
    refresh: () => fetchOrganizations(true),
    onEvent: handleNewMessage,
  });

  /** Mirrors one organization, or every new one the list shows. */
  const handleMirror = async (orgIds: string[]) => {
    if (!user?.id || orgIds.length === 0) return;
    setLoadingOrgIds((prev) => new Set([...prev, ...orgIds]));
    try {
      const reqPayload: MirrorOrgRequest = {
        userId: user.id,
        organizationIds: orgIds,
      };

      const response = await apiRequest<MirrorOrgResponse>("/job/mirror-org", {
        method: "POST",
        data: reqPayload,
      });

      if (response.success) {
        // The server leaves out the ones it cannot mirror, so count what it took.
        const started = response.organizations;
        toast.success(
          started.length === 1
            ? t("page.mirrorStarted", { name: started[0].name })
            : t("page.mirrorAllStarted", { count: started.length })
        );
        setOrganizations((prevOrgs) => prevOrgs.map((org) => started.find((o) => o.id === org.id) ?? org));

        // Refresh organization data to get updated repository breakdown
        // Use a small delay to allow the backend to process the mirroring request
        setTimeout(() => {
          fetchOrganizations(true);
        }, 1000);
      } else {
        showErrorToast(response.error || t("page.mirrorFailed"), toast);
      }
    } catch (error) {
      showErrorToast(error, toast);
    } finally {
      setLoadingOrgIds((prev) => new Set([...prev].filter((id) => !orgIds.includes(id))));
    }
  };

  // Re-sync an organization that is already mirrored: the Mirror button only
  // covers the first run, so this is the by-hand refresh (#429).
  const handleSyncOrg = async (orgId: string) => {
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

        // Show the spinner right away; the row settles once the run reports back.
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

  const handleIgnoreOrg = async (orgId: string, ignore: boolean) => {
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
        await fetchOrganizations(true);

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
    } catch {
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
        await fetchOrganizations(true);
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

  return (
    <div className="flex flex-col gap-4">
      <OrganizationList
        organizations={organizations}
        isLoading={isLoading || (!connected && !hasLoadedRef.current)}
        filter={filter}
        setFilter={setFilter}
        loadingOrgIds={loadingOrgIds}
        onMirror={handleMirror}
        onSync={handleSyncOrg}
        onIgnore={handleIgnoreOrg}
        onDelete={handleRequestDeleteOrganization}
        onAdd={() => setIsDialogOpen(true)}
        // In the background: a changed row should not blank the list.
        onRefresh={() => fetchOrganizations(true)}
        sourceProvider={sourceProvider}
        sourceUrl={sourceUrl}
        sources={sources}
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

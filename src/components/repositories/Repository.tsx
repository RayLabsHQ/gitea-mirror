import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useTranslations } from "use-intl";
import RepositoryTable, { REPOSITORY_SORT_OPTIONS } from "./RepositoryTable";
import type { MirrorJob, Repository } from "@/lib/db/schema";
import { useAuth } from "@/hooks/useAuth";
import {
  type AddRepositoriesApiRequest,
  type AddRepositoriesApiResponse,
  type RepositoryApiResponse,
} from "@/types/Repository";
import type { FilterParams } from "@/types/filter";
import { apiRequest, showErrorToast } from "@/lib/utils";
import {
  REPOSITORY_FILTER_STATUSES,
  countStatuses,
  displayStatus,
  isStatusFilterActive,
} from "@/lib/repository-status-filter";
import { readPageCache, writePageCache } from "@/lib/page-cache";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "../ui/select";
import { Button } from "@/components/ui/button";
import { Search, RefreshCw, FlipHorizontal, RotateCcw, X, Filter, Ban, Check, LoaderCircle, Trash2, Download } from "lucide-react";
import type { MirrorRepoRequest, MirrorRepoResponse } from "@/types/mirror";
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
import { useSSE } from "@/hooks/useSEE";
import { useFilterParams } from "@/hooks/useFilterParams";
import { toast } from "sonner";
import type { SyncRepoRequest, SyncRepoResponse } from "@/types/sync";
import {
  OwnerCombobox,
  OrganizationCombobox,
  DestinationCombobox,
} from "./RepositoryComboboxes";
import { StatusFilter, useStatusFilterSummary } from "./StatusFilter";
import type { RetryRepoRequest, RetryRepoResponse } from "@/types/retry";
import type { ResetMetadataRequest, ResetMetadataResponse } from "@/types/reset-metadata";
import AddRepositoryDialog from "./AddRepositoryDialog";

import { useLiveRefresh } from "@/hooks/useLiveRefresh";
import { usePageInFocus } from "@/hooks/usePageInFocus";
import { useConfigStatus } from "@/hooks/useConfigStatus";
import { useNavigation } from "@/components/layout/MainLayout";
import { withBase } from "@/lib/base-path";
import { getRepositorySource, normalizeSourceUrl } from "@/lib/source-providers/kinds";
import { compareNames } from "@/lib/utils/compare-names";
import { exceedsStarredSizeLimit } from "@/lib/utils/starred-size-limit";

/** The dimmed "By" in the filter drawer's labels. */
const muted = (chunks: ReactNode) => <span className="text-muted-foreground">{chunks}</span>;

const NO_QUEUE: ReadonlySet<string> = new Set();
/** How often the queue is read while repositories wait or run (#733). */
const QUEUE_POLL_MS = 3000;
/** How long after starting a batch the queue is read even before anything shows as running. */
const QUEUE_WATCH_MS = 15_000;

type RepositoriesPageCache = {
  repositories: Repository[];
  organizationDestinations: Record<string, string>;
  destinationOwners: Record<string, string>;
};

export default function Repository() {
  const t = useTranslations("repositories.page");
  const tFilter = useTranslations("repositories.filter");
  const tActions = useTranslations("repositories.actions");
  const tCommon = useTranslations("common");
  const statusFilterSummary = useStatusFilterSummary();
  const { user } = useAuth();
  // What this page showed last time in this tab, shown again while it refreshes.
  const [cached] = useState(() => readPageCache<RepositoriesPageCache>(user?.id, "repositories"));
  const [repositories, setRepositories] = useState<Repository[]>(cached?.repositories ?? []);
  // Repositories waiting in a batch (#733), and until when to ask for them
  // after starting one: the batch fills the queue just after answering.
  const [queuedIds, setQueuedIds] = useState<ReadonlySet<string>>(NO_QUEUE);
  const [queueWatchUntil, setQueueWatchUntil] = useState(0);
  // Organization name -> its destination override, from the list response.
  // Kept beside the rows rather than on them: the action endpoints return the
  // repositories row alone, and replacing a row would drop the field (#416).
  const [organizationDestinations, setOrganizationDestinations] = useState<
    Record<string, string>
  >(cached?.organizationDestinations ?? {});
  // Repository id -> the destination owner/org the mirror will really use.
  const [destinationOwners, setDestinationOwners] = useState<
    Record<string, string>
  >(cached?.destinationOwners ?? {});
  const [isInitialLoading, setIsInitialLoading] = useState(!cached);
  // True once there are rows to show, from the cache or a fetch.
  const hasLoadedRef = useRef(!!cached);
  const { registerRefreshCallback } = useLiveRefresh();
  const { isGitHubConfigured, hasAnySource, autoMirrorStarred, starredMaxSizeMb, githubOwner, sources } = useConfigStatus();
  const { navigationKey } = useNavigation();
  const { filter, setFilter } = useFilterParams({
    searchTerm: "",
    status: "",
    organization: "",
    destinationOrganization: "",
    owner: "",
    sort: "imported-desc",
  });
  const [isDialogOpen, setIsDialogOpen] = useState<boolean>(false);
  const [selectedRepoIds, setSelectedRepoIds] = useState<Set<string>>(new Set());

  // Read organization filter from URL when component mounts
  useEffect(() => {
    const urlParams = new URLSearchParams(window.location.search);
    const orgParam = urlParams.get("organization");

    if (orgParam) {
      setFilter((prev) => ({ ...prev, organization: orgParam }));
    }
  }, [setFilter]);

  const [loadingRepoIds, setLoadingRepoIds] = useState<Set<string>>(new Set()); // this is used when the api actions are performed
  const [duplicateRepoCandidate, setDuplicateRepoCandidate] = useState<{
    owner: string;
    repo: string;
  } | null>(null);
  const [isDuplicateRepoDialogOpen, setIsDuplicateRepoDialogOpen] = useState(false);
  const [isProcessingDuplicateRepo, setIsProcessingDuplicateRepo] = useState(false);
  const [repoToDelete, setRepoToDelete] = useState<Repository | null>(null);
  const [isDeleteRepoDialogOpen, setIsDeleteRepoDialogOpen] = useState(false);
  const [isDeletingRepo, setIsDeletingRepo] = useState(false);
  const [isBulkDeleteDialogOpen, setIsBulkDeleteDialogOpen] = useState(false);
  const [isDeletingBulk, setIsDeletingBulk] = useState(false);

  // Create a stable callback using useCallback
  const handleNewMessage = useCallback((data: MirrorJob) => {
    // A "warning" entry is an activity alert, never a repository status.
    const status = data.status;
    if (status === "warning") return;
    if (data.repositoryId) {
      setRepositories((prevRepos) =>
        prevRepos.map((repo) =>
          repo.id === data.repositoryId
            ? { ...repo, status, details: data.details }
            : repo
        )
      );
    }
  }, []);

  // Use the SSE hook
  const { connected } = useSSE({
    userId: user?.id,
    onMessage: handleNewMessage,
  });

  const isPageInFocus = usePageInFocus();
  const fetchQueue = useCallback(async () => {
    try {
      const response = await apiRequest<{ success: boolean; queued?: Array<{ id: string }> }>(
        "/repositories/queue",
        { method: "GET" }
      );
      if (!response.success) return;
      const next = new Set((response.queued ?? []).map((entry) => entry.id));
      // The same set keeps its identity, so the table does not re-render.
      setQueuedIds((prev) =>
        prev.size === next.size && [...next].every((id) => prev.has(id)) ? prev : next.size ? next : NO_QUEUE
      );
    } catch {
      // The queue is a hint; the rows still show syncing and synced.
    }
  }, []);

  const watchQueue = () => setQueueWatchUntil(Date.now() + QUEUE_WATCH_MS);

  // Read while anything waits or runs, and for a while after starting a
  // batch; a scheduled run shows up as rows turning syncing over SSE.
  const queueBusy =
    queuedIds.size > 0 || repositories.some((repo) => repo.status === "syncing" || repo.status === "mirroring");
  const queueBusyRef = useRef(queueBusy);
  queueBusyRef.current = queueBusy;
  useEffect(() => {
    if (!user?.id || !isPageInFocus) return;
    void fetchQueue();
    if (!queueBusy && Date.now() >= queueWatchUntil) return;
    const timer = setInterval(() => {
      if (!queueBusyRef.current && Date.now() >= queueWatchUntil) {
        clearInterval(timer);
        void fetchQueue();
        return;
      }
      void fetchQueue();
    }, QUEUE_POLL_MS);
    return () => clearInterval(timer);
  }, [user?.id, isPageInFocus, queueBusy, queueWatchUntil, fetchQueue]);

  const fetchRepositories = useCallback(async (isLiveRefresh = false) => {
    if (!user?.id) return;

    // Don't fetch repositories if no source exists at all (public-only
    // sources count) or while the config is still loading.
    if (!isGitHubConfigured && !hasAnySource) {
      setIsInitialLoading(false);
      return false;
    }

    try {
      // Set appropriate loading state based on refresh type
      if (!isLiveRefresh) {
        setIsInitialLoading(true);
      }

      const response = await apiRequest<RepositoryApiResponse>(
        `/github/repositories?userId=${user.id}`,
        {
          method: "GET",
        }
      );

      if (response.success) {
        hasLoadedRef.current = true;
        setRepositories(response.repositories);
        setOrganizationDestinations(response.organizationDestinations ?? {});
        setDestinationOwners(response.destinationOwners ?? {});
        return true;
      } else {
        // Only show error toast for manual refreshes to avoid spam during live updates
        if (!isLiveRefresh) {
          showErrorToast(response.error || t("fetchFailed"), toast);
        }
        return false;
      }
    } catch (error) {
      // Only show error toast for manual refreshes to avoid spam during live updates
      if (!isLiveRefresh) {
        showErrorToast(error, toast);
      }
      return false;
    } finally {
      if (!isLiveRefresh) {
        setIsInitialLoading(false);
      }
    }
  }, [user?.id, isGitHubConfigured, hasAnySource, t]); // Only depend on user.id, not entire user object

  useEffect(() => {
    // With rows from the last visit on screen, refresh them in the background
    // instead of going back to the skeleton.
    const showingRows = hasLoadedRef.current;
    if (!showingRows) setIsInitialLoading(true);
    fetchRepositories(showingRows);
  }, [fetchRepositories, navigationKey]); // Include navigationKey to trigger on navigation

  useEffect(() => {
    if (!hasLoadedRef.current) return;
    writePageCache<RepositoriesPageCache>(user?.id, "repositories", {
      repositories,
      organizationDestinations,
      destinationOwners,
    });
  }, [user?.id, repositories, organizationDestinations, destinationOwners]);

  // Register with global live refresh system
  useEffect(() => {
    // Only register for live refresh when a source can own repositories
    if (!isGitHubConfigured && !hasAnySource) {
      return;
    }

    const unregister = registerRefreshCallback(() => {
      fetchRepositories(true); // Live refresh
    });

    return unregister;
  }, [registerRefreshCallback, fetchRepositories, isGitHubConfigured, hasAnySource]);

  const handleRefresh = async () => {
    const success = await fetchRepositories(false); // Manual refresh, show loading skeleton
    if (success) {
      toast.success(t("refreshed"));
    }
  };

  const handleMirrorRepo = async ({ repoId }: { repoId: string }) => {
    try {
      if (!user || !user.id) {
        return;
      }

      setLoadingRepoIds((prev) => new Set(prev).add(repoId));

      const reqPayload: MirrorRepoRequest = {
        userId: user.id,
        repositoryIds: [repoId],
      };

      const response = await apiRequest<MirrorRepoResponse>(
        "/job/mirror-repo",
        {
          method: "POST",
          data: reqPayload,
        }
      );

      if (response.success) {
        const repo = repositories.find(r => r.id === repoId);
        const repoName = repo?.fullName || t("repositoryWithId", { id: repoId });
        toast.success(t("mirrorStarted", { name: repoName }));
        watchQueue();
        setRepositories((prevRepos) =>
          prevRepos.map((repo) => {
            const updated = response.repositories.find((r) => r.id === repo.id);
            return updated ? updated : repo;
          })
        );
      } else {
        showErrorToast(response.error || t("mirrorStartFailed"), toast);
      }
    } catch (error) {
      showErrorToast(error, toast);
    } finally {
      setLoadingRepoIds((prev) => {
        const newSet = new Set(prev);
        newSet.delete(repoId);
        return newSet;
      });
    }
  };

  const usernameBySourceId = useMemo(
    () => new Map(sources.map((source) => [source.id, source.username.toLowerCase()])),
    [sources]
  );

  // Mirrors the scheduler's starred classification: a starred repo counts as
  // "own" when its owner matches the username of the repository's own source
  // (falling back to the configured owner only when no source resolves).
  const sourceOwnerOf = useCallback(
    (repo: Repository): string => {
      const byId = repo.sourceId ? usernameBySourceId.get(repo.sourceId) : undefined;
      if (byId !== undefined) return byId;
      const repoSource = getRepositorySource({ sourceProvider: repo.sourceProvider, sourceUrl: repo.sourceUrl });
      const matched = sources.find(
        (source) => source.provider === repoSource.provider && normalizeSourceUrl(source.url, source.provider) === repoSource.url
      );
      return matched?.username.toLowerCase() ?? githubOwner.toLowerCase();
    },
    [usernameBySourceId, sources, githubOwner]
  );

  const handleMirrorAllRepos = async () => {
    try {
      if (!user || !user.id || repositories.length === 0) {
        return;
      }

      // Filter out repositories that are already mirroring, mirrored, or ignored
      const eligibleRepos = repositories.filter(
        (repo) =>
          repo.status !== "mirroring" &&
          repo.status !== "mirrored" &&
          repo.status !== "ignored" && // Skip ignored repositories
          repo.id &&
          // Skip starred repos from other owners when autoMirrorStarred is
          // disabled, or when they are above the starred size limit (#637)
          !(
            repo.isStarred &&
            repo.owner.toLowerCase() !== sourceOwnerOf(repo) &&
            (!autoMirrorStarred || exceedsStarredSizeLimit(repo, starredMaxSizeMb))
          )
      );

      if (eligibleRepos.length === 0) {
        toast.info(t("noEligibleMirror"));
        return;
      }

      // Get all repository IDs
      const repoIds = eligibleRepos.map((repo) => repo.id as string);

      // Set loading state for all repositories being mirrored
      setLoadingRepoIds((prev) => {
        const newSet = new Set(prev);
        repoIds.forEach((id) => newSet.add(id));
        return newSet;
      });

      const reqPayload: MirrorRepoRequest = {
        userId: user.id,
        repositoryIds: repoIds,
      };

      const response = await apiRequest<MirrorRepoResponse>(
        "/job/mirror-repo",
        {
          method: "POST",
          data: reqPayload,
        }
      );

      if (response.success) {
        toast.success(t("mirrorStartedCount", { count: repoIds.length }));
        watchQueue();
        setRepositories((prevRepos) =>
          prevRepos.map((repo) => {
            const updated = response.repositories.find((r) => r.id === repo.id);
            return updated ? updated : repo;
          })
        );
      } else {
        showErrorToast(response.error || t("mirrorJobsFailed"), toast);
      }
    } catch (error) {
      showErrorToast(error, toast);
    } finally {
      // Reset loading states - we'll let the SSE updates handle status changes
      setLoadingRepoIds(new Set());
    }
  };

  // Bulk action handlers
  const handleBulkMirror = async () => {
    if (selectedRepoIds.size === 0) return;
    
    const selectedRepos = repositories.filter(repo => repo.id && selectedRepoIds.has(repo.id));
    const eligibleRepos = selectedRepos.filter(
      repo => repo.status === "imported" || repo.status === "failed" || repo.status === "pending-approval"
    );

    if (eligibleRepos.length === 0) {
      toast.info(t("noEligibleMirrorSelection"));
      return;
    }

    const repoIds = eligibleRepos.map(repo => repo.id as string);

    setLoadingRepoIds(prev => {
      const newSet = new Set(prev);
      repoIds.forEach(id => newSet.add(id));
      return newSet;
    });

    try {
      const response = await apiRequest<MirrorRepoResponse>("/job/mirror-repo", {
        method: "POST",
        data: { userId: user?.id, repositoryIds: repoIds }
      });

      if (response.success) {
        toast.success(t("mirrorStartedCount", { count: repoIds.length }));
        watchQueue();
        setRepositories(prevRepos =>
          prevRepos.map(repo => {
            const updated = response.repositories.find(r => r.id === repo.id);
            return updated ? updated : repo;
          })
        );
        setSelectedRepoIds(new Set());
      } else {
        showErrorToast(response.error || t("mirrorJobsFailed"), toast);
      }
    } catch (error) {
      showErrorToast(error, toast);
    } finally {
      setLoadingRepoIds(new Set());
    }
  };

  const handleBulkSync = async () => {
    if (selectedRepoIds.size === 0) return;
    
    const selectedRepos = repositories.filter(repo => repo.id && selectedRepoIds.has(repo.id));
    const eligibleRepos = selectedRepos.filter(
      repo => ["mirrored", "synced", "archived"].includes(repo.status)
    );

    if (eligibleRepos.length === 0) {
      toast.info(t("noEligibleSyncSelection"));
      return;
    }

    const repoIds = eligibleRepos.map(repo => repo.id as string);
    
    setLoadingRepoIds(prev => {
      const newSet = new Set(prev);
      repoIds.forEach(id => newSet.add(id));
      return newSet;
    });

    try {
      const response = await apiRequest<SyncRepoResponse>("/job/sync-repo", {
        method: "POST",
        data: { userId: user?.id, repositoryIds: repoIds }
      });

      if (response.success) {
        toast.success(t("syncStartedCount", { count: repoIds.length }));
        watchQueue();
        setRepositories(prevRepos =>
          prevRepos.map(repo => {
            const updated = response.repositories.find(r => r.id === repo.id);
            return updated ? updated : repo;
          })
        );
        setSelectedRepoIds(new Set());
      } else {
        showErrorToast(response.error || t("syncJobsFailed"), toast);
      }
    } catch (error) {
      showErrorToast(error, toast);
    } finally {
      setLoadingRepoIds(new Set());
    }
  };

  const handleBulkRerunMetadata = async () => {
    if (selectedRepoIds.size === 0) return;

    const selectedRepos = repositories.filter(repo => repo.id && selectedRepoIds.has(repo.id));
    const eligibleRepos = selectedRepos.filter(
      repo => ["mirrored", "synced", "archived"].includes(repo.status)
    );

    if (eligibleRepos.length === 0) {
      toast.info(t("noEligibleMetadataSelection"));
      return;
    }

    const repoIds = eligibleRepos.map(repo => repo.id as string);

    setLoadingRepoIds(prev => {
      const newSet = new Set(prev);
      repoIds.forEach(id => newSet.add(id));
      return newSet;
    });

    try {
      const resetPayload: ResetMetadataRequest = {
        userId: user?.id || "",
        repositoryIds: repoIds,
      };

      const resetResponse = await apiRequest<ResetMetadataResponse>("/job/reset-metadata", {
        method: "POST",
        data: resetPayload,
      });

      if (!resetResponse.success) {
        showErrorToast(resetResponse.error || t("resetMetadataFailed"), toast);
        return;
      }

      const syncResponse = await apiRequest<SyncRepoResponse>("/job/sync-repo", {
        method: "POST",
        data: { userId: user?.id, repositoryIds: repoIds },
      });

      if (syncResponse.success) {
        toast.success(t("metadataRerunCount", { count: repoIds.length }));
        watchQueue();
        setRepositories(prevRepos =>
          prevRepos.map(repo => {
            const updated = syncResponse.repositories.find(r => r.id === repo.id);
            return updated ? updated : repo;
          })
        );
        setSelectedRepoIds(new Set());
      } else {
        showErrorToast(syncResponse.error || t("metadataResyncFailed"), toast);
      }
    } catch (error) {
      showErrorToast(error, toast);
    } finally {
      setLoadingRepoIds(new Set());
    }
  };

  const handleBulkRetry = async () => {
    if (selectedRepoIds.size === 0) return;
    
    const selectedRepos = repositories.filter(repo => repo.id && selectedRepoIds.has(repo.id));
    const eligibleRepos = selectedRepos.filter(repo => repo.status === "failed");

    if (eligibleRepos.length === 0) {
      toast.info(t("noFailedSelection"));
      return;
    }

    const repoIds = eligibleRepos.map(repo => repo.id as string);
    
    setLoadingRepoIds(prev => {
      const newSet = new Set(prev);
      repoIds.forEach(id => newSet.add(id));
      return newSet;
    });

    try {
      const response = await apiRequest<RetryRepoResponse>("/job/retry-repo", {
        method: "POST",
        data: { userId: user?.id, repositoryIds: repoIds }
      });

      if (response.success) {
        toast.success(t("retryingCount", { count: repoIds.length }));
        watchQueue();
        setRepositories(prevRepos =>
          prevRepos.map(repo => {
            const updated = response.repositories.find(r => r.id === repo.id);
            return updated ? updated : repo;
          })
        );
        setSelectedRepoIds(new Set());
      } else {
        showErrorToast(response.error || t("retryJobsFailed"), toast);
      }
    } catch (error) {
      showErrorToast(error, toast);
    } finally {
      setLoadingRepoIds(new Set());
    }
  };

  const handleBulkSkip = async (skip: boolean) => {
    if (selectedRepoIds.size === 0) return;
    
    const selectedRepos = repositories.filter(repo => repo.id && selectedRepoIds.has(repo.id));
    const eligibleRepos = skip 
      ? selectedRepos.filter(repo => 
          repo.status !== "ignored" && 
          repo.status !== "mirroring" && 
          repo.status !== "syncing"
        )
      : selectedRepos.filter(repo => repo.status === "ignored");

    if (eligibleRepos.length === 0) {
      toast.info(skip ? t("noEligibleIgnoreSelection") : t("noEligibleIncludeSelection"));
      return;
    }

    const repoIds = eligibleRepos.map(repo => repo.id as string);
    
    setLoadingRepoIds(prev => {
      const newSet = new Set(prev);
      repoIds.forEach(id => newSet.add(id));
      return newSet;
    });

    try {
      // Update each repository's status
      const newStatus = skip ? "ignored" : "imported";
      const promises = repoIds.map(repoId => 
        apiRequest<{ success: boolean; repository?: Repository; error?: string }>(
          `/repositories/${repoId}/status`,
          {
            method: "PATCH",
            data: { status: newStatus, userId: user?.id },
          }
        )
      );
      
      const results = await Promise.allSettled(promises);
      const successCount = results.filter(r => r.status === "fulfilled" && (r.value as any).success).length;
      
      if (successCount > 0) {
        toast.success(
          skip ? t("ignoredCount", { count: successCount }) : t("includedCount", { count: successCount })
        );
        
        // Update local state for successful updates
        const successfulRepoIds = new Set<string>();
        results.forEach((result, index) => {
          if (result.status === "fulfilled" && (result.value as any).success) {
            successfulRepoIds.add(repoIds[index]);
          }
        });
        
        setRepositories(prevRepos =>
          prevRepos.map(repo => {
            if (repo.id && successfulRepoIds.has(repo.id)) {
              return { ...repo, status: newStatus as any };
            }
            return repo;
          })
        );
        
        setSelectedRepoIds(new Set());
      }
      
      if (successCount < repoIds.length) {
        const failedCount = repoIds.length - successCount;
        toast.error(
          skip ? t("ignoreFailedCount", { count: failedCount }) : t("includeFailedCount", { count: failedCount })
        );
      }
    } catch (error) {
      showErrorToast(error, toast);
    } finally {
      setLoadingRepoIds(new Set());
    }
  };

  const handleSyncRepo = async ({ repoId }: { repoId: string }) => {
    try {
      if (!user || !user.id) {
        return;
      }

      setLoadingRepoIds((prev) => new Set(prev).add(repoId));

      const reqPayload: SyncRepoRequest = {
        userId: user.id,
        repositoryIds: [repoId],
      };

      const response = await apiRequest<SyncRepoResponse>("/job/sync-repo", {
        method: "POST",
        data: reqPayload,
      });

      if (response.success) {
        const repo = repositories.find(r => r.id === repoId);
        const repoName = repo?.fullName || t("repositoryWithId", { id: repoId });
        toast.success(t("syncStarted", { name: repoName }));
        watchQueue();
        setRepositories((prevRepos) =>
          prevRepos.map((repo) => {
            const updated = response.repositories.find((r) => r.id === repo.id);
            return updated ? updated : repo;
          })
        );
      } else {
        showErrorToast(response.error || t("syncStartFailed"), toast);
      }
    } catch (error) {
      showErrorToast(error, toast);
    } finally {
      setLoadingRepoIds((prev) => {
        const newSet = new Set(prev);
        newSet.delete(repoId);
        return newSet;
      });
    }
  };

  const handleSkipRepo = async ({ repoId, skip }: { repoId: string; skip: boolean }) => {
    try {
      if (!user || !user.id) {
        return;
      }

      // Check if repository is currently being processed
      const repo = repositories.find(r => r.id === repoId);
      if (skip && repo && (repo.status === "mirroring" || repo.status === "syncing")) {
        toast.warning(t("cannotSkipBusy"));
        return;
      }

      // Set loading state
      setLoadingRepoIds(prev => {
        const newSet = new Set(prev);
        newSet.add(repoId);
        return newSet;
      });

      const newStatus = skip ? "ignored" : "imported";
      
      // Update repository status via API
      const response = await apiRequest<{ success: boolean; repository?: Repository; error?: string }>(
        `/repositories/${repoId}/status`,
        {
          method: "PATCH",
          data: { status: newStatus, userId: user.id },
        }
      );

      if (response.success && response.repository) {
        toast.success(skip ? t("repoIgnored") : t("repoIncluded"));
        setRepositories(prevRepos =>
          prevRepos.map(repo =>
            repo.id === repoId ? response.repository! : repo
          )
        );
      } else {
        showErrorToast(response.error || (skip ? t("ignoreFailed") : t("includeFailed")), toast);
      }
    } catch (error) {
      showErrorToast(error, toast);
    } finally {
      setLoadingRepoIds(prev => {
        const newSet = new Set(prev);
        newSet.delete(repoId);
        return newSet;
      });
    }
  };

  const handleRetryRepoAction = async ({ repoId }: { repoId: string }) => {
    try {
      if (!user || !user.id) {
        return;
      }

      setLoadingRepoIds((prev) => new Set(prev).add(repoId));

      const reqPayload: RetryRepoRequest = {
        userId: user.id,
        repositoryIds: [repoId],
      };

      const response = await apiRequest<RetryRepoResponse>("/job/retry-repo", {
        method: "POST",
        data: reqPayload,
      });

      if (response.success) {
        const repo = repositories.find(r => r.id === repoId);
        const repoName = repo?.fullName || t("repositoryWithId", { id: repoId });
        toast.success(t("retryingJob", { name: repoName }));
        watchQueue();
        setRepositories((prevRepos) =>
          prevRepos.map((repo) => {
            const updated = response.repositories.find((r) => r.id === repo.id);
            return updated ? updated : repo;
          })
        );
      } else {
        showErrorToast(response.error || t("retryJobFailed"), toast);
      }
    } catch (error) {
      showErrorToast(error, toast);
    } finally {
      setLoadingRepoIds((prev) => {
        const newSet = new Set(prev);
        newSet.delete(repoId);
        return newSet;
      });
    }
  };

  const handleApproveSyncAction = async ({ repoId }: { repoId: string }) => {
    try {
      if (!user || !user.id) return;
      setLoadingRepoIds((prev) => new Set(prev).add(repoId));

      const response = await apiRequest<{
        success: boolean;
        message?: string;
        error?: string;
        repositories: Repository[];
      }>("/job/approve-sync", {
        method: "POST",
        data: { repositoryIds: [repoId], action: "approve" },
      });

      if (response.success) {
        toast.success(t("syncApproved"));
        watchQueue();
        setRepositories((prevRepos) =>
          prevRepos.map((repo) => {
            const updated = response.repositories.find((r) => r.id === repo.id);
            return updated ? updated : repo;
          }),
        );
      } else {
        showErrorToast(response.error || t("approveFailed"), toast);
      }
    } catch (error) {
      showErrorToast(error, toast);
    } finally {
      setLoadingRepoIds((prev) => {
        const newSet = new Set(prev);
        newSet.delete(repoId);
        return newSet;
      });
    }
  };

  const handleDismissSyncAction = async ({ repoId }: { repoId: string }) => {
    try {
      if (!user || !user.id) return;
      setLoadingRepoIds((prev) => new Set(prev).add(repoId));

      const response = await apiRequest<{
        success: boolean;
        message?: string;
        error?: string;
        repositories: Repository[];
      }>("/job/approve-sync", {
        method: "POST",
        data: { repositoryIds: [repoId], action: "dismiss" },
      });

      if (response.success) {
        toast.success(t("alertDismissed"));
        setRepositories((prevRepos) =>
          prevRepos.map((repo) => {
            const updated = response.repositories.find((r) => r.id === repo.id);
            return updated ? updated : repo;
          }),
        );
      } else {
        showErrorToast(response.error || t("dismissFailed"), toast);
      }
    } catch (error) {
      showErrorToast(error, toast);
    } finally {
      setLoadingRepoIds((prev) => {
        const newSet = new Set(prev);
        newSet.delete(repoId);
        return newSet;
      });
    }
  };

  const handleAddRepository = async ({
    repo,
    owner,
    force = false,
    destinationOrg,
    host,
    path,
  }: {
    repo: string;
    owner: string;
    force?: boolean;
    destinationOrg?: string;
    host?: string;
    path?: string[];
  }) => {
    if (!user || !user.id) {
      return;
    }

    const trimmedRepo = repo.trim();
    const trimmedOwner = owner.trim();

    if (!trimmedRepo || !trimmedOwner) {
      toast.error(t("missingOwnerRepo"));
      throw new Error(t("invalidRepoDetails"));
    }

    const normalizedFullName = `${trimmedOwner}/${trimmedRepo}`.toLowerCase();

    if (!force) {
      const duplicateRepo = repositories.find(
        (existing) => existing.normalizedFullName?.toLowerCase() === normalizedFullName
      );

      if (duplicateRepo) {
        toast.warning(t("alreadyExistsToast"));
        setDuplicateRepoCandidate({ repo: trimmedRepo, owner: trimmedOwner });
        setIsDuplicateRepoDialogOpen(true);
        throw new Error(t("alreadyExistsError"));
      }
    }

    try {
      const reqPayload: AddRepositoriesApiRequest = {
        userId: user.id,
        repo: trimmedRepo,
        owner: trimmedOwner,
        force,
        ...(destinationOrg ? { destinationOrg } : {}),
        ...(host ? { host } : {}),
        ...(path && path.length > 0 ? { path } : {}),
      };

      const response = await apiRequest<AddRepositoriesApiResponse>(
        "/sync/repository",
        {
          method: "POST",
          data: reqPayload,
        }
      );

      if (response.success) {
        const message = force ? t("metadataRefreshed") : t("added");
        toast.success(message);

        await fetchRepositories(false);

        setFilter((prev) => ({
          ...prev,
          searchTerm: trimmedRepo,
        }));

        if (force) {
          setDuplicateRepoCandidate(null);
          setIsDuplicateRepoDialogOpen(false);
        }
      } else {
        showErrorToast(response.error || t("addFailed"), toast);
      }
    } catch (error) {
      showErrorToast(error, toast);
      throw error;
    }
  };

  // Get unique owners and organizations for comboboxes
  const ownerOptions = Array.from(
    new Set(
      repositories.map((repo) => repo.owner).filter((v): v is string => !!v)
    )
  ).sort(compareNames);
  const orgOptions = Array.from(
    new Set(
      repositories
        .map((repo) => repo.organization)
        .filter((v): v is string => !!v)
    )
  ).sort(compareNames);
  // The destination owner each row resolves to, not the source organization.
  const statusCounts = useMemo(
    () =>
      countStatuses(
        repositories.map((repo) => ({ status: displayStatus(repo.status, Boolean(repo.id && queuedIds.has(repo.id))) }))
      ),
    [repositories, queuedIds]
  );

  const destinationOptions = Array.from(
    new Set(
      repositories
        .map((repo) => (repo.id ? destinationOwners[repo.id] : undefined))
        .filter((v): v is string => !!v)
    )
  ).sort(compareNames);

  const handleConfirmDuplicateRepository = async () => {
    if (!duplicateRepoCandidate) {
      return;
    }

    setIsProcessingDuplicateRepo(true);
    try {
      await handleAddRepository({
        repo: duplicateRepoCandidate.repo,
        owner: duplicateRepoCandidate.owner,
        force: true,
      });
      setIsDialogOpen(false);
    } catch {
      // Error already shown
    } finally {
      setIsProcessingDuplicateRepo(false);
    }
  };

  const handleCancelDuplicateRepository = () => {
    setDuplicateRepoCandidate(null);
    setIsDuplicateRepoDialogOpen(false);
  };

  const handleRequestDeleteRepository = (repoId: string) => {
    const repo = repositories.find((item) => item.id === repoId);
    if (!repo) {
      toast.error(t("notFound"));
      return;
    }

    setRepoToDelete(repo);
    setIsDeleteRepoDialogOpen(true);
  };

  const handleDeleteRepository = async () => {
    if (!user || !user.id || !repoToDelete) {
      return;
    }

    setIsDeletingRepo(true);
    try {
      const response = await apiRequest<{ success: boolean; deleted?: number; error?: string }>(
        "/repositories",
        { method: "DELETE", body: JSON.stringify({ ids: [repoToDelete.id] }) }
      );

      if (response.success) {
        toast.success(t("removed", { name: repoToDelete.fullName }));
        await fetchRepositories(false);
      } else {
        showErrorToast(response.error || t("deleteFailed"), toast);
      }
    } catch (error) {
      showErrorToast(error, toast);
    } finally {
      setIsDeletingRepo(false);
      setIsDeleteRepoDialogOpen(false);
      setRepoToDelete(null);
    }
  };

  const handleBulkDelete = async () => {
    if (!user || !user.id) return;
    setIsDeletingBulk(true);
    try {
      const response = await apiRequest<{ success: boolean; deleted?: number; error?: string }>(
        "/repositories",
        { method: "DELETE", body: JSON.stringify({ ids: [...selectedRepoIds] }) }
      );
      if (response.success) {
        const count = response.deleted ?? selectedRepoIds.size;
        toast.success(t("removedCount", { count }));
        setSelectedRepoIds(new Set());
        await fetchRepositories(false);
      } else {
        showErrorToast(response.error || t("deleteManyFailed"), toast);
      }
    } catch (error) {
      showErrorToast(error, toast);
    } finally {
      setIsDeletingBulk(false);
      setIsBulkDeleteDialogOpen(false);
    }
  };

  // Determine what actions are available for selected repositories
  const getAvailableActions = () => {
    if (selectedRepoIds.size === 0) return [];
    
    const selectedRepos = repositories.filter(repo => repo.id && selectedRepoIds.has(repo.id));
    
    const actions = [];
    
    // Check if any selected repos can be mirrored
    if (selectedRepos.some(repo => repo.status === "imported" || repo.status === "failed" || repo.status === "pending-approval")) {
      actions.push('mirror');
    }
    
    // Check if any selected repos can be synced
    if (selectedRepos.some(repo => repo.status === "mirrored" || repo.status === "synced")) {
      actions.push('sync');
    }

    if (selectedRepos.some(repo => ["mirrored", "synced", "archived"].includes(repo.status))) {
      actions.push('rerun-metadata');
    }
    
    // Check if any selected repos are failed
    if (selectedRepos.some(repo => repo.status === "failed")) {
      actions.push('retry');
    }
    
    // Check if any selected repos can be ignored
    if (selectedRepos.some(repo => repo.status !== "ignored")) {
      actions.push('ignore');
    }
    
    // Check if any selected repos can be included (unignored)
    if (selectedRepos.some(repo => repo.status === "ignored")) {
      actions.push('include');
    }

    actions.push('delete');

    return actions;
  };
  
  const availableActions = getAvailableActions();
  
  // Get counts for eligible repositories for each action
  const getActionCounts = () => {
    const selectedRepos = repositories.filter(repo => repo.id && selectedRepoIds.has(repo.id));
    
    return {
      mirror: selectedRepos.filter(repo => repo.status === "imported" || repo.status === "failed" || repo.status === "pending-approval").length,
      sync: selectedRepos.filter(repo => repo.status === "mirrored" || repo.status === "synced").length,
      rerunMetadata: selectedRepos.filter(repo => ["mirrored", "synced", "archived"].includes(repo.status)).length,
      retry: selectedRepos.filter(repo => repo.status === "failed").length,
      ignore: selectedRepos.filter(repo => repo.status !== "ignored").length,
      include: selectedRepos.filter(repo => repo.status === "ignored").length,
      delete: selectedRepos.length,
    };
  };
  
  const actionCounts = getActionCounts();

  // Check if any filters are active
  const hasActiveFilters = !!(
    filter.owner ||
    filter.organization ||
    filter.destinationOrganization ||
    isStatusFilterActive(filter.status, REPOSITORY_FILTER_STATUSES)
  );
  const activeFilterCount = [
    filter.owner,
    filter.organization,
    filter.destinationOrganization,
    isStatusFilterActive(filter.status, REPOSITORY_FILTER_STATUSES),
    filter.hasOverrides,
  ].filter(Boolean).length;

  // Clear all filters
  const clearFilters = () => {
    setFilter({
      searchTerm: filter.searchTerm,
      status: "",
      organization: "",
      destinationOrganization: "",
      owner: "",
      hasOverrides: "",
      sort: filter.sort || "imported-desc",
    });
  };

  return (
    <div className="flex h-full min-h-0 flex-col gap-y-4 sm:gap-y-8">
      {/* Search and filters */}
      <div className="flex flex-col sm:flex-row items-start sm:items-center gap-2 sm:gap-4 w-full">
        {/* Mobile: Search bar with filter button */}
        <div className="flex items-center gap-2 w-full lg:hidden">
          <div className="relative flex-grow min-w-0">
            <Search className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground" />
            <input
              type="text"
              placeholder={t("searchPlaceholder")}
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
                <DrawerTitle className="text-lg font-semibold">{t("filterTitle")}</DrawerTitle>
                <DrawerDescription className="text-sm text-muted-foreground">
                  {t("filterDescription")}
                </DrawerDescription>
              </DrawerHeader>
              
              <div className="px-4 py-6 space-y-6 overflow-y-auto">
                {/* Active filters summary */}
                {hasActiveFilters && (
                  <div className="flex items-center justify-between p-3 bg-muted/50 rounded-lg">
                    <span className="text-sm font-medium">
                      {t("activeFilters", { count: activeFilterCount })}
                    </span>
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={clearFilters}
                      className="h-7 px-2 text-xs"
                    >
                      {t("clearAll")}
                    </Button>
                  </div>
                )}

                {/* Owner Filter */}
                <div className="space-y-2">
                  <label className="text-sm font-medium flex items-center gap-2">
                    {t.rich("byOwner", { muted })}
                    {filter.owner && (
                      <span className="ml-auto text-xs text-muted-foreground">
                        {t("selected")}
                      </span>
                    )}
                  </label>
                  <OwnerCombobox
                    options={ownerOptions}
                    value={filter.owner || ""}
                    onChange={(owner: string) =>
                      setFilter((prev) => ({ ...prev, owner }))
                    }
                  />
                </div>

                {/* Organization Filter */}
                <div className="space-y-2">
                  <label className="text-sm font-medium flex items-center gap-2">
                    {t.rich("byOrganization", { muted })}
                    {filter.organization && (
                      <span className="ml-auto text-xs text-muted-foreground">
                        {t("selected")}
                      </span>
                    )}
                  </label>
                  <OrganizationCombobox
                    options={orgOptions}
                    value={filter.organization || ""}
                    onChange={(organization: string) =>
                      setFilter((prev) => ({ ...prev, organization }))
                    }
                  />
                </div>

                {/* Destination Filter */}
                <div className="space-y-2">
                  <label className="text-sm font-medium flex items-center gap-2">
                    {t.rich("byDestination", { muted })}
                    {filter.destinationOrganization && (
                      <span className="ml-auto text-xs text-muted-foreground">
                        {t("selected")}
                      </span>
                    )}
                  </label>
                  <DestinationCombobox
                    options={destinationOptions}
                    value={filter.destinationOrganization || ""}
                    onChange={(destinationOrganization: string) =>
                      setFilter((prev) => ({ ...prev, destinationOrganization }))
                    }
                  />
                </div>

                {/* Status Filter */}
                <div className="space-y-2">
                  <label className="text-sm font-medium flex items-center gap-2">
                    {t.rich("byStatus", { muted })}
                    {isStatusFilterActive(filter.status, REPOSITORY_FILTER_STATUSES) && (
                      <span className="ml-auto text-xs text-muted-foreground">
                        {statusFilterSummary(filter.status, REPOSITORY_FILTER_STATUSES)}
                      </span>
                    )}
                  </label>
                  <StatusFilter
                    value={filter.status || ""}
                    onChange={(status) =>
                      setFilter((prev) => ({ ...prev, status: status as FilterParams["status"] }))
                    }
                    counts={statusCounts}
                    statuses={REPOSITORY_FILTER_STATUSES}
                  />
                </div>

                {/* Mirror Options Filter */}
                <div className="space-y-2">
                  <label className="text-sm font-medium flex items-center gap-2">
                    {t.rich("byMirrorOptions", { muted })}
                    {filter.hasOverrides && (
                      <span className="ml-auto text-xs text-muted-foreground">
                        {filter.hasOverrides === "overridden" ? t("custom") : tCommon("default")}
                      </span>
                    )}
                  </label>
                  <Select
                    value={filter.hasOverrides || "all"}
                    onValueChange={(value) =>
                      setFilter((prev) => ({
                        ...prev,
                        hasOverrides:
                          value === "all"
                            ? ""
                            : (value as "overridden" | "default"),
                      }))
                    }
                  >
                    <SelectTrigger className="w-full h-10">
                      <SelectValue placeholder={tFilter("allRepositories")} />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="all">{tFilter("allRepositories")}</SelectItem>
                      <SelectItem value="overridden">{tFilter("customOptions")}</SelectItem>
                      <SelectItem value="default">{tFilter("usingDefaults")}</SelectItem>
                    </SelectContent>
                  </Select>
                </div>

                {/* Sort Filter */}
                <div className="space-y-2">
                  <label className="text-sm font-medium flex items-center gap-2">
                    <span className="text-muted-foreground">{tFilter("sortLabel")}</span>
                  </label>
                  <Select
                    value={filter.sort || "imported-desc"}
                    onValueChange={(value) =>
                      setFilter((prev) => ({
                        ...prev,
                        sort: value,
                      }))
                    }
                  >
                    <SelectTrigger className="w-full h-10">
                      <SelectValue placeholder={tFilter("sortPlaceholder")} />
                    </SelectTrigger>
                    <SelectContent>
                      {REPOSITORY_SORT_OPTIONS.map((option) => (
                        <SelectItem key={option.value} value={option.value}>
                          {tFilter(`sort.${option.labelKey}`)}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
              </div>
              
              <DrawerFooter className="gap-2 px-4 pt-2 pb-4 border-t">
                <DrawerClose asChild>
                  <Button className="w-full" size="sm">
                    {t("applyFilters")}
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
          
          <Button
            variant="outline"
            size="icon"
            onClick={handleRefresh}
            title={t("refreshTitle")}
            className="h-10 w-10 shrink-0"
          >
            <RefreshCw className="h-4 w-4" />
          </Button>

          <Button
            asChild
            variant="outline"
            size="icon"
            title={t("exportTitle")}
            className="h-10 w-10 shrink-0"
          >
            <a href={withBase("/api/repositories/export")} download>
              <Download className="h-4 w-4" />
            </a>
          </Button>

          <Button
            variant="default"
            size="icon"
            onClick={handleMirrorAllRepos}
            disabled={isInitialLoading || loadingRepoIds.size > 0}
            title={t("mirrorAllTitle")}
            className="h-10 w-10 shrink-0"
          >
            <FlipHorizontal className="h-4 w-4" />
          </Button>
        </div>

        {/* Desktop: Original layout */}
        <div className="hidden lg:flex lg:flex-row lg:items-center lg:gap-4 lg:w-full">
          <div className="relative flex-grow min-w-[180px]">
            <Search className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground" />
            <input
              type="text"
              placeholder={t("searchPlaceholder")}
              className="pl-10 pr-3 h-10 w-full rounded-md border border-input bg-background text-sm shadow-sm transition-colors placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              value={filter.searchTerm}
              onChange={(e) =>
                setFilter((prev) => ({ ...prev, searchTerm: e.target.value }))
              }
            />
          </div>

          {/* Owner Combobox */}
          <OwnerCombobox
            options={ownerOptions}
            value={filter.owner || ""}
            onChange={(owner: string) =>
              setFilter((prev) => ({ ...prev, owner }))
            }
          />

          {/* Organization Combobox */}
          <OrganizationCombobox
            options={orgOptions}
            value={filter.organization || ""}
            onChange={(organization: string) =>
              setFilter((prev) => ({ ...prev, organization }))
            }
          />

          <Button
            variant="outline"
            size="icon"
            onClick={handleRefresh}
            title={t("refreshTitle")}
            className="h-10 w-10 shrink-0"
          >
            <RefreshCw className="h-4 w-4" />
          </Button>

          {/* CSV export of every tracked repository */}
          <Button
            asChild
            variant="outline"
            title={t("exportTitle")}
            className="h-10 shrink-0 whitespace-nowrap"
          >
            <a href={withBase("/api/repositories/export")} download>
              <Download className="h-4 w-4 xl:mr-2" />
              <span className="hidden xl:inline">{t("exportCsv")}</span>
            </a>
          </Button>

          {/* Mirror All action */}
          <div className="flex items-center gap-2 border-l pl-4">
            <Button
              variant="default"
              onClick={handleMirrorAllRepos}
              disabled={isInitialLoading || loadingRepoIds.size > 0}
              className="whitespace-nowrap"
            >
              <FlipHorizontal className="h-4 w-4 mr-2" />
              {t("mirrorAll")}
            </Button>
          </div>
        </div>
      </div>

      {/* Desktop: Bulk actions row - shown when repos are selected */}
      {selectedRepoIds.size > 0 && (
        <div className="hidden lg:flex items-center gap-2 flex-wrap">
          <div className="flex items-center gap-2 px-3 py-1 bg-muted/50 rounded-md">
            <span className="text-sm font-medium">
              {tCommon("selected", { count: selectedRepoIds.size })}
            </span>
            <Button
              variant="ghost"
              size="icon"
              className="h-5 w-5"
              onClick={() => setSelectedRepoIds(new Set())}
            >
              <X className="h-3 w-3" />
            </Button>
          </div>

          {availableActions.includes('mirror') && (
            <Button
              variant="default"
              size="default"
              onClick={handleBulkMirror}
              disabled={loadingRepoIds.size > 0}
            >
              <FlipHorizontal className="h-4 w-4 mr-2" />
              {t.rich("bulkMirror", { count: actionCounts.mirror, label: (chunks) => chunks })}
            </Button>
          )}

          {availableActions.includes('sync') && (
            <Button
              variant="outline"
              size="default"
              onClick={handleBulkSync}
              disabled={loadingRepoIds.size > 0}
            >
              <RefreshCw className="h-4 w-4 mr-2" />
              {t.rich("bulkSync", { count: actionCounts.sync, label: (chunks) => chunks })}
            </Button>
          )}

          {availableActions.includes('rerun-metadata') && (
            <Button
              variant="outline"
              size="default"
              onClick={handleBulkRerunMetadata}
              disabled={loadingRepoIds.size > 0}
            >
              <RefreshCw className="h-4 w-4 mr-2" />
              {t("bulkRerunMetadata", { count: actionCounts.rerunMetadata })}
            </Button>
          )}

          {availableActions.includes('retry') && (
            <Button
              variant="outline"
              size="default"
              onClick={handleBulkRetry}
              disabled={loadingRepoIds.size > 0}
            >
              <RotateCcw className="h-4 w-4 mr-2" />
              {tCommon("retry")}
            </Button>
          )}

          {availableActions.includes('ignore') && (
            <Button
              variant="ghost"
              size="default"
              onClick={() => handleBulkSkip(true)}
              disabled={loadingRepoIds.size > 0}
            >
              <Ban className="h-4 w-4 mr-2" />
              {tActions("ignore")}
            </Button>
          )}

          {availableActions.includes('include') && (
            <Button
              variant="outline"
              size="default"
              onClick={() => handleBulkSkip(false)}
              disabled={loadingRepoIds.size > 0}
            >
              <Check className="h-4 w-4 mr-2" />
              {tActions("include")}
            </Button>
          )}

          <Button
            variant="destructive"
            size="default"
            onClick={() => setIsBulkDeleteDialogOpen(true)}
            disabled={loadingRepoIds.size > 0}
          >
            <Trash2 className="h-4 w-4 mr-2" />
            {t("bulkDelete", { count: actionCounts.delete })}
          </Button>
        </div>
      )}

      {/* Action buttons for mobile - only show when items are selected */}
      {selectedRepoIds.size > 0 && (
        <div className="flex items-center gap-2 flex-wrap lg:hidden">
          <div className="flex items-center gap-2 px-3 py-1 bg-muted/50 rounded-md">
              <span className="text-sm font-medium">
                {tCommon("selected", { count: selectedRepoIds.size })}
              </span>
              <Button
                variant="ghost"
                size="icon"
                className="h-6 w-6"
                onClick={() => setSelectedRepoIds(new Set())}
              >
                <X className="h-4 w-4" />
              </Button>
            </div>
            
            <div className="flex gap-2 flex-wrap">
              {availableActions.includes('mirror') && (
            <Button
              variant="default"
              size="sm"
              onClick={handleBulkMirror}
              disabled={loadingRepoIds.size > 0}
            >
              <FlipHorizontal className="h-4 w-4 mr-2" />
              {t.rich("bulkMirror", {
                count: actionCounts.mirror,
                label: (chunks) => <span>{chunks}</span>,
              })}
            </Button>
          )}
          
          {availableActions.includes('sync') && (
            <Button
              variant="outline"
              size="sm"
              onClick={handleBulkSync}
              disabled={loadingRepoIds.size > 0}
            >
              <RefreshCw className="h-4 w-4 mr-2" />
              {t.rich("bulkSync", {
                count: actionCounts.sync,
                label: (chunks) => <span className="hidden sm:inline">{chunks}</span>,
              })}
            </Button>
          )}

          {availableActions.includes('rerun-metadata') && (
            <Button
              variant="outline"
              size="sm"
              onClick={handleBulkRerunMetadata}
              disabled={loadingRepoIds.size > 0}
            >
              <RefreshCw className="h-4 w-4 mr-2" />
              {t("bulkRerunMetadata", { count: actionCounts.rerunMetadata })}
            </Button>
          )}
          
          {availableActions.includes('retry') && (
            <Button
              variant="outline"
              size="sm"
              onClick={handleBulkRetry}
              disabled={loadingRepoIds.size > 0}
            >
              <RotateCcw className="h-4 w-4 mr-2" />
              {tCommon("retry")}
            </Button>
          )}
          
          {availableActions.includes('ignore') && (
            <Button
              variant="ghost"
              size="sm"
              onClick={() => handleBulkSkip(true)}
              disabled={loadingRepoIds.size > 0}
            >
              <Ban className="h-4 w-4 mr-2" />
              {tActions("ignore")}
            </Button>
          )}
          
          {availableActions.includes('include') && (
            <Button
              variant="outline"
              size="sm"
              onClick={() => handleBulkSkip(false)}
              disabled={loadingRepoIds.size > 0}
            >
              <Check className="h-4 w-4 mr-2" />
              {tActions("include")}
            </Button>
          )}

          <Button
            variant="destructive"
            size="sm"
            onClick={() => setIsBulkDeleteDialogOpen(true)}
            disabled={loadingRepoIds.size > 0}
          >
            <Trash2 className="h-4 w-4 mr-2" />
            {t("bulkDelete", { count: actionCounts.delete })}
          </Button>
          </div>
        </div>
      )}

      {!isGitHubConfigured && !hasAnySource ? (
        <div className="flex flex-col items-center justify-center p-8 border border-dashed rounded-md">
          <h3 className="text-xl font-semibold mb-2">{t("noSourceTitle")}</h3>
          <p className="text-muted-foreground text-center mb-4">
            {t("noSourceDescription")}
          </p>
          <Button
            variant="default"
            onClick={() => {
              window.history.pushState({}, '', withBase('/config'));
              // We need to trigger a page change event for the navigation system
              window.dispatchEvent(new PopStateEvent('popstate'));
            }}
          >
            {t("goToConfiguration")}
          </Button>
        </div>
      ) : (
        <RepositoryTable
          repositories={repositories}
          organizationDestinations={organizationDestinations}
          destinationOwners={destinationOwners}
          destinationOptions={destinationOptions}
          isLoading={isInitialLoading || (!connected && !hasLoadedRef.current)}
          filter={filter}
          setFilter={setFilter}
          onMirror={handleMirrorRepo}
          onSync={handleSyncRepo}
          onRetry={handleRetryRepoAction}
          onSkip={handleSkipRepo}
          loadingRepoIds={loadingRepoIds}
          selectedRepoIds={selectedRepoIds}
          onSelectionChange={setSelectedRepoIds}
          onRefresh={async () => {
            await fetchRepositories(false);
          }}
          onDelete={handleRequestDeleteRepository}
          onApproveSync={handleApproveSyncAction}
          onDismissSync={handleDismissSyncAction}
          queuedIds={queuedIds}
        />
      )}

      <AddRepositoryDialog
        onAddRepository={handleAddRepository}
        isDialogOpen={isDialogOpen}
        setIsDialogOpen={setIsDialogOpen}
      />

      <Dialog
        open={isDuplicateRepoDialogOpen}
        onOpenChange={(open) => {
          if (!open) {
            handleCancelDuplicateRepository();
          }
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t("duplicateTitle")}</DialogTitle>
            <DialogDescription>
              {duplicateRepoCandidate
                ? t("duplicateDescription", { name: `${duplicateRepoCandidate.owner}/${duplicateRepoCandidate.repo}` })
                : t("duplicateDescriptionUnnamed")}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={handleCancelDuplicateRepository} disabled={isProcessingDuplicateRepo}>
              {tCommon("cancel")}
            </Button>
            <Button onClick={handleConfirmDuplicateRepository} disabled={isProcessingDuplicateRepo}>
              {isProcessingDuplicateRepo ? (
                <LoaderCircle className="h-4 w-4 animate-spin" />
              ) : (
                tCommon("continue")
              )}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog
        open={isBulkDeleteDialogOpen}
        onOpenChange={(open) => {
          if (!open && !isDeletingBulk) setIsBulkDeleteDialogOpen(false);
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t("bulkDeleteTitle", { count: selectedRepoIds.size })}</DialogTitle>
            <DialogDescription>
              {t("bulkDeleteDescription")}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button
              variant="outline"
              onClick={() => setIsBulkDeleteDialogOpen(false)}
              disabled={isDeletingBulk}
            >
              {tCommon("cancel")}
            </Button>
            <Button variant="destructive" onClick={handleBulkDelete} disabled={isDeletingBulk}>
              {isDeletingBulk ? (
                <LoaderCircle className="h-4 w-4 animate-spin" />
              ) : (
                <span className="flex items-center gap-2">
                  <Trash2 className="h-4 w-4" />
                  {t("bulkDeleteConfirm", { count: selectedRepoIds.size })}
                </span>
              )}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog
        open={isDeleteRepoDialogOpen}
        onOpenChange={(open) => {
          if (!open) {
            setIsDeleteRepoDialogOpen(false);
            setRepoToDelete(null);
          }
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t("deleteTitle")}</DialogTitle>
            <DialogDescription>
              {repoToDelete?.fullName
                ? t("deleteDescription", { name: repoToDelete.fullName })
                : t("deleteDescriptionUnnamed")}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button
              variant="outline"
              onClick={() => {
                setIsDeleteRepoDialogOpen(false);
                setRepoToDelete(null);
              }}
              disabled={isDeletingRepo}
            >
              {tCommon("cancel")}
            </Button>
            <Button variant="destructive" onClick={handleDeleteRepository} disabled={isDeletingRepo}>
              {isDeletingRepo ? (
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

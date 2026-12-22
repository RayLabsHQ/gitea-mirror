import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslations } from "use-intl";
import RepositoryTable from "./RepositoryTable";
import type { BulkAction } from "./RepositoryToolbar";
import { waitingPosition } from "./repository-sort";
import type { MirrorJob, Repository } from "@/lib/db/schema";
import { useAuth } from "@/hooks/useAuth";
import {
  type AddRepositoriesApiRequest,
  type AddRepositoriesApiResponse,
  type RepositoryApiResponse,
} from "@/types/Repository";
import { apiRequest, showErrorToast } from "@/lib/utils";
import { readPageCache, writePageCache } from "@/lib/page-cache";
import { Button } from "@/components/ui/button";
import { ArrowDownToLine, ArrowUpToLine, Ban, Check, FlipHorizontal, LoaderCircle, Plus, RefreshCw, RotateCcw, Tags, Trash2 } from "lucide-react";
import type { MirrorRepoRequest, MirrorRepoResponse } from "@/types/mirror";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { useLiveUpdates } from "@/hooks/useLiveUpdates";
import { useFilterParams } from "@/hooks/useFilterParams";
import { toast } from "sonner";
import type { SyncRepoRequest, SyncRepoResponse } from "@/types/sync";
import type { RetryRepoRequest, RetryRepoResponse } from "@/types/retry";
import type { ResetMetadataRequest, ResetMetadataResponse } from "@/types/reset-metadata";
import AddRepositoryDialog from "./AddRepositoryDialog";

import { usePageInFocus } from "@/hooks/usePageInFocus";
import { useConfigStatus } from "@/hooks/useConfigStatus";
import { useNavigation } from "@/components/layout/MainLayout";
import { withBase } from "@/lib/base-path";
import { getRepositorySource, normalizeSourceUrl } from "@/lib/source-providers/kinds";
import { compareNames } from "@/lib/utils/compare-names";
import { exceedsStarredSizeLimit } from "@/lib/utils/starred-size-limit";

type QueueResponse = { success: boolean; queued: Array<{ id: string }> };
type QueuePositions = ReadonlyMap<string, number>;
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
  const tTable = useTranslations("repositories.table");
  const tToolbar = useTranslations("repositories.toolbar");
  const tCommon = useTranslations("common");
  const { user } = useAuth();
  // What this page showed last time in this tab, shown again while it refreshes.
  const [cached] = useState(() => readPageCache<RepositoriesPageCache>(user?.id, "repositories", (last) => last.repositories.length > 0));
  const [repositories, setRepositories] = useState<Repository[]>(cached?.repositories ?? []);
  // Repositories waiting in a batch (#733), and until when to ask for them
  // after starting one: the batch fills the queue just after answering.
  const [queuePositions, setQueuePositions] = useState<QueuePositions>(() => new Map());
  const queueVersion = useRef(0);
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
  // True once there are rows to show, from the cache or a fetch.
  const hasLoadedRef = useRef(!!cached);
  const {
    isGitHubConfigured,
    hasAnySource,
    isLoading: isConfigLoading,
    error: configError,
    autoMirrorStarred,
    starredMaxSizeMb,
    githubOwner,
    sources,
  } = useConfigStatus();
  // Only once the settings were read: not knowing yet is not having none.
  const hasNoSource = !isConfigLoading && !configError && !isGitHubConfigured && !hasAnySource;
  const { navigationKey } = useNavigation();
  const { filter, setFilter } = useFilterParams({
    searchTerm: "",
    status: "",
    organization: "",
    destinationOrganization: "",
    owner: "",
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
    // Neither is the repository's status: a "warning" is an activity alert,
    // and a snapshot's "synced" comes before the sync it was taken for.
    const status = data.status;
    if (status === "warning" || data.kind === "snapshot") return;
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

  const isPageInFocus = usePageInFocus();
  const applyQueue = useCallback(({ queued }: QueueResponse) => {
    // Keep the same map for an unchanged poll, but notice moves even
    // when exactly the same repositories are still waiting.
    setQueuePositions((prev) =>
      prev.size === queued.length && queued.every(({ id }, i) => prev.get(id) === i + 1)
        ? prev
        : new Map(queued.map(({ id }, i) => [id, i + 1]))
    );
  }, []);

  const fetchQueue = useCallback(async () => {
    const version = queueVersion.current;
    try {
      const response = await apiRequest<QueueResponse>("/repositories/queue", { method: "GET" });
      if (response.success && version === queueVersion.current) applyQueue(response);
    } catch {
      // The rows still show syncing and synced if a poll fails.
    }
  }, [applyQueue]);

  const moveQueue = async (ids: string[], position: "first" | "last") => {
    const version = ++queueVersion.current;
    try {
      const response = await apiRequest<QueueResponse & { moved: number }>("/repositories/queue", {
        method: "POST", data: { ids, position },
      });
      if (version === queueVersion.current) {
        // Discard any poll that began before this move finished.
        queueVersion.current++;
        applyQueue(response);
      }
      // Work on some of them can start between the click and the answer.
      const started = ids.length - response.moved;
      const alreadyStarted = started > 0 ? t("queueAlreadyStarted", { count: started }) : undefined;
      if (response.moved > 0) {
        toast.success(t(position === "first" ? "queueMovedFirst" : "queueMovedLast", { count: response.moved }), {
          description: alreadyStarted,
        });
      } else if (alreadyStarted) {
        toast.info(alreadyStarted);
      }
    } catch (error) {
      showErrorToast(error, toast);
      void fetchQueue();
    }
  };

  const watchQueue = () => setQueueWatchUntil(Date.now() + QUEUE_WATCH_MS);

  // Read while anything waits or runs, and for a while after starting a
  // batch; a scheduled run shows up as rows turning syncing over SSE.
  const queueBusy =
    queuePositions.size > 0 || repositories.some((repo) => repo.status === "syncing" || repo.status === "mirroring");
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
    if (isConfigLoading || hasNoSource) return false;

    try {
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
    }
  }, [user?.id, isConfigLoading, hasNoSource, t]); // Only depend on user.id, not entire user object

  useEffect(() => {
    // Rows from the last visit stay on screen while they are read again.
    fetchRepositories(hasLoadedRef.current);
  }, [fetchRepositories, navigationKey]); // Include navigationKey to trigger on navigation

  useEffect(() => {
    if (!hasLoadedRef.current) return;
    writePageCache<RepositoriesPageCache>(user?.id, "repositories", {
      repositories,
      organizationDestinations,
      destinationOwners,
    });
  }, [user?.id, repositories, organizationDestinations, destinationOwners]);

  useLiveUpdates({
    userId: user?.id,
    refresh: () => fetchRepositories(true),
    onEvent: handleNewMessage,
  });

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

  // Imported and without a mirror yet. Starred repositories of other owners
  // count only when they are mirrored automatically and are not above the
  // starred size limit (#637).
  const isNewRepository = (repo: Repository) =>
    repo.status === "imported" &&
    !queuePositions.has(repo.id ?? "") &&
    !(
      repo.isStarred &&
      repo.owner.toLowerCase() !== sourceOwnerOf(repo) &&
      (!autoMirrorStarred || exceedsStarredSizeLimit(repo, starredMaxSizeMb))
    );

  const handleMirrorNew = async (repoIds: string[]) => {
    try {
      if (!user || !user.id || repoIds.length === 0) {
        return;
      }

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

  // What the selected repositories can do, each with how many it applies to.
  const selectedRepos = repositories.filter((repo) => repo.id && selectedRepoIds.has(repo.id));
  const countOf = (...statuses: string[]) => selectedRepos.filter((repo) => statuses.includes(repo.status)).length;
  const ignored = countOf("ignored");
  const selectedQueued = selectedRepos.flatMap((repo) =>
    repo.id && waitingPosition(repo, queuePositions) !== undefined ? [repo.id] : []
  );
  const bulkActions: BulkAction[] = [
    { key: "mirror", count: countOf("imported", "failed", "pending-approval"), icon: <FlipHorizontal className="h-4 w-4" />, run: handleBulkMirror, primary: true },
    { key: "sync", count: countOf("mirrored", "synced", "archived"), icon: <RefreshCw className="h-4 w-4" />, run: handleBulkSync, primary: true },
    { key: "retry", count: countOf("failed"), icon: <RotateCcw className="h-4 w-4" />, run: handleBulkRetry, primary: true },
    { key: "metadata", count: countOf("mirrored", "synced", "archived"), icon: <Tags className="h-4 w-4" />, run: handleBulkRerunMetadata },
    { key: "ignore", count: selectedRepos.length - ignored, icon: <Ban className="h-4 w-4" />, run: () => handleBulkSkip(true) },
    { key: "include", count: ignored, icon: <Check className="h-4 w-4" />, run: () => handleBulkSkip(false) },
    { key: "delete", count: selectedRepos.length, icon: <Trash2 className="h-4 w-4" />, run: () => setIsBulkDeleteDialogOpen(true), destructive: true },
  ]
    .filter((action) => action.count > 0)
    .map(({ count, ...action }) => ({ ...action, label: t(`bulk.${action.key as "mirror"}`, { count }) }));

  if (selectedQueued.length) {
    bulkActions.unshift(
      { key: "first", label: tTable("queueFirst"), icon: <ArrowUpToLine className="h-4 w-4" />, run: () => moveQueue(selectedQueued, "first") },
      { key: "last", label: tTable("queueLast"), icon: <ArrowDownToLine className="h-4 w-4" />, run: () => moveQueue(selectedQueued, "last") },
    );
  }

  return (
    <div className="flex h-full min-h-0 flex-col">
      {hasNoSource ? (
        <div className="flex flex-col items-center justify-center p-8 border border-dashed rounded-md">
          <h3 className="text-xl font-semibold mb-2">{t("noSourceTitle")}</h3>
          <p className="text-muted-foreground text-center mb-4">
            {t("noSourceDescription")}
          </p>
          <div className="flex flex-wrap justify-center gap-2">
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
          <Button variant="outline" onClick={() => setIsDialogOpen(true)}>
            <Plus className="h-4 w-4" />
            {tToolbar("add")}
          </Button>
          </div>
        </div>
      ) : (
        <RepositoryTable
          repositories={repositories}
          organizationDestinations={organizationDestinations}
          destinationOwners={destinationOwners}
          destinationOptions={destinationOptions}
          ownerOptions={ownerOptions}
          bulkActions={bulkActions}
          isNew={isNewRepository}
          onMirrorNew={handleMirrorNew}
          onAdd={() => setIsDialogOpen(true)}
          isLoading={!hasLoadedRef.current}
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
          queuePositions={queuePositions}
          onMoveQueue={moveQueue}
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

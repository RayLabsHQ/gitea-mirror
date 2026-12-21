import { StatusCard } from "./StatusCard";
import { RecentActivity } from "./RecentActivity";
import { RepositoryList } from "./RepositoryList";
import { GitFork, Clock, FlipHorizontal, Building2 } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import type { MirrorJob, Organization, Repository } from "@/lib/db/schema";
import { readPageCache, writePageCache } from "@/lib/page-cache";
import { useAuth } from "@/hooks/useAuth";
import { apiRequest, formatLastSyncTime, showErrorToast } from "@/lib/utils";
import { activityQueryString } from "@/lib/activity-filter";
import type { ActivityRow, ActivityRowsResponse } from "@/types/activities";
import { DASHBOARD_LIST_LIMIT, type DashboardApiResponse } from "@/types/dashboard";
import { useFittingRowCount } from "@/hooks/useFittingRowCount";
import { useSSE } from "@/hooks/useSEE";
import { toast } from "sonner";
import { useTranslations } from "use-intl";
import { useEffect as useEffectForToasts } from "react";
import { Skeleton } from "@/components/ui/skeleton";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { useLiveRefresh } from "@/hooks/useLiveRefresh";
import { usePageInFocus } from "@/hooks/usePageInFocus";
import { useConfigStatus } from "@/hooks/useConfigStatus";
import { useNavigation } from "@/components/layout/MainLayout";
import { withBase } from "@/lib/base-path";
import { formatShortDateTime } from "@/lib/utils/time-format";
import { useTimeFormat } from "@/hooks/useTimeFormat";
import { formatLocale } from "@/i18n/format-locale";

/** Events come in bursts while a run goes on; the card is read once per this long. */
const ACTIVITY_REFRESH_MS = 2000;

// Helper function to format full timestamp
// Locale-aware and respects the user's 12h/24h time format preference.
function formatFullTimestamp(date: Date | null): string {
  if (!date) return "";

  return formatShortDateTime(date).replace(',', '');
}

type DashboardPageCache = {
  repositories: Repository[];
  organizations: Organization[];
  activities: ActivityRow[];
  repoCount: number;
  orgCount: number;
  mirroredCount: number;
  lastSync: Date | null;
};

export function Dashboard() {
  const t = useTranslations("dashboard");
  const { user } = useAuth();
  // What this page showed last time in this tab, shown again while it refreshes.
  const [cached] = useState(() => readPageCache<DashboardPageCache>(user?.id, "dashboard"));
  // True once there is data to show, from the cache or a fetch.
  const hasLoadedRef = useRef(!!cached);
  const { registerRefreshCallback } = useLiveRefresh();
  const isPageInFocus = usePageInFocus();
  const { isFullyConfigured } = useConfigStatus();
  const { navigationKey } = useNavigation();
  // Re-render timestamps when the user changes the 12h/24h preference.
  useTimeFormat();

  const [repositories, setRepositories] = useState<Repository[]>(cached?.repositories ?? []);
  const [organizations, setOrganizations] = useState<Organization[]>(cached?.organizations ?? []);
  const activityTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [activities, setActivities] = useState<ActivityRow[]>(cached?.activities ?? []);
  const [isLoading, setIsLoading] = useState(!cached);
  const [repoCount, setRepoCount] = useState<number>(cached?.repoCount ?? 0);
  const [orgCount, setOrgCount] = useState<number>(cached?.orgCount ?? 0);
  const [mirroredCount, setMirroredCount] = useState<number>(cached?.mirroredCount ?? 0);
  const [lastSync, setLastSync] = useState<Date | null>(cached?.lastSync ?? null);

  // The repository and activity lists end at the bottom of the screen: more
  // rows on a tall screen, fewer on a short one.
  const [listsElement, setListsElement] = useState<HTMLDivElement | null>(null);
  const visibleRows = useFittingRowCount(listsElement, {
    min: 5,
    max: DASHBOARD_LIST_LIMIT,
    fallback: 8,
  });

  // Dashboard auto-refresh timer (30 seconds)
  const dashboardTimerRef = useRef<NodeJS.Timeout | null>(null);
  const DASHBOARD_REFRESH_INTERVAL = 30000; // 30 seconds

  // Create a stable callback using useCallback
  const handleNewMessage = useCallback((data: MirrorJob) => {
    // A "warning" entry is an activity alert, never a repository or organization status.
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
    } else if (data.organizationId) {
      setOrganizations((prevOrgs) =>
        prevOrgs.map((org) =>
          org.id === data.organizationId
            ? // Events about an organization carry one of its statuses.
              { ...org, status: status as Organization["status"], details: data.details }
            : org
        )
      );
    }

    // What the event means for the card's rows, such as a run's counts, is
    // read from the server once a burst of them settles.
    activityTimerRef.current ??= setTimeout(() => {
      activityTimerRef.current = null;
      apiRequest<ActivityRowsResponse>(
        `/activities?${activityQueryString({}, { view: "runs", summary: "0", limit: String(DASHBOARD_LIST_LIMIT) })}`
      )
        .then((response) => response.success && setActivities(response.activities))
        .catch(() => {
          // The dashboard's own refresh reads them again.
        });
    }, ACTIVITY_REFRESH_MS);
  }, []);

  useEffect(
    () => () => {
      if (activityTimerRef.current) clearTimeout(activityTimerRef.current);
    },
    []
  );

  // Use the SSE hook
  const { connected } = useSSE({
    userId: user?.id,
    onMessage: handleNewMessage,
  });

  // Setup rate limit event listener for toast notifications
  useEffectForToasts(() => {
    if (!user?.id || !isPageInFocus) return;

    const eventSource = new EventSource(`${withBase("/api/events")}?userId=${user.id}`);
    
    eventSource.addEventListener("rate-limit", (event) => {
      try {
        const data = JSON.parse(event.data);
        
        switch (data.type) {
          case "warning":
            // 80% threshold warning
            toast.warning(t("rateLimitWarning"), {
              description: data.message,
              duration: 8000,
            });
            break;
            
          case "exceeded":
            // 100% rate limit exceeded
            toast.error(t("rateLimitExceeded"), {
              description: data.message,
              duration: 10000,
            });
            break;
            
          case "resumed":
            // Rate limit reset notification
            toast.success(t("rateLimitReset"), {
              description: t("rateLimitResumed"),
              duration: 5000,
            });
            break;
        }
      } catch (error) {
        console.error("Error parsing rate limit event:", error);
      }
    });

    return () => {
      eventSource.close();
    };
  }, [user?.id, isPageInFocus, t]);

  // Extract fetchDashboardData as a stable callback
  const fetchDashboardData = useCallback(async (showToast = false) => {
    try {
      if (!user?.id) {
        return false;
      }

      // Don't fetch data if configuration is not complete
      if (!isFullyConfigured) {
        if (showToast) {
          toast.info(t("configureFirst"));
        }
        return false;
      }

      const response = await apiRequest<DashboardApiResponse>(
        `/dashboard?userId=${user.id}`,
        {
          method: "GET",
        }
      );

      if (response.success) {
        hasLoadedRef.current = true;
        setRepositories(response.repositories);
        setOrganizations(response.organizations);
        setActivities(response.activities);
        setRepoCount(response.repoCount);
        setOrgCount(response.orgCount);
        setMirroredCount(response.mirroredCount);
        setLastSync(response.lastSync);

        if (showToast) {
          toast.success(t("refreshed"));
        }
        return true;
      } else {
        showErrorToast(response.error || t("fetchFailed"), toast);
        return false;
      }
    } catch (error) {
      showErrorToast(error, toast);
      return false;
    } finally {
      setIsLoading(false);
    }
  }, [user?.id, isFullyConfigured, t]); // Only depend on user.id, not entire user object

  // Initial data fetch and reset loading state when component becomes active
  useEffect(() => {
    // With data from the last visit on screen, refresh it in the background
    // instead of going back to the skeleton.
    if (!hasLoadedRef.current) setIsLoading(true);
    fetchDashboardData();
  }, [fetchDashboardData, navigationKey]); // Include navigationKey to trigger on navigation

  useEffect(() => {
    if (!hasLoadedRef.current) return;
    writePageCache<DashboardPageCache>(user?.id, "dashboard", {
      repositories,
      organizations,
      activities,
      repoCount,
      orgCount,
      mirroredCount,
      lastSync,
    });
  }, [user?.id, repositories, organizations, activities, repoCount, orgCount, mirroredCount, lastSync]);

  // Setup dashboard auto-refresh (30 seconds) and register with live refresh
  useEffect(() => {
    // Clear any existing timer
    if (dashboardTimerRef.current) {
      clearInterval(dashboardTimerRef.current);
      dashboardTimerRef.current = null;
    }

    // Set up 30-second auto-refresh only when page is in focus and configuration is complete
    if (isPageInFocus && isFullyConfigured) {
      dashboardTimerRef.current = setInterval(() => {
        fetchDashboardData();
      }, DASHBOARD_REFRESH_INTERVAL);
    }

    // Cleanup on unmount or when page loses focus
    return () => {
      if (dashboardTimerRef.current) {
        clearInterval(dashboardTimerRef.current);
        dashboardTimerRef.current = null;
      }
    };
  }, [isPageInFocus, isFullyConfigured, fetchDashboardData]);

  // Register with global live refresh system
  useEffect(() => {
    // Only register if configuration is complete
    if (!isFullyConfigured) {
      return;
    }

    const unregister = registerRefreshCallback(() => {
      fetchDashboardData();
    });

    return unregister;
  }, [registerRefreshCallback, fetchDashboardData, isFullyConfigured]);

  // Status Card Skeleton component
  function StatusCardSkeleton() {
    return (
      <Card className="overflow-hidden">
        <CardHeader className="flex flex-row items-center justify-between pb-2 space-y-0">
          <CardTitle className="text-sm font-medium">
            <Skeleton className="h-4 w-24" />
          </CardTitle>
          <Skeleton className="h-4 w-4 rounded-full" />
        </CardHeader>
        <CardContent>
          <Skeleton className="h-8 w-16 mb-1" />
          <Skeleton className="h-3 w-32" />
        </CardContent>
      </Card>
    );
  }

  return isLoading || (!connected && !hasLoadedRef.current) ? (
    <div className="flex flex-col gap-y-6">
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3 sm:gap-4 md:gap-6">
        <StatusCardSkeleton />
        <StatusCardSkeleton />
        <StatusCardSkeleton />
        <StatusCardSkeleton />
      </div>

      <div className="flex flex-col lg:flex-row gap-6">
        {/* Repository List Skeleton */}
        <div className="w-full lg:w-1/2 border rounded-lg p-4">
          <div className="flex justify-between items-center mb-4">
            <Skeleton className="h-6 w-32" />
            <Skeleton className="h-9 w-24" />
          </div>
          <div className="space-y-3">
            {Array.from({ length: 3 }).map((_, i) => (
              <Skeleton key={i} className="h-14 w-full" />
            ))}
          </div>
        </div>

        {/* Recent Activity Skeleton */}
        <div className="w-full lg:w-1/2 border rounded-lg p-4">
          <div className="flex justify-between items-center mb-4">
            <Skeleton className="h-6 w-32" />
            <Skeleton className="h-9 w-24" />
          </div>
          <div className="space-y-3">
            {Array.from({ length: 3 }).map((_, i) => (
              <Skeleton key={i} className="h-14 w-full" />
            ))}
          </div>
        </div>
      </div>
    </div>
  ) : (
    <div className="flex flex-col gap-y-6">

      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3 sm:gap-4 md:gap-6">
        <StatusCard
          title={t("statRepositories")}
          value={repoCount.toLocaleString(formatLocale())}
          icon={<GitFork className="h-4 w-4" />}
          description={t("statRepositoriesDescription")}
        />
        <StatusCard
          title={t("statMirrored")}
          value={mirroredCount.toLocaleString(formatLocale())}
          icon={<FlipHorizontal className="h-4 w-4" />}
          description={t("statMirroredDescription")}
        />
        <StatusCard
          title={t("statOrganizations")}
          value={orgCount.toLocaleString(formatLocale())}
          icon={<Building2 className="h-4 w-4" />}
          description={t("statOrganizationsDescription")}
        />
        <StatusCard
          title={t("statLastSync")}
          value={formatLastSyncTime(lastSync)}
          icon={<Clock className="h-4 w-4" />}
          description={formatFullTimestamp(lastSync)}
        />
      </div>

      <div ref={setListsElement} className="flex flex-col lg:flex-row gap-6">
        <div className="w-full lg:w-1/2">
          <RepositoryList repositories={repositories.slice(0, visibleRows)} />
        </div>

        <div className="w-full lg:w-1/2">
          <RecentActivity activities={activities.slice(0, visibleRows)} />
        </div>
      </div>
    </div>
  );
}

import { Building2, Clock, FlipHorizontal, GitFork, HardDrive } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { toast } from "sonner";
import { useTranslations } from "use-intl";
import { useNavigation } from "@/components/layout/MainLayout";
import { SourceIcon } from "@/components/source/SourceIcon";
import { SplitBar } from "@/components/storage/storage-kinds";
import { Skeleton } from "@/components/ui/skeleton";
import { useAuth } from "@/hooks/useAuth";
import { useFittingRowCount } from "@/hooks/useFittingRowCount";
import { useLiveUpdates } from "@/hooks/useLiveUpdates";
import { usePageInFocus } from "@/hooks/usePageInFocus";
import { useTimeFormat } from "@/hooks/useTimeFormat";
import { formatLocale } from "@/i18n/format-locale";
import { withBase } from "@/lib/base-path";
import type { MirrorJob } from "@/lib/db/schema";
import { readPageCache, writePageCache } from "@/lib/page-cache";
import { SOURCE_PROVIDER_LABELS } from "@/lib/source-providers/kinds";
import { apiRequest, formatLastSyncTime, formatTimeUntil, showErrorToast } from "@/lib/utils";
import { formatBytes } from "@/lib/utils/format-bytes";
import { formatShortDateTime } from "@/lib/utils/time-format";
import { DASHBOARD_LIST_LIMIT, type DashboardApiResponse, type DashboardApiSuccessResponse } from "@/types/dashboard";
import { RecentActivity } from "./RecentActivity";
import { RepositoryList } from "./RepositoryList";
import { StatusCard } from "./StatusCard";

type DashboardData = Omit<DashboardApiSuccessResponse, "success" | "message">;

const cardsClass = "grid grid-cols-2 gap-3 sm:gap-4 lg:grid-cols-4 xl:gap-5";
const listsClass = "grid grid-cols-1 gap-3 sm:gap-4 lg:grid-cols-2 xl:gap-5";

/** The four numbers at the top, each a link to the page with more about it. */
function StatusCards({ data }: { data: DashboardData }) {
  const t = useTranslations("dashboard");
  const tActivity = useTranslations("activity");
  const { repoCount, mirroredCount, failedCount, ignoredCount, orgCount, sources, storage, lastSync, nextSync } = data;
  const number = (value: number) => value.toLocaleString(formatLocale());
  const stored = storage.destinationSize + storage.releaseAssetsSize + storage.containerImagesSize + storage.issueAttachmentsSize;
  const next = formatTimeUntil(nextSync);
  // Ignored repositories are not meant to have a mirror, so they don't keep the bar from filling up.
  const toMirror = repoCount - ignoredCount;
  const notMirrored = toMirror - mirroredCount - failedCount;

  return (
    <div className={cardsClass}>
      <StatusCard title={t("statRepositories")} value={number(repoCount)} icon={GitFork} href="/repositories">
        <span className="flex gap-2.5">
          {sources.map(({ provider, repositories }) => (
            <span key={provider} title={`${SOURCE_PROVIDER_LABELS[provider]}: ${number(repositories)}`}>
              <SourceIcon provider={provider} className="h-4 w-4" />
              <span className="sr-only">{`${SOURCE_PROVIDER_LABELS[provider]}: ${number(repositories)}`}</span>
            </span>
          ))}
        </span>
      </StatusCard>

      <StatusCard
        title={t("statMirrored")}
        value={number(mirroredCount)}
        icon={FlipHorizontal}
        href={failedCount > 0 ? "/repositories?status=failed" : "/repositories"}
      >
        <span className="flex min-w-0 flex-1 items-center gap-2.5" title={t("mirroredOf", { mirrored: mirroredCount, total: toMirror })}>
          <span className="flex h-1.5 min-w-4 flex-1 gap-0.5 overflow-hidden rounded-full bg-muted" aria-hidden>
            {mirroredCount > 0 && <span className="min-w-0.5 bg-green-500" style={{ flex: `${mirroredCount} 1 0` }} />}
            {failedCount > 0 && <span className="min-w-1 bg-red-500" style={{ flex: `${failedCount} 1 0` }} />}
            {notMirrored > 0 && <span className="min-w-1" style={{ flex: `${notMirrored} 1 0` }} />}
          </span>
          {failedCount > 0 && (
            <span className="whitespace-nowrap text-red-600 dark:text-red-400">
              {tActivity("badge.failedCount", { count: failedCount })}
            </span>
          )}
        </span>
      </StatusCard>

      {stored > 0 ? (
        <StatusCard title={t("statStored")} value={formatBytes(stored)} icon={HardDrive} href="/storage">
          <SplitBar sizes={storage} className="h-1.5 flex-1 rounded-full" />
        </StatusCard>
      ) : (
        // Nothing was measured, as with GitHub or GitLab as the destination.
        <StatusCard title={t("statOrganizations")} value={number(orgCount)} icon={Building2} href="/organizations" />
      )}

      <StatusCard title={t("statLastSync")} value={formatLastSyncTime(lastSync)} icon={Clock} href="/activity">
        {(next || lastSync) && (
          <span className="truncate" title={next && nextSync ? formatShortDateTime(nextSync) : undefined}>
            {next ? t("nextSync", { time: next }) : formatShortDateTime(lastSync!)}
          </span>
        )}
      </StatusCard>
    </div>
  );
}

/** The same boxes as the page, so nothing moves when the data arrives. */
function DashboardSkeleton() {
  return (
    <>
      <div className={cardsClass}>
        {Array.from({ length: 4 }, (_, i) => (
          <div key={i} className="rounded-xl border bg-card p-4 shadow-sm sm:p-5">
            <div className="flex h-8 items-center gap-2.5">
              <Skeleton className="h-4 w-4 sm:h-8 sm:w-8 sm:rounded-lg" />
              <Skeleton className="h-4 w-20" />
            </div>
            <Skeleton className="mt-3 h-7 w-24 xl:h-[2.1875rem]" />
            <Skeleton className="mt-2 h-5 w-full max-w-32" />
          </div>
        ))}
      </div>
      <div className={listsClass}>
        {Array.from({ length: 2 }, (_, i) => (
          <div key={i} className="rounded-xl border bg-card px-4 pb-5 pt-4 shadow-sm sm:px-6 sm:pt-5">
            <Skeleton className="mb-4 h-5 w-32" />
            <div className="space-y-5">
              {Array.from({ length: 5 }, (_, row) => (
                <Skeleton key={row} className="h-10 w-full" />
              ))}
            </div>
          </div>
        ))}
      </div>
    </>
  );
}

export function Dashboard() {
  const t = useTranslations("dashboard");
  const { user } = useAuth();
  // What this page showed last time in this tab, shown again while it
  // refreshes. Undefined until the data was read: never zeros or empty lists.
  const [data, setData] = useState(() => readPageCache<DashboardData>(user?.id, "dashboard", (last) => last.repoCount > 0));
  const isPageInFocus = usePageInFocus();
  const { navigationKey } = useNavigation();
  // Re-render timestamps when the user changes the 12h/24h preference.
  useTimeFormat();

  // The repository and activity lists end at the bottom of the screen: more
  // rows on a tall screen, fewer on a short one.
  const [listsElement, setListsElement] = useState<HTMLDivElement | null>(null);
  const visibleRows = useFittingRowCount(listsElement, { min: 5, max: DASHBOARD_LIST_LIMIT, fallback: 5 });

  const handleNewMessage = useCallback(({ status, details, repositoryId, kind }: MirrorJob) => {
    // Neither is the repository's status: a "warning" is an activity alert,
    // and a snapshot's "synced" comes before the sync it was taken for.
    if (status === "warning" || kind === "snapshot" || !repositoryId) return;
    setData(
      (last) =>
        last && {
          ...last,
          repositories: last.repositories.map((repo) => (repo.id === repositoryId ? { ...repo, status, details } : repo)),
        }
    );
  }, []);

  // Setup rate limit event listener for toast notifications
  useEffect(() => {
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

  const fetchDashboardData = useCallback(async (isLiveRefresh = false) => {
    // An error message only for what someone asked for, not for live refreshes.
    const report = (error: unknown) => {
      if (!isLiveRefresh) showErrorToast(error, toast);
    };
    if (!user?.id) return false;
    try {
      const response = await apiRequest<DashboardApiResponse>(`/dashboard?userId=${user.id}`, { method: "GET" });
      if (response.success) setData(response);
      else report(response.error || t("fetchFailed"));
      return response.success;
    } catch (error) {
      report(error);
      return false;
    }
  }, [user?.id, t]); // Only depend on user.id, not entire user object

  // Data from the last visit stays on screen while it is read again.
  useEffect(() => {
    fetchDashboardData();
  }, [fetchDashboardData, navigationKey]); // Include navigationKey to trigger on navigation

  useEffect(() => {
    if (data) writePageCache(user?.id, "dashboard", data);
  }, [user?.id, data]);

  useLiveUpdates({
    userId: user?.id,
    refresh: () => fetchDashboardData(true),
    onEvent: handleNewMessage,
  });

  return (
    <div className="flex flex-col gap-3 sm:gap-4 xl:gap-5">
      {data ? (
        <>
          <StatusCards data={data} />
          <div ref={setListsElement} className={listsClass}>
            <RepositoryList repositories={data.repositories.slice(0, visibleRows)} />
            <RecentActivity activities={data.activities.slice(0, visibleRows)} />
          </div>
        </>
      ) : (
        <DashboardSkeleton />
      )}
    </div>
  );
}

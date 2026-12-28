import {
  Activity,
  Archive,
  ArchiveRestore,
  Building2,
  Clock,
  FlipHorizontal,
  FolderInput,
  GitFork,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
  SquareKanban,
  Tag,
  TriangleAlert,
  type LucideIcon,
} from "lucide-react";
import { useTranslations } from "use-intl";
import { listComma } from "@/i18n/format-locale";
import { activityBadge, activitySubject, activityTitle, problemReason } from "@/components/activity/activity-text";
import { PageLink } from "@/components/layout/PageLink";
import { useStatusLabel } from "@/components/repositories/StatusFilter";
import { useTimeFormat } from "@/hooks/useTimeFormat";
import { isProblemStatus, type ActivityKind } from "@/lib/activity-kinds";
import { cn, formatDate, formatLastSyncTime } from "@/lib/utils";
import type { ActivityRow } from "@/types/activities";
import { DashboardList, RowText } from "./DashboardList";

const KIND_ICONS: Record<ActivityKind, LucideIcon> = {
  sync: RefreshCw,
  "sync-no-push": RefreshCw,
  retry: RefreshCw,
  mirror: FlipHorizontal,
  import: GitFork,
  snapshot: Archive,
  restore: ArchiveRestore,
  "force-push": ShieldCheck,
  "project-board": SquareKanban,
  move: FolderInput,
  "source-change": Tag,
  organization: Building2,
  reset: RotateCcw,
};

const hasProblem = ({ status, run }: ActivityRow) => isProblemStatus(status) || (run?.failed ?? 0) > 0;

/** The kind of work, or a warning when it needs a look. Spins while it is going on. */
function ActivityIcon({ activity }: { activity: ActivityRow }) {
  const running = activity.inProgress && !activity.waiting;
  const problem = !activity.inProgress && hasProblem(activity);
  const Icon = running ? RefreshCw : problem ? TriangleAlert : activity.kind ? KIND_ICONS[activity.kind] : Activity;
  return (
    <Icon
      aria-hidden
      className={cn(
        "h-4 w-4 shrink-0 text-muted-foreground",
        running && "animate-spin text-blue-600 motion-reduce:animate-none dark:text-blue-400",
        problem &&
          (activity.status === "warning" || activity.status === "pending-approval"
            ? "text-amber-600 dark:text-amber-500"
            : "text-red-600 dark:text-red-500")
      )}
    />
  );
}

export function RecentActivity({ activities }: { activities: ActivityRow[] }) {
  const t = useTranslations("dashboard");
  const tActivity = useTranslations("activity");
  const statusLabel = useStatusLabel();
  // Re-render timestamps when the user changes the 12h/24h preference.
  useTimeFormat();

  /** Whom it was about, and what went wrong. */
  const detail = (activity: ActivityRow) => {
    const { run, inProgress } = activity;
    const subject = activitySubject(activity, tActivity);
    if (run && run.total > 1) {
      if (inProgress) return tActivity("line.progress", { done: run.done, total: run.total });
      return run.failed > 0 ? [subject, tActivity("badge.failedCount", { count: run.failed })].join(listComma()) : subject;
    }
    if (inProgress) return [subject, activityBadge(activity, tActivity, statusLabel).label].filter(Boolean).join(listComma());
    // A run of one repository has the reason in that repository's last entry.
    const entry = run ? run.only : activity;
    const failed = entry?.status === "failed" || entry?.status === "warning";
    return [subject, failed && problemReason(entry)].filter(Boolean).join(": ");
  };

  return (
    <DashboardList title={t("recentActivity")} href="/activity">
      {activities.length === 0 ? (
        <div className="flex flex-col items-center py-8 text-center">
          <Clock className="mb-4 h-10 w-10 text-muted-foreground" />
          <h3 className="text-lg font-medium">{t("noActivityTitle")}</h3>
          <p className="mt-1 text-sm text-muted-foreground">{t("noActivityDescription")}</p>
        </div>
      ) : (
        <ul data-fit-rows>
          {activities.map((activity) => (
            <li key={activity.id} className="flex border-t first:border-t-0">
              <PageLink
                href={activity.repositoryFullName ? `/activity?name=${encodeURIComponent(activity.repositoryFullName)}` : "/activity"}
                className="flex min-w-0 flex-1 items-center gap-3.5 rounded-md py-3 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <ActivityIcon activity={activity} />
                <RowText title={activityTitle(activity, tActivity)} detail={detail(activity)} />
                <span className="shrink-0 text-[13px] text-muted-foreground" title={formatDate(activity.timestamp)}>
                  {formatLastSyncTime(activity.timestamp)}
                </span>
              </PageLink>
            </li>
          ))}
        </ul>
      )}
    </DashboardList>
  );
}

import { CircleCheck, GitFork, RefreshCw } from "lucide-react";
import { useTranslations } from "use-intl";
import { destinationInfo } from "@/components/destination/DestinationIcon";
import { PageLink } from "@/components/layout/PageLink";
import { SourceIcon, repositorySourceInfo } from "@/components/source/SourceIcon";
import { Button } from "@/components/ui/button";
import { useGiteaConfig } from "@/hooks/useGiteaConfig";
import type { Repository } from "@/lib/db/schema";
import { repositoryDestinationLink } from "@/lib/gitea-url";
import { displayStatus, WARNING_STATUS } from "@/lib/repository-status-filter";
import { cn, formatDate } from "@/lib/utils";
import { DashboardList, RowText } from "./DashboardList";

/** Statuses of a repository that has a page on the destination. */
const HAS_MIRROR = ["mirroring", "mirrored", "syncing", "synced", "archived"];

const rowClass =
  "flex min-w-0 flex-1 items-center gap-3 rounded-md py-3 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";

/** A check for the ones that are fine, so the others stand out. */
function RepositoryStatus({ repository }: { repository: Repository }) {
  const t = useTranslations("status");
  const { lastMirrored } = repository;
  const status = displayStatus(repository);
  const label = t.has(status) ? t(status) : status;

  if (status === "mirrored" || status === "synced") {
    return (
      <span className="shrink-0 text-green-600 dark:text-green-500" title={lastMirrored ? `${label}, ${formatDate(lastMirrored)}` : label}>
        <CircleCheck className="h-4 w-4" aria-hidden />
        <span className="sr-only">{label}</span>
      </span>
    );
  }
  const busy = status === "mirroring" || status === "syncing";
  return (
    <span
      className={cn(
        "flex shrink-0 items-center gap-1.5 text-[13px] text-muted-foreground",
        status === "failed" && "text-red-600 dark:text-red-400",
        (status === "pending-approval" || status === WARNING_STATUS) && "text-amber-600 dark:text-amber-400"
      )}
      title={status === WARNING_STATUS ? repository.errorMessage ?? undefined : undefined}
    >
      {busy && <RefreshCw className="h-3.5 w-3.5 animate-spin motion-reduce:animate-none" aria-hidden />}
      {label}
    </span>
  );
}

export function RepositoryList({ repositories }: { repositories: Repository[] }) {
  const t = useTranslations("dashboard");
  const { giteaConfig } = useGiteaConfig();

  const row = (repository: Repository) => {
    const owner = repository.organization || repository.owner;
    const source = repositorySourceInfo(repository);
    const mirror = repositoryDestinationLink(repository, giteaConfig, repository.mirroredLocation || `${owner}/${repository.name}`);
    const content = (
      <>
        <RowText title={repository.name} detail={owner} />
        <RepositoryStatus repository={repository} />
      </>
    );

    return (
      <li key={repository.id} className="flex items-center gap-2 border-t first:border-t-0">
        <a
          href={repository.url}
          target="_blank"
          rel="noopener noreferrer"
          title={t("viewOn", { platform: source.label })}
          className="-ml-1.5 shrink-0 rounded-md p-1.5 text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <SourceIcon provider={source.provider} className="h-4 w-4" />
          <span className="sr-only">{`${repository.fullName}, ${t("viewOn", { platform: source.label })}`}</span>
        </a>
        {/* The mirror, or the app's own page while there is none or it needs a decision. */}
        {mirror.url && HAS_MIRROR.includes(repository.status) ? (
          <a
            href={mirror.url}
            target="_blank"
            rel="noopener noreferrer"
            title={t("viewOn", { platform: destinationInfo({ provider: mirror.provider }).label })}
            className={rowClass}
          >
            {content}
          </a>
        ) : (
          <PageLink href={`/repositories?searchTerm=${encodeURIComponent(repository.fullName)}`} className={rowClass}>
            {content}
          </PageLink>
        )}
      </li>
    );
  };

  return (
    <DashboardList title={t("repositoriesTitle")} href="/repositories">
      {repositories.length === 0 ? (
        <div className="flex flex-col items-center py-8 text-center">
          <GitFork className="mb-4 h-10 w-10 text-muted-foreground" />
          <h3 className="text-lg font-medium">{t("noReposTitle")}</h3>
          <p className="mb-4 mt-1 text-sm text-muted-foreground">{t("noReposDescription")}</p>
          <Button asChild>
            <PageLink href="/config">{t("connectSource")}</PageLink>
          </Button>
        </div>
      ) : (
        <ul data-fit-rows>{repositories.map(row)}</ul>
      )}
    </DashboardList>
  );
}

import { useEffect, useState } from "react";
import { ArrowRight, ExternalLink, RotateCcw, ScrollText } from "lucide-react";
import { useTranslations } from "use-intl";
import { statusBadgeClass } from "@/components/repositories/status-badge";
import { useStatusLabel } from "@/components/repositories/StatusFilter";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { withBase } from "@/lib/base-path";
import { isProblemStatus } from "@/lib/activity-kinds";
import type { ActivityEntry, ActivityRow } from "@/types/activities";
import {
  activityDuration,
  activityTitle,
  canRetry,
  entryLine,
  entryName,
  formatElapsed,
  runRepositories,
  statusChange,
  type RunRepository,
} from "./activity-text";
import { fetchEntries } from "./useActivityRows";

export interface ActivityActions {
  /** Mirror or sync these repositories again. */
  onRetry: (repositoryIds: string[]) => Promise<void>;
  /** Open the server log at this repository. Missing when the account may not read it. */
  onServerLog?: (repository: string) => void;
}

/** How many repositories without a problem show before "Show the other". */
const FEW = 3;
const MANY = 100;

/** Text with its web addresses as links, like the repository a restore made (#810). */
function withLinks(text: string) {
  return text.split(/(https?:\/\/[^\s<>"']*[\w/])/g).map((part, index) =>
    index % 2 === 1 ? (
      <a key={index} href={part} target="_blank" rel="noopener noreferrer" className="underline underline-offset-2">
        {part}
      </a>
    ) : (
      part
    ),
  );
}

/** The entries inside a run, read again whenever its row says something changed. */
function useRunEntries(row: ActivityRow): { entries: ActivityEntry[] | null; failed: boolean } {
  const [state, setState] = useState<{ entries: ActivityEntry[] | null; failed: boolean }>({ entries: null, failed: false });
  const signature = JSON.stringify([row.inProgress, row.status, row.run]);
  // A repository that failed can be retried from here, which the run's own row
  // does not show, so an open one is read again with the list.
  const reread = row.run?.failed ? row : null;
  useEffect(() => {
    let current = true;
    fetchEntries({ run: row.id })
      .then((entries) => current && setState({ entries, failed: false }))
      .catch(() => current && setState((before) => ({ ...before, failed: true })));
    return () => {
      current = false;
    };
  }, [row.id, signature, reread]);
  return state;
}

function EntryActions({ entry, actions }: { entry: ActivityEntry; actions: ActivityActions }) {
  const t = useTranslations("activity");
  const [busy, setBusy] = useState(false);
  const repository = entry.repositoryFullName;
  const heldBack = entry.status === "pending-approval";
  const showLog = !!repository && !!actions.onServerLog && isProblemStatus(entry.status);
  if (!showLog && !canRetry(entry) && !heldBack) return null;

  return (
    <div className="flex shrink-0 gap-2 max-lg:mt-3 max-lg:w-full max-lg:[&>*]:flex-1">
      {showLog && (
        <Button variant="outline" size="sm" onClick={() => actions.onServerLog!(repository)}>
          <ScrollText className="h-4 w-4" />
          {t("tabServerLog")}
        </Button>
      )}
      {heldBack && (
        <Button variant="outline" size="sm" asChild>
          <a href={withBase(`/repositories?searchTerm=${encodeURIComponent(repository ?? entry.repositoryName ?? "")}`)}>
            <ExternalLink className="h-4 w-4" />
            {t("openRepository")}
          </a>
        </Button>
      )}
      {canRetry(entry) && (
        <Button
          variant="outline"
          size="sm"
          disabled={busy}
          onClick={async () => {
            setBusy(true);
            await actions.onRetry([entry.repositoryId!]);
            setBusy(false);
          }}
        >
          <RotateCcw className="h-4 w-4" />
          {t("retry")}
        </Button>
      )}
    </div>
  );
}

/** "Failed -> Synced": what the repository showed before the work and after it (#835). */
function StatusChange({ repository, className }: { repository: Pick<RunRepository, "entry" | "also">; className?: string }) {
  const t = useTranslations("activity");
  const statusLabel = useStatusLabel();
  const change = statusChange(repository);
  // The same status again would repeat on nearly every repository and hide the ones that changed.
  if (!change || change.before === change.after) return null;
  const badge = (status: string) => (
    <Badge variant="secondary" className={statusBadgeClass(status)}>
      {statusLabel(status)}
    </Badge>
  );
  return (
    <div className={className}>
      <span className="sr-only">
        {t("statusBeforeAfter", { before: statusLabel(change.before), after: statusLabel(change.after) })}
      </span>
      <span aria-hidden="true" className="flex flex-wrap items-center gap-1.5">
        {badge(change.before)}
        <ArrowRight className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
        {badge(change.after)}
      </span>
    </div>
  );
}

/** A repository that needs a look, with its reason in full. */
export function ProblemRepository({ repository, actions }: { repository: RunRepository; actions: ActivityActions }) {
  const t = useTranslations("activity");
  const { entry, also } = repository;
  return (
    <div className="flex items-start gap-4 border-b p-3 last:border-b-0 max-lg:flex-col max-lg:gap-0">
      <div className="min-w-0 flex-1 text-sm">
        <p className="break-words font-medium">{entryName(entry)}</p>
        <p className="mt-0.5 break-words text-muted-foreground">{entryLine(entry, t)}</p>
        {also
          .filter((other) => other.kind !== entry.kind || other.message !== entry.message)
          .map((other) => (
            <p key={other.id} className="mt-0.5 break-words text-muted-foreground">
              {t("alsoHappened", { what: activityTitle(other, t), line: entryLine(other, t) })}
            </p>
          ))}
        <StatusChange repository={repository} className="mt-1.5" />
      </div>
      <EntryActions entry={entry} actions={actions} />
    </div>
  );
}

export function PlainRepository({ repository }: { repository: RunRepository }) {
  const t = useTranslations("activity");
  const { entry } = repository;
  const duration = activityDuration(entry, 0);
  const name = entryName(entry);
  return (
    <div className="flex min-h-10 items-center gap-x-4 border-b px-3 text-sm last:border-b-0 max-lg:flex-wrap max-lg:py-2.5">
      <span className="w-64 shrink-0 truncate max-lg:w-auto max-lg:min-w-0 max-lg:flex-1" title={name}>
        {name}
      </span>
      <span className="min-w-0 flex-1 truncate text-muted-foreground max-lg:order-last max-lg:basis-full" title={entry.message}>
        {entryLine(entry, t)}
      </span>
      <StatusChange repository={repository} className="shrink-0 max-lg:order-last max-lg:mt-1 max-lg:basis-full" />
      {duration !== null && (
        <span className="shrink-0 tabular-nums text-muted-foreground">{formatElapsed(duration)}</span>
      )}
    </div>
  );
}

/** What was written about a single entry, as it was written. */
function EntryText({ row, actions }: { row: ActivityEntry; actions: ActivityActions }) {
  return (
    <div className="flex items-start gap-4 p-3 text-sm max-lg:flex-col max-lg:gap-0">
      <div className="min-w-0 flex-1">
        <p className="break-words">{row.message}</p>
        {row.details && row.details !== row.message && (
          <p className="mt-1 max-h-64 overflow-auto whitespace-pre-wrap break-words text-muted-foreground">
            {withLinks(row.details)}
          </p>
        )}
        <StatusChange repository={{ entry: row, also: [] }} className="mt-1.5" />
      </div>
      <EntryActions entry={row} actions={actions} />
    </div>
  );
}

function RunDetails({ row, actions }: { row: ActivityRow; actions: ActivityActions }) {
  const t = useTranslations("activity");
  const { entries, failed } = useRunEntries(row);
  const [shown, setShown] = useState(FEW);
  const [retrying, setRetrying] = useState(false);

  if (!entries) {
    return failed ? (
      <p className="p-3 text-sm text-muted-foreground">{t("fetchFailed")}</p>
    ) : (
      <div className="space-y-2 p-3">
        <Skeleton className="h-5 w-2/3" />
        <Skeleton className="h-5 w-1/2" />
      </div>
    );
  }

  const repositories = runRepositories(entries);
  // Runs from before their entries were linked have none to show.
  if (repositories.length === 0) return <EntryText row={row} actions={actions} />;

  const problems = repositories.filter(
    ({ entry, also }) => isProblemStatus(entry.status) || also.some((other) => isProblemStatus(other.status)),
  );
  const rest = repositories.slice(problems.length);
  const left = rest.length - shown;
  const retryable = problems.filter(({ entry }) => canRetry(entry)).map(({ entry }) => entry.repositoryId!);

  return (
    <>
      {row.organizationId && row.details && (
        <p className="border-b p-3 text-sm text-muted-foreground">{withLinks(row.details)}</p>
      )}
      {retryable.length > 1 && (
        <div className="flex items-center justify-between gap-4 border-b p-3 text-sm font-medium">
          {t("badge.failedCount", { count: retryable.length })}
          <Button
            variant="outline"
            size="sm"
            disabled={retrying}
            onClick={async () => {
              setRetrying(true);
              await actions.onRetry(retryable);
              setRetrying(false);
            }}
          >
            <RotateCcw className="h-4 w-4" />
            {t("retryAll", { count: retryable.length })}
          </Button>
        </div>
      )}
      {problems.map((repository) => (
        <ProblemRepository key={repository.key} repository={repository} actions={actions} />
      ))}
      {rest.slice(0, shown).map((repository) => (
        <PlainRepository key={repository.key} repository={repository} />
      ))}
      {left > 0 && (
        <button
          type="button"
          onClick={() => setShown((count) => count + MANY)}
          className="flex h-10 w-full cursor-pointer items-center px-3 text-sm font-medium hover:bg-muted/50"
        >
          {left > MANY ? t("showMore", { count: MANY }) : t("showOthers", { count: left })}
        </button>
      )}
    </>
  );
}

/** What opening a row shows: a run's repositories, or an entry's own text. */
export function ActivityDetails({ row, actions }: { row: ActivityRow; actions: ActivityActions }) {
  return (
    <div className="overflow-hidden rounded-md border bg-background">
      {row.run ? <RunDetails row={row} actions={actions} /> : <EntryText row={row} actions={actions} />}
    </div>
  );
}

import { useDirection } from "@radix-ui/react-direction";
import { useCallback, useEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { CircleAlert, CircleCheck, Info, LoaderCircle, Play, Trash2, TriangleAlert } from "lucide-react";
import { useTranslations } from "use-intl";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { withBase } from "@/lib/base-path";
import { cn } from "@/lib/utils";
import { formatLocale } from "@/i18n/format-locale";
import type { DatabaseCleanupConfig } from "@/types/config";
import { OptionRow } from "./settings-ui";

const MAINTENANCE_API_PATH = withBase("/api/cleanup/maintenance");
const CLEAR_HISTORY_API_PATH = withBase("/api/activities/cleanup");
const REPOSITORY_CLEANUP_API_PATH = withBase("/api/cleanup/trigger");

/** A run that answers at once would only flash its progress, so it stays up this long. */
const MIN_RUNNING_MS = 700;

/** What the ⓘ next to a result opens. */
export interface CleanupRunDetails {
  title: string;
  text?: string;
  items?: string[];
  itemsLabel?: string;
  /** Repositories on the destination the run did not touch, with the reason. */
  leftAlone?: string[];
  errors?: string[];
}

/**
 * A Run now as the card shows it (#547). The result stays until the next run
 * or a reload, so its details stay one click away.
 */
export type CleanupRunState =
  | { kind: "idle" }
  | { kind: "running"; text: string }
  | { kind: "done"; tone: "success" | "warning"; text: string; details?: CleanupRunDetails }
  | { kind: "error"; text: string; details: CleanupRunDetails };

/** `failed` words an error the server sent no message for. */
async function post<T>(path: string, failed: (status: number) => string): Promise<T> {
  const started = Date.now();
  try {
    const response = await fetch(path, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    });
    const body = await response.json().catch(() => ({}));
    if (!response.ok || body?.success === false) {
      throw new Error(body?.error || body?.message || failed(response.status));
    }
    return body as T;
  } finally {
    const left = MIN_RUNNING_MS - (Date.now() - started);
    if (left > 0) await new Promise((resolve) => setTimeout(resolve, left));
  }
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The state and the run for Log Cleanup's Clean up now. */
export function useDatabaseMaintenanceRun(
  onRecorded?: (times: { lastRun: Date; nextRun: Date }) => void
) {
  const t = useTranslations("config.cleanup");
  const [state, setState] = useState<CleanupRunState>({ kind: "idle" });

  const run = useCallback(
    /** `retentionAge` is the retention period as it reads after "older than". */
    async (retentionAge: string) => {
      setState({ kind: "running", text: t("removingOlderThan", { age: retentionAge }) });
      try {
        const result = await post<{
          eventsDeleted: number;
          mirrorJobsDeleted: number;
          lastRun: string;
          nextRun: string;
        }>(MAINTENANCE_API_PATH, (status) => t("requestFailed", { status }));
        onRecorded?.({ lastRun: new Date(result.lastRun), nextRun: new Date(result.nextRun) });
        const removed = result.eventsDeleted + result.mirrorJobsDeleted;
        setState({
          kind: "done",
          tone: "success",
          text:
            removed === 0
              ? t("nothingOlderThan", { age: retentionAge })
              : t("removedCounts", { entries: result.mirrorJobsDeleted, events: result.eventsDeleted }),
        });
      } catch (error) {
        const message = errorText(error);
        setState({
          kind: "error",
          text: t("failed", { message }),
          details: { title: t("maintenanceFailed"), errors: [message] },
        });
      }
    },
    [onRecorded, t]
  );

  return { state, run };
}

/** Clears the whole Activity Log, whatever the retention period. Asks first. */
export function ClearHistoryRow() {
  const t = useTranslations("config.cleanup");
  const tCommon = useTranslations("common");
  const [state, setState] = useState<CleanupRunState>({ kind: "idle" });
  const [asking, setAsking] = useState(false);

  const clear = async () => {
    setAsking(false);
    setState({ kind: "running", text: t("clearing") });
    try {
      const { result } = await post<{ result: { mirrorJobsDeleted: number; eventsDeleted: number } }>(
        CLEAR_HISTORY_API_PATH,
        (status) => t("requestFailed", { status })
      );
      setState({
        kind: "done",
        tone: "success",
        text: t("removedCounts", { entries: result.mirrorJobsDeleted, events: result.eventsDeleted }),
      });
    } catch (error) {
      const message = errorText(error);
      setState({ kind: "error", text: t("failed", { message }), details: { title: t("clearTitle"), errors: [message] } });
    }
  };

  return (
    <>
      <OptionRow
        label={t("clearLabel")}
        subContent={
          <RunStatusLine
            state={state}
            className="text-[13px] text-muted-foreground"
            idle={<p className="text-[13px] text-muted-foreground">{t("clearHint")}</p>}
          />
        }
        right={
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="h-8 shrink-0 gap-1.5 text-xs text-destructive hover:text-destructive"
            onClick={() => setAsking(true)}
            disabled={state.kind === "running"}
          >
            <Trash2 className="h-3.5 w-3.5" />
            {t("clearButton")}
          </Button>
        }
      />
      <Dialog open={asking} onOpenChange={setAsking}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t("clearTitle")}</DialogTitle>
            <DialogDescription>{t("clearConfirm")}</DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setAsking(false)}>
              {tCommon("cancel")}
            </Button>
            <Button variant="destructive" onClick={() => void clear()}>
              {t("clearButton")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}

/** The state and the run for Repository Cleanup's Run now. */
export function useRepositoryCleanupRun() {
  const t = useTranslations("config.cleanup");
  const [state, setState] = useState<CleanupRunState>({ kind: "idle" });

  const run = useCallback(async () => {
    setState({ kind: "running", text: t("checkingSources") });
    try {
      const { results } = await post<{
        results: {
          orphanedCount: number;
          processedCount: number;
          errorCount: number;
          errors: string[];
          repositories: string[];
          waiting?: { fullName: string; actOn: string }[];
          leftAlone?: string[];
          dryRun: boolean;
          action: "skip" | "archive" | "delete";
        };
      }>(REPOSITORY_CLEANUP_API_PATH, (status) => t("requestFailed", { status }));
      const found = results.orphanedCount;
      const itemsLabel = t("itemsGone");
      // Repositories inside the wait before acting (#549) show their date.
      const waiting = results.waiting ?? [];
      const actOnByName = new Map(waiting.map((entry) => [entry.fullName, entry.actOn] as const));
      const items = results.repositories.map((name) => {
        const actOn = actOnByName.get(name);
        return actOn
          ? t("waitingUntil", {
              name,
              date: new Date(actOn).toLocaleDateString(formatLocale(), { dateStyle: "medium" }),
            })
          : name;
      });
      if (results.orphanedCount === 0) {
        setState({ kind: "done", tone: "success", text: t("allSourcesPresent") });
      } else if (results.dryRun) {
        setState({
          kind: "done",
          tone: "success",
          text: t("dryRunSummary", { found, waiting: waiting.length }),
          details: {
            title: t("dryRunTitle"),
            text: t("dryRunText"),
            items,
            itemsLabel,
          },
        });
      } else {
        const counts: string[] = [];
        if (results.processedCount > 0 || waiting.length === 0) {
          counts.push(t("countProcessed", { action: results.action, count: results.processedCount }));
        }
        if (waiting.length > 0) counts.push(t("countWaiting", { count: waiting.length }));
        const leftAlone = results.leftAlone ?? [];
        // They were archived or removed here, but the repository at their address is not their mirror.
        if (leftAlone.length > 0) counts.push(t("countLeftAlone", { count: leftAlone.length }));
        if (results.errorCount > 0) counts.push(t("countFailed", { count: results.errorCount }));
        setState({
          kind: "done",
          tone: results.errorCount > 0 ? "warning" : "success",
          text: t("cleanupSummary", { found, counts: counts.join(t("listSeparator")) }),
          details: {
            title: t("cleanupTitle"),
            items,
            itemsLabel,
            leftAlone,
            errors: results.errors,
          },
        });
      }
    } catch (error) {
      const message = errorText(error);
      setState({
        kind: "error",
        text: t("failed", { message }),
        details: { title: t("cleanupFailed"), errors: [message] },
      });
    }
  }, [t]);

  return { state, run };
}

/**
 * One line of text. When it does not fit, it scrolls to its end and back;
 * with reduced motion it is cut off with an ellipsis.
 */
function MarqueeText({ text, className }: { text: string; className?: string }) {
  const outer = useRef<HTMLSpanElement>(null);
  const [overflow, setOverflow] = useState(0);
  // The hidden end is on the left of a right to left line.
  const sign = useDirection() === "rtl" ? "" : "-";

  useEffect(() => {
    const element = outer.current;
    if (!element) return;
    const measure = () => {
      const extra = element.scrollWidth - element.clientWidth;
      setOverflow(extra > 1 ? extra : 0);
    };
    setOverflow(0);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [text]);

  const style = overflow
    ? ({
        "--marquee-shift": `${sign}${overflow + 12}px`,
        "--marquee-duration": `${Math.max(4, overflow / 30 + 3)}s`,
      } as CSSProperties)
    : undefined;

  return (
    <span
      ref={outer}
      title={overflow ? text : undefined}
      className={cn("block min-w-0 truncate", overflow && "cleanup-marquee-mask", className)}
    >
      <span className={overflow ? "cleanup-marquee" : undefined} style={style}>
        {text}
      </span>
    </span>
  );
}

function RunDetailsDialog({
  details,
  open,
  onOpenChange,
}: {
  details: CleanupRunDetails;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const t = useTranslations("config.cleanup");
  const tCommon = useTranslations("common");
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-[520px]">
        <DialogHeader>
          <DialogTitle>{details.title}</DialogTitle>
          {details.text && <DialogDescription>{details.text}</DialogDescription>}
        </DialogHeader>
        {details.errors && details.errors.length > 0 && (
          <div className="space-y-2">
            <p className="text-xs font-medium uppercase tracking-wider text-muted-foreground">
              {t("errorsHeading", { count: details.errors.length })}
            </p>
            <ul className="max-h-48 space-y-1.5 overflow-y-auto rounded-md border border-destructive/30 bg-destructive/5 p-3 text-sm">
              {details.errors.map((error, index) => (
                <li key={index} className="whitespace-pre-wrap break-words">
                  {error}
                </li>
              ))}
            </ul>
          </div>
        )}
        {details.items && details.items.length > 0 && (
          <div className="space-y-2">
            <p className="text-xs font-medium uppercase tracking-wider text-muted-foreground">
              {t("itemsHeading", { label: details.itemsLabel ?? t("items"), count: details.items.length })}
            </p>
            <ul className="max-h-64 space-y-1 overflow-y-auto rounded-md border border-border bg-muted/40 p-3 font-mono text-[13px]">
              {details.items.map((item) => (
                <li key={item} className="break-all">
                  {item}
                </li>
              ))}
            </ul>
          </div>
        )}
        {details.leftAlone && details.leftAlone.length > 0 && (
          <div className="space-y-2">
            <p className="text-xs font-medium uppercase tracking-wider text-muted-foreground">
              {t("leftAloneHeading", { count: details.leftAlone.length })}
            </p>
            <p className="text-sm text-muted-foreground">{t("leftAloneText")}</p>
            <ul className="max-h-48 space-y-1 overflow-y-auto rounded-md border border-amber-500/30 bg-amber-500/5 p-3 font-mono text-[13px]">
              {details.leftAlone.map((line) => (
                <li key={line} className="break-words">
                  {line}
                </li>
              ))}
            </ul>
          </div>
        )}
        <DialogFooter>
          <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
            {tCommon("close")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/**
 * The status of a run in one line: a spinner while it runs, then the outcome
 * with an ⓘ that opens the details when there are any. `idle` is what the
 * line says before the first run.
 */
function RunStatusLine({
  state,
  idle,
  className,
}: {
  state: CleanupRunState;
  idle: ReactNode;
  className?: string;
}) {
  const t = useTranslations("config.cleanup");
  const [detailsOpen, setDetailsOpen] = useState(false);
  if (state.kind === "idle") return <>{idle}</>;

  const details = state.kind === "running" ? undefined : state.details;
  const icon =
    state.kind === "running" ? (
      <LoaderCircle className="h-3.5 w-3.5 shrink-0 animate-spin text-muted-foreground" />
    ) : state.kind === "error" ? (
      <CircleAlert className="h-3.5 w-3.5 shrink-0 text-destructive" />
    ) : state.tone === "warning" ? (
      <TriangleAlert className="h-3.5 w-3.5 shrink-0 text-amber-500" />
    ) : (
      <CircleCheck className="h-3.5 w-3.5 shrink-0 text-emerald-500" />
    );

  return (
    <div role="status" aria-live="polite" className={cn("flex min-w-0 items-center gap-2", className)}>
      {icon}
      <MarqueeText text={state.kind === "running" ? `${state.text}…` : state.text} />
      {details && (
        <>
          <button
            type="button"
            onClick={() => setDetailsOpen(true)}
            aria-label={t("showDetails")}
            className="shrink-0 rounded-full text-muted-foreground/70 transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <Info className="h-3.5 w-3.5" />
          </button>
          <RunDetailsDialog details={details} open={detailsOpen} onOpenChange={setDetailsOpen} />
        </>
      )}
    </div>
  );
}

function RunNowButton({ running, onClick }: { running: boolean; onClick: () => void }) {
  const t = useTranslations("config.cleanup");
  return (
    <Button
      type="button"
      variant="outline"
      size="sm"
      className="h-8 shrink-0 gap-1.5 text-xs"
      onClick={onClick}
      disabled={running}
    >
      {running ? <LoaderCircle className="h-3.5 w-3.5 animate-spin" /> : <Play className="h-3.5 w-3.5" />}
      {running ? t("running") : t("runNow")}
    </Button>
  );
}

/**
 * Log Cleanup's Clean up now row (#547), laid out like the switch rows on
 * the other cards. Its description turns into the run's status.
 */
export function DatabaseMaintenanceRunRow({
  state,
  retentionAge,
  onRun,
}: {
  state: CleanupRunState;
  /** The retention period as it reads after "older than". */
  retentionAge: string;
  onRun: () => void;
}) {
  const t = useTranslations("config.cleanup");
  return (
    <OptionRow
      label={t("runMaintenanceNow")}
      subContent={
        <RunStatusLine
          state={state}
          className="text-[13px] text-muted-foreground"
          idle={
            <p className="text-[13px] text-muted-foreground">
              {t("removesOlderThan", { age: retentionAge })}
            </p>
          }
        />
      }
      right={<RunNowButton running={state.kind === "running"} onClick={onRun} />}
    />
  );
}

/** Repository Cleanup's footer line: the schedule, or the run's status (#547). */
export function RepositoryCleanupFooterStatus({ state }: { state: CleanupRunState }) {
  const t = useTranslations("config.cleanup");
  return (
    <RunStatusLine
      state={state}
      className="flex-1 text-xs text-muted-foreground"
      idle={
        <div className="flex min-w-0 items-center gap-2 text-xs text-muted-foreground/70">
          <Info className="h-3.5 w-3.5 shrink-0" />
          <span>{t("checksEvery")}</span>
        </div>
      }
    />
  );
}

/** What a run will change, or null for a dry run or the skip action. */
function plannedAction(
  config: DatabaseCleanupConfig
): { action: "archive" | "delete"; destination: boolean; days: number } | null {
  const action = config.orphanedRepoAction ?? "archive";
  if (config.dryRun || action === "skip") return null;
  const days = Math.max(0, Math.floor(config.orphanedRepoGraceDays ?? 0));
  return { action, destination: Boolean(config.deleteFromGitea), days };
}

/**
 * Repository Cleanup's Run now (#547). A run that changes anything asks
 * first; a dry run or the skip action does not.
 */
export function RunRepositoryCleanupButton({
  config,
  state,
  onRun,
}: {
  config: DatabaseCleanupConfig;
  state: CleanupRunState;
  onRun: () => void;
}) {
  const t = useTranslations("config.cleanup");
  const tCommon = useTranslations("common");
  const [confirming, setConfirming] = useState(false);
  const plan = plannedAction(config);
  const warning = !plan
    ? null
    : plan.action === "archive"
      ? plan.destination
        ? t("warnArchiveDestination", { days: plan.days })
        : t("warnArchiveLocal", { days: plan.days })
      : plan.destination
        ? t("warnDeleteDestination", { days: plan.days })
        : t("warnDeleteLocal", { days: plan.days });

  return (
    <>
      <RunNowButton
        running={state.kind === "running"}
        onClick={() => (warning ? setConfirming(true) : onRun())}
      />
      <Dialog open={confirming} onOpenChange={setConfirming}>
        <DialogContent className="sm:max-w-[460px]">
          <DialogHeader>
            <DialogTitle>{t("confirmTitle")}</DialogTitle>
            <DialogDescription>
              {t("confirmIntro")} {warning}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => setConfirming(false)}>
              {tCommon("cancel")}
            </Button>
            <Button
              type="button"
              variant={config.orphanedRepoAction === "delete" ? "destructive" : "default"}
              onClick={() => {
                setConfirming(false);
                onRun();
              }}
            >
              {t("runCleanup")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}

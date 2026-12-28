import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { usePageInFocus } from "@/hooks/usePageInFocus";
import {
  ArrowRight,
  Ban,
  ChevronRight,
  CircleCheck,
  CircleX,
  Clock,
  Info,
  LoaderCircle,
  Minus,
  MoveRight,
  RefreshCw,
  TriangleAlert,
} from "lucide-react";
import { useTranslations } from "use-intl";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { Progress } from "@/components/ui/progress";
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
import { placementBarMode } from "@/lib/mirror-placement";
import type {
  BlockedMove,
  PlacementPreview,
  PlacementSkip,
  PlacementSummary,
  PlannedMove,
} from "@/lib/mirror-placement";
import type { PlacementItemStatus, PlacementRunItem, PlacementRunState } from "@/lib/mirror-placement-run";

const SUMMARY_PATH = withBase("/api/placement/summary");
const PREVIEW_PATH = withBase("/api/placement/preview");
const RUN_PATH = withBase("/api/placement/run");
const RENAME_KEY = "gitea-mirror:placement-rename";

/** A failed request the server gave no message for; the dialog words it. */
class RequestFailed extends Error {
  constructor(readonly status: number) {
    super(`Request failed (${status})`);
  }
}

async function call<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(path, {
    ...init,
    headers: { "Content-Type": "application/json", ...init?.headers },
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok || body?.success === false) {
    const message = body?.error || body?.message;
    if (message) throw new Error(message);
    throw new RequestFailed(response.status);
  }
  return body as T;
}

function readRename(): boolean {
  try {
    return localStorage.getItem(RENAME_KEY) !== "false";
  } catch {
    return true;
  }
}

function saveRename(value: boolean) {
  try {
    localStorage.setItem(RENAME_KEY, String(value));
  } catch {
    // Only a convenience.
  }
}

type PlacementState = {
  summary: PlacementSummary | null;
  run: PlacementRunState | null;
  running: boolean;
  /** Mirrors the run has finished with, moved or not. */
  settled: number;
  /** Mirrors not where the settings put them. */
  count: number;
  /**
   * What the page bar shows: "prompt" when a change made on this page left
   * mirrors out of place, "run" for a move started here, null when it is put away.
   */
  bar: "prompt" | "run" | null;
  dismiss: () => void;
  openDialog: () => void;
};

const PlacementContext = createContext<PlacementState | null>(null);

function usePlacement(): PlacementState {
  const value = useContext(PlacementContext);
  if (!value) throw new Error("MirrorPlacementProvider is missing");
  return value;
}

/**
 * Where existing mirrors stand against the settings (#550), shared by the
 * Organization Structure card's footer and the bar at the bottom of the
 * page. Asks again after every saved change.
 */
export function MirrorPlacementProvider({
  refreshKey,
  isSaving,
  saveFailed = false,
  children,
}: {
  refreshKey: string;
  isSaving?: boolean;
  /** The last save of these settings failed, so the server still has the old ones. */
  saveFailed?: boolean;
  children: ReactNode;
}) {
  const [summary, setSummary] = useState<PlacementSummary | null>(null);
  const [summaryKey, setSummaryKey] = useState<string | null>(null);
  const [run, setRun] = useState<PlacementRunState | null>(null);
  const [open, setOpen] = useState(false);
  // The settings as the page opened, once saved: only a change from them asks.
  const [baseKey, setBaseKey] = useState<string | null>(null);
  const [dismissedKey, setDismissedKey] = useState<string | null>(null);
  const [runStartedHere, setRunStartedHere] = useState(false);
  const keyRef = useRef(refreshKey);
  keyRef.current = refreshKey;

  const refresh = useCallback(async () => {
    const key = keyRef.current;
    try {
      const next = await call<PlacementSummary>(SUMMARY_PATH);
      setSummary(next);
      setSummaryKey(key);
      setBaseKey((base) => base ?? key);
    } catch {
      setSummary(null);
    }
  }, []);

  // After the settings are saved, not while they are.
  useEffect(() => {
    if (isSaving) return;
    const timer = setTimeout(refresh, 500);
    return () => clearTimeout(timer);
  }, [refreshKey, isSaving, refresh]);

  // A run started before a reload is picked up again.
  useEffect(() => {
    call<{ run: PlacementRunState | null }>(RUN_PATH)
      .then(({ run }) => run && run.state !== "done" && setRun(run))
      .catch(() => undefined);
  }, []);

  const running = run !== null && run.state !== "done";
  const isPageInFocus = usePageInFocus();
  useEffect(() => {
    if (!running || !isPageInFocus) return;
    const timer = setInterval(async () => {
      try {
        const { run: next } = await call<{ run: PlacementRunState | null }>(RUN_PATH);
        setRun(next);
        if (!next || next.state === "done") refresh();
      } catch {
        // Try again on the next tick.
      }
    }, 1200);
    return () => clearInterval(timer);
  }, [running, isPageInFocus, refresh]);

  // A finished move's message is about the old settings; a new change replaces it.
  useEffect(() => {
    setRunStartedHere((startedHere) => (startedHere && run?.state === "done" ? false : startedHere));
  }, [refreshKey]);

  const count = summary?.outOfPlace ?? 0;
  const settled = run ? run.items.filter((item) => item.status !== "waiting" && item.status !== "moving").length : 0;
  const bar = placementBarMode({
    supported: Boolean(summary?.supported),
    outOfPlace: count,
    baseKey,
    summaryKey,
    currentKey: refreshKey,
    dismissedKey,
    saveFailed,
    runStartedHere: runStartedHere && run !== null,
  });

  const value = useMemo<PlacementState>(
    () => ({
      summary,
      run,
      running,
      settled,
      count,
      bar,
      dismiss: () => {
        setDismissedKey(keyRef.current);
        setRunStartedHere(false);
      },
      openDialog: () => setOpen(true),
    }),
    [summary, run, running, settled, count, bar]
  );

  return (
    <PlacementContext.Provider value={value}>
      {children}
      <MirrorPlacementDialog
        open={open}
        onOpenChange={setOpen}
        run={run}
        onRun={(next) => {
          setRun(next);
          if (next) setRunStartedHere(true);
        }}
        onChanged={refresh}
      />
    </PlacementContext.Provider>
  );
}

/** The footer of the Organization Structure card: always there, quiet. */
export function MirrorPlacementFooter() {
  const t = useTranslations("config.placement");
  const { summary, run, running, settled, count, openDialog } = usePlacement();

  if (!running && (!summary?.supported || summary.outOfPlace + summary.inPlace === 0)) {
    return <FooterText icon={Info}>{t("footerNewOnly")}</FooterText>;
  }

  return (
    <>
      {running ? (
        <FooterText icon={LoaderCircle} spin>
          {t("movingProgress", { settled, total: run!.items.length })}
        </FooterText>
      ) : count > 0 ? (
        <FooterText icon={TriangleAlert} tone="warning">
          {t("footerOutOfPlace", { count })}
        </FooterText>
      ) : (
        <FooterText icon={CircleCheck}>{t("footerInPlace")}</FooterText>
      )}
      {(running || count > 0) && (
        <Button type="button" variant="outline" size="sm" className="h-8 shrink-0 gap-1.5 text-xs" onClick={openDialog}>
          {running ? t("view") : <><MoveRight className="h-3.5 w-3.5" />{t("reviewAndMove")}</>}
        </Button>
      )}
    </>
  );
}

/**
 * The bar at the bottom of the Configuration page. It comes up when a change
 * on the page leaves mirrors out of place, wherever the page is scrolled,
 * and while a move started here runs. Not now puts it away until the next
 * change; the card's footer stays.
 */
export function MirrorPlacementBar() {
  const t = useTranslations("config.placement");
  const tc = useTranslations("common");
  const { bar, run: lastRun, running, settled, count, dismiss, openDialog } = usePlacement();
  if (!bar) return null;

  const run = bar === "run" ? lastRun : null;
  const total = run?.items.length ?? 0;
  const moved = run ? run.items.filter((item) => item.status === "moved" || item.status === "recorded").length : 0;
  const failed = run ? run.items.filter((item) => item.status === "failed").length : 0;
  const done = run !== null && !running;

  let icon = <TriangleAlert className="h-5 w-5 shrink-0 text-amber-500" />;
  let title = t("barOutOfPlace", { count });
  let detail = t("barOutOfPlaceDetail");
  if (run && running) {
    icon = <LoaderCircle className="h-5 w-5 shrink-0 animate-spin text-muted-foreground" />;
    title = t("movingProgress", { settled, total });
    detail = t("barRunningDetail");
  } else if (done) {
    icon = failed > 0
      ? <TriangleAlert className="h-5 w-5 shrink-0 text-amber-500" />
      : <CircleCheck className="h-5 w-5 shrink-0 text-emerald-500" />;
    title =
      moved === total
        ? t("movedAll", { count: moved })
        : failed > 0
          ? t("movedSomeFailed", { moved, total, failed })
          : t("movedSomeMirrors", { moved, total });
    detail = moved === total ? t("barDoneDetail") : t("barDonePartialDetail");
  }

  return (
    // Pinned to the very bottom of the scroll area (past its padding), over a
    // fade, so nothing shows through under the bar.
    <div className="pointer-events-none sticky -bottom-4 z-30 -mb-4 bg-linear-to-t from-background from-60% to-transparent pb-[max(1rem,env(safe-area-inset-bottom))] pt-6 sm:-bottom-6 sm:-mb-6 sm:pb-6">
      <div
        role="status"
        className="pointer-events-auto flex flex-wrap items-center gap-x-4 gap-y-3 rounded-xl border border-border bg-card px-4 py-3 shadow-[0_8px_30px_rgb(0_0_0/0.12)] animate-in fade-in slide-in-from-bottom-4 duration-300 dark:shadow-[0_8px_30px_rgb(0_0_0/0.5)] sm:flex-nowrap sm:px-5"
      >
        <div className="flex min-w-0 flex-1 items-start gap-3">
          {icon}
          <div className="min-w-0">
            <p className="text-sm font-medium">{title}</p>
            <p className="text-xs text-muted-foreground">{detail}</p>
          </div>
        </div>
        <div className="flex w-full shrink-0 items-center justify-end gap-2 sm:w-auto">
          {!(run && running) && (
            <Button type="button" variant="ghost" size="sm" onClick={dismiss}>
              {done ? tc("close") : t("notNow")}
            </Button>
          )}
          <Button
            type="button"
            size="sm"
            className="gap-1.5"
            onClick={openDialog}
          >
            {run ? t("view") : <><MoveRight className="h-4 w-4" />{t("reviewAndMove")}</>}
          </Button>
        </div>
      </div>
    </div>
  );
}

function FooterText({
  icon: Icon,
  tone,
  spin,
  children,
}: {
  icon: typeof Info;
  tone?: "warning";
  spin?: boolean;
  children: ReactNode;
}) {
  return (
    <div
      className={cn(
        "flex min-w-0 items-center gap-2 text-xs",
        tone === "warning" ? "text-amber-700 dark:text-amber-400" : "text-muted-foreground/80"
      )}
    >
      <Icon className={cn("h-3.5 w-3.5 shrink-0", spin && "animate-spin")} />
      <span className="min-w-0">{children}</span>
    </div>
  );
}

type View =
  | { kind: "loading" }
  | { kind: "error"; error: unknown }
  | { kind: "preview"; preview: PlacementPreview };

function MirrorPlacementDialog({
  open,
  onOpenChange,
  run,
  onRun,
  onChanged,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  run: PlacementRunState | null;
  onRun: (run: PlacementRunState | null) => void;
  onChanged: () => void;
}) {
  const t = useTranslations("config.placement");
  const tc = useTranslations("common");
  const [rename, setRename] = useState(readRename);
  const [view, setView] = useState<View>({ kind: "loading" });
  const [starting, setStarting] = useState(false);
  const [showRun, setShowRun] = useState(false);
  const [blockedAtStart, setBlockedAtStart] = useState(0);
  const request = useRef(0);

  const load = useCallback(async (withRename: boolean) => {
    const id = ++request.current;
    setView({ kind: "loading" });
    try {
      const preview = await call<PlacementPreview>(PREVIEW_PATH, {
        method: "POST",
        body: JSON.stringify({ rename: withRename }),
      });
      if (id === request.current) setView({ kind: "preview", preview });
    } catch (error) {
      if (id === request.current) setView({ kind: "error", error });
    }
  }, []);

  const running = run !== null && run.state !== "done";
  useEffect(() => {
    if (!open) return;
    if (running) {
      setShowRun(true);
      return;
    }
    if (!showRun) load(rename);
  }, [open]);

  const toggleRename = (value: boolean) => {
    setRename(value);
    saveRename(value);
    load(value);
  };

  const start = async (preview: PlacementPreview) => {
    setStarting(true);
    try {
      const { run } = await call<{ run: PlacementRunState }>(RUN_PATH, {
        method: "POST",
        body: JSON.stringify({ rename: preview.rename, moves: preview.moves.map((move) => ({ id: move.id, to: move.to })) }),
      });
      onRun(run);
      setBlockedAtStart(preview.blocked.length);
      setShowRun(true);
    } catch (error) {
      setView({ kind: "error", error });
    } finally {
      setStarting(false);
    }
  };

  const checkAgain = () => {
    setShowRun(false);
    onRun(null);
    onChanged();
    load(rename);
  };

  const close = (next: boolean) => {
    if (!next && run?.state === "done") {
      setShowRun(false);
      onRun(null);
      onChanged();
    }
    onOpenChange(next);
  };

  return (
    <Dialog open={open} onOpenChange={close}>
      <DialogContent className="flex max-h-[min(88vh,52rem)] flex-col gap-0 p-0 sm:max-w-2xl">
        {showRun && run ? (
          <RunView run={run} blocked={blockedAtStart} onCheckAgain={checkAgain} onClose={() => close(false)} />
        ) : (
          <>
            <DialogHeader className="space-y-1.5 px-6 pb-4 pt-6">
              <DialogTitle className="pe-6">{t("dialogTitle")}</DialogTitle>
              <DialogDescription>{t("dialogDescription")}</DialogDescription>
            </DialogHeader>

            <div className="flex items-start justify-between gap-4 border-y border-border bg-muted/30 px-6 pb-3.5 pt-2.5">
              <div className="space-y-0.5">
                <label htmlFor="placement-rename" className="text-sm font-medium">
                  {t("renameLabel")}
                </label>
                <p className="text-xs text-muted-foreground">{t("renameHelp")}</p>
              </div>
              <Switch
                id="placement-rename"
                checked={rename}
                onCheckedChange={toggleRename}
                disabled={view.kind === "loading"}
                className="mt-0.5"
              />
            </div>

            <div className="min-h-0 flex-1 overflow-y-auto px-6 py-4">
              {view.kind === "loading" && <LoadingView />}
              {view.kind === "error" && (
                <ErrorView
                  message={
                    view.error instanceof RequestFailed
                      ? t("requestFailed", { status: String(view.error.status) })
                      : view.error instanceof Error
                        ? view.error.message
                        : String(view.error)
                  }
                  onRetry={() => load(rename)}
                />
              )}
              {view.kind === "preview" && <PreviewView preview={view.preview} />}
            </div>

            <DialogFooter className="items-center gap-2 border-t border-border px-6 py-4 sm:justify-between">
              <p className="text-xs text-muted-foreground">
                {view.kind === "preview" && view.preview.blocked.length > 0
                  ? t("blockedStay", { count: view.preview.blocked.length })
                  : ""}
              </p>
              <div className="flex gap-2">
                <Button type="button" variant="outline" onClick={() => close(false)}>
                  {tc("cancel")}
                </Button>
                {view.kind === "preview" && view.preview.moves.length > 0 && (
                  <Button type="button" onClick={() => start(view.preview)} disabled={starting} className="gap-1.5">
                    {starting && <LoaderCircle className="h-4 w-4 animate-spin" />}
                    {t("moveMirrors", { count: view.preview.moves.length })}
                  </Button>
                )}
              </div>
            </DialogFooter>
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}

function LoadingView() {
  const t = useTranslations("config.placement");
  return (
    <div className="space-y-3" aria-busy="true">
      <p className="flex items-center gap-2 text-sm text-muted-foreground">
        <LoaderCircle className="h-4 w-4 animate-spin" />
        {t("checking")}
      </p>
      {[0, 1, 2, 3].map((index) => (
        <div key={index} className="h-9 animate-pulse rounded-md bg-muted/60" style={{ opacity: 1 - index * 0.2 }} />
      ))}
    </div>
  );
}

function ErrorView({ message, onRetry }: { message: string; onRetry: () => void }) {
  const t = useTranslations("config.placement");
  return (
    <div className="space-y-3 rounded-md border border-destructive/30 bg-destructive/5 p-4">
      <p className="flex items-start gap-2 text-sm">
        <CircleX className="mt-0.5 h-4 w-4 shrink-0 text-destructive" />
        {message}
      </p>
      <Button type="button" variant="outline" size="sm" onClick={onRetry} className="gap-1.5">
        <RefreshCw className="h-3.5 w-3.5" />
        {t("tryAgain")}
      </Button>
    </div>
  );
}

function PreviewView({ preview }: { preview: PlacementPreview }) {
  const t = useTranslations("config.placement");
  const groups = useMemo(() => {
    const byOwner = new Map<string, PlannedMove[]>();
    for (const move of preview.moves) {
      const owner = move.to.split("/")[0];
      byOwner.set(owner, [...(byOwner.get(owner) ?? []), move]);
    }
    return [...byOwner.entries()];
  }, [preview.moves]);

  if (preview.moves.length === 0 && preview.blocked.length === 0) {
    return (
      <div className="flex flex-col items-center gap-2 py-8 text-center">
        <CircleCheck className="h-8 w-8 text-emerald-500" />
        <p className="text-sm font-medium">{t("allInPlace")}</p>
        {preview.skipped.length > 0 && (
          <p className="text-xs text-muted-foreground">{t("leftOutBelow", { count: preview.skipped.length })}</p>
        )}
        {preview.skipped.length > 0 && <div className="w-full pt-4 text-start"><SkippedSection skipped={preview.skipped} /></div>}
      </div>
    );
  }

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap gap-2 text-xs">
        <Stat tone="strong">{t("statToMove", { count: preview.moves.length })}</Stat>
        {preview.blocked.length > 0 && <Stat tone="amber">{t("statBlocked", { count: preview.blocked.length })}</Stat>}
        {preview.skipped.length > 0 && <Stat>{t("statLeftOut", { count: preview.skipped.length })}</Stat>}
        {preview.inPlace > 0 && <Stat>{t("statInPlace", { count: preview.inPlace })}</Stat>}
      </div>


      {groups.length > 0 && (
        <Section title={t("sectionWillMove")} count={preview.moves.length} defaultOpen>
          <div className="space-y-4">
            {groups.map(([owner, moves]) => (
              <div key={owner}>
                <div className="mb-1.5 flex items-center gap-2">
                  <span className="font-mono text-[13px] font-semibold">{owner}</span>
                  <OwnerBadge state={moves[0].kind === "record" ? undefined : moves[0].ownerState} />
                  <span className="text-xs text-muted-foreground">{t("mirrorCount", { count: moves.length })}</span>
                </div>
                <ul className="divide-y divide-border rounded-md border border-border">
                  {moves.map((move) => (
                    <MoveRow key={move.id} move={move} />
                  ))}
                </ul>
              </div>
            ))}
          </div>
        </Section>
      )}

      {preview.blocked.length > 0 && (
        <Section title={t("sectionBlocked")} count={preview.blocked.length} tone="amber" defaultOpen>
          <ul className="divide-y divide-amber-500/15">
            {preview.blocked.map((entry) => (
              <BlockedRow key={entry.id} entry={entry} />
            ))}
          </ul>
        </Section>
      )}

      {preview.skipped.length > 0 && <SkippedSection skipped={preview.skipped} />}

      <ul className="space-y-1.5 rounded-md bg-muted/40 p-3 text-xs text-muted-foreground">
        <Note>{t("noteOldLinks")}</Note>
        <Note>{t("noteTeams")}</Note>
        <Note>{t("noteEmptyOrgs")}</Note>
      </ul>
    </div>
  );
}

function Note({ children }: { children: ReactNode }) {
  return (
    <li className="flex gap-2">
      <Info className="mt-px h-3.5 w-3.5 shrink-0" />
      <span>{children}</span>
    </li>
  );
}

function Stat({ tone, children }: { tone?: "strong" | "green" | "amber" | "red"; children: ReactNode }) {
  return (
    <span
      className={cn(
        "rounded-full border px-2.5 py-1 font-medium",
        tone === "strong" && "border-foreground/20 bg-muted text-foreground",
        tone === "green" && "border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300",
        tone === "amber" && "border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-300",
        tone === "red" && "border-destructive/30 bg-destructive/10 text-destructive",
        !tone && "border-border bg-muted/50 text-muted-foreground"
      )}
    >
      {children}
    </span>
  );
}

function OwnerBadge({ state }: { state?: PlannedMove["ownerState"] }) {
  const t = useTranslations("config.placement");
  if (state === "new-organization") {
    return (
      <span className="rounded border border-foreground/20 bg-muted px-1.5 py-px text-[11px] font-medium text-foreground">
        {t("ownerNewOrganization")}
      </span>
    );
  }
  if (state === "account") {
    return (
      <span className="rounded border border-border px-1.5 py-px text-[11px] text-muted-foreground">
        {t("ownerAccount")}
      </span>
    );
  }
  return null;
}

function Section({
  title,
  count,
  tone,
  defaultOpen,
  children,
}: {
  title: string;
  count: number;
  tone?: "amber";
  defaultOpen?: boolean;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(!!defaultOpen);
  return (
    <section
      className={cn(
        "rounded-lg",
        tone === "amber" && "border border-amber-500/30 bg-amber-500/5 px-3 pb-1"
      )}
    >
      <button
        type="button"
        onClick={() => setOpen(!open)}
        aria-expanded={open}
        className={cn(
          "flex w-full items-center gap-1.5 py-2 text-xs font-medium uppercase tracking-wider",
          tone === "amber" ? "text-amber-700 dark:text-amber-400" : "text-muted-foreground"
        )}
      >
        <ChevronRight className={cn("h-3.5 w-3.5 transition-transform", open ? "rotate-90" : "rtl:rotate-180")} />
        {title} ({count})
      </button>
      {open && <div className="pb-2">{children}</div>}
    </section>
  );
}

function Path({ value, strong }: { value: string; strong?: boolean }) {
  return <span className={cn("break-all font-mono text-[13px]", strong ? "text-foreground" : "text-muted-foreground")}>{value}</span>;
}

function MoveRow({ move }: { move: PlannedMove }) {
  const t = useTranslations("config.placement");
  const details: string[] = [];
  if (move.kind === "record" && move.note) details.push(move.note);
  else {
    if (move.keptNameBecause) details.push(t("keepsName", { reason: move.keptNameBecause }));
    if (move.note) details.push(move.note);
  }
  const via = move.via === "strategy" ? "" : t(`via.${move.via}`);
  return (
    <li className="px-3 py-2">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
        <Path value={move.from} />
        <ArrowRight className="rtl:rotate-180 h-3.5 w-3.5 shrink-0 text-muted-foreground/60" />
        <Path value={move.to} strong />
        {move.renamed && <Tag>{t("tagRenamed")}</Tag>}
        {move.archived && <Tag>{t("tagArchived")}</Tag>}
        {move.sourceGone && <Tag>{t("tagSourceGone")}</Tag>}
        {move.kind === "record" && <Tag>{t("tagNothingToMove")}</Tag>}
        {via && <Tag subtle>{via}</Tag>}
      </div>
      {details.map((detail) => (
        <p key={detail} className="mt-0.5 text-xs text-muted-foreground">
          {detail}
        </p>
      ))}
    </li>
  );
}

function Tag({ subtle, children }: { subtle?: boolean; children: ReactNode }) {
  return (
    <span
      className={cn(
        "rounded px-1.5 py-px text-[11px]",
        subtle ? "text-muted-foreground/80" : "bg-muted text-muted-foreground"
      )}
    >
      {children}
    </span>
  );
}

function BlockedRow({ entry }: { entry: BlockedMove }) {
  return (
    <li className="py-2">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
        <Path value={entry.from} strong />
        <ArrowRight className="rtl:rotate-180 h-3.5 w-3.5 shrink-0 text-muted-foreground/60" />
        <Path value={entry.to} />
      </div>
      <p className="mt-1 flex gap-1.5 text-sm">
        <Ban className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-600 dark:text-amber-400" />
        <span>{entry.reason}</span>
      </p>
      {entry.hint && <p className="ms-5 text-xs text-muted-foreground">{entry.hint}</p>}
    </li>
  );
}

function SkippedSection({ skipped }: { skipped: PlacementSkip[] }) {
  const t = useTranslations("config.placement");
  return (
    <Section title={t("sectionLeftOut")} count={skipped.length}>
      <ul className="space-y-1 rounded-md border border-border p-3">
        {skipped.map((entry) => (
          <li key={entry.id} className="flex flex-wrap gap-x-2 text-xs">
            <Path value={entry.from} strong />
            <span className="text-muted-foreground">{entry.reason}</span>
          </li>
        ))}
      </ul>
    </Section>
  );
}

const STATUS_ORDER: PlacementItemStatus[] = ["failed", "pending", "skipped", "moving", "waiting", "moved", "recorded"];

function StatusIcon({ status }: { status: PlacementItemStatus }) {
  switch (status) {
    case "moving":
      return <LoaderCircle className="h-4 w-4 shrink-0 animate-spin text-muted-foreground" />;
    case "moved":
    case "recorded":
      return <CircleCheck className="h-4 w-4 shrink-0 text-emerald-500" />;
    case "pending":
      return <Clock className="h-4 w-4 shrink-0 text-amber-500" />;
    case "failed":
      return <CircleX className="h-4 w-4 shrink-0 text-destructive" />;
    case "skipped":
      return <Minus className="h-4 w-4 shrink-0 text-muted-foreground" />;
    default:
      return <span className="block h-4 w-4 shrink-0 rounded-full border-2 border-border" />;
  }
}

function RunView({
  run,
  blocked,
  onCheckAgain,
  onClose,
}: {
  run: PlacementRunState;
  /** Mirrors the preview showed as blocked, which the run leaves alone. */
  blocked: number;
  onCheckAgain: () => void;
  onClose: () => void;
}) {
  const t = useTranslations("config.placement");
  const tc = useTranslations("common");
  const total = run.items.length;
  const count = (status: PlacementItemStatus) => run.items.filter((item) => item.status === status).length;
  const settled = run.items.filter((item) => item.status !== "waiting" && item.status !== "moving").length;
  const done = run.state === "done";
  const moved = count("moved") + count("recorded");
  const items = [...run.items].sort(
    (a, b) => STATUS_ORDER.indexOf(a.status) - STATUS_ORDER.indexOf(b.status) || a.fullName.localeCompare(b.fullName)
  );

  const title = !done
    ? run.state === "checking"
      ? t("runChecking")
      : t("movingProgress", { settled, total })
    : moved === total
      ? t("movedAll", { count: moved })
      : t("movedSome", { moved, total });

  return (
    <>
      <DialogHeader className="space-y-3 px-6 pb-4 pt-6">
        <DialogTitle>{title}</DialogTitle>
        {!done ? (
          <>
            <Progress
              value={run.state === "checking" ? 4 : Math.round((settled / Math.max(total, 1)) * 100)}
              className="h-1.5"
              indicatorClassName="bg-primary duration-500"
            />
            <DialogDescription>{t("runDescription")}</DialogDescription>
          </>
        ) : (
          <div className="flex flex-wrap gap-2 text-xs">
            {moved > 0 && <Stat tone="green">{t("statMoved", { count: moved })}</Stat>}
            {count("pending") > 0 && <Stat tone="amber">{t("statPending", { count: count("pending") })}</Stat>}
            {count("failed") > 0 && <Stat tone="red">{t("statFailed", { count: count("failed") })}</Stat>}
            {count("skipped") > 0 && <Stat>{t("statNotMoved", { count: count("skipped") })}</Stat>}
          </div>
        )}
        {done && blocked > 0 && (
          <p className="text-sm text-muted-foreground">{t("blockedStayed", { count: blocked })}</p>
        )}
        {run.stoppedBecause && (
          <p className="flex gap-2 rounded-md border border-destructive/30 bg-destructive/5 p-2.5 text-sm">
            <CircleX className="mt-0.5 h-4 w-4 shrink-0 text-destructive" />
            {run.stoppedBecause}
          </p>
        )}
      </DialogHeader>
      <ul className="min-h-0 flex-1 divide-y divide-border overflow-y-auto border-y border-border">
        {items.map((item) => (
          <RunRow key={item.id} item={item} />
        ))}
      </ul>
      <DialogFooter className="gap-2 px-6 py-4">
        {done && (
          <Button type="button" variant="outline" onClick={onCheckAgain} className="gap-1.5">
            <RefreshCw className="h-3.5 w-3.5" />
            {t("checkAgain")}
          </Button>
        )}
        <Button type="button" onClick={onClose} variant={done ? "default" : "outline"}>
          {done ? tc("done") : tc("close")}
        </Button>
      </DialogFooter>
    </>
  );
}

function RunRow({ item }: { item: PlacementRunItem }) {
  return (
    <li className="flex gap-3 px-6 py-2.5">
      <div className="pt-0.5">
        <StatusIcon status={item.status} />
      </div>
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
          {item.from && <Path value={item.from} />}
          {item.from && <ArrowRight className="rtl:rotate-180 h-3.5 w-3.5 shrink-0 text-muted-foreground/60" />}
          <Path value={item.to} strong />
        </div>
        {item.message && item.status !== "moved" && item.status !== "recorded" && (
          <p className={cn("mt-0.5 text-xs", item.status === "failed" ? "text-destructive" : "text-muted-foreground")}>
            {item.message}
          </p>
        )}
        {item.message && item.status === "moved" && item.message.includes("not renamed") && (
          <p className="mt-0.5 text-xs text-amber-700 dark:text-amber-400">{item.message}</p>
        )}
      </div>
    </li>
  );
}

import { useCallback, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import { ArrowDown, ChevronRight, ChevronsDownUp, ChevronsUpDown, Copy, Download, Pause, Play, ShieldCheck, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { useTranslations } from "use-intl";
import { FilterField, ListFilters, ListMenu, ListSearch } from "@/components/list/ListToolbar";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { DropdownMenuCheckboxItem, DropdownMenuItem, DropdownMenuSeparator } from "@/components/ui/dropdown-menu";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { apiRequest, cn, formatDate, showErrorToast } from "@/lib/utils";
import { copyText } from "@/lib/utils/copy-text";
import { downloadText } from "@/lib/utils/download-text";
import { withLinks } from "./with-links";
import { formatLocale } from "@/i18n/format-locale";
import type { LogLevel } from "@/lib/log-level";
import type { ServerLogLine } from "@/lib/server-log";
import { ActivityNameCombobox } from "./ActivityNameCombobox";
import { ActivityToolbar } from "./ActivityToolbar";
import { useServerLog } from "./useServerLog";

const LEVELS: LogLevel[] = ["debug", "info", "warn", "error"];
const RANK: Record<LogLevel, number> = { debug: 0, info: 1, warn: 2, error: 3 };

const LEVEL_CLASS: Record<LogLevel, string> = {
  debug: "bg-muted text-muted-foreground",
  info: "bg-blue-500/10 text-blue-600 dark:text-blue-400",
  warn: "bg-amber-500/10 text-amber-600 dark:text-amber-400",
  error: "bg-red-500/10 text-red-600 dark:text-red-400",
};

/** Scrolled this close to the end counts as following the log. */
const FOLLOW_PX = 40;

/** Which lines are open: the ones in `except` are the other way round. */
interface OpenLines {
  all: boolean;
  except: ReadonlySet<number>;
}
const NONE_OPEN: OpenLines = { all: false, except: new Set() };
const ALL_OPEN: OpenLines = { all: true, except: new Set() };

/** The line as the server's own output shows it. Where the app started stands out, as on the page. */
export function logLineAsText({ at, level, repository, text, started }: ServerLogLine): string {
  if (started) return `===== ${text}, ${new Date(at).toISOString()} =====`;
  const names = repository && !text.toLowerCase().includes(repository.toLowerCase()) ? `[${repository}] ` : "";
  return `${new Date(at).toISOString()} ${level.toUpperCase().padEnd(5)} ${names}${text}`;
}

export function filterLogLines(
  lines: ServerLogLine[],
  { search, repository, level, lastStart }: { search: string; repository: string; level: LogLevel; lastStart: boolean },
): ServerLogLine[] {
  const words = search.toLowerCase().split(/\s+/).filter(Boolean);
  const name = repository.toLowerCase();
  const matches = (line: ServerLogLine): boolean => {
    if (RANK[line.level] < RANK[level]) return false;
    // Lines about a repository name it when they are not written during its work.
    if (name && line.repository?.toLowerCase() !== name && !line.text.toLowerCase().includes(name)) return false;
    if (words.length === 0) return true;
    const text = `${line.repository ?? ""} ${line.text}`.toLowerCase();
    return words.every((word) => text.includes(word));
  };

  // Without a start, all of the lines are from after the last one.
  const newest = lines.findLastIndex((line) => line.started);
  const shown: ServerLogLine[] = [];
  let start: ServerLogLine | null = null;
  let found = false;
  for (let i = lastStart ? Math.max(0, newest) : 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (line.started) {
      start = line;
      // Always there, so that nothing below it means nothing since then.
      if (i === newest) {
        shown.push(line);
        start = null;
      }
    } else if (matches(line)) {
      // An earlier start is there when something from that run is.
      if (start) shown.push(start);
      start = null;
      shown.push(line);
      found = true;
    }
  }
  return found || (words.length === 0 && !name) ? shown : [];
}

function Notice({ icon, title, text, children }: { icon?: ReactNode; title: string; text: string; children?: ReactNode }) {
  return (
    <div className="flex flex-1 flex-col items-center justify-center rounded-md border px-4 py-12 text-center">
      {icon}
      <h3 className="text-lg font-medium">{title}</h3>
      <p className="mt-1 max-w-md text-sm text-muted-foreground">{text}</p>
      {children && <div className="mt-4">{children}</div>}
    </div>
  );
}

async function copyLines(lines: ServerLogLine[], t: ReturnType<typeof useTranslations<"activity.serverLog">>) {
  if (await copyText(`${lines.map(logLineAsText).join("\n")}\n`)) toast.success(t("copied", { count: lines.length }));
  else toast.error(t("copyFailed"));
}

/**
 * One entry on one line. Only an entry with more to read than fits can be
 * opened. Pointing at any of them shows its copy button; a phone has no
 * pointer, so there a tap does.
 */
function Line({
  line,
  time,
  isOpen,
  isDesktop,
  onToggle,
}: {
  line: ServerLogLine;
  time: string;
  isOpen: boolean;
  isDesktop: boolean;
  onToggle: (seq: number, hasMore: boolean) => void;
}) {
  const t = useTranslations("activity.serverLog");
  const tActivity = useTranslations("activity");
  const tCommon = useTranslations("common");
  const textRef = useRef<HTMLSpanElement>(null);
  const [isCut, setIsCut] = useState(false);
  const hasMore = isCut || line.text.includes("\n");

  useLayoutEffect(() => {
    const box = textRef.current;
    if (!box) return;
    // Open, the text wraps: it is longer than fits when it takes a second line.
    const measure = () =>
      setIsCut(isOpen ? box.clientHeight > 1.5 * parseFloat(getComputedStyle(box).lineHeight) : box.scrollWidth > box.clientWidth);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(box);
    return () => observer.disconnect();
  }, [isOpen, line.text]);

  const canToggle = hasMore || !isDesktop;
  return (
    <div
      onClick={() => {
        // Selecting text ends with a click too.
        if (canToggle && window.getSelection()?.isCollapsed !== false) onToggle(line.seq, hasMore);
      }}
      className={cn(
        "group flex flex-wrap items-start gap-x-2 px-3 py-0.5 max-lg:border-b max-lg:py-2 lg:flex-nowrap lg:gap-x-0 lg:px-0",
        canToggle && "cursor-pointer",
        line.level === "error" ? "bg-red-500/5 hover:bg-red-500/10" : isOpen && canToggle ? "bg-muted/50" : "hover:bg-muted/50",
      )}
    >
      <span className="flex h-5 shrink-0 items-center max-lg:order-2 lg:h-6 lg:w-10 lg:justify-center">
        {hasMore && (
          <button
            type="button"
            aria-expanded={isOpen}
            aria-label={tActivity("openRow", { title: line.text.slice(0, 80) })}
            className="cursor-pointer rounded-sm text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <ChevronRight className={cn("h-3.5 w-3.5 transition-transform", isOpen && "rotate-90")} />
          </button>
        )}
      </span>
      <span className="shrink-0 tabular-nums text-muted-foreground lg:w-[115px]" title={formatDate(new Date(line.at))}>
        {time}
      </span>
      <span className="flex h-5 shrink-0 items-center lg:h-6 lg:w-[80px]">
        <span className={cn("rounded px-1.5 text-[11px] font-medium leading-[18px]", LEVEL_CLASS[line.level])}>
          {line.level.toUpperCase()}
        </span>
      </span>
      <span className="min-w-0 truncate max-lg:flex-1 lg:w-[230px] lg:shrink-0 lg:pe-4" title={line.repository}>
        {line.repository}
      </span>
      <span
        ref={textRef}
        className={cn(
          "min-w-0 max-lg:order-3 max-lg:basis-full lg:flex-1",
          isOpen ? "cursor-text whitespace-pre-wrap break-words" : "truncate",
        )}
      >
        {withLinks(line.text)}
      </span>
      {(isDesktop || isOpen) && (
        <Button
          variant="ghost"
          size="icon"
          className="h-6 w-6 shrink-0 text-muted-foreground max-lg:order-1 max-lg:-my-0.5 lg:mx-3 lg:opacity-0 lg:focus-visible:opacity-100 lg:group-hover:opacity-100 lg:[@media(hover:none)]:opacity-100"
          title={tCommon("copy")}
          onClick={(event) => {
            event.stopPropagation();
            void copyLines([line], t);
          }}
        >
          <Copy className="h-3.5 w-3.5" />
          <span className="sr-only">{tCommon("copy")}</span>
        </Button>
      )}
    </div>
  );
}

function Lines({
  lines,
  isDesktop,
  open,
  onOpenChange,
}: {
  lines: ServerLogLine[];
  isDesktop: boolean;
  open: OpenLines;
  onOpenChange: (change: (before: OpenLines) => OpenLines) => void;
}) {
  const t = useTranslations("activity.serverLog");
  const tActivity = useTranslations("activity");
  const parentRef = useRef<HTMLDivElement>(null);
  const [following, setFollowing] = useState(true);
  const isOpen = (seq: number) => open.all !== open.except.has(seq);
  /** The entry last opened or closed by hand. */
  const toggled = useRef<number | null>(null);
  const toggle = (seq: number, hasMore: boolean) => {
    toggled.current = seq;
    // Following the end would scroll the line that was just opened away.
    if (hasMore && !isOpen(seq)) setFollowing(false);
    onOpenChange(({ all, except }) => {
      const next = new Set(except);
      if (!next.delete(seq)) next.add(seq);
      return { all, except: next };
    });
  };
  const getItemKey = useCallback((index: number) => lines[index]?.seq ?? index, [lines]);
  const virtualizer = useVirtualizer({
    count: lines.length,
    getScrollElement: () => parentRef.current,
    estimateSize: () => (isDesktop ? 28 : 61),
    getItemKey,
    overscan: 20,
    // Here rather than on the box, so positions and the scroll offset agree.
    paddingStart: 8,
    paddingEnd: 8,
  });
  // Expand all changes the entries above the view too, one of them perhaps
  // partly in it. Scroll along, so what is being read stays where it is. An
  // entry opened by hand grows down from its first line instead.
  virtualizer.shouldAdjustScrollPositionOnItemSizeChange = (item, _delta, { scrollOffset }) =>
    item.start < (scrollOffset ?? 0) && (item.key !== toggled.current || item.end <= (scrollOffset ?? 0));

  // Measuring rows changes the height after the scroll, so follow the height too.
  const height = virtualizer.getTotalSize();
  useLayoutEffect(() => {
    const box = parentRef.current;
    if (following && box) box.scrollTop = box.scrollHeight;
  }, [following, height, lines]);
  // An opened line stops the following, also while the newest one is still in view.
  const below = height - (virtualizer.scrollOffset ?? 0) - (virtualizer.scrollRect?.height ?? height);

  const time = useMemo(
    () =>
      new Intl.DateTimeFormat(formatLocale(), {
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
        fractionalSecondDigits: 3,
        hourCycle: "h23",
      }),
    [],
  );

  return (
    // Log lines are English, so the table runs left to right in every language.
    <div dir="ltr" className="relative flex min-h-0 flex-1 flex-col overflow-hidden rounded-md border">
      <div className="hidden min-h-[45px] shrink-0 items-center border-b bg-muted/50 text-sm font-medium lg:flex">
        <span className="w-10 shrink-0" />
        <span className="w-[115px] shrink-0">{t("columnTime")}</span>
        <span className="w-[80px] shrink-0">{t("columnLevel")}</span>
        <span className="w-[230px] shrink-0">{tActivity("columnRepository")}</span>
        <span>{t("columnMessage")}</span>
      </div>
      <div
        ref={parentRef}
        tabIndex={0}
        role="log"
        aria-live="off"
        aria-label={tActivity("tabServerLog")}
        onScroll={(event) => {
          const box = event.currentTarget;
          setFollowing(box.scrollHeight - box.scrollTop - box.clientHeight < FOLLOW_PX);
        }}
        className="min-h-0 flex-1 overflow-y-auto font-mono text-xs leading-5 focus-visible:outline-none lg:text-[13px] lg:leading-6"
      >
        <div className="relative w-full" style={{ height }}>
          {virtualizer.getVirtualItems().map((item) => {
            const line = lines[item.index]!;
            if (line.started) {
              return (
                <div
                  key={item.key}
                  data-index={item.index}
                  ref={virtualizer.measureElement}
                  style={{ transform: `translateY(${item.start}px)` }}
                  className="absolute start-0 top-0 flex w-full items-center gap-3 px-4 py-2 font-sans text-xs text-muted-foreground"
                >
                  <span className="h-px flex-1 bg-border" />
                  <span dir="auto" className="text-center">{t("started", { version: line.started, date: formatDate(new Date(line.at)) })}</span>
                  <span className="h-px flex-1 bg-border" />
                </div>
              );
            }
            return (
              <div
                key={item.key}
                data-index={item.index}
                ref={virtualizer.measureElement}
                style={{ transform: `translateY(${item.start}px)` }}
                className="absolute start-0 top-0 w-full"
              >
                <Line line={line} time={time.format(line.at)} isOpen={isOpen(line.seq)} isDesktop={isDesktop} onToggle={toggle} />
              </div>
            );
          })}
        </div>
      </div>
      {!following && below > FOLLOW_PX / 2 && (
        <Button
          variant="outline"
          size="sm"
          className="absolute bottom-3 start-1/2 -translate-x-1/2 shadow-md dark:bg-background dark:hover:bg-accent"
          onClick={() => setFollowing(true)}
        >
          <ArrowDown className="h-4 w-4" />
          {t("toNewest")}
        </Button>
      )}
    </div>
  );
}

/** The app's own output, as `docker logs` would show it, for the instance owner. */
export function ServerLog({
  tabs,
  isDesktop,
  repository,
  onRepositoryChange,
}: {
  tabs: ReactNode;
  isDesktop: boolean;
  repository: string;
  onRepositoryChange: (repository: string) => void;
}) {
  const t = useTranslations("activity.serverLog");
  const tActivity = useTranslations("activity");
  const tCommon = useTranslations("common");
  const tList = useTranslations("list");
  const [paused, setPaused] = useState(false);
  const { lines, startedAt, problem, retry } = useServerLog(paused);
  const [asking, setAsking] = useState(false);
  const [clearing, setClearing] = useState(false);
  const [search, setSearch] = useState("");
  const [level, setLevel] = useState<LogLevel>("debug");
  const [lastStart, setLastStart] = useState(false);
  const [open, setOpen] = useState(NONE_OPEN);

  const visible = useMemo(() => filterLogLines(lines, { search, repository, level, lastStart }), [lines, search, repository, level, lastStart]);
  // Where the app started is not a line of the log.
  const count = (of: ServerLogLine[]) => of.reduce((sum, line) => sum + (line.started ? 0 : 1), 0);
  const names = useMemo(
    () => [...new Set([...lines.flatMap((line) => line.repository ?? []), ...(repository ? [repository] : [])])],
    [lines, repository],
  );
  const filtersOn = search !== "" || repository !== "" || level !== "debug" || lastStart;
  const clearFilters = () => {
    setSearch("");
    onRepositoryChange("");
    setLevel("debug");
    setLastStart(false);
  };
  const asText = () => `${visible.map(logLineAsText).join("\n")}\n`;

  if (problem === "owner") {
    return (
      <>
        {tabs}
        <Notice
          icon={<ShieldCheck className="mb-4 h-12 w-12 text-muted-foreground/50" />}
          title={t("ownerOnlyTitle")}
          text={t("ownerOnlyDescription")}
        />
      </>
    );
  }

  const clear = async () => {
    setClearing(true);
    try {
      await apiRequest("/server-log", { method: "DELETE" });
      setAsking(false);
      retry();
      toast.success(t("cleared"));
    } catch (error) {
      showErrorToast(error, toast);
    } finally {
      setClearing(false);
    }
  };
  const pauseLabel = paused ? t("resume") : t("pause");
  const nameFilter = (className: string) => (
    <ActivityNameCombobox names={names} value={repository} onChange={onRepositoryChange} className={className} />
  );
  const levelFilter = (className: string) => (
    <Select value={level} onValueChange={(value) => setLevel(value as LogLevel)}>
      <SelectTrigger className={cn("h-10", className)} aria-label={t("columnLevel")}>
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        {/* As on the lines themselves, which are not translated either. */}
        {LEVELS.map((name) => (
          <SelectItem key={name} value={name}>
            <span dir="ltr">{`${name[0]!.toUpperCase()}${name.slice(1)}+`}</span>
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );

  return (
    <>
      <ActivityToolbar tabs={tabs}>
        <ListSearch
          value={search}
          onChange={setSearch}
          placeholder={t("searchPlaceholder")}
          count={startedAt !== null && (filtersOn ? tList("countOf", { visible: count(visible), total: count(lines) }) : count(lines))}
          countHint={
            startedAt === null
              ? undefined
              : t("countSince", { count: count(lines), date: formatDate(new Date(lines[0]?.at ?? startedAt)) })
          }
          onClear={filtersOn ? clearFilters : undefined}
        />
        {isDesktop ? (
          <>
            {nameFilter("lg:w-40 xl:w-50")}
            {levelFilter("w-28")}
          </>
        ) : (
          <ListFilters isDesktop={false} title={tCommon("filters")} picked={(repository ? 1 : 0) + (level !== "debug" ? 1 : 0)}>
            <FilterField label={tActivity("columnRepository")}>{nameFilter("w-full")}</FilterField>
            <FilterField label={t("columnLevel")}>{levelFilter("w-full")}</FilterField>
          </ListFilters>
        )}
        <Button
          variant={paused ? "default" : "outline"}
          size="icon"
          className="h-10 w-10 shrink-0"
          onClick={() => setPaused((before) => !before)}
          title={pauseLabel}
        >
          {paused ? <Play className="h-4 w-4" /> : <Pause className="h-4 w-4" />}
          <span className="sr-only">{pauseLabel}</span>
        </Button>
        <ListMenu>
          <DropdownMenuItem onClick={() => setOpen(ALL_OPEN)} disabled={open.all && open.except.size === 0}>
            <ChevronsUpDown className="me-2 h-4 w-4" />
            {t("expandAll")}
          </DropdownMenuItem>
          <DropdownMenuItem onClick={() => setOpen(NONE_OPEN)} disabled={!open.all && open.except.size === 0}>
            <ChevronsDownUp className="me-2 h-4 w-4" />
            {t("collapseAll")}
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuCheckboxItem className="ps-10" checked={lastStart} onCheckedChange={setLastStart}>
            {t("sinceLastStart")}
          </DropdownMenuCheckboxItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem onClick={() => void copyLines(visible, t)} disabled={visible.length === 0}>
            <Copy className="me-2 h-4 w-4" />
            {t(filtersOn ? "copyFilteredLog" : "copyLog")}
          </DropdownMenuItem>
          <DropdownMenuItem
            onClick={() => downloadText(asText(), "text/plain;charset=utf-8", "gitea_mirror_log", "txt")}
            disabled={visible.length === 0}
          >
            <Download className="me-2 h-4 w-4" />
            {t(filtersOn ? "downloadFiltered" : "download")}
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem onClick={() => setAsking(true)} disabled={lines.length === 0} variant="destructive">
            <Trash2 className="me-2 h-4 w-4" />
            {t("clear")}
          </DropdownMenuItem>
        </ListMenu>
      </ActivityToolbar>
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
            <Button variant="destructive" onClick={() => void clear()} disabled={clearing}>
              {t("clear")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <div className="flex min-h-0 flex-1 flex-col gap-3">
        {startedAt !== null && problem === "failed" && (
          <p role="status" className="text-sm text-amber-600 dark:text-amber-400">
            {t("connectionLost")}
          </p>
        )}
        {startedAt === null ? (
          problem === "failed" ? (
            <Notice title={t("failedTitle")} text={t("failedDescription")}>
              <Button variant="outline" onClick={retry}>
                {tCommon("retry")}
              </Button>
            </Notice>
          ) : (
            <Skeleton className="flex-1 rounded-md" />
          )
        ) : visible.length === 0 ? (
          <Notice
            title={t("emptyTitle")}
            text={
              repository
                ? t("emptyRepository", { name: repository, date: formatDate(new Date(lines[0]?.at ?? startedAt)) })
                : t("emptyDescription")
            }
          />
        ) : (
          <Lines lines={visible} isDesktop={isDesktop} open={open} onOpenChange={setOpen} />
        )}
      </div>
    </>
  );
}

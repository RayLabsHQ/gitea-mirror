import { useCallback, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import { ArrowDown, Copy, Download, Pause, Play, Search, ShieldCheck } from "lucide-react";
import { toast } from "sonner";
import { useTranslations } from "use-intl";
import { Button } from "@/components/ui/button";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { cn, formatDate } from "@/lib/utils";
import { copyText } from "@/lib/utils/copy-text";
import { downloadText } from "@/lib/utils/download-text";
import { formatLocale } from "@/i18n/format-locale";
import type { LogLevel } from "@/lib/log-level";
import type { ServerLogLine } from "@/lib/server-log";
import { ActivityNameCombobox } from "./ActivityNameCombobox";
import { LogLevelMenu } from "./LogLevelMenu";
import { useServerLog } from "./useServerLog";

/** The least serious level each choice of the level filter shows. */
type LevelFilter = "debug" | "warn" | "error";
const RANK: Record<LogLevel, number> = { debug: 0, info: 1, warn: 2, error: 3 };

const LEVEL_CLASS: Record<LogLevel, string> = {
  debug: "text-muted-foreground",
  info: "text-muted-foreground",
  warn: "text-amber-600 dark:text-amber-400",
  error: "text-red-600 dark:text-red-400",
};

/** Scrolled this close to the end counts as following the log. */
const FOLLOW_PX = 40;

/** The line as the server's own output shows it. */
export function logLineAsText({ at, level, repository, text }: ServerLogLine): string {
  const names = repository && !text.toLowerCase().includes(repository.toLowerCase()) ? `[${repository}] ` : "";
  return `${new Date(at).toISOString()} ${level.toUpperCase().padEnd(5)} ${names}${text}`;
}

export function filterLogLines(
  lines: ServerLogLine[],
  { search, repository, level }: { search: string; repository: string; level: LevelFilter },
): ServerLogLine[] {
  const words = search.toLowerCase().split(/\s+/).filter(Boolean);
  const name = repository.toLowerCase();
  return lines.filter((line) => {
    if (RANK[line.level] < RANK[level]) return false;
    // Lines about a repository name it when they are not written during its work.
    if (name && line.repository?.toLowerCase() !== name && !line.text.toLowerCase().includes(name)) return false;
    if (words.length === 0) return true;
    const text = `${line.repository ?? ""} ${line.text}`.toLowerCase();
    return words.every((word) => text.includes(word));
  });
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

function Lines({ lines, isDesktop }: { lines: ServerLogLine[]; isDesktop: boolean }) {
  const t = useTranslations("activity.serverLog");
  const tActivity = useTranslations("activity");
  const parentRef = useRef<HTMLDivElement>(null);
  const [following, setFollowing] = useState(true);
  const getItemKey = useCallback((index: number) => lines[index]?.seq ?? index, [lines]);
  const virtualizer = useVirtualizer({
    count: lines.length,
    getScrollElement: () => parentRef.current,
    estimateSize: () => (isDesktop ? 28 : 72),
    getItemKey,
    overscan: 20,
  });

  // Measuring rows changes the height after the scroll, so follow the height too.
  const height = virtualizer.getTotalSize();
  useLayoutEffect(() => {
    const box = parentRef.current;
    if (following && box) box.scrollTop = box.scrollHeight;
  }, [following, height, lines]);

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
    <div className="relative flex min-h-0 flex-1 flex-col overflow-hidden rounded-md border">
      <div className="hidden min-h-[45px] shrink-0 items-center border-b bg-muted/50 text-sm font-medium lg:flex">
        <span className="w-[130px] shrink-0 pl-4">{t("columnTime")}</span>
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
        className="min-h-0 flex-1 overflow-y-auto py-2 font-mono text-xs leading-5 focus-visible:outline-none lg:text-[13px] lg:leading-6"
      >
        <div className="relative w-full" style={{ height }}>
          {virtualizer.getVirtualItems().map((item) => {
            const line = lines[item.index]!;
            return (
              <div
                key={item.key}
                data-index={item.index}
                ref={virtualizer.measureElement}
                style={{ transform: `translateY(${item.start}px)` }}
                className={cn(
                  "absolute left-0 top-0 flex w-full flex-wrap items-start gap-x-3 px-3 py-0.5 max-lg:border-b max-lg:py-2 lg:flex-nowrap lg:gap-x-0 lg:px-0",
                  line.level === "error" && "bg-red-500/5",
                )}
              >
                <span className="shrink-0 tabular-nums text-muted-foreground lg:w-[130px] lg:pl-4" title={formatDate(new Date(line.at))}>
                  {time.format(line.at)}
                </span>
                <span className={cn("shrink-0 lg:w-[80px]", LEVEL_CLASS[line.level])}>{line.level.toUpperCase()}</span>
                <span className="min-w-0 truncate max-lg:flex-1 lg:w-[230px] lg:shrink-0 lg:pr-4" title={line.repository}>
                  {line.repository}
                </span>
                <span className="min-w-0 whitespace-pre-wrap break-words max-lg:basis-full lg:flex-1 lg:pr-4">{line.text}</span>
              </div>
            );
          })}
        </div>
      </div>
      {!following && (
        <Button
          variant="outline"
          size="sm"
          className="absolute bottom-3 left-1/2 -translate-x-1/2 shadow-md"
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
  const tCommon = useTranslations("common");
  const [paused, setPaused] = useState(false);
  const { lines, startedAt, problem, retry } = useServerLog(paused);
  const [search, setSearch] = useState("");
  const [level, setLevel] = useState<LevelFilter>("debug");

  const visible = useMemo(() => filterLogLines(lines, { search, repository, level }), [lines, search, repository, level]);
  const names = useMemo(
    () => [...new Set([...lines.flatMap((line) => line.repository ?? []), ...(repository ? [repository] : [])])],
    [lines, repository],
  );
  const filtered = visible.length !== lines.length;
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

  const copy = async () => {
    if (await copyText(asText())) toast.success(t("copied", { count: visible.length }));
    else toast.error(t("copyFailed"));
  };
  const pauseLabel = paused ? t("resume") : t("pause");

  return (
    <>
      <div className="flex w-full flex-col gap-4 lg:flex-row lg:items-center">
        {tabs}
        <div className="flex min-w-0 flex-1 items-center gap-2 lg:gap-4">
          <div className="relative min-w-0 flex-1">
            <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
            <input
              type="text"
              placeholder={t("searchPlaceholder")}
              value={search}
              onChange={(event) => setSearch(event.target.value)}
              className="h-10 w-full rounded-md border border-input bg-background pl-10 pr-3 text-sm shadow-sm transition-colors placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            />
          </div>
          <Button
            variant="outline"
            className="h-10 shrink-0 max-lg:w-10 max-lg:px-0"
            aria-pressed={paused}
            onClick={() => setPaused((before) => !before)}
            title={pauseLabel}
          >
            {paused ? <Play className="h-4 w-4" /> : <Pause className="h-4 w-4" />}
            <span className="max-lg:sr-only">{pauseLabel}</span>
          </Button>
          <Button variant="outline" size="icon" className="h-10 w-10 shrink-0" onClick={copy} title={tCommon("copy")} disabled={visible.length === 0}>
            <Copy className="h-4 w-4" />
            <span className="sr-only">{tCommon("copy")}</span>
          </Button>
          <Button
            variant="outline"
            className="h-10 shrink-0 max-lg:w-10 max-lg:px-0"
            onClick={() => downloadText(asText(), "text/plain;charset=utf-8", "gitea_mirror_log", "txt")}
            disabled={visible.length === 0}
            title={t("download")}
          >
            <Download className="h-4 w-4" />
            <span className="max-lg:sr-only">{t("download")}</span>
          </Button>
        </div>
      </div>

      <div className="flex min-h-0 flex-1 flex-col">
        <div className="mb-3 flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
          <p className="text-sm text-muted-foreground max-lg:order-last">
            {startedAt !== null &&
              (filtered
                ? t("countFiltered", { visible: visible.length, count: lines.length })
                : (lines[0]?.seq ?? 1) > 1
                  ? t("countNewest", { count: lines.length })
                  : t("countSince", { count: lines.length, date: formatDate(new Date(startedAt)) }))}
            {problem === "failed" && ` ${t("connectionLost")}`}
          </p>
          <div className="grid grid-cols-2 gap-2 lg:flex">
            <ActivityNameCombobox
              names={names}
              value={repository}
              onChange={onRepositoryChange}
              className="h-9 max-lg:col-span-2 lg:w-[220px]"
            />
            <Select value={level} onValueChange={(value) => setLevel(value as LevelFilter)}>
              <SelectTrigger className="h-9 w-full lg:w-[180px]">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="debug">{t("allLevels")}</SelectItem>
                <SelectItem value="warn">{t("warningsAndErrors")}</SelectItem>
                <SelectItem value="error">{t("errorsOnly")}</SelectItem>
              </SelectContent>
            </Select>
            <LogLevelMenu className="h-9 w-full lg:w-[180px]" />
          </div>
        </div>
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
                ? t("emptyRepository", { name: repository, date: formatDate(new Date(startedAt)) })
                : t("emptyDescription")
            }
          />
        ) : (
          <Lines lines={visible} isDesktop={isDesktop} />
        )}
      </div>
    </>
  );
}

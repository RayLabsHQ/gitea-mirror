/**
 * What the Activity Log says about an entry or a run: its name, the line
 * below it, whom it is about and its badge. Entries keep their message in
 * English as it was written; everything the kind and the counts can say is
 * said in the reader's language instead.
 */
import type { useTranslations } from "use-intl";
import { statusBadgeClass } from "@/components/repositories/status-badge";
import { OUTCOME_KINDS, STARTED_STATUSES, type ActivityKind } from "@/lib/activity-kinds";
import type { PassProgress } from "@/lib/pass-progress";
import { formatLocale } from "@/i18n/format-locale";
import type { ActivityEntry, ActivityRow, ActivityRunSummary } from "@/types/activities";

type Translate = ReturnType<typeof useTranslations<"activity">>;

type TitleKey =
  | "syncScheduled"
  | "syncPush"
  | "sync"
  | "mirrorScheduled"
  | "mirror"
  | "retry"
  | "import"
  | "snapshot"
  | "snapshotFailed"
  | "restore"
  | "restored"
  | "heldBack"
  | "heldBackAnswered"
  | "projectBoard"
  | "move"
  | "sourceChange"
  | "organization"
  | "reset";

const isStarted = (status: string) => (STARTED_STATUSES as readonly string[]).includes(status);

function titleKey({ kind, trigger, status }: Pick<ActivityEntry, "kind" | "trigger" | "status">): TitleKey | null {
  switch (kind) {
    case "sync":
    case "sync-no-push":
      return trigger === "schedule" ? "syncScheduled" : trigger === "webhook" ? "syncPush" : "sync";
    case "mirror":
      return trigger === "schedule" ? "mirrorScheduled" : "mirror";
    case "snapshot":
      return status === "failed" ? "snapshotFailed" : "snapshot";
    case "restore":
      return status === "synced" ? "restored" : "restore";
    case "force-push":
      return status === "pending-approval" ? "heldBack" : "heldBackAnswered";
    case "project-board":
      return "projectBoard";
    case "source-change":
      return "sourceChange";
    case "retry":
    case "import":
    case "move":
    case "organization":
    case "reset":
      return kind;
    default:
      return null;
  }
}

/** What happened. An entry from before kinds were kept has only its message. */
export function activityTitle(entry: Pick<ActivityEntry, "kind" | "trigger" | "status" | "message">, t: Translate): string {
  const key = titleKey(entry);
  return key ? t(`title.${key}`) : entry.message;
}

/** Why it failed: the part of the details after "Error:", or all of them, on one line. */
export function problemReason({ details, message }: Pick<ActivityEntry, "details" | "message">): string {
  const text = details?.trim() || message;
  return text.replace(/^[\s\S]*?\bError: /, "").replace(/\s+/g, " ").trim();
}

const isProblem = (status: string) => status === "failed" || status === "warning";

/** "Pull requests: 3,200 of 18,273" */
function progressLine({ step, done, total }: PassProgress, t: Translate): string {
  return t(step === "issues" ? "line.issuesProgress" : "line.pullRequestsProgress", { done, total });
}

/** One line about a single entry, for its row and for its place in a run. */
export function entryLine(
  entry: Pick<ActivityEntry, "status" | "kind" | "message" | "details" | "progress">,
  t: Translate,
): string {
  const { status, kind, message, details } = entry;
  if (isProblem(status)) return problemReason(entry);
  if (status === "pending-approval") return t("line.heldBack");
  if (kind === "sync" && status === "synced") return t("line.updated");
  if (kind === "sync-no-push" && status === "synced") return t("line.noPush");
  if ((kind === "sync" || kind === "mirror") && isStarted(status)) {
    return entry.progress ? progressLine(entry.progress, t) : t("line.started");
  }
  if (kind === "mirror" || !kind) return details?.trim().replace(/\s+/g, " ") ?? "";
  return message;
}

/** "backup-scripts failed. 6 updated, 17 had no new pushes." */
function runLine(row: ActivityRow, run: ActivityRunSummary, t: Translate): string {
  if (run.only && !row.inProgress) {
    const line = entryLine(run.only, t);
    return run.skipped ? `${line}, ${t("line.skippedCount", { count: run.skipped })}` : line;
  }

  const parts: string[] = [];
  if (row.inProgress) {
    if (row.waiting) return t("line.waiting");
    if (row.progress) return progressLine(row.progress, t);
    // "0 of 1 done" for hours looked like it was stuck (#867).
    if (run.totalOpen) parts.push(run.done > 0 ? t("line.doneSoFar", { count: run.done }) : t("line.inProgress"));
    else if (run.total === 1) parts.push(t("line.inProgress"));
    else if (run.total > 0) parts.push(t("line.progress", { done: run.done, total: run.total }));
    if (run.failed > 0) parts.push(t("line.failedSoFar", { count: run.failed }));
    if (row.trigger === "user") parts.push(t("line.byYou"));
    return parts.join(", ");
  }

  if (run.failed > 0) {
    const names = run.failedNames.join(", ");
    const more = run.failed - run.failedNames.length;
    parts.push(more > 0 ? t("line.failedMore", { names, count: more }) : t("line.failedNames", { names }));
  }
  const counts: string[] = [];
  if (run.mirrored > 0) counts.push(t("line.mirroredCount", { count: run.mirrored }));
  if (run.pulled > 0) counts.push(t("line.updatedCount", { count: run.pulled }));
  if (run.unchanged > 0) counts.push(t("line.noPushCount", { count: run.unchanged }));
  // The source had nothing new for these, so the run left them out (#875).
  if (run.skipped) counts.push(t("line.skippedCount", { count: run.skipped }));
  if (run.warnings > 0) counts.push(t("line.warningCount", { count: run.warnings }));
  if (run.heldBack > 0) counts.push(t("line.heldBackCount", { count: run.heldBack }));
  if (counts.length > 0) parts.push(t("line.sentence", { text: counts.join(", ") }));
  if (parts.length > 0) return parts.join(" ");

  // Nothing its repositories wrote: a run from before they were counted, or
  // one that found every repository already done.
  if (row.kind === "import" || row.kind === "move") return row.message;
  // A batch's details only say how it was going to work.
  if (isProblem(row.status)) return row.organizationId ? problemReason(row) : row.message;
  return run.total > 0 ? t("line.progress", { done: run.done, total: run.total }) : "";
}

export function activityLine(row: ActivityRow, t: Translate): string {
  return row.run ? runLine(row, row.run, t) : entryLine(row, t);
}

/**
 * How much of the work going on is done, in percent, or null when that says
 * nothing: a run of one repository is at 0 until it is over.
 */
export function activityPercent(row: Pick<ActivityRow, "inProgress" | "progress" | "run" | "waiting">): number | null {
  if (row.waiting) return null;
  const count = row.progress ?? (row.inProgress && row.run && row.run.total > 1 && !row.run.totalOpen ? row.run : null);
  return count && count.total > 0 ? Math.min(100, (count.done / count.total) * 100) : null;
}

/** The repository or organization it is about, or how many there are. */
export function activitySubject(row: ActivityRow, t: Translate): string {
  const name = entryName(row);
  if (name) return name;
  const { total = 0, organizations = 0 } = row.run ?? {};
  return [
    total > 0 && t("subjectCount", { count: total }),
    organizations > 0 && t("organizationCount", { count: organizations }),
  ].filter(Boolean).join(", ");
}

export interface ActivityBadge {
  label: string;
  variant: "destructive" | "secondary";
  className?: string;
}

/** Kinds whose good ending is not "Synced" or "Mirrored". */
const DONE_KINDS: ReadonlySet<ActivityKind> = new Set([
  "snapshot",
  "restore",
  "force-push",
  "project-board",
  "move",
  "source-change",
  "organization",
  "reset",
  "retry",
]);

export function activityBadge(
  row: Pick<ActivityRow, "status" | "kind" | "inProgress" | "run" | "waiting">,
  t: Translate,
  statusLabel: (status: string) => string,
): ActivityBadge {
  const { status, kind, run } = row;
  const secondary = (label: string, colorOf: string): ActivityBadge => ({
    label,
    variant: "secondary",
    className: statusBadgeClass(colorOf),
  });

  if (row.waiting) return secondary(statusLabel("queued"), "default");
  if (row.inProgress) {
    if (kind === "restore") return secondary(t("badge.restoring"), "syncing");
    return secondary(statusLabel(kind === "mirror" || kind === "retry" ? "mirroring" : isStarted(status) ? status : "syncing"), "syncing");
  }
  if (run && run.failed > 0 && run.total > 1) {
    return { label: t("badge.failedCount", { count: run.failed }), variant: "destructive" };
  }
  if (status === "failed") return { label: statusLabel(status), variant: "destructive" };
  if (status === "warning") return secondary(statusLabel(status), status);
  // A "started" entry is never updated after it is written (#610), so it does
  // not say the work is still going on.
  if (isStarted(status)) return secondary(t("badge.started"), "default");
  if (kind && DONE_KINDS.has(kind) && (status === "synced" || status === "mirrored")) {
    return secondary(t("badge.done"), "synced");
  }
  return secondary(statusLabel(status), status);
}

/** How long it took, or null when that was not kept. A run going on counts up to `now`. */
export function activityDuration(
  { startedAt, completedAt, inProgress, waiting }: Pick<ActivityRow, "startedAt" | "completedAt" | "inProgress" | "waiting">,
  now: number,
): number | null {
  // The time a waiting run started is from before the restart.
  if (!startedAt || waiting) return null;
  const end = inProgress ? now : completedAt ? new Date(completedAt).getTime() : null;
  if (end === null) return null;
  return Math.max(0, end - new Date(startedAt).getTime());
}

/** "38s", "3m 26s", "1h 4m", in the reader's language. */
export function formatElapsed(ms: number, locale: string | undefined = formatLocale()): string {
  const unit = (value: number, name: "hour" | "minute" | "second") =>
    new Intl.NumberFormat(locale, { style: "unit", unit: name, unitDisplay: "narrow" }).format(value);
  const seconds = Math.max(1, Math.round(ms / 1000));
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  if (hours > 0) return minutes > 0 ? `${unit(hours, "hour")} ${unit(minutes, "minute")}` : unit(hours, "hour");
  if (minutes > 0) return seconds % 60 > 0 ? `${unit(minutes, "minute")} ${unit(seconds % 60, "second")}` : unit(minutes, "minute");
  return unit(seconds, "second");
}

/** Whom an entry is about, with its owner when that is known. */
export function entryName(entry: ActivityEntry): string | undefined {
  return entry.repositoryFullName || entry.repositoryName || entry.organizationName || undefined;
}

/** One repository of an opened run. */
export interface RunRepository {
  key: string;
  /** The entry that says how it ended, or that it started. */
  entry: ActivityEntry;
  /** Other things that happened to it on the way, such as a snapshot that failed. */
  also: ActivityEntry[];
}

/**
 * The repositories of a run from its entries, newest first: what failed comes
 * first, then warnings, then the rest by name. Entries about no repository,
 * like the headings of the batches inside an organization's sync, are left
 * out, except the organizations an import added.
 */
export function runRepositories(entries: ActivityEntry[]): RunRepository[] {
  const byRepository = new Map<string, RunRepository>();
  for (const entry of entries) {
    const key =
      entry.repositoryId ||
      entry.repositoryName ||
      (entry.kind === "import" ? entry.organizationId || entry.organizationName : undefined);
    if (!key) continue;
    const known = byRepository.get(key);
    if (!known) byRepository.set(key, { key, entry, also: [] });
    else if (!isStarted(entry.status)) known.also.push(entry);
  }
  const rank = ({ entry, also }: RunRepository) =>
    entry.status === "failed" ? 0
    : isProblem(entry.status) || entry.status === "pending-approval" ? 1
    : also.some((other) => isProblem(other.status)) ? 2
    : isStarted(entry.status) ? 3
    : 4;
  const name = ({ entry }: RunRepository) => entryName(entry) ?? "";
  return [...byRepository.values()].sort((a, b) => rank(a) - rank(b) || name(a).localeCompare(name(b)));
}

/**
 * What the repository showed before the work and after it, or null when that
 * was not kept. In a run that tried it more than once, "before" is from the
 * first try: a second one would only say that the first had failed. When the
 * first try could not tell, nothing can.
 */
export function statusChange({ entry, also }: Pick<RunRepository, "entry" | "also">): { before: string; after: string } | null {
  if (!entry.previousStatus) return null;
  const first =
    also.findLast(
      ({ previousStatus, status, kind }) => previousStatus || (status === "failed" && kind && OUTCOME_KINDS.has(kind)),
    ) ?? entry;
  return first.previousStatus ? { before: first.previousStatus, after: entry.status } : null;
}

/** Kinds the Retry button can do again, while the repository is still failed: it can have worked or been ignored since. */
export function canRetry(entry: Pick<ActivityEntry, "status" | "kind" | "repositoryId" | "repositoryStatus">): boolean {
  return (
    entry.status === "failed" &&
    entry.repositoryStatus === "failed" &&
    !!entry.repositoryId &&
    (entry.kind === "sync" || entry.kind === "sync-no-push" || entry.kind === "mirror" || entry.kind === "retry")
  );
}

/**
 * Scheduled syncs skip what has not changed on the source (#740).
 *
 * A sync of one repository is a handful of steps: the code (force-push check,
 * snapshot, asking the destination to pull), releases, issues, pull requests,
 * discussions, container images and the rest. Each step has a signal on the
 * source that moves when there is something new for it: the last push, the
 * newest update among issues, a fingerprint of the newest releases. A
 * scheduled run looks at those signals and runs only the steps whose signal
 * moved since the step last succeeded; a repository with none is not synced
 * at all.
 *
 * Nothing is skipped on a guess:
 * - a step without a usable signal in this run runs;
 * - a step that failed is forgotten, so it runs again next time;
 * - a step with unfinished work (an interrupted pass, items waiting for a
 *   retry) runs;
 * - every step runs at least every seven scheduled runs (between daily and
 *   every 30 days): the full sync, which also covers what no signal shows,
 *   such as a renamed label. Each repository has its own time in that
 *   interval for it, so full syncs spread out instead of landing in one run;
 * - a change to the repository's mirror options or its destination syncs
 *   everything, and so does a release that bumps `CHANGE_DETECTION_EPOCH`;
 * - after the destination was asked to pull, the next run checks that it did
 *   before it counts the code as up to date (`awaitingPull`).
 *
 * Manual syncs, retries, and failed or pending repositories always sync in
 * full.
 */
import { createHash } from "node:crypto";
import type { ResolvedMirrorOptions } from "@/lib/utils/mirror-overrides";

export const SYNC_STEPS = [
  "code",
  "releases",
  "issues",
  "pullRequests",
  "discussions",
  "images",
  "other",
] as const;

export type SyncStep = (typeof SYNC_STEPS)[number];

/** What is recorded when one step succeeded. */
export interface ChangeDetectionStepState {
  /** When the run that synced it started. */
  at: string;
  /** The fingerprint it synced, for steps whose signal is one (releases, images, the wiki). */
  signal?: string;
}

/** Kept in the repository's metadata state. */
export interface ChangeDetectionState {
  /** `changeDetectionOptionsKey` of the options the steps below were synced with. */
  options: string;
  steps: Partial<Record<SyncStep, ChangeDetectionStepState>>;
}

/** Which steps one sync runs. A sync without a plan runs all of them. */
export interface SyncPlan {
  steps: ReadonlySet<SyncStep>;
  /** Fingerprints seen before the sync, recorded with the steps that succeed. */
  signals?: Pick<ChangeSignals, "wiki" | "releases" | "images">;
}

/** Whether change detection is on for this config: on unless turned off. */
export function changeDetectionEnabled(config: { scheduleConfig?: unknown } | null | undefined): boolean {
  return (config?.scheduleConfig as { syncOnlyChanged?: boolean } | undefined)?.syncOnlyChanged !== false;
}

export function runsStep(plan: SyncPlan | undefined, step: SyncStep): boolean {
  return !plan || plan.steps.has(step);
}

/** What the source says about one repository right now. Absent means not known. */
export interface ChangeSignals {
  /** Last push, in ms: GitHub `pushed_at`, GitLab `last_activity_at`, Gitea `updated_at`. */
  pushedAt?: number;
  /** Digest of the source wiki's refs, when the wiki is mirrored. */
  wiki?: string;
  /** Fingerprint of the newest releases. */
  releases?: string;
  /** Newest update among issues, in ms. */
  issuesAt?: number;
  /** Newest update among pull requests, in ms. */
  pullRequestsAt?: number;
  /** Newest update among discussions, in ms. */
  discussionsAt?: number;
  /** Fingerprint of the container packages linked to the repository. */
  images?: string;
}

/**
 * How far a timestamp signal may sit before the start of the sync that
 * covered it and still count as covered. Clock skew between this host and
 * the source, and a change written just before the sync started, are both
 * inside it. Running a step again is harmless; the same margin as the
 * incremental metadata passes.
 */
export const CHANGE_SIGNAL_MARGIN_MS = 10 * 60 * 1000;

/**
 * GitLab moves `last_activity_at` at most once an hour, so activity within an
 * hour of the last move does not show. A step there counts as covered only
 * when its sync started more than that after the recorded activity.
 */
export const GITLAB_ACTIVITY_LAG_MS = 60 * 60 * 1000;

export function signalLagMs(provider: string | null | undefined): number {
  return provider === "gitlab" ? GITLAB_ACTIVITY_LAG_MS : 0;
}

const DAY_MS = 24 * 60 * 60 * 1000;
const FULL_SYNC_EVERY_RUNS = 7;
const MIN_FULL_SYNC_INTERVAL_MS = DAY_MS;
const MAX_FULL_SYNC_INTERVAL_MS = 30 * DAY_MS;

/**
 * How often every repository gets its full sync: every seven scheduled runs,
 * from the time between two runs, but not more often than daily nor less
 * often than every 30 days. Daily runs give weekly, hourly runs daily and
 * weekly runs 30 days. A gap that is not known gives a week.
 */
export function fullSyncIntervalMs(scheduleGapMs: number | null | undefined): number {
  if (!scheduleGapMs || !Number.isFinite(scheduleGapMs) || scheduleGapMs <= 0) return 7 * DAY_MS;
  return Math.min(MAX_FULL_SYNC_INTERVAL_MS, Math.max(MIN_FULL_SYNC_INTERVAL_MS, FULL_SYNC_EVERY_RUNS * scheduleGapMs));
}

/**
 * Where in each full sync interval a repository's full sync falls, from its
 * id: a stable time of the week (or day) that differs between repositories,
 * so their full syncs spread out evenly.
 */
export function fullSyncPhaseMs(repositoryId: string, intervalMs: number): number {
  const hash = createHash("sha256").update(repositoryId).digest();
  return hash.readUIntBE(0, 6) % intervalMs;
}

/**
 * When the full sync after one at `syncedAt` is due: the repository's next
 * slot (`phaseMs` past a multiple of the interval) after it. That is never
 * more than one interval later, and once a repository has synced at its slot,
 * exactly one interval later. Repositories that all synced in one run, as on
 * the first run after updating, come due at their own slots over the next
 * interval instead of together.
 */
export function nextFullSyncAt(syncedAt: number, phaseMs: number, intervalMs: number): number {
  return phaseMs + (Math.floor((syncedAt - phaseMs) / intervalMs) + 1) * intervalMs;
}

/**
 * Part of every options key. Bump it in a release that changes what a sync
 * writes for repositories with nothing new (as #700 did for links), so every
 * repository syncs in full once after updating. Other releases reach them
 * through the weekly full sync, without a burst of full syncs on each update.
 */
export const CHANGE_DETECTION_EPOCH = 1;

/** The steps the sync would run for these options and this kind of source. */
export function enabledSyncSteps(
  options: Pick<
    ResolvedMirrorOptions,
    "mirrorReleases" | "mirrorIssues" | "mirrorPullRequests" | "mirrorDiscussions" | "mirrorContainerImages"
  >,
  provider: string | null | undefined
): Set<SyncStep> {
  const kind = provider || "github";
  const steps = new Set<SyncStep>(["code", "other"]);
  if (options.mirrorReleases && (kind === "github" || kind === "gitea" || kind === "gitee")) {
    steps.add("releases");
  }
  // Issues and pull requests come from GitHub, Gitea, Forgejo and GitLab.
  const readsIssues = kind === "github" || kind === "gitea" || kind === "gitlab";
  if (options.mirrorIssues && readsIssues) steps.add("issues");
  if (options.mirrorPullRequests && readsIssues) steps.add("pullRequests");
  if (kind === "github" && options.mirrorDiscussions) steps.add("discussions");
  // Container images come from GitHub Packages and GitLab's registry (#749).
  if (options.mirrorContainerImages && (kind === "github" || kind === "gitlab")) steps.add("images");
  return steps;
}

/**
 * Everything a repository's steps depend on besides the source: its resolved
 * mirror options, where its mirror is, how the destination is protected, and
 * `CHANGE_DETECTION_EPOCH`. A different key syncs everything.
 */
export function changeDetectionOptionsKey({
  options,
  destination,
  epoch = CHANGE_DETECTION_EPOCH,
}: {
  options: ResolvedMirrorOptions | Record<string, unknown>;
  destination: Record<string, unknown>;
  epoch?: number;
}): string {
  return createHash("sha256")
    .update(stableJson({ options, destination, epoch }))
    .digest("hex")
    .slice(0, 32);
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableJson(v)}`).join(",")}}`;
  }
  return JSON.stringify(value ?? null);
}

export interface PlanInput {
  /** What the last syncs recorded; absent before the first. */
  state: ChangeDetectionState | undefined;
  /** `changeDetectionOptionsKey` now. */
  optionsKey: string;
  /** `enabledSyncSteps` now. */
  enabled: ReadonlySet<SyncStep>;
  signals: ChangeSignals;
  /** Whether the wiki is mirrored: then the code also waits on `signals.wiki`. */
  wiki: boolean;
  /** `signalLagMs` of the repository's source. */
  lagMs: number;
  /** Steps with unfinished work. */
  pending: ReadonlySet<SyncStep>;
  /** The destination was asked to pull and has not been seen doing it. */
  awaitingPull: boolean;
  now: number;
  fullSyncEveryMs: number;
  /** `fullSyncPhaseMs` of the repository. */
  fullSyncPhaseMs: number;
}

export interface PlanResult {
  steps: Set<SyncStep>;
  /** Nothing needs the code to run, but the last pull request has to be confirmed first. */
  verifyPull: boolean;
  /** Every enabled step runs. */
  full: boolean;
  /** Why, for the debug log. */
  reason: string;
}

/** The steps a scheduled sync of one repository runs. */
export function planScheduledSync(input: PlanInput): PlanResult {
  const { state, enabled } = input;
  const all = (reason: string): PlanResult => ({ steps: new Set(enabled), verifyPull: false, full: true, reason });

  if (!state) return all("no earlier sync was recorded");
  if (state.options !== input.optionsKey) return all("its options or destination changed, or this version syncs everything once");

  const steps = new Set<SyncStep>();
  const reasons: string[] = [];
  for (const step of enabled) {
    const why = stepRunReason(step, input);
    if (why) {
      steps.add(step);
      reasons.push(`${step}: ${why}`);
    }
  }

  // A new release usually comes with a new tag, which the destination has to
  // pull before the release can be created there, so the code runs too,
  // whatever pushedAt says (#746).
  if (steps.has("releases") && enabled.has("code") && !steps.has("code")) {
    steps.add("code");
    reasons.push("code: the releases run, and their tags have to be pulled first");
  }

  const verifyPull = !steps.has("code") && input.awaitingPull;
  const full = steps.size === enabled.size;
  return {
    steps,
    verifyPull,
    full,
    reason: reasons.length > 0 ? reasons.join("; ") : verifyPull ? "the last pull is not confirmed yet" : "nothing changed",
  };
}

/** Why a step runs, or null when it can be skipped. */
function stepRunReason(step: SyncStep, input: PlanInput): string | null {
  const recorded = input.state?.steps[step];
  if (!recorded) return "it has not succeeded since it was last changed or failed";
  const at = Date.parse(recorded.at);
  if (!Number.isFinite(at)) return "its record is unreadable";
  if (input.now >= nextFullSyncAt(at, input.fullSyncPhaseMs, input.fullSyncEveryMs)) return "its full sync is due";
  if (input.pending.has(step)) return "it has unfinished work";

  const { signals } = input;
  switch (step) {
    case "code": {
      const pushed = movedSince(signals.pushedAt, at, input.lagMs);
      if (pushed !== false) return pushed === null ? "the last push is not known" : "the source got a push";
      if (input.wiki) {
        if (signals.wiki === undefined) return "the wiki could not be checked";
        if (signals.wiki !== recorded.signal) return "the wiki changed";
      }
      return null;
    }
    case "releases":
      return fingerprintReason(signals.releases, recorded.signal, "releases");
    case "images":
      return fingerprintReason(signals.images, recorded.signal, "container images");
    case "issues":
      return timestampReason(signals.issuesAt, at, input.lagMs, "issues");
    case "pullRequests":
      return timestampReason(signals.pullRequestsAt, at, input.lagMs, "pull requests");
    case "discussions":
      return timestampReason(signals.discussionsAt, at, input.lagMs, "discussions");
    case "other":
      // Labels, milestones, security advisories, the description and topics:
      // nothing on the source says when they change, so the full sync does.
      return null;
  }
}

/** True when the signal moved after `syncedAt`, null when it is not known. */
function movedSince(signalAt: number | undefined, syncedAt: number, lagMs: number): boolean | null {
  if (signalAt === undefined || !Number.isFinite(signalAt)) return null;
  return signalAt + lagMs + CHANGE_SIGNAL_MARGIN_MS > syncedAt;
}

function timestampReason(signalAt: number | undefined, syncedAt: number, lagMs: number, what: string): string | null {
  const moved = movedSince(signalAt, syncedAt, lagMs);
  if (moved === null) return `the newest change to its ${what} is not known`;
  return moved ? `its ${what} changed` : null;
}

function fingerprintReason(now: string | undefined, synced: string | undefined, what: string): string | null {
  if (now === undefined) return `its ${what} could not be checked`;
  return now === synced ? null : `its ${what} changed`;
}

/**
 * Record what one sync did: the steps that succeeded get the sync's start
 * time and the fingerprint they synced, the ones that failed are forgotten so
 * the next run tries them again. Steps the sync did not run keep their record.
 */
export function recordSyncedSteps(
  previous: ChangeDetectionState | undefined,
  {
    optionsKey,
    startedAt,
    succeeded,
    failed,
    signals,
  }: {
    optionsKey: string;
    startedAt: Date;
    succeeded: Iterable<SyncStep>;
    failed: Iterable<SyncStep>;
    signals?: SyncPlan["signals"];
  }
): ChangeDetectionState {
  // Records made under other options say nothing about these.
  const steps: ChangeDetectionState["steps"] =
    previous && previous.options === optionsKey ? { ...previous.steps } : {};
  const at = startedAt.toISOString();
  for (const step of succeeded) {
    const signal =
      step === "code" ? signals?.wiki : step === "releases" ? signals?.releases : step === "images" ? signals?.images : undefined;
    steps[step] = signal === undefined ? { at } : { at, signal };
  }
  for (const step of failed) delete steps[step];
  return { options: optionsKey, steps };
}

export function parseChangeDetectionState(raw: unknown): ChangeDetectionState | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const { options, steps } = raw as { options?: unknown; steps?: unknown };
  if (typeof options !== "string" || !steps || typeof steps !== "object") return undefined;
  const parsed: ChangeDetectionState["steps"] = {};
  for (const step of SYNC_STEPS) {
    const entry = (steps as Record<string, unknown>)[step];
    if (!entry || typeof entry !== "object") continue;
    const { at, signal } = entry as { at?: unknown; signal?: unknown };
    if (typeof at !== "string" || !Number.isFinite(Date.parse(at))) continue;
    parsed[step] = typeof signal === "string" ? { at, signal } : { at };
  }
  return { options, steps: parsed };
}

const STEP_NAMES: Record<SyncStep, string> = {
  code: "the code",
  releases: "releases",
  issues: "issues",
  pullRequests: "pull requests",
  discussions: "discussions",
  images: "container images",
  other: "labels, milestones and advisories",
};

/** "issues, pull requests and releases", for the activity log. */
export function describeSyncSteps(steps: Iterable<SyncStep>): string {
  const names = [...steps].map((step) => STEP_NAMES[step]);
  if (names.length === 0) return "nothing";
  if (names.length === 1) return names[0];
  return `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

/** A fingerprint of anything, for the signals that are not a timestamp. */
export function fingerprint(value: unknown): string {
  return createHash("sha256").update(stableJson(value)).digest("hex").slice(0, 32);
}

// When a listing last saw each repository's last push, by repository row
// id. In memory on purpose: a run only trusts what its own listings saw.
const sourceActivity = new Map<string, { pushedAt: number; seenAt: number }>();

export function noteSourceActivity(repositoryId: string, pushedAt: number | null | undefined, seenAt = Date.now()): void {
  if (typeof pushedAt !== "number" || !Number.isFinite(pushedAt)) return;
  sourceActivity.set(repositoryId, { pushedAt, seenAt });
}

/** The last push a listing saw at or after `since`. */
export function sourceActivitySince(repositoryId: string, since: number): number | undefined {
  const entry = sourceActivity.get(repositoryId);
  return entry && entry.seenAt >= since ? entry.pushedAt : undefined;
}

export function forgetSourceActivity(): void {
  sourceActivity.clear();
}

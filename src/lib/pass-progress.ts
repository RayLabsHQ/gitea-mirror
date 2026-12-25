/**
 * How far the issues or pull requests of a repository are (#867). With tens
 * of thousands of them a mirror runs for hours, and "0 of 1 done" with a
 * silent log looked like it was stuck.
 *
 * Kept in memory only: the work it describes is in this process too. On
 * globalThis, because a dev server can load a module twice.
 */
import { currentActivityContext } from "./activity-run";

export interface PassProgress {
  step: "issues" | "pull-requests";
  done: number;
  total: number;
}

const KEY = Symbol.for("gitea-mirror.pass-progress");

function running(): Map<string, PassProgress & { runId?: string }> {
  const holder = globalThis as unknown as Record<symbol, Map<string, PassProgress & { runId?: string }> | undefined>;
  return (holder[KEY] ??= new Map());
}

/** How often a long pass writes a line to the log. */
const LOG_EVERY_MS = 5 * 60 * 1000;

const LOG_NAMES = { issues: ["[Issues]", "issues"], "pull-requests": ["[Pull Requests]", "pull requests"] } as const;

/** Follow a pass of `total` items. Call `stop` when it is over, however it ended. */
export function trackPassProgress(
  repositoryId: string | null | undefined,
  step: PassProgress["step"],
  total: number,
): { update: (done: number) => void; stop: () => void } {
  const progress = { step, done: 0, total, runId: currentActivityContext().runId };
  if (repositoryId) running().set(repositoryId, progress);
  const [tag, noun] = LOG_NAMES[step];
  const timer = setInterval(() => console.log(`${tag} ${progress.done} of ${total} ${noun} done so far`), LOG_EVERY_MS);
  timer.unref?.();
  return {
    update: (done) => {
      progress.done = done;
    },
    stop: () => {
      clearInterval(timer);
      if (repositoryId && running().get(repositoryId) === progress) running().delete(repositoryId);
    },
  };
}

/** What the run is doing with this repository right now, if it is in such a pass. */
export function passProgressOf(repositoryId: string | null | undefined, runId: string | null | undefined): PassProgress | undefined {
  const progress = repositoryId ? running().get(repositoryId) : undefined;
  if (!progress || !runId || progress.runId !== runId) return undefined;
  return { step: progress.step, done: progress.done, total: progress.total };
}

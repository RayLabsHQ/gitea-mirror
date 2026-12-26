/**
 * Runs the jobs a restart left a few at a time (#867). They used to resume
 * one after another, so a repository that takes a day held up all the others.
 */
export interface SideBySideJob {
  /** The repositories it works on. Jobs that share one never run at the same time. */
  items: ReadonlySet<string>;
  /**
   * On its last resume. It starts after the others and with nothing beside
   * it: when it is what takes the app down, the others do not lose a resume.
   */
  alone: boolean;
  /** Handles its own errors. */
  run: () => Promise<void>;
}

const share = (a: SideBySideJob, b: SideBySideJob) => [...a.items].some((id) => b.items.has(id));

export async function runSideBySide(jobs: readonly SideBySideJob[], limit: number): Promise<void> {
  const waiting = [...jobs.filter((job) => !job.alone), ...jobs.filter((job) => job.alone)];
  const running = new Map<SideBySideJob, Promise<void>>();

  /** The first job that may start now, or -1. */
  const nextIndex = () => {
    if (running.size >= limit || [...running.keys()].some((job) => job.alone)) return -1;
    return waiting.findIndex((job, index) => {
      if (job.alone) return index === 0 && running.size === 0;
      return ![...running.keys(), ...waiting.slice(0, index)].some((other) => share(job, other));
    });
  };

  while (waiting.length > 0 || running.size > 0) {
    for (let index = nextIndex(); index >= 0; index = nextIndex()) {
      const [job] = waiting.splice(index, 1);
      running.set(job!, job!.run().finally(() => running.delete(job!)));
    }
    await Promise.race(running.values());
  }
}

/**
 * The note on a repository or organization that a restart interrupted and
 * whose job picks it up again (#620). Its row says "failed" meanwhile, only
 * so the resumed job can claim it.
 */
export type InterruptedWork = "syncing" | "mirroring";

export function resumeNote(doing: InterruptedWork): string {
  return (
    `Interrupted by a restart while ${doing}. ` +
    `The job it was part of resumes on its own; nothing to do.`
  );
}

/** Which work a row's resume note names, or null when it carries none. */
export function interruptedWorkOf(errorMessage: string | null): InterruptedWork | null {
  if (errorMessage === resumeNote("syncing")) return "syncing";
  if (errorMessage === resumeNote("mirroring")) return "mirroring";
  return null;
}

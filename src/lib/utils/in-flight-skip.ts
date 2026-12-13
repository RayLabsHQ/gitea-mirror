/**
 * What a mirror or sync returns instead of doing anything when another run
 * already owns the repository (#417). The function that skips logs why; the
 * caller must not log the repository as mirrored or synced (#744).
 */
export const IN_FLIGHT_SKIP = Object.freeze({ skipped: true, reason: "already-in-progress" } as const);

/**
 * What a mirror or sync returns when another run already brought the
 * repository up to date after this run queued it (#781). Callers treat it
 * like the in-flight skip: not mirrored or synced by this run.
 */
export const ALREADY_DONE_SKIP = Object.freeze({ skipped: true, reason: "already-done" } as const);

export type InFlightSkip = typeof IN_FLIGHT_SKIP | typeof ALREADY_DONE_SKIP;

/** True when a mirror or sync result is one of the skip markers. */
export function wasSkippedAsInFlight(result: unknown): result is InFlightSkip {
  return (
    !!result &&
    typeof result === "object" &&
    (result as { skipped?: unknown }).skipped === true
  );
}

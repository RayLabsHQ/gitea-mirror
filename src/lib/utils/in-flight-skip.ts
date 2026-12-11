/**
 * What a mirror or sync returns instead of doing anything when another run
 * already owns the repository (#417). The function that skips logs why; the
 * caller must not log the repository as mirrored or synced (#744).
 */
export const IN_FLIGHT_SKIP = Object.freeze({ skipped: true, reason: "already-in-progress" } as const);

export type InFlightSkip = typeof IN_FLIGHT_SKIP;

/** True when a mirror or sync result is the in-flight skip marker. */
export function wasSkippedAsInFlight(result: unknown): result is InFlightSkip {
  return (
    !!result &&
    typeof result === "object" &&
    (result as { skipped?: unknown }).skipped === true
  );
}

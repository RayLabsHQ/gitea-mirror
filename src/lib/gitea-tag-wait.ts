/**
 * Waiting for the pull a sync asked the destination for, so the releases of
 * new tags are created in the same sync (#746). Gitea and Forgejo answer
 * mirror-sync before they run the pull, and the release pass comes right
 * after, so it found new tags missing and left their releases to a later
 * sync.
 */

/** About a minute: a pull of new commits and tags usually takes seconds. */
export const TAG_WAIT_POLLS = 20;
export const TAG_WAIT_INTERVAL_MS = 3_000;

/**
 * Polls for one tag until it is there, the pull has run without it
 * (`mirror_updated` moved), or the polls run out. True when the tag is there.
 * Counted in polls, not by the clock, so a test with instant timers cannot
 * spin.
 */
export async function waitForPulledTag({
  hasTag,
  mirrorUpdated,
  pulledBefore,
  polls = TAG_WAIT_POLLS,
  intervalMs = TAG_WAIT_INTERVAL_MS,
  sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
}: {
  hasTag: () => Promise<boolean>;
  /** The destination's `mirror_updated` now; null when it cannot be read. */
  mirrorUpdated: () => Promise<string | null>;
  /** `mirror_updated` before the pull was asked for; unknown means wait for the tag alone. */
  pulledBefore: string | null | undefined;
  polls?: number;
  intervalMs?: number;
  sleep?: (ms: number) => Promise<void>;
}): Promise<boolean> {
  for (let poll = 0; poll < polls; poll++) {
    if (poll > 0) await sleep(intervalMs);
    if (await hasTag()) return true;
    if (pulledBefore) {
      const updated = await mirrorUpdated();
      // The pull ran. One more look, since the tag may have landed between the two reads.
      if (updated && updated !== pulledBefore) return hasTag();
    }
  }
  return false;
}

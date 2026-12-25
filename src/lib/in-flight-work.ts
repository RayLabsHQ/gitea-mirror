/**
 * The repositories and organizations this process is working on right now
 * (#867). Their status row only says when the work started, so mirroring a
 * repository for hours, with tens of thousands of issues, looked the same as
 * work a crash had left behind: it was marked failed, and another run could
 * start on it. With SQLite there is one app process, so what is held here is
 * alive and anything else in an in-flight status is judged by its age.
 *
 * Counted, because approve-sync holds a repository around a sync that holds
 * it too. Kept on globalThis: a dev server can load a module twice.
 */
const HELD_KEY = Symbol.for("gitea-mirror.in-flight-work");

function held(): Map<string, number> {
  const holder = globalThis as unknown as Record<symbol, Map<string, number> | undefined>;
  return (holder[HELD_KEY] ??= new Map());
}

/** Call after the row is claimed. Returns what lets go of it, safe to call twice. */
export function holdInFlight(id: string | null | undefined): () => void {
  if (!id) return () => {};
  const work = held();
  work.set(id, (work.get(id) ?? 0) + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const left = (work.get(id) ?? 1) - 1;
    if (left > 0) work.set(id, left);
    else work.delete(id);
  };
}

export function isHeldInFlight(id: string | null | undefined): boolean {
  return !!id && held().has(id);
}

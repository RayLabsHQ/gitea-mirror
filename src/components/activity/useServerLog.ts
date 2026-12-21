import { useCallback, useEffect, useRef, useState } from "react";
import { isPageInFocus } from "@/hooks/usePageInFocus";
import { withBase } from "@/lib/base-path";
import type { ServerLogLine, ServerLogPage } from "@/lib/server-log";

/** How often the page asks for new lines while it is in focus. */
const POLL_MS = 2000;
const FIRST_PAGE = 1000;
const NEXT_PAGE = 2000;
/** The server keeps 5,000; a page left open may hold more, but not without end. */
const MAX_LINES = 20_000;

interface ServerLogState {
  lines: ServerLogLine[];
  startedAt: number | null;
  /** "owner": this account may not read the log. */
  problem: "owner" | "failed" | null;
}

/** The server's log lines, oldest first, with new ones added until paused. */
export function useServerLog(paused: boolean): ServerLogState & { retry: () => void } {
  const [state, setState] = useState<ServerLogState>({ lines: [], startedAt: null, problem: null });
  const linesRef = useRef<ServerLogLine[]>([]);
  const startedAtRef = useRef<number | null>(null);
  /** The first line on screen while the ones before it are still to be read. */
  const olderThanRef = useRef<number | null>(null);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let current = true;
    let timer: ReturnType<typeof setTimeout> | undefined;

    /** Null when this account may not read the log, or the answer came too late. */
    const read = async (query: string): Promise<ServerLogPage | null> => {
      const response = await fetch(withBase(`/api/server-log?${query}`));
      if (response.status === 403) {
        if (current) setState({ lines: [], startedAt: null, problem: "owner" });
        current = false;
        return null;
      }
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const page = (await response.json()) as ServerLogPage;
      return current ? page : null;
    };
    const show = (lines: ServerLogLine[], startedAt: number) => {
      linesRef.current = lines.slice(-MAX_LINES);
      startedAtRef.current = startedAt;
      setState({ lines: linesRef.current, startedAt, problem: null });
    };

    const readNewest = async () => {
      const page = await read(`limit=${FIRST_PAGE}`);
      if (!page) return;
      olderThanRef.current = page.hasOlder ? (page.lines[0]?.seq ?? null) : null;
      show(page.lines, page.startedAt);
    };

    const readOlder = async () => {
      const page = await read(`limit=${NEXT_PAGE}&before=${olderThanRef.current}`);
      if (!page) return;
      if (page.startedAt !== startedAtRef.current) return readNewest();
      olderThanRef.current = page.hasOlder ? (page.lines[0]?.seq ?? null) : null;
      show([...page.lines, ...linesRef.current], page.startedAt);
    };

    const readNew = async () => {
      const page = await read(`after=${linesRef.current.at(-1)?.seq ?? 0}&limit=${NEXT_PAGE}`);
      if (!page) return;
      // The server restarted, so its lines count from 1 again.
      if (page.startedAt !== startedAtRef.current) return readNewest();
      if (page.lines.length > 0) show([...linesRef.current, ...page.lines], page.startedAt);
      else setState((before) => (before.problem ? { ...before, problem: null } : before));
    };

    // What the server had when the page opened is read in full, also when
    // paused meanwhile or after an error; pausing only keeps new lines out.
    const isComplete = () => startedAtRef.current !== null && olderThanRef.current === null;
    const loop = async () => {
      try {
        if (startedAtRef.current === null) await readNewest();
        else if (isComplete() && !paused && isPageInFocus()) await readNew();
        while (current && olderThanRef.current !== null) await readOlder();
      } catch {
        // The server may be restarting; keep what is on screen and keep trying.
        if (current) setState((before) => ({ ...before, problem: "failed" }));
      }
      if (current && !(paused && isComplete())) timer = setTimeout(loop, POLL_MS);
    };
    void loop();

    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [paused, attempt]);

  return { ...state, retry: useCallback(() => setAttempt((count) => count + 1), []) };
}

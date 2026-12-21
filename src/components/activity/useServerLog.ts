import { useCallback, useEffect, useRef, useState } from "react";
import { withBase } from "@/lib/base-path";
import type { ServerLogLine, ServerLogPage } from "@/lib/server-log";

/** How often a page that is open asks for new lines. */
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
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let current = true;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const read = async (query: string): Promise<ServerLogPage | "owner"> => {
      const response = await fetch(withBase(`/api/server-log?${query}`));
      if (response.status === 403) return "owner";
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      return (await response.json()) as ServerLogPage;
    };
    const show = (lines: ServerLogLine[], startedAt: number) => {
      linesRef.current = lines.slice(-MAX_LINES);
      startedAtRef.current = startedAt;
      setState({ lines: linesRef.current, startedAt, problem: null });
    };

    /** The newest page first, then the older ones above it. */
    const readAll = async () => {
      let page = await read(`limit=${FIRST_PAGE}`);
      if (page === "owner") {
        if (current) setState({ lines: [], startedAt: null, problem: "owner" });
        return false;
      }
      if (!current) return false;
      show(page.lines, page.startedAt);
      while (page.hasOlder && page.lines.length > 0) {
        const older = await read(`limit=${NEXT_PAGE}&before=${page.lines[0]!.seq}`);
        if (!current || older === "owner" || older.startedAt !== startedAtRef.current) return current;
        show([...older.lines, ...linesRef.current], older.startedAt);
        page = older;
      }
      return true;
    };

    const readNew = async () => {
      const after = linesRef.current.at(-1)?.seq ?? 0;
      const page = await read(`after=${after}&limit=${NEXT_PAGE}`);
      if (!current || page === "owner") return;
      // The server restarted, so its lines count from 1 again.
      if (page.startedAt !== startedAtRef.current) return void (await readAll());
      if (page.lines.length > 0) show([...linesRef.current, ...page.lines], page.startedAt);
      else setState((before) => (before.problem ? { ...before, problem: null } : before));
    };

    const loop = async () => {
      let again = true;
      try {
        if (startedAtRef.current === null) again = await readAll();
        else if (!paused && !document.hidden) await readNew();
      } catch {
        // The server may be restarting; keep what is on screen and keep trying.
        if (current) setState((before) => ({ ...before, problem: "failed" }));
      }
      if (current && again && !paused) timer = setTimeout(loop, POLL_MS);
    };
    void loop();

    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [paused, attempt]);

  return { ...state, retry: useCallback(() => setAttempt((count) => count + 1), []) };
}

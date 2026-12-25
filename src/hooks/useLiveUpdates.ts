import { useEffect, useRef } from "react";
import type { MirrorJob } from "@/lib/db/schema";
import { withBase } from "@/lib/base-path";
import { usePageInFocus } from "./usePageInFocus";

/** Events come in bursts; the page is read again once per burst. */
const SETTLE_MS = 2000;
/** Reading takes at most a tenth of the time, so a long list or a slow server gets fewer refreshes. */
const REST_FACTOR = 10;
/** What changes without an event shows up within this long. */
const IDLE_REFRESH_MS = 60_000;
/** The same while the page shows how far work is, so its numbers and bars move. */
const BUSY_REFRESH_MS = 5000;
/** Away for less than this, the event stream sends what was missed (EVENT_REPLAY_SECONDS). */
const SHORT_ABSENCE_MS = 10_000;
const RECONNECT_DELAY_MS = 3000;
const MAX_RECONNECT_DELAY_MS = 30_000;

/**
 * Keeps a page up to date while it is in focus: `onEvent` gets each event the
 * server sends, and `refresh` reads the page's data again after them, once a
 * minute, and when the page is gone back to. A page out of focus has no
 * connection and asks for nothing: browsers allow about six connections to one
 * server, so pages in the background could leave none for the one in front.
 */
export function useLiveUpdates({
  userId,
  refresh,
  onEvent,
  busy = false,
}: {
  userId?: string;
  /** Reads the data without a loading state or an error message. */
  refresh: () => Promise<unknown> | void;
  onEvent?: (data: MirrorJob) => void;
  /** The page shows work going on. */
  busy?: boolean;
}): void {
  const inFocus = usePageInFocus();
  const latest = useRef({ refresh, onEvent, busy });
  useEffect(() => {
    latest.current = { refresh, onEvent, busy };
  });
  // Outlives a loss of focus: when the page was left, and with a refresh still due.
  const left = useRef<{ at: number; due: boolean } | null>(null);

  useEffect(() => {
    if (!userId) return;
    if (!inFocus) {
      left.current ??= { at: Date.now(), due: false };
      return;
    }
    let stopped = false;
    let source: EventSource | undefined;
    let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
    let refreshTimer: ReturnType<typeof setTimeout> | undefined;
    let refreshing = false;
    let due = false;
    let restUntil = 0;
    let readAt = Date.now();
    let attempts = 0;

    const refreshNow = async () => {
      clearTimeout(refreshTimer);
      refreshTimer = undefined;
      refreshing = true;
      due = false;
      const startedAt = Date.now();
      try {
        await latest.current.refresh();
      } catch {
        // The page keeps what it shows; the next refresh tries again.
      }
      refreshing = false;
      readAt = Date.now();
      restUntil = Date.now() + REST_FACTOR * (Date.now() - startedAt);
      if (due) refreshSoon();
    };
    const refreshSoon = () => {
      due = true;
      if (stopped || refreshing) return;
      refreshTimer ??= setTimeout(refreshNow, Math.max(SETTLE_MS, restUntil - Date.now()));
    };

    const connect = () => {
      source = new EventSource(`${withBase("/api/sse")}?userId=${userId}`);
      source.onmessage = (event: MessageEvent) => {
        try {
          // Check if this is an error message from our server
          if (event.data.startsWith('{"error":')) {
            console.warn("SSE server error:", event.data);
            return;
          }
          latest.current.onEvent?.(JSON.parse(event.data) as MirrorJob);
          refreshSoon();
        } catch (error) {
          console.error("Error parsing SSE message:", error);
        }
      };
      source.onopen = () => {
        // What happened while the connection was down is read from the server.
        if (attempts > 0) refreshSoon();
        attempts = 0;
      };
      source.onerror = () => {
        source?.close();
        const delay = Math.min(RECONNECT_DELAY_MS * Math.pow(1.5, attempts), MAX_RECONNECT_DELAY_MS);
        attempts++;
        reconnectTimer = setTimeout(connect, delay);
      };
    };
    connect();

    if (left.current && (left.current.due || Date.now() - left.current.at >= SHORT_ABSENCE_MS)) void refreshNow();
    left.current = null;
    const idleTimer = setInterval(() => {
      if (latest.current.busy || Date.now() - readAt >= IDLE_REFRESH_MS) refreshSoon();
    }, BUSY_REFRESH_MS);

    return () => {
      stopped = true;
      left.current = { at: Date.now(), due };
      source?.close();
      clearTimeout(reconnectTimer);
      clearTimeout(refreshTimer);
      clearInterval(idleTimer);
    };
  }, [userId, inFocus]);
}

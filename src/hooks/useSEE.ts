import { useEffect, useState, useRef } from "react";
import type { MirrorJob } from "@/lib/db/schema";
import { withBase } from "@/lib/base-path";
import { useLiveRefresh } from "./useLiveRefresh";
import { usePageInFocus } from "./usePageInFocus";

const MAX_RECONNECT_ATTEMPTS = 5;
const RECONNECT_DELAY_MS = 3000;
const MAX_RECONNECT_DELAY_MS = 30_000;

/**
 * The server's events, while this page is in focus. A page that is not has no
 * connection: browsers allow about six to one server, so a few pages in the
 * background used to leave none for the one in front.
 */
export const useSSE = ({ userId, onMessage }: { userId?: string; onMessage: (data: MirrorJob) => void }) => {
  const inFocus = usePageInFocus();
  const { refreshNow } = useLiveRefresh();
  const [connected, setConnected] = useState<boolean>(false);
  const onMessageRef = useRef(onMessage);
  useEffect(() => {
    onMessageRef.current = onMessage;
  }, [onMessage]);

  useEffect(() => {
    if (!userId || !inFocus) return;
    let eventSource: EventSource | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let attempts = 0;

    const connect = () => {
      const source = new EventSource(`${withBase("/api/sse")}?userId=${userId}`);
      eventSource = source;

      source.onmessage = (event: MessageEvent) => {
        try {
          // Check if this is an error message from our server
          if (event.data.startsWith('{"error":')) {
            console.warn("SSE server error:", event.data);
            return;
          }
          const parsedMessage: MirrorJob = JSON.parse(event.data);
          onMessageRef.current(parsedMessage);
        } catch (error) {
          console.error("Error parsing SSE message:", error);
        }
      };

      source.onopen = () => {
        setConnected(true);
        // What happened while the connection was down is read from the server.
        if (attempts > 0) refreshNow();
        attempts = 0;
      };

      source.onerror = (error) => {
        console.error("SSE connection error:", error);
        setConnected(false);
        source.close();
        if (attempts >= MAX_RECONNECT_ATTEMPTS) {
          console.error(`Failed to reconnect after ${MAX_RECONNECT_ATTEMPTS} attempts`);
          return;
        }
        const delay = Math.min(RECONNECT_DELAY_MS * Math.pow(1.5, attempts), MAX_RECONNECT_DELAY_MS);
        attempts++;
        console.log(`Attempting to reconnect in ${delay}ms (attempt ${attempts}/${MAX_RECONNECT_ATTEMPTS})`);
        timer = setTimeout(connect, delay);
      };
    };
    connect();

    return () => {
      eventSource?.close();
      clearTimeout(timer);
    };
  }, [userId, inFocus, refreshNow]);

  // Out of focus there is no connection to wait for.
  return { connected: connected || !inFocus };
};

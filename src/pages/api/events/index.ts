import type { APIRoute } from "astro";
import { getNewEvents } from "@/lib/events";
import { requireAuthenticatedUserId } from "@/lib/auth-guards";

export const GET: APIRoute = async ({ request, locals }) => {
  const authResult = await requireAuthenticatedUserId({ request, locals });
  if ("response" in authResult) return authResult.response;
  const userId = authResult.userId;

  // Create a new ReadableStream for SSE
  let cancelStream: (() => void) | undefined;
  const stream = new ReadableStream({
    start(controller) {
      const encoder = new TextEncoder();
      let position: number | undefined;

      // Send initial connection message
      controller.enqueue(encoder.encode(": connected\n\n"));

      const poll = async () => {
        try {
          // Get new rate limit events; the first call only says where they start
          const next = await getNewEvents({ userId, channel: "rate-limit", after: position });
          position = next.position;

          // Send each new event
          for (const event of next.events) {
            const message = `event: rate-limit\ndata: ${JSON.stringify(event.payload)}\n\n`;
            controller.enqueue(encoder.encode(message));
          }
        } catch (error) {
          console.error("Error polling for events:", error);
        }
      };
      void poll();
      const pollInterval = setInterval(poll, 2000); // Poll every 2 seconds

      // Send heartbeat every 30 seconds to keep connection alive
      const heartbeatInterval = setInterval(() => {
        try {
          controller.enqueue(encoder.encode(": heartbeat\n\n"));
        } catch {
          clearInterval(heartbeatInterval);
          clearInterval(pollInterval);
        }
      }, 30000);

      // Cleanup on close. When the client disconnects, the node adapter
      // cancels the stream reader and then fires this abort; on Bun 1.4 the
      // cancel has already closed the stream, so close() throws
      // ERR_INVALID_STATE inside an event listener, an uncaught exception
      // that took the whole process down (#465).
      let closed = false;
      const stop = () => {
        if (closed) return;
        closed = true;
        clearInterval(pollInterval);
        clearInterval(heartbeatInterval);
      };
      request.signal.addEventListener("abort", () => {
        stop();
        try {
          controller.close();
        } catch {
          // Already closed by the reader cancel.
        }
      });
      cancelStream = stop;
    },
    cancel() {
      cancelStream?.();
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      "Connection": "keep-alive",
      "X-Accel-Buffering": "no", // Disable nginx buffering
    },
  });
};

import { v4 as uuidv4 } from "uuid";
import { db, events } from "./db";
import { eq, and, gt, gte, inArray, sql } from "drizzle-orm";

/** The same event again within this long is not stored twice. */
const DUPLICATE_WINDOW_MS = 5000;
/** A stream that opens sends what happened just before, while the page was loading its data. */
export const EVENT_REPLAY_SECONDS = 15;

/**
 * Publishes an event to a specific channel for a user
 * This replaces Redis pub/sub with SQLite storage
 */
export async function publishEvent({
  userId,
  channel,
  payload,
  deduplicationKey,
}: {
  userId: string;
  channel: string;
  payload: any;
  deduplicationKey?: string; // Optional key to prevent duplicate events
}): Promise<string> {
  try {
    const eventId = uuidv4();
    console.debug(`Publishing event to channel ${channel} for user ${userId}`);

    // Check for duplicate events if deduplication key is provided
    if (deduplicationKey) {
      const existingEvent = await db
        .select()
        .from(events)
        .where(
          and(
            eq(events.userId, userId),
            eq(events.channel, channel),
            gt(events.createdAt, new Date(Date.now() - DUPLICATE_WINDOW_MS))
          )
        )
        .orderBy(sql`${events}.rowid DESC`)
        .limit(10);

      // Check if any existing event has the same deduplication key in payload
      const isDuplicate = existingEvent.some(event => {
        try {
          const eventPayload = JSON.parse(event.payload as string);
          return eventPayload.deduplicationKey === deduplicationKey;
        } catch {
          return false;
        }
      });

      if (isDuplicate) {
        console.debug(`Skipping duplicate event with key: ${deduplicationKey}`);
        return eventId; // Return a valid ID but don't create the event
      }
    }

    // Add deduplication key to payload if provided
    const eventPayload = deduplicationKey
      ? { ...payload, deduplicationKey }
      : payload;

    // Insert the event into the SQLite database
    await db.insert(events).values({
      id: eventId,
      userId,
      channel,
      payload: JSON.stringify(eventPayload),
      createdAt: new Date(),
    });

    console.debug(`Event published successfully with ID ${eventId}`);
    return eventId;
  } catch (error) {
    console.error("Error publishing event:", error);
    throw new Error("Failed to publish event");
  }
}

/**
 * The events of a channel after `after`, a position an earlier call returned,
 * oldest first. Every stream keeps its own position and reading changes
 * nothing, so each of them gets every event: marking events read gave each
 * one to whichever page asked first. Without a position it starts now, or
 * `replaySeconds` ago.
 */
export async function getNewEvents({
  userId,
  channel,
  after,
  replaySeconds = 0,
}: {
  userId: string;
  channel: string;
  after?: number;
  replaySeconds?: number;
}): Promise<{ events: Array<{ payload: unknown }>; position: number }> {
  const rowid = sql<number>`${events}.rowid`;
  const [last] = await db.select({ rowid: sql<number>`coalesce(max(${rowid}), 0)` }).from(events);
  const newest = last?.rowid ?? 0;
  if (after === undefined && replaySeconds <= 0) return { events: [], position: newest };

  const from =
    after === undefined
      ? gte(events.createdAt, new Date(Date.now() - replaySeconds * 1000))
      : // Clearing the log deletes events too, and SQLite starts over with their numbers.
        gt(rowid, after > newest ? 0 : after);
  const rows = await db
    .select({ rowid, payload: events.payload })
    .from(events)
    .where(and(eq(events.userId, userId), eq(events.channel, channel), from))
    .orderBy(rowid);

  return {
    events: rows.flatMap(({ payload }) => {
      try {
        return [{ payload: typeof payload === "string" ? JSON.parse(payload) : payload }];
      } catch {
        // One that cannot be read must not hold up the rest.
        return [];
      }
    }),
    position: Math.max(newest, rows.at(-1)?.rowid ?? 0),
  };
}

/**
 * Removes duplicate events based on deduplication keys
 * This can be called periodically to clean up any duplicates that may have slipped through
 */
export async function removeDuplicateEvents(userId?: string): Promise<{ duplicatesRemoved: number }> {
  try {
    console.log("Removing duplicate events...");

    // Build the base query
    const allEvents = userId
      ? await db.select().from(events).where(eq(events.userId, userId))
      : await db.select().from(events);

    const duplicateIds: string[] = [];

    // Group events by user and channel, then check for duplicates
    const eventsByUserChannel = new Map<string, typeof allEvents>();

    for (const event of allEvents) {
      const key = `${event.userId}-${event.channel}`;
      if (!eventsByUserChannel.has(key)) {
        eventsByUserChannel.set(key, []);
      }
      eventsByUserChannel.get(key)!.push(event);
    }

    // Check each group for duplicates
    for (const [, events] of eventsByUserChannel) {
      const channelSeenKeys = new Set<string>();

      // Sort by creation time (keep the earliest)
      events.sort((a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime());

      for (const event of events) {
        try {
          const payload = JSON.parse(event.payload as string);
          if (payload.deduplicationKey) {
            if (channelSeenKeys.has(payload.deduplicationKey)) {
              duplicateIds.push(event.id);
            } else {
              channelSeenKeys.add(payload.deduplicationKey);
            }
          }
        } catch {
          // Skip events with invalid JSON
        }
      }
    }

    // Remove duplicates
    if (duplicateIds.length > 0) {
      console.log(`Removing ${duplicateIds.length} duplicate events`);

      // Delete in batches to avoid query size limits
      const batchSize = 100;
      for (let i = 0; i < duplicateIds.length; i += batchSize) {
        const batch = duplicateIds.slice(i, i + batchSize);
        await db.delete(events).where(inArray(events.id, batch));
      }
    }

    console.log(`Removed ${duplicateIds.length} duplicate events`);
    return { duplicatesRemoved: duplicateIds.length };
  } catch (error) {
    console.error("Error removing duplicate events:", error);
    return { duplicatesRemoved: 0 };
  }
}

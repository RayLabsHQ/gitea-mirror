import type { APIRoute } from "astro";
import { db, mirrorJobs, events } from "@/lib/db";
import { and, eq, isNull, notInArray, or } from "drizzle-orm";
import { createSecureErrorResponse } from "@/lib/utils";
import { requireAuthenticatedUserId } from "@/lib/auth-guards";

export const POST: APIRoute = async ({ request, locals }) => {
  try {
    const authResult = await requireAuthenticatedUserId({ request, locals });
    if ("response" in authResult) return authResult.response;
    const userId = authResult.userId;

    // Jobs still running stay (#756): their batch writes its progress to the
    // row after every repository, and recovery resumes them from it after a
    // restart. Deleting them made each finished repository run again and
    // left nothing to resume. Recovery settles running jobs whose process is
    // gone, and the next clear takes them. What a running job has written so
    // far stays with it.
    const result = await db.transaction(async (tx) => {
      const running = tx
        .select({ id: mirrorJobs.id })
        .from(mirrorJobs)
        .where(and(eq(mirrorJobs.userId, userId), eq(mirrorJobs.inProgress, true)));
      const deletedJobs = await tx
        .delete(mirrorJobs)
        .where(
          and(
            eq(mirrorJobs.userId, userId),
            eq(mirrorJobs.inProgress, false),
            or(isNull(mirrorJobs.batchId), notInArray(mirrorJobs.batchId, running)),
          ),
        )
        .returning({ id: mirrorJobs.id });

      const deletedEvents = await tx
        .delete(events)
        .where(eq(events.userId, userId))
        .returning({ id: events.id });

      return {
        mirrorJobsDeleted: deletedJobs.length,
        eventsDeleted: deletedEvents.length,
      };
    });

    console.log(`Cleaned up activities for user ${userId}:`, result);

    return new Response(
      JSON.stringify({
        success: true,
        message: "All activities cleaned up successfully.",
        result: {
          mirrorJobsDeleted: result.mirrorJobsDeleted,
          eventsDeleted: result.eventsDeleted,
        },
      }),
      { status: 200, headers: { "Content-Type": "application/json" } }
    );
  } catch (error) {
    return createSecureErrorResponse(error, "activities cleanup", 500);
  }
};

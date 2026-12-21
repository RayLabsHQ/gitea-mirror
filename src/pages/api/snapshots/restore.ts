import type { APIRoute } from "astro";
import { z } from "zod";
import { and, eq } from "drizzle-orm";
import { db, configs, repositories } from "@/lib/db";
import type { Config } from "@/types/config";
import { requireAuthenticatedUserId } from "@/lib/auth-guards";
import { jsonResponse, createSecureErrorResponse } from "@/lib/utils";
import { SnapshotRestoreError, startSnapshotRestore } from "@/lib/snapshot-restore";
import { findSnapshot } from "@/lib/snapshots";

const bodySchema = z.object({
  snapshotId: z.string().trim().min(1).max(400),
  // startSnapshotRestore says what is wrong with a name, length included.
  owner: z.string().trim().min(1),
  name: z.string().trim().min(1),
  defaultBranch: z.string().trim().max(255).nullable().optional(),
});

/**
 * Restore a snapshot into a new private repository on the destination
 * (#810). Answers 202 once the checks pass; the restore runs in the
 * background and its result lands in the activity log under `jobId`.
 */
export const POST: APIRoute = async ({ request, locals }) => {
  try {
    const authResult = await requireAuthenticatedUserId({ request, locals });
    if ("response" in authResult) return authResult.response;
    const userId = authResult.userId;

    let body: unknown;
    try {
      body = JSON.parse(await request.text());
    } catch {
      return jsonResponse({ data: { success: false, error: "Body must be JSON" }, status: 400 });
    }
    const parsed = bodySchema.safeParse(body);
    if (!parsed.success) {
      return jsonResponse({
        data: { success: false, error: "snapshotId, owner and name are required strings" },
        status: 400,
      });
    }

    const [config] = await db
      .select()
      .from(configs)
      .where(and(eq(configs.userId, userId), eq(configs.isActive, true)))
      .limit(1);
    if (!config) {
      return jsonResponse({ data: { success: false, error: "No active configuration found" }, status: 404 });
    }

    // The activity entry goes with the repository when it still exists.
    let repositoryId: string | null = null;
    let repositoryName: string | null = null;
    const snapshot = await findSnapshot(config as unknown as Partial<Config>, parsed.data.snapshotId);
    if (!snapshot) {
      return jsonResponse({ data: { success: false, error: "Snapshot not found", code: "not-found" }, status: 404 });
    }
    if (snapshot.repositoryId) {
      const [row] = await db
        .select({ id: repositories.id, name: repositories.name })
        .from(repositories)
        .where(and(eq(repositories.id, snapshot.repositoryId), eq(repositories.userId, userId)))
        .limit(1);
      repositoryId = row?.id ?? null;
      repositoryName = row?.name ?? null;
    }

    const started = await startSnapshotRestore({
      userId,
      config: config as unknown as Partial<Config>,
      snapshot,
      owner: parsed.data.owner,
      name: parsed.data.name,
      defaultBranch: parsed.data.defaultBranch ?? null,
      repositoryId,
      repositoryName,
    });

    return jsonResponse({ data: { success: true, ...started }, status: 202 });
  } catch (error) {
    if (error instanceof SnapshotRestoreError) {
      return jsonResponse({
        data: { success: false, error: error.message, code: error.code, ...error.extra },
        status: error.status,
      });
    }
    return createSecureErrorResponse(error, "Restore snapshot", 500);
  }
};

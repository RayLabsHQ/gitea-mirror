import type { APIRoute } from "astro";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { db, configs, repositories } from "@/lib/db";
import type { Config } from "@/types/config";
import { requireAuthenticatedUserId } from "@/lib/auth-guards";
import { jsonResponse, createSecureErrorResponse } from "@/lib/utils";
import { isPushDestinationKind } from "@/lib/destination-kinds";
import { splitLocation } from "@/lib/destination-transfer";
import { snapshotTarget } from "@/lib/repo-backup";
import { withoutUserInfo } from "@/lib/settings-export";
import {
  deleteSnapshots,
  listSnapshots,
  SnapshotFolderError,
  snapshotOwnerLookup,
  type SnapshotListItem,
} from "@/lib/snapshots";
import { formatBytes } from "@/lib/utils/format-bytes";

/**
 * The snapshots force-push protection took for this account (#810), newest
 * first. `?repositoryId=` keeps one repository's. Each carries the
 * repository it belongs to when that still exists, and `removed` when the
 * snapshot names a repository that is no longer in gitea-mirror.
 */
export const GET: APIRoute = async ({ request, locals, url }) => {
  try {
    const authResult = await requireAuthenticatedUserId({ request, locals });
    if ("response" in authResult) return authResult.response;
    const userId = authResult.userId;

    const [config] = await db
      .select()
      .from(configs)
      .where(and(eq(configs.userId, userId), eq(configs.isActive, true)))
      .limit(1);
    if (!config) {
      return jsonResponse({ data: { success: false, error: "No active configuration found" }, status: 404 });
    }
    if (isPushDestinationKind(config.giteaConfig?.provider)) {
      return jsonResponse({ data: { success: true, supported: false, snapshots: [] } });
    }

    const rows = await db
      .select({
        id: repositories.id,
        name: repositories.name,
        fullName: repositories.fullName,
        mirroredLocation: repositories.mirroredLocation,
        destinationOrg: repositories.destinationOrg,
        organization: repositories.organization,
        owner: repositories.owner,
        isStarred: repositories.isStarred,
      })
      .from(repositories)
      .where(eq(repositories.userId, userId));

    const repositoryId = url.searchParams.get("repositoryId");
    const scope = repositoryId ? rows.filter((row) => row.id === repositoryId) : rows;
    if (repositoryId && scope.length === 0) {
      return jsonResponse({ data: { success: false, error: "Repository not found" }, status: 404 });
    }

    // Where each mirror is now. Older snapshots without an info file belong
    // to the repository whose mirror their folder is named after.
    const located = scope.map((row) => ({
      id: row.id,
      fullName: row.fullName,
      location: splitLocation(row.mirroredLocation),
    }));
    if (repositoryId && !located[0].location) {
      const { getGiteaRepoOwnerAsync } = await import("@/lib/gitea");
      const strategyOwner = await getGiteaRepoOwnerAsync({
        config: config as unknown as Partial<Config>,
        repository: scope[0] as never,
      });
      located[0].location = snapshotTarget(scope[0], strategyOwner);
    }
    const known = new Set(rows.map((row) => row.id));
    const ownerOf = snapshotOwnerLookup(located);

    const found = await listSnapshots(
      config as unknown as Partial<Config>,
      repositoryId ? (snapshot) => ownerOf(snapshot) !== undefined : undefined
    );
    const snapshots = found.map((snapshot): SnapshotListItem => {
      const owner = ownerOf(snapshot);
      return {
        ...snapshot,
        repository: owner
          ? {
              id: owner.id,
              fullName: owner.fullName,
              location: owner.location ? `${owner.location.owner}/${owner.location.name}` : null,
            }
          : null,
        removed: Boolean(snapshot.repositoryId && !known.has(snapshot.repositoryId)),
      };
    });

    // Where a restore goes, which can be another server than the one a
    // snapshot was taken from.
    const destination = withoutUserInfo(config.giteaConfig?.url?.trim() ?? "")
      .replace(/^https?:\/\//i, "")
      .replace(/\/+$/, "");
    return jsonResponse({ data: { success: true, supported: true, destination, snapshots } });
  } catch (error) {
    if (error instanceof SnapshotFolderError) {
      return jsonResponse({ data: { success: false, error: error.message }, status: 500 });
    }
    return createSecureErrorResponse(error, "List snapshots", 500);
  }
};

const deleteSchema = z.object({ snapshotIds: z.array(z.string().min(1).max(400)).min(1).max(1000) });

/** Delete snapshots of this account for good (#880). */
export const DELETE: APIRoute = async ({ request, locals }) => {
  try {
    const authResult = await requireAuthenticatedUserId({ request, locals });
    if ("response" in authResult) return authResult.response;

    const parsed = deleteSchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) {
      return jsonResponse({
        data: { success: false, error: "snapshotIds must be a list of 1 to 1000 snapshot ids" },
        status: 400,
      });
    }
    const [config] = await db
      .select()
      .from(configs)
      .where(and(eq(configs.userId, authResult.userId), eq(configs.isActive, true)))
      .limit(1);
    if (!config) {
      return jsonResponse({ data: { success: false, error: "No active configuration found" }, status: 404 });
    }
    const result = await deleteSnapshots(config as unknown as Partial<Config>, parsed.data.snapshotIds);
    if (result.deletedIds.length > 0) {
      console.log(`Deleted ${result.deletedIds.length} snapshot(s) on request, ${formatBytes(result.freed)} freed`);
    }
    return jsonResponse({ data: { success: true, ...result } });
  } catch (error) {
    return createSecureErrorResponse(error, "Delete snapshots", 500);
  }
};

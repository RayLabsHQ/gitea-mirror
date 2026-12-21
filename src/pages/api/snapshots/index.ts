import type { APIRoute } from "astro";
import { and, eq } from "drizzle-orm";
import { db, configs, repositories } from "@/lib/db";
import type { Config } from "@/types/config";
import { requireAuthenticatedUserId } from "@/lib/auth-guards";
import { jsonResponse, createSecureErrorResponse } from "@/lib/utils";
import { isPushDestinationKind } from "@/lib/destination-kinds";
import { splitLocation } from "@/lib/destination-transfer";
import { snapshotTarget } from "@/lib/repo-backup";
import { listSnapshots, snapshotBelongsTo } from "@/lib/snapshots";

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
    let located = scope.map((row) => ({ row, location: splitLocation(row.mirroredLocation) }));
    if (repositoryId && !located[0].location) {
      const { getGiteaRepoOwnerAsync } = await import("@/lib/gitea");
      const strategyOwner = await getGiteaRepoOwnerAsync({
        config: config as unknown as Partial<Config>,
        repository: located[0].row as never,
      });
      located = [{ row: located[0].row, location: snapshotTarget(located[0].row, strategyOwner) }];
    }
    const known = new Set(rows.map((row) => row.id));

    const snapshots = (await listSnapshots(config as unknown as Partial<Config>))
      .map((snapshot) => {
        const match = located.find(({ row, location }) => snapshotBelongsTo(snapshot, { id: row.id, location }));
        return {
          ...snapshot,
          repository: match
            ? {
                id: match.row.id,
                fullName: match.row.fullName,
                location: match.location ? `${match.location.owner}/${match.location.name}` : null,
              }
            : null,
          removed: Boolean(snapshot.repositoryId && !known.has(snapshot.repositoryId)),
        };
      })
      .filter((snapshot) => !repositoryId || snapshot.repository !== null);

    return jsonResponse({ data: { success: true, supported: true, snapshots } });
  } catch (error) {
    return createSecureErrorResponse(error, "List snapshots", 500);
  }
};

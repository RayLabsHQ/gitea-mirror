import type { APIRoute } from "astro";
import { createHmac, timingSafeEqual } from "node:crypto";
import { and, eq, inArray, or, sql } from "drizzle-orm";
import { db, configs, repositories } from "@/lib/db";
import { repositoryVisibilityEnum, repoStatusEnum } from "@/types/Repository";
import { syncRepositoryOnDestination } from "@/lib/mirror-dispatch";
import { wasSkippedAsInFlight } from "@/lib/utils/in-flight-skip";
import { processWithResilience } from "@/lib/utils/concurrency";
import { runInBackground } from "@/lib/utils/background-task";
import { createSecureErrorResponse } from "@/lib/utils";
import { decrypt, isEncrypted } from "@/lib/utils/encryption";
import { hasValue } from "@/lib/utils/stored-secrets";
import { holdBackBlockedRepositories } from "@/lib/organization-block";

/** GitHub push payloads are typically a few KB; cap well below OOM risk. */
const MAX_BODY_BYTES = 5 * 1024 * 1024;

/** Matches scheduler-service.ts: skip imported, archived, ignored, and pending-approval repos. */
const SYNCABLE_STATUSES = ["mirrored", "synced", "failed", "pending"] as const;

interface GitHubPushPayload {
  repository?: {
    id?: number | string;
    full_name?: string;
  };
}

type ConfigRow = typeof configs.$inferSelect;

function jsonResponse(body: Record<string, unknown>, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

export function verifyGitHubSignature(
  rawBody: string,
  signatureHeader: string | null,
  webhookSecret: string
): boolean {
  if (!signatureHeader || !signatureHeader.startsWith("sha256=")) {
    return false;
  }

  const expected =
    "sha256=" + createHmac("sha256", webhookSecret).update(rawBody, "utf8").digest("hex");

  const actualBuf = Buffer.from(signatureHeader, "utf8");
  const expectedBuf = Buffer.from(expected, "utf8");
  if (actualBuf.length !== expectedBuf.length) {
    return false;
  }

  return timingSafeEqual(actualBuf, expectedBuf);
}

function readStoredWebhookSecret(stored: unknown): string | null {
  if (!hasValue(stored)) return null;
  try {
    const plain = isEncrypted(stored) ? decrypt(stored) : stored;
    return plain.trim() || null;
  } catch (error) {
    console.error("[Webhook] Failed to decrypt stored GitHub webhook secret:", error);
    return null;
  }
}

interface EnabledWebhookTarget {
  config: ConfigRow;
  secret: string;
}

/**
 * Load each user's active config (preferring most recently updated, matching
 * sync-repo.ts / issue #271) and keep only those with the webhook enabled and
 * a valid signing secret stored.
 */
async function loadEnabledWebhookTargets(): Promise<EnabledWebhookTarget[]> {
  const activeConfigs = await db
    .select()
    .from(configs)
    .where(eq(configs.isActive, true))
    .orderBy(sql`${configs.updatedAt} DESC`);

  const seenUsers = new Set<string>();
  const targets: EnabledWebhookTarget[] = [];

  for (const config of activeConfigs) {
    if (seenUsers.has(config.userId)) continue;
    seenUsers.add(config.userId);

    if (!config.githubConfig?.webhookEnabled) continue;
    const secret = readStoredWebhookSecret(config.githubConfig.webhookSecret);
    if (!secret) continue;
    targets.push({ config, secret });
  }

  return targets;
}

export const POST: APIRoute = async ({ request }) => {
  try {
    const targets = await loadEnabledWebhookTargets();
    if (targets.length === 0) {
      return jsonResponse({ error: "Not found" }, 404);
    }

    const declaredLength = Number(request.headers.get("content-length") ?? 0);
    if (declaredLength > MAX_BODY_BYTES) {
      return jsonResponse({ error: "Payload too large." }, 413);
    }

    const rawBody = await request.text();
    if (Buffer.byteLength(rawBody, "utf8") > MAX_BODY_BYTES) {
      return jsonResponse({ error: "Payload too large." }, 413);
    }

    const signature = request.headers.get("x-hub-signature-256");
    const verifiedConfigs = targets
      .filter((t) => verifyGitHubSignature(rawBody, signature, t.secret))
      .map((t) => t.config);

    if (verifiedConfigs.length === 0) {
      return jsonResponse({ error: "Invalid webhook signature." }, 401);
    }

    const event = request.headers.get("x-github-event") ?? "";
    if (event === "ping") {
      return jsonResponse({ ok: true, event: "ping" }, 200);
    }

    if (event !== "push") {
      return jsonResponse({ ok: true, ignored: true, event }, 200);
    }

    let payload: GitHubPushPayload;
    try {
      payload = JSON.parse(rawBody) as GitHubPushPayload;
    } catch {
      return jsonResponse({ error: "Invalid JSON payload." }, 400);
    }

    const repoId =
      payload.repository?.id !== undefined && payload.repository?.id !== null
        ? String(payload.repository.id)
        : null;
    const normalizedFullName = payload.repository?.full_name?.trim().toLowerCase() || null;

    if (!repoId && !normalizedFullName) {
      return jsonResponse({ error: "Missing repository identifier in payload." }, 400);
    }

    const matchCondition =
      repoId && normalizedFullName
        ? or(
            eq(repositories.sourceRepoId, repoId),
            eq(repositories.normalizedFullName, normalizedFullName)
          )
        : repoId
          ? eq(repositories.sourceRepoId, repoId)
          : eq(repositories.normalizedFullName, normalizedFullName!);

    const matchedRepos = await db
      .select()
      .from(repositories)
      .where(
        and(
          eq(repositories.sourceProvider, "github"),
          inArray(
            repositories.userId,
            verifiedConfigs.map((c) => c.userId)
          ),
          inArray(repositories.status, [...SYNCABLE_STATUSES]),
          matchCondition
        )
      );

    if (matchedRepos.length === 0) {
      return jsonResponse(
        { ok: true, ignored: true, reason: "repository not tracked" },
        200
      );
    }

    const configByUserId = new Map(verifiedConfigs.map((c) => [c.userId, c]));
    const queued: string[] = [];

    for (const repo of matchedRepos) {
      const config = configByUserId.get(repo.userId);
      if (!config || !config.giteaConfig?.token) {
        console.warn(`[Webhook] Skipping ${repo.fullName}: missing destination config/token`);
        continue;
      }

      const allowed = await holdBackBlockedRepositories([repo], repo.userId, "Webhook");
      if (allowed instanceof Response || allowed.length === 0) {
        console.warn(`[Webhook] Skipping ${repo.fullName}: organization is blocked`);
        continue;
      }

      queued.push(repo.fullName);

      runInBackground("WebhookSync", async () => {
        await processWithResilience(
          allowed,
          async (item) => {
            const repoData = {
              ...item,
              status: repoStatusEnum.parse(item.status),
              organization: item.organization ?? undefined,
              lastMirrored: item.lastMirrored ?? undefined,
              errorMessage: item.errorMessage ?? undefined,
              forkedFrom: item.forkedFrom ?? undefined,
              visibility: repositoryVisibilityEnum.parse(item.visibility),
              mirroredLocation: item.mirroredLocation || "",
            };

            console.debug(`[Webhook] Starting sync for repository: ${item.fullName}`);
            const outcome = await syncRepositoryOnDestination({
              config,
              repository: repoData,
            });
            return wasSkippedAsInFlight(outcome) ? null : item;
          },
          {
            userId: config.userId || "",
            jobType: "sync",
            getItemId: (item) => item.id,
            getItemName: (item) => item.name,
            concurrencyLimit: 1,
            maxRetries: 2,
            retryDelay: 2000,
            checkpointInterval: 1,
          }
        );
      });
    }

    if (queued.length === 0) {
      return jsonResponse(
        { ok: true, ignored: true, reason: "no eligible destination config" },
        200
      );
    }

    return jsonResponse({ ok: true, queued }, 202);
  } catch (error) {
    return createSecureErrorResponse(error, "GitHub webhook", 500);
  }
};

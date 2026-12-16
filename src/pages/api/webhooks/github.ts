import type { APIRoute } from "astro";
import { createHmac, timingSafeEqual } from "node:crypto";
import { and, eq, inArray, isNull, or } from "drizzle-orm";
import { z } from "zod";
import { db, repositories } from "@/lib/db";
import { BUSY_STATUSES, PUSH_SYNC_STATUSES, requestPushSync } from "@/lib/push-sync";
import { pushSyncSecret } from "@/lib/push-sync-secret";

/**
 * GitHub push webhook: a push to a tracked repository syncs it right away
 * instead of at the next scheduled sync (src/lib/push-sync.ts).
 *
 * Off unless GITHUB_WEBHOOK_SECRET is set. One secret for the instance: a
 * push syncs every account's copy of that repository, each with its own
 * settings. GitHub has to reach this path, so it is the one route meant to be
 * public; everything before the signature check is cheap.
 */

/** GitHub caps webhook payloads at 25 MB. */
const MAX_BODY_BYTES = 25 * 1024 * 1024;

const pushPayloadSchema = z.object({
  repository: z.object({
    id: z.number().int(),
    full_name: z.string().min(1),
    html_url: z.string().url(),
  }),
});

function json(body: Record<string, unknown>, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function verifyGitHubSignature(body: Uint8Array, signatureHeader: string | null, secret: string): boolean {
  if (!signatureHeader?.startsWith("sha256=")) return false;
  const expected = Buffer.from(`sha256=${createHmac("sha256", secret).update(body).digest("hex")}`);
  const actual = Buffer.from(signatureHeader);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

/** The body, or null when it is larger than the limit. Stops reading once it is. */
async function readBody(request: Request, limit: number): Promise<Uint8Array | null> {
  const declared = Number(request.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > limit) return null;
  if (!request.body) return new Uint8Array();

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}

/** github.com answers its API on api.github.com; Enterprise on the same host. */
function githubHost(url: string): string | null {
  try {
    const host = new URL(url).host.toLowerCase();
    return host === "api.github.com" || host === "www.github.com" ? "github.com" : host;
  } catch {
    return null;
  }
}

export const POST: APIRoute = async ({ request }) => {
  const secret = pushSyncSecret();
  if (!secret) return json({ error: "Not found" }, 404);

  // Form-encoded deliveries would fail on every push; saying so on the ping
  // too shows the mistake in GitHub's delivery log right away.
  const contentType = request.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
  if (contentType !== "application/json") {
    return json({ error: "Set the webhook's content type to application/json." }, 415);
  }

  const signature = request.headers.get("x-hub-signature-256");
  if (!signature?.startsWith("sha256=")) return json({ error: "Missing signature." }, 401);

  const body = await readBody(request, MAX_BODY_BYTES);
  if (!body) return json({ error: "Payload too large." }, 413);
  if (!verifyGitHubSignature(body, signature, secret)) return json({ error: "Invalid signature." }, 401);

  const event = request.headers.get("x-github-event") ?? "";
  if (event === "ping") return json({ ok: true }, 200);
  if (event !== "push") return json({ ok: true, ignored: true }, 200);

  let parsed: z.infer<typeof pushPayloadSchema>;
  try {
    parsed = pushPayloadSchema.parse(JSON.parse(new TextDecoder().decode(body)));
  } catch {
    return json({ error: "Not a push payload." }, 400);
  }
  const { id, full_name: fullName, html_url: htmlUrl } = parsed.repository;
  const host = githubHost(htmlUrl);

  try {
    // The id survives renames and is never reused; the name only stands in
    // for rows imported before ids were kept.
    const rows = await db
      .select({
        id: repositories.id,
        sourceUrl: repositories.sourceUrl,
        status: repositories.status,
      })
      .from(repositories)
      .where(
        and(
          eq(repositories.sourceProvider, "github"),
          inArray(repositories.status, [...PUSH_SYNC_STATUSES, ...BUSY_STATUSES]),
          or(
            eq(repositories.sourceRepoId, String(id)),
            and(isNull(repositories.sourceRepoId), eq(repositories.normalizedFullName, fullName.toLowerCase()))
          )
        )
      );
    // Repository ids are per host: a GitHub Enterprise row never takes a
    // github.com push, nor the other way round.
    const matched = rows.filter((row) => githubHost(row.sourceUrl) === host);

    if (matched.length === 0) {
      console.debug(`[Webhook] Push to ${fullName}: not a repository that is mirrored here.`);
      return json({ ok: true, queued: 0 }, 200);
    }

    console.log(
      `[Webhook] Push to ${fullName}: syncing ${matched.length} ${matched.length === 1 ? "repository" : "repositories"}.`
    );
    for (const row of matched) requestPushSync(row.id);
    return json({ ok: true, queued: matched.length }, 202);
  } catch (error) {
    console.error("[Webhook] Could not look up the pushed repository:", error);
    return json({ error: "Internal error." }, 500);
  }
};

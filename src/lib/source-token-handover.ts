/**
 * Gives a source's new token to the pull mirrors created with an older one
 * (GHSA-xwcj-2r6m-pxrh).
 *
 * A pull mirror keeps the token it was created with and pulls with it on the
 * destination's own schedule. When the user replaces a source's token with
 * one that can see less, those mirrors could still pull a repository the new
 * token cannot read, including one that turned private since. Gitea 1.27
 * and later let this app replace a mirror's credentials, so right after the
 * change every mirror of the source gets the new token, and a sync repeats
 * it for any that were missed. Forgejo and older Gitea cannot; there a
 * mirror whose repository the source no longer shows is made private
 * instead (`checkSourcePrivacy`).
 *
 * Mirrors made before versions were recorded hold an unknown token, which
 * may be one replaced back then. Each scheduled run gives them the current
 * token too, once, where the destination allows it.
 *
 * GitHub App sources are left out: their mirrors get a fresh installation
 * token before every sync anyway.
 */
import { and, eq, ne, sql } from "drizzle-orm";
import { configs, db, repositories, sources } from "@/lib/db";
import type { Config } from "@/types/config";
import { resolveDestinationIdentity, usesPushEngine } from "@/lib/destination-connection";
import { isRepositoryOnConfiguredDestination } from "@/lib/destination-kinds";
import {
  destinationAcceptsMirrorCredentials,
  replaceMirrorCredentials,
} from "@/lib/gitea-mirror-credentials";
import { HttpError } from "@/lib/http-client";
import { decryptSourceToken, isGitHubAppSource, type SourceRecord } from "@/lib/sources";
import { decryptConfigTokens } from "@/lib/utils/config-encryption";
import { processInParallel } from "@/lib/utils/concurrency";
import { withKeyedLock } from "@/lib/utils/keyed-mutex";
import { buildSourceAuthPayload } from "@/lib/utils/mirror-source-auth";
import {
  mirrorHoldsReplacedToken,
  mirrorNeedsCurrentToken,
  sourceTokenVersion,
} from "@/lib/mirror-token-version";

export interface TokenHandoverResult {
  /** Mirrors that pull with the new token now. */
  updated: number;
  /** Mirrors the destination refused to update; they keep the old token. */
  failed: number;
  /** Why no mirror was updated, when none was tried. */
  skipped?: "no-source" | "github-app" | "no-token" | "no-destination" | "push-target" | "unsupported";
}

/** Rows of `source` whose mirror holds an older or unknown token. */
async function mirrorsNeedingToken(userId: string, source: SourceRecord, config: Partial<Config>) {
  const rows = await db
    .select({
      id: repositories.id,
      fullName: repositories.fullName,
      owner: repositories.owner,
      mirroredLocation: repositories.mirroredLocation,
      mirrorTokenSetAt: repositories.mirrorTokenSetAt,
      destinationProvider: repositories.destinationProvider,
      destinationUrl: repositories.destinationUrl,
    })
    .from(repositories)
    .where(
      and(
        eq(repositories.userId, userId),
        eq(repositories.sourceId, source.id),
        ne(repositories.mirroredLocation, "")
      )
    );
  const destination = resolveDestinationIdentity(config);
  return rows.filter(
    (row) =>
      mirrorNeedsCurrentToken(row, source) &&
      // The configured Gitea token must not be sent to another host.
      isRepositoryOnConfiguredDestination(row, destination)
  );
}

function splitLocation(location: string | null): { owner: string; name: string } | null {
  const [owner, name, ...rest] = (location ?? "").split("/").filter(Boolean);
  return owner && name && rest.length === 0 ? { owner, name } : null;
}

async function loadConfig(userId: string): Promise<Partial<Config> | null> {
  const [row] = await db
    .select()
    .from(configs)
    .where(eq(configs.userId, userId))
    .orderBy(sql`${configs.isActive} desc`, sql`${configs.updatedAt} desc`)
    .limit(1);
  return (row as unknown as Partial<Config>) ?? null;
}

/**
 * Replace the credentials of every pull mirror of `sourceId` that holds an
 * older or unknown token. Handovers of one source run one at a time, and each
 * reads the token when it starts, so the last token saved is the one the
 * mirrors end up with. Never throws for a single mirror; a refusal leaves
 * that mirror's recorded version alone, so its next sync tries again.
 *
 * `scheduled` is a scheduled run's pass: it says nothing when the
 * destination cannot take tokens (the token change said so already).
 */
export async function handOverSourceToken({
  userId,
  sourceId,
  scheduled = false,
}: {
  userId: string;
  sourceId: string;
  scheduled?: boolean;
}): Promise<TokenHandoverResult> {
  return withKeyedLock(`source-token-handover:${sourceId}`, async () => {
    const [source] = await db
      .select()
      .from(sources)
      .where(and(eq(sources.id, sourceId), eq(sources.userId, userId)))
      .limit(1);
    if (!source) return { updated: 0, failed: 0, skipped: "no-source" };
    try {
      if (isGitHubAppSource(source)) return { updated: 0, failed: 0, skipped: "github-app" };
    } catch {
      // App credentials that do not parse: nothing usable to hand over.
      return { updated: 0, failed: 0, skipped: "github-app" };
    }
    // Nothing to give: the mirrors were made without a login.
    if (!source.token) return { updated: 0, failed: 0, skipped: "no-token" };

    const config = await loadConfig(userId);
    if (!config?.giteaConfig?.url || !config.giteaConfig.token) {
      return { updated: 0, failed: 0, skipped: "no-destination" };
    }
    // A push target holds no source token: this app clones with the current one.
    if (usesPushEngine(config)) return { updated: 0, failed: 0, skipped: "push-target" };

    const candidates = await mirrorsNeedingToken(userId, source, config);
    if (candidates.length === 0) return { updated: 0, failed: 0 };

    const giteaToken = decryptConfigTokens(config as Config).giteaConfig.token;
    if (!(await destinationAcceptsMirrorCredentials(config, giteaToken))) {
      const replaced = candidates.filter((row) => mirrorHoldsReplacedToken(row, source)).length;
      if (!scheduled && replaced > 0) {
        console.warn(
          `[Sources] The token of ${source.name} changed, but ${replaced} existing mirror(s) keep pulling with the old one: ` +
            `Forgejo and Gitea before 1.27 cannot replace a mirror's token. A sync makes a mirror private when the source no longer shows its repository.`
        );
      }
      return { updated: 0, failed: 0, skipped: "unsupported" };
    }

    const token = decryptSourceToken(source.token);
    const version = sourceTokenVersion(source);
    let updated = 0;
    const refused: Array<{ name: string; reason: string; replaced: boolean }> = [];

    await processInParallel(
      candidates,
      async (row) => {
        const location = splitLocation(row.mirroredLocation);
        if (!location) return;
        const auth = buildSourceAuthPayload({
          provider: source.provider,
          token,
          username: source.username,
          repositoryOwner: row.owner,
        });
        if (!("auth_token" in auth)) return;
        try {
          await replaceMirrorCredentials({
            config,
            giteaToken,
            owner: location.owner,
            repo: location.name,
            username: auth.auth_username,
            token: auth.auth_token,
          });
        } catch (error) {
          // Nothing at that location: there is no mirror to pull with any token.
          if (error instanceof HttpError && error.status === 404) return;
          refused.push({
            name: row.mirroredLocation ?? row.fullName,
            reason: error instanceof Error ? error.message : String(error),
            replaced: mirrorHoldsReplacedToken(row, source),
          });
          return;
        }
        await db
          .update(repositories)
          .set({ mirrorTokenSetAt: version })
          .where(eq(repositories.id, row.id));
        updated++;
        console.debug(`[Sources] ${row.mirroredLocation} pulls with the current token of ${source.name}`);
      },
      4
    );

    if (updated > 0) {
      console.log(`[Sources] Gave the current token of ${source.name} to ${updated} mirror(s)`);
    }
    // A mirror that holds a replaced token is worth a warning; one whose token
    // is only unknown may well hold the current one already.
    const warned = refused.filter((item) => item.replaced);
    if (warned.length > 0) {
      const names = warned.slice(0, 5).map((item) => item.name).join(", ");
      console.warn(
        `[Sources] ${warned.length} mirror(s) of ${source.name} kept the old token (${names}${warned.length > 5 ? ", ..." : ""}): ${warned[0].reason}. Their next sync tries again.`
      );
    }
    for (const item of refused.filter((entry) => !entry.replaced)) {
      console.debug(`[Sources] Could not give ${item.name} the current token of ${source.name}: ${item.reason}`);
    }
    return { updated, failed: refused.length };
  });
}

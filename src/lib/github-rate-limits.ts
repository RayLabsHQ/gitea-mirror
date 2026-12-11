/**
 * How much of a GitHub source's hourly API budget is used, REST and GraphQL,
 * for the Sources card. Read from GitHub's /rate_limit, which counts against
 * neither budget, so the card can refresh it every minute.
 *
 * The numbers are GitHub's, not Gitea Mirror's own count: a personal token
 * shares its budget with every other token of the same account, and a source
 * without a token shares 60 requests an hour with everything else on the
 * server's address.
 */
import {
  TOKENLESS_RATE_LIMIT_KEY,
  graphqlRateLimitKey,
  rateLimitGateKey,
  rateLimitedUntil,
} from "@/lib/rate-limit-gate";
import {
  decryptSourceToken,
  resolveGitHubApiBaseUrl,
  sourceAccessToken,
  type SourceRecord,
} from "@/lib/sources";
import { safeFetch } from "@/lib/utils/outbound-url";

export interface RateLimitBudget {
  limit: number;
  used: number;
  /** When the budget starts again (ISO). */
  resetAt: string;
  /** While Gitea Mirror waits for this budget to reset, until when (ISO). */
  pausedUntil: string | null;
}

export type SourceRateLimits =
  | {
      sourceId: string;
      state: "ok";
      rest: RateLimitBudget;
      /** Null without a token: GitHub's GraphQL API needs one. */
      graphql: RateLimitBudget | null;
    }
  /** A GitHub Enterprise server with rate limiting turned off. */
  | { sourceId: string; state: "unlimited" }
  | { sourceId: string; state: "error"; message: string };

const RATE_LIMIT_TIMEOUT_MS = 10_000;

interface RateLimitDeps {
  fetch: (url: string, init: RequestInit) => Promise<Response>;
  accessToken: (source: SourceRecord) => Promise<string>;
}

const defaultDeps: RateLimitDeps = {
  fetch: (url, init) => safeFetch(url, init),
  accessToken: (source) => sourceAccessToken(source),
};

function githubApiBaseUrl(source: SourceRecord): string {
  const base =
    resolveGitHubApiBaseUrl(source.url) ||
    process.env.GH_API_URL ||
    process.env.GITHUB_API_URL ||
    "https://api.github.com";
  return base.replace(/\/+$/, "");
}

function toBudget(raw: unknown, gateKey: string): RateLimitBudget | null {
  const { limit, used, reset } = (raw ?? {}) as { limit?: unknown; used?: unknown; reset?: unknown };
  if (typeof limit !== "number" || typeof used !== "number" || typeof reset !== "number") return null;
  const paused = rateLimitedUntil(gateKey);
  return {
    limit,
    used,
    resetAt: new Date(reset * 1000).toISOString(),
    pausedUntil: paused ? paused.toISOString() : null,
  };
}

/** One GitHub source's REST and GraphQL budgets. Never throws. */
export async function readSourceRateLimits(
  userId: string,
  source: SourceRecord,
  deps: Partial<RateLimitDeps> = {}
): Promise<SourceRateLimits> {
  const { fetch, accessToken } = { ...defaultDeps, ...deps };
  const sourceId = source.id;
  try {
    // A GitHub App source holds its credentials here and gets an
    // installation token from them; a source without either is anonymous.
    const token = decryptSourceToken(source.token) ? await accessToken(source) : "";
    const response = await fetch(`${githubApiBaseUrl(source)}/rate_limit`, {
      headers: {
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      signal: AbortSignal.timeout(RATE_LIMIT_TIMEOUT_MS),
    });
    const body = (await response.json().catch(() => null)) as {
      message?: unknown;
      resources?: { core?: unknown; graphql?: unknown };
    } | null;

    if (response.status === 404 && /not enabled/i.test(String(body?.message ?? ""))) {
      return { sourceId, state: "unlimited" };
    }
    if (!response.ok) {
      const message = typeof body?.message === "string" ? `: ${body.message}` : "";
      return { sourceId, state: "error", message: `GitHub answered ${response.status}${message}` };
    }

    // The same keys the clients' rate limit gate pauses on.
    const gateKey = token ? rateLimitGateKey(userId) : TOKENLESS_RATE_LIMIT_KEY;
    const rest = toBudget(body?.resources?.core, gateKey);
    if (!rest) return { sourceId, state: "error", message: "GitHub's answer held no rate limits" };
    const graphql = toBudget(body?.resources?.graphql, graphqlRateLimitKey(gateKey));
    return { sourceId, state: "ok", rest, graphql: graphql && graphql.limit > 0 ? graphql : null };
  } catch (error) {
    return { sourceId, state: "error", message: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * The scheduled run's side of change detection (#740): read the signals of
 * every repository due for a sync, plan each one, and leave out the ones with
 * nothing to do. See change-detection.ts for the rules.
 */
import { lastPullFailed } from "@/lib/mirror-sync-health";
import { eq } from "drizzle-orm";
import { db, organizations, repositories } from "@/lib/db";
import type { Config } from "@/types/config";
import type { Repository } from "@/lib/db/schema";
import {
  enabledSyncSteps,
  fingerprint,
  fullSyncIntervalMs,
  fullSyncPhaseMs,
  planScheduledSync,
  signalLagMs,
  sourceActivitySince,
  SYNC_STEPS,
  type ChangeSignals,
  type SyncPlan,
  type SyncStep,
} from "@/lib/change-detection";
import { readGitHubSignals, type GitHubSignalFields } from "@/lib/change-signals";
import { syncOptionsKey } from "@/lib/change-detection-options";
import { wikiCloneUrl } from "@/lib/wiki-check";
import type { Octokit } from "@octokit/rest";
import { usesPushEngine } from "@/lib/destination-connection";
import { createGitHubClient } from "@/lib/github";
import {
  parseRepositoryMetadataState,
  serializeRepositoryMetadataState,
  type RepositoryMetadataState,
} from "@/lib/metadata-state";
import { mirrorHoldsReplacedToken } from "@/lib/mirror-token-version";
import { getRepositorySource } from "@/lib/source-providers/kinds";
import type { SourceConnection } from "@/lib/source-providers/types";
import {
  findSourceForRepository,
  listSources,
  resolveGitHubApiBaseUrl,
  sourceAccessToken,
  type SourceRecord,
} from "@/lib/sources";
import { processInParallel } from "@/lib/utils/concurrency";
import { buildSourceAuthPayload } from "@/lib/utils/mirror-source-auth";
import { parseMirrorOverrides, resolveMirrorOptions } from "@/lib/utils/mirror-overrides";

type RepositoryRow = typeof repositories.$inferSelect;

export interface PlannedSync<Row> {
  repo: Row;
  plan: SyncPlan;
  /** Every step runs. */
  full: boolean;
}

export interface ChangeDetectionOutcome<Row> {
  toSync: Array<PlannedSync<Row>>;
  /** Repositories with nothing to sync. */
  skipped: Row[];
}

/** Wiki listings read at the same time. */
const WIKI_CONCURRENCY = 8;

/** What planning reaches outside for; tests replace it. */
export interface ChangeDetectionDeps {
  listSources: (userId: string) => Promise<SourceRecord[]>;
  loadOrganizationOverrides: (userId: string) => Promise<Map<string, unknown>>;
  sourceToken: (source: SourceRecord) => Promise<string>;
  /** A client for GitHub's GraphQL and REST APIs with this token. */
  githubClient: (source: SourceRecord, token: string, userId: string) => Octokit;
  readGitHubSignals: typeof readGitHubSignals;
  containerImageSignal: (octokit: Octokit, repository: Repository, token: string) => Promise<string | undefined>;
  /** Each image's tag count and newest tag in a GitLab project (#749); undefined when not known. */
  gitLabImageSignal: (connection: SourceConnection, project: string) => Promise<string | undefined>;
  probeWiki: (cloneUrl: string, authorization: string | null) => Promise<{ status: number; info: { empty?: true; refsDigest?: string } | null }>;
  /**
   * When Gitea last pulled a mirror, null when it is not a mirror there or,
   * where Gitea says so (1.27 and later), when that pull failed.
   */
  mirrorUpdated: (config: Partial<Config>, owner: string, name: string) => Promise<string | null>;
  /** Clear the outstanding pull request of a row; returns the new metadata. */
  clearPullRequest: (repositoryId: string, fallbackMetadata: string | null) => Promise<string>;
}

const defaultDeps: ChangeDetectionDeps = {
  listSources,
  loadOrganizationOverrides,
  sourceToken: (source) => sourceAccessToken(source),
  githubClient: (source, token, userId) =>
    createGitHubClient(token, userId, source.username || undefined, resolveGitHubApiBaseUrl(source.url)),
  readGitHubSignals,
  containerImageSignal: async (octokit, repository, token) => {
    const { containerPackageSignal } = await import("@/lib/container-images");
    return containerPackageSignal(octokit, repository, token);
  },
  gitLabImageSignal: async (connection, project) => {
    const { gitLabImagesSignal } = await import("@/lib/source-providers/gitlab-images");
    return gitLabImagesSignal(connection, project);
  },
  probeWiki: async (cloneUrl, authorization) => {
    const { probeGitRemote } = await import("@/lib/source-providers/git-source");
    return probeGitRemote(cloneUrl, authorization);
  },
  mirrorUpdated: async (config, owner, name) => {
    const { getGiteaRepoInfo } = await import("@/lib/gitea-enhanced");
    const info = await getGiteaRepoInfo({ config, owner, repoName: name });
    return info?.mirror && !lastPullFailed(info) ? (info.mirror_updated ?? null) : null;
  },
  clearPullRequest: async (repositoryId, fallbackMetadata) => {
    // Read again: a manual sync may have written the row since it was loaded.
    const [current] = await db
      .select({ metadata: repositories.metadata })
      .from(repositories)
      .where(eq(repositories.id, repositoryId))
      .limit(1);
    const state = parseRepositoryMetadataState(current?.metadata ?? fallbackMetadata);
    delete state.mirrorSyncRequest;
    const metadata = serializeRepositoryMetadataState(state);
    await db.update(repositories).set({ metadata }).where(eq(repositories.id, repositoryId));
    return metadata;
  },
};

interface Candidate<Row> {
  repo: Row;
  kind: string;
  source: SourceRecord | null;
  enabled: Set<SyncStep>;
  wiki: boolean;
  state: RepositoryMetadataState;
  optionsKey: string;
  signals: ChangeSignals;
  /** Why everything runs regardless of the signals. */
  forced?: string;
}

/** Steps with work left over from an earlier sync. */
export function pendingSyncSteps(state: RepositoryMetadataState): Set<SyncStep> {
  const pending = new Set<SyncStep>();
  if (state.passProgress.issues) pending.add("issues");
  const waits = state.syncCursors.pullRequests?.retryWaits;
  if (state.passProgress.pullRequests || (waits && Object.keys(waits).length > 0)) pending.add("pullRequests");
  if (state.uploadsRetry) pending.add("other");
  return pending;
}

/**
 * Plan the scheduled sync of `rows`. `runStartedAt` is when this run's
 * listings started: a last push a listing saw before it is not trusted.
 */
export async function planChangedRepositories<Row extends RepositoryRow>({
  config,
  rows,
  runStartedAt,
  scheduleGapMs,
  now = Date.now(),
  deps: overrides,
}: {
  config: Partial<Config>;
  rows: Row[];
  runStartedAt: number;
  /** Time between two scheduled runs, which sets how often full syncs come due. */
  scheduleGapMs?: number | null;
  now?: number;
  deps?: Partial<ChangeDetectionDeps>;
}): Promise<ChangeDetectionOutcome<Row>> {
  const deps: ChangeDetectionDeps = { ...defaultDeps, ...overrides };
  const userId = config.userId!;
  const pushTarget = usesPushEngine(config);
  const sources = await deps.listSources(userId);
  const orgOverrides = await deps.loadOrganizationOverrides(userId);
  const fullSyncEveryMs = fullSyncIntervalMs(scheduleGapMs);

  const candidates: Array<Candidate<Row>> = rows.map((repo) => {
    const kind = getRepositorySource(repo).provider;
    const options = resolveMirrorOptions({
      config,
      repository: repo as unknown as Repository,
      orgOverrides: repo.organization ? orgOverrides.get(repo.organization) : undefined,
    });
    const source = findSourceForRepository(repo, sources);
    const signals: ChangeSignals = {};
    const pushedAt = sourceActivitySince(repo.id, runStartedAt);
    if (pushedAt !== undefined) {
      signals.pushedAt = pushedAt;
      // GitLab moves last_activity_at for issues, merge requests and their
      // comments too.
      if (kind === "gitlab") {
        signals.issuesAt = pushedAt;
        signals.pullRequestsAt = pushedAt;
      }
    }
    const forced =
      repo.status === "failed"
        ? "it failed last time"
        : !pushTarget && source && mirrorHoldsReplacedToken(repo, source)
          ? "its mirror may still pull with a replaced token"
          : undefined;
    return {
      repo,
      kind,
      source,
      enabled: pushTarget ? new Set<SyncStep>(["code"]) : enabledSyncSteps(options, kind),
      // A push target copies the git repository only.
      wiki: !pushTarget && options.wiki,
      state: parseRepositoryMetadataState(repo.metadata),
      optionsKey: syncOptionsKey({ config, options, location: repo.mirroredLocation, mirrorOverrides: repo.mirrorOverrides }),
      signals,
      forced,
    };
  });

  await readGitHubSourceSignals(candidates, userId, deps);
  await readGitLabImageSignals(candidates, deps);
  await readWikiSignals(candidates, deps);

  const toSync: Array<PlannedSync<Row>> = [];
  const skipped: Row[] = [];
  for (const candidate of candidates) {
    const { repo, signals } = candidate;
    const recorded = { wiki: signals.wiki, releases: signals.releases, images: signals.images };
    if (candidate.forced) {
      console.debug(`[Change detection] ${repo.fullName}: syncing everything, ${candidate.forced}`);
      toSync.push({ repo, plan: { steps: new Set(SYNC_STEPS), signals: recorded }, full: true });
      continue;
    }

    const result = planScheduledSync({
      state: candidate.state.changeDetection,
      optionsKey: candidate.optionsKey,
      enabled: candidate.enabled,
      signals,
      wiki: candidate.wiki,
      lagMs: signalLagMs(candidate.kind),
      pending: pendingSyncSteps(candidate.state),
      awaitingPull: !pushTarget && !!candidate.state.mirrorSyncRequest,
      now,
      fullSyncEveryMs,
      fullSyncPhaseMs: fullSyncPhaseMs(repo.id, fullSyncEveryMs),
    });

    if (result.verifyPull && !(await confirmMirrorPulled(config, candidate, deps))) {
      result.steps.add("code");
      result.reason = `${result.reason}; code: the destination has not run the last pull it was asked for`;
    }

    if (result.steps.size === 0) {
      console.debug(`[Change detection] ${repo.fullName}: skipped, ${result.reason}`);
      skipped.push(repo);
      continue;
    }
    console.debug(`[Change detection] ${repo.fullName}: ${result.full ? "syncing everything" : "syncing part"}, ${result.reason}`);
    toSync.push({
      repo,
      // A full sync records every step, the ones that are off included, so
      // turning one on later is an options change rather than a gap.
      plan: { steps: result.full ? new Set(SYNC_STEPS) : result.steps, signals: recorded },
      full: result.full,
    });
  }
  return { toSync, skipped };
}

async function loadOrganizationOverrides(userId: string): Promise<Map<string, unknown>> {
  const rows = await db
    .select({ name: organizations.name, mirrorOverrides: organizations.mirrorOverrides })
    .from(organizations)
    .where(eq(organizations.userId, userId));
  const byName = new Map<string, unknown>();
  for (const row of rows) {
    const overrides = parseMirrorOverrides(row.mirrorOverrides);
    if (overrides) byName.set(row.name, overrides);
  }
  return byName;
}

/** The GraphQL signals, and the container package signal, of each GitHub source's repositories. */
async function readGitHubSourceSignals<Row extends RepositoryRow>(
  candidates: Array<Candidate<Row>>,
  userId: string,
  deps: ChangeDetectionDeps
) {
  const bySource = new Map<string, Array<Candidate<Row>>>();
  for (const candidate of candidates) {
    if (candidate.kind !== "github" || !candidate.source) continue;
    const group = bySource.get(candidate.source.id) ?? [];
    group.push(candidate);
    bySource.set(candidate.source.id, group);
  }

  for (const group of bySource.values()) {
    const source = group[0].source!;
    let token = "";
    try {
      token = await deps.sourceToken(source);
    } catch (error) {
      console.debug(
        `[Change detection] No token for ${source.name}: ${error instanceof Error ? error.message : String(error)}`
      );
    }
    // GraphQL needs a token; a public source has its listing's last push.
    if (!token) continue;
    const octokit = deps.githubClient(source, token, userId);

    const fields: GitHubSignalFields = {
      issues: group.some((c) => c.enabled.has("issues")),
      pullRequests: group.some((c) => c.enabled.has("pullRequests")),
      discussions: group.some((c) => c.enabled.has("discussions")),
      releases: group.some((c) => c.enabled.has("releases")),
    };
    const found = await deps.readGitHubSignals(
      octokit,
      group.map((c) => {
        const segments = c.repo.fullName.split("/");
        return { key: c.repo.id, owner: segments[0] || c.repo.owner, name: segments.slice(1).join("/") || c.repo.name };
      }),
      fields
    );
    for (const candidate of group) {
      const signals = found.get(candidate.repo.id);
      if (signals) Object.assign(candidate.signals, signals);
    }

    const withImages = group.filter((c) => c.enabled.has("images"));
    for (const candidate of withImages) {
      try {
        const raw = await deps.containerImageSignal(octokit, candidate.repo as unknown as Repository, token);
        if (raw !== undefined) candidate.signals.images = fingerprint(raw);
      } catch {
        // Not known: the images step runs.
      }
    }
  }
}

/**
 * The images of each GitLab repository that copies them (#749): a listing of
 * the project's images and one query for the newest tag of 25 of them.
 */
async function readGitLabImageSignals<Row extends RepositoryRow>(candidates: Array<Candidate<Row>>, deps: ChangeDetectionDeps) {
  const withImages = candidates.filter((c) => c.kind === "gitlab" && c.source && c.enabled.has("images"));
  if (withImages.length === 0) return;
  const tokens = new Map<string, Promise<string>>();
  await processInParallel(
    withImages,
    async (candidate) => {
      const source = candidate.source!;
      try {
        if (!tokens.has(source.id)) tokens.set(source.id, deps.sourceToken(source).catch(() => ""));
        const connection: SourceConnection = {
          provider: "gitlab",
          url: source.url,
          username: source.username,
          token: await tokens.get(source.id)!,
        };
        const raw = await deps.gitLabImageSignal(connection, candidate.repo.sourceRepoId || candidate.repo.fullName);
        if (raw !== undefined) candidate.signals.images = fingerprint(raw);
      } catch {
        // Not known: the images step runs.
      }
    },
    4
  );
}

/** The source wiki's refs of each repository whose wiki is mirrored. */
async function readWikiSignals<Row extends RepositoryRow>(candidates: Array<Candidate<Row>>, deps: ChangeDetectionDeps) {
  const withWiki = candidates.filter((c) => c.wiki && c.repo.cloneUrl);
  if (withWiki.length === 0) return;

  await processInParallel(
    withWiki,
    async (candidate) => {
      try {
        let authorization: string | null = null;
        if (candidate.source) {
          const auth = buildSourceAuthPayload({
            provider: candidate.source.provider,
            token: await deps.sourceToken(candidate.source),
            username: candidate.source.username,
            repositoryOwner: candidate.repo.owner,
          });
          if ("auth_username" in auth) {
            authorization = `Basic ${Buffer.from(`${auth.auth_username}:${auth.auth_password}`).toString("base64")}`;
          }
        }
        const { status, info } = await deps.probeWiki(wikiCloneUrl(candidate.repo.cloneUrl), authorization);
        if (info) candidate.signals.wiki = info.empty ? "empty" : info.refsDigest;
        // No wiki at all is a state too: it changes when one is started.
        // Asked without a token, GitHub answers 401 rather than 404 for the
        // missing wiki of a public repository.
        else if (status === 404 || (status === 401 && !authorization && !candidate.repo.isPrivate)) {
          candidate.signals.wiki = "none";
        }
      } catch {
        // Not known: the code step runs.
      }
    },
    WIKI_CONCURRENCY
  );
}

/**
 * Whether the destination ran the pull it was last asked for (#493): its
 * last pull worked and is later than the `mirror_updated` read before the request. Then the
 * request is cleared, here and on the row, so the code counts as synced.
 */
async function confirmMirrorPulled<Row extends RepositoryRow>(
  config: Partial<Config>,
  candidate: Candidate<Row>,
  deps: ChangeDetectionDeps
): Promise<boolean> {
  const request = candidate.state.mirrorSyncRequest;
  const [owner, ...rest] = (candidate.repo.mirroredLocation ?? "").split("/");
  const name = rest.join("/");
  if (!request || !owner || !name) return false;
  try {
    const ranAt = Date.parse((await deps.mirrorUpdated(config, owner, name)) ?? "");
    if (!Number.isFinite(ranAt) || ranAt <= Date.parse(request.mirrorUpdatedBefore)) return false;
    const metadata = await deps.clearPullRequest(candidate.repo.id, candidate.repo.metadata ?? null);
    candidate.repo.metadata = metadata;
    candidate.state = parseRepositoryMetadataState(metadata);
    return true;
  } catch (error) {
    console.debug(
      `[Change detection] Could not check whether ${candidate.repo.fullName} was pulled: ${
        error instanceof Error ? error.message : String(error)
      }`
    );
    return false;
  }
}

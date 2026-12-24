/**
 * Force-push detection module.
 *
 * Compares branch SHAs between a Gitea mirror and GitHub source to detect
 * branches that were deleted, rewritten, or force-pushed.
 *
 * **Fail-open**: If detection itself fails (API errors, rate limits, etc.),
 * the result indicates no force-push so sync proceeds normally. Detection
 * should never block sync due to its own failure.
 */

import type { Octokit } from "@octokit/rest";
import { httpGet, HttpError } from "@/lib/http-client";
import type { AcknowledgedDeletion } from "@/lib/metadata-state";

// ---- Types ----

export interface BranchInfo {
  name: string;
  sha: string;
}

export type ForcePushReason = "deleted" | "diverged" | "non-fast-forward";

export interface AffectedBranch {
  name: string;
  reason: ForcePushReason;
  giteaSha: string;
  githubSha: string | null; // null when branch was deleted
}

/**
 * Which branches count (#657): every branch, or only the default branch, so
 * rewrites and deletions elsewhere sync straight through.
 */
export type WatchedBranches = "all" | "default";

export interface ForcePushDetectionResult {
  detected: boolean;
  affectedBranches: AffectedBranch[];
  /**
   * Branches deleted on GitHub whose last commit is on the default branch.
   * Nothing is lost with them, so they are not affected, but the caller
   * records them like any deletion so they are not checked again.
   */
  mergedDeletions?: AcknowledgedDeletion[];
  /** True when detection could not run (API error, etc.) */
  skipped: boolean;
  skipReason?: string;
}

function skippedResult(reason: string): ForcePushDetectionResult {
  return {
    detected: false,
    affectedBranches: [],
    skipped: true,
    skipReason: reason,
  };
}

// ---- Branch fetching ----

/**
 * Fetch all branches from a Gitea repository (paginated). The server can give
 * fewer branches on a page than asked for (MAX_RESPONSE_ITEMS), so the listing
 * ends once `X-Total-Count` is reached; without that header, on a short page.
 */
export async function fetchGiteaBranches({
  giteaUrl,
  giteaToken,
  owner,
  repo,
}: {
  giteaUrl: string;
  giteaToken: string;
  owner: string;
  repo: string;
}): Promise<BranchInfo[]> {
  const branches: BranchInfo[] = [];
  let page = 1;
  const perPage = 50;

  while (true) {
    const url = `${giteaUrl}/api/v1/repos/${owner}/${repo}/branches?page=${page}&limit=${perPage}`;
    const response = await httpGet<Array<{ name: string; commit: { id: string } }>>(
      url,
      { Authorization: `token ${giteaToken}` },
    );

    if (!Array.isArray(response.data) || response.data.length === 0) break;

    for (const b of response.data) {
      branches.push({ name: b.name, sha: b.commit.id });
    }

    const totalHeader = response.headers?.get?.("x-total-count");
    const total = totalHeader ? Number(totalHeader) : NaN;
    if (Number.isFinite(total) ? branches.length >= total : response.data.length < perPage) break;
    page++;
  }

  return branches;
}

/**
 * Fetch all branches from a GitHub repository (paginated via Octokit).
 */
export async function fetchGitHubBranches({
  octokit,
  owner,
  repo,
}: {
  octokit: Octokit;
  owner: string;
  repo: string;
}): Promise<BranchInfo[]> {
  const data = await octokit.paginate(octokit.repos.listBranches, {
    owner,
    repo,
    per_page: 100,
  });

  return data.map((b) => ({ name: b.name, sha: b.commit.sha }));
}

/** The repository's default branch on GitHub. */
export async function fetchGitHubDefaultBranch({
  octokit,
  owner,
  repo,
}: {
  octokit: Octokit;
  owner: string;
  repo: string;
}): Promise<string> {
  const { data } = await octokit.repos.get({ owner, repo });
  return data.default_branch;
}

/**
 * One branch's last commit on GitHub, or null when it does not exist. GitHub
 * answers for a renamed branch with the branch under its new name.
 */
export async function fetchGitHubBranch({
  octokit,
  owner,
  repo,
  branch,
}: {
  octokit: Octokit;
  owner: string;
  repo: string;
  branch: string;
}): Promise<string | null> {
  try {
    const { data } = await octokit.repos.getBranch({ owner, repo, branch });
    return data.commit.sha;
  } catch (error: any) {
    if (error?.status === 404) return null;
    throw error;
  }
}

/** The mirror's default branch in Gitea. */
export async function fetchGiteaDefaultBranch({
  giteaUrl,
  giteaToken,
  owner,
  repo,
}: {
  giteaUrl: string;
  giteaToken: string;
  owner: string;
  repo: string;
}): Promise<string | null> {
  const response = await httpGet<{ default_branch?: string }>(
    `${giteaUrl}/api/v1/repos/${owner}/${repo}`,
    { Authorization: `token ${giteaToken}` },
  );
  return response.data?.default_branch || null;
}

/**
 * Check whether the transition from `baseSha` to `headSha` on the same branch
 * is a fast-forward (i.e. `baseSha` is an ancestor of `headSha`).
 *
 * Returns `true` when the change is safe (fast-forward) and `false` when it
 * is a confirmed force-push (404 = old SHA garbage-collected from GitHub).
 *
 * Throws on transient errors (rate limits, network issues) so the caller
 * can decide how to handle them (fail-open: skip that branch).
 */
export async function checkAncestry({
  octokit,
  owner,
  repo,
  baseSha,
  headSha,
}: {
  octokit: Octokit;
  owner: string;
  repo: string;
  baseSha: string;
  headSha: string;
}): Promise<boolean> {
  try {
    const { data } = await octokit.repos.compareCommits({
      owner,
      repo,
      base: baseSha,
      head: headSha,
    });
    // "ahead" means headSha is strictly ahead of baseSha → fast-forward.
    // "behind" or "diverged" means the branch was rewritten.
    return data.status === "ahead" || data.status === "identical";
  } catch (error: any) {
    // 404 / 422 = old SHA no longer exists on GitHub → confirmed force-push.
    if (error?.status === 404 || error?.status === 422) {
      return false;
    }
    // Any other error (rate limit, network) → rethrow so caller can
    // handle it as fail-open (skip branch) rather than false-positive.
    throw error;
  }
}

// ---- Main detection ----

/**
 * Compare branch SHAs between Gitea and GitHub to detect force-pushes.
 *
 * The function is intentionally fail-open: any error during detection returns
 * a "skipped" result so that sync can proceed normally.
 */
export async function detectForcePush({
  giteaUrl,
  giteaToken,
  giteaOwner,
  giteaRepo,
  octokit,
  githubOwner,
  githubRepo,
  acknowledgedDeletions,
  branches = "all",
  _deps,
}: {
  giteaUrl: string;
  giteaToken: string;
  giteaOwner: string;
  giteaRepo: string;
  octokit: Octokit;
  githubOwner: string;
  githubRepo: string;
  /**
   * Deleted-branch backups we already took. A Gitea branch missing
   * from GitHub is suppressed from `affectedBranches` when its current
   * giteaSha matches an entry here. Gitea's sync removes a branch the
   * source deleted, unless Prune is turned off for that mirror. Then the
   * branch stays, the "branch in Gitea, gone from GitHub" condition
   * holds forever, and without this list we'd take a fresh snapshot on
   * every cycle.
   *
   * Stored on the repository row via RepositoryMetadataState.
   */
  acknowledgedDeletions?: readonly AcknowledgedDeletion[];
  /**
   * "default" watches GitHub's default branch and the mirror's own default
   * branch, so a default that moved to another branch still has the old one
   * watched until it is gone.
   */
  branches?: WatchedBranches;
  /** @internal — test-only dependency injection */
  _deps?: Partial<{
    fetchGiteaBranches: typeof fetchGiteaBranches;
    fetchGitHubBranches: typeof fetchGitHubBranches;
    checkAncestry: typeof checkAncestry;
    fetchGitHubDefaultBranch: typeof fetchGitHubDefaultBranch;
    fetchGitHubBranch: typeof fetchGitHubBranch;
    fetchGiteaDefaultBranch: typeof fetchGiteaDefaultBranch;
  }>;
}): Promise<ForcePushDetectionResult> {
  const deps = {
    fetchGiteaBranches,
    fetchGitHubBranches,
    checkAncestry,
    fetchGitHubDefaultBranch,
    fetchGitHubBranch,
    fetchGiteaDefaultBranch,
    ..._deps,
  };
  const github = { octokit, owner: githubOwner, repo: githubRepo };
  const acknowledged = new Set(
    (acknowledgedDeletions ?? []).map((entry) => `${entry.branch}@${entry.giteaSha}`),
  );

  // 1. Fetch Gitea branches
  let giteaBranches: BranchInfo[];
  try {
    giteaBranches = await deps.fetchGiteaBranches({
      giteaUrl,
      giteaToken,
      owner: giteaOwner,
      repo: giteaRepo,
    });
  } catch (error) {
    // Gitea 404 = repo not yet mirrored, skip detection
    if (error instanceof HttpError && error.status === 404) {
      return skippedResult("Gitea repository not found (first mirror?)");
    }
    return skippedResult(
      `Failed to fetch Gitea branches: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  // First-time mirror: no Gitea branches → nothing to compare
  if (giteaBranches.length === 0) {
    return skippedResult("No Gitea branches found (first mirror?)");
  }

  // 2. Fetch the GitHub side: every branch, or only the watched ones.
  const githubBranchMap = new Map<string, string>();
  let githubDefault: string | null = null;
  let watched: Set<string> | null = null;
  try {
    if (branches === "default") {
      githubDefault = await deps.fetchGitHubDefaultBranch(github);
      let giteaDefault: string | null = null;
      try {
        giteaDefault = await deps.fetchGiteaDefaultBranch({
          giteaUrl,
          giteaToken,
          owner: giteaOwner,
          repo: giteaRepo,
        });
      } catch {
        // GitHub's default branch alone is still the main thing to watch.
      }
      watched = new Set([githubDefault, giteaDefault].filter((name): name is string => Boolean(name)));
      const giteaNames = new Set(giteaBranches.map((b) => b.name));
      for (const name of watched) {
        // A watched branch the mirror lacks has nothing to lose, but the
        // default branch's commit is needed to tell merged deletions apart.
        if (!giteaNames.has(name) && name !== githubDefault) continue;
        const sha = await deps.fetchGitHubBranch({ ...github, branch: name });
        if (sha) githubBranchMap.set(name, sha);
      }
    } else {
      for (const branch of await deps.fetchGitHubBranches(github)) {
        githubBranchMap.set(branch.name, branch.sha);
      }
    }
  } catch (error) {
    return skippedResult(
      `Failed to fetch GitHub branches: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  // 3. Compare each watched Gitea branch against GitHub
  const affected: AffectedBranch[] = [];
  const deletions: BranchInfo[] = [];

  for (const giteaBranch of giteaBranches) {
    if (watched && !watched.has(giteaBranch.name)) continue;
    const githubSha = githubBranchMap.get(giteaBranch.name);

    if (githubSha === undefined) {
      // Branch was deleted on GitHub. Suppress if we already took a
      // snapshot at this exact giteaSha — the deletion is permanent
      // on the GitHub side but the branch lingers in the Gitea
      // mirror, so without this check the detector trips every sync.
      // If the giteaSha later changes (branch restored, then deleted
      // again with new history), the entry won't match and we'll
      // back up the new state.
      if (acknowledged.has(`${giteaBranch.name}@${giteaBranch.sha}`)) {
        continue;
      }
      deletions.push(giteaBranch);
      continue;
    }

    // Same SHA → no change
    if (githubSha === giteaBranch.sha) continue;

    // SHAs differ → check if it's a fast-forward
    try {
      const isFastForward = await deps.checkAncestry({
        octokit,
        owner: githubOwner,
        repo: githubRepo,
        baseSha: giteaBranch.sha,
        headSha: githubSha,
      });

      if (!isFastForward) {
        affected.push({
          name: giteaBranch.name,
          reason: "diverged",
          giteaSha: giteaBranch.sha,
          githubSha,
        });
      }
    } catch {
      // Individual branch check failure → skip that branch (fail-open)
      continue;
    }
  }

  // 4. A deleted branch whose last commit is on the default branch loses
  // nothing, like a feature branch deleted after its pull request was merged.
  // Anything unsure (the default branch unknown, the check failing, a squash
  // merge that left the commits out) counts as a deletion.
  const mergedDeletions: AcknowledgedDeletion[] = [];
  if (deletions.length > 0) {
    let defaultSha: string | null = null;
    try {
      githubDefault ??= await deps.fetchGitHubDefaultBranch(github);
      defaultSha = githubBranchMap.get(githubDefault) ?? null;
    } catch {
      defaultSha = null;
    }
    for (const branch of deletions) {
      let merged = false;
      if (defaultSha) {
        try {
          merged = await deps.checkAncestry({ ...github, baseSha: branch.sha, headSha: defaultSha });
        } catch {
          merged = false;
        }
      }
      if (merged) {
        mergedDeletions.push({ branch: branch.name, giteaSha: branch.sha });
      } else {
        affected.push({ name: branch.name, reason: "deleted", giteaSha: branch.sha, githubSha: null });
      }
    }
  }

  return {
    detected: affected.length > 0,
    affectedBranches: affected,
    mergedDeletions,
    skipped: false,
  };
}

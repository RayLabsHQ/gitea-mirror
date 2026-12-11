/**
 * Reading the signals change detection plans with (#740), in as few requests
 * as the sources allow:
 * - GitHub: one GraphQL query per 50 repositories for the last push and the
 *   newest issue, pull request, discussion and releases. GraphQL has its own
 *   budget, separate from the REST one the syncs use;
 * - the wiki: its refs, through git's HTTP protocol like `git ls-remote`,
 *   which costs no API budget;
 * - container images: GitHub's package list, one request per owner.
 *
 * A signal that cannot be read is left out, and the step it belongs to runs.
 */
import type { Octokit } from "@octokit/rest";
import { fingerprint, type ChangeSignals } from "@/lib/change-detection";
import { isRateLimitError } from "@/lib/rate-limit-gate";

/** Repositories per GraphQL query. */
export const SIGNAL_BATCH_SIZE = 50;

/**
 * Releases the fingerprint covers, newest first. A new release is always
 * among them; an edit to an older one waits for the full sync.
 */
export const SIGNAL_RELEASE_COUNT = 20;

export interface GitHubSignalRequest {
  /** Caller's key for the result, the repository row id. */
  key: string;
  owner: string;
  name: string;
}

export interface GitHubSignalFields {
  issues: boolean;
  pullRequests: boolean;
  discussions: boolean;
  releases: boolean;
}

type GraphqlClient = { graphql: (query: string, variables?: Record<string, unknown>) => Promise<any> };

function selection(fields: GitHubSignalFields): string {
  const newest = (connection: string) =>
    `${connection}(first: 1, orderBy: {field: UPDATED_AT, direction: DESC}) { nodes { updatedAt } }`;
  return [
    "pushedAt",
    fields.issues ? newest("issues") : "",
    fields.pullRequests ? newest("pullRequests") : "",
    fields.discussions ? newest("discussions") : "",
    fields.releases
      ? `releases(first: ${SIGNAL_RELEASE_COUNT}, orderBy: {field: CREATED_AT, direction: DESC}) { nodes { tagName updatedAt isDraft isPrerelease releaseAssets(first: 1) { totalCount } } }`
      : "",
  ]
    .filter(Boolean)
    .join("\n    ");
}

function newestAt(node: any, connection: string): number | undefined {
  const nodes = node?.[connection]?.nodes;
  if (!Array.isArray(nodes)) return undefined;
  // No items at all is a signal too: nothing to sync until one appears.
  if (nodes.length === 0) return 0;
  const at = Date.parse(nodes[0]?.updatedAt);
  return Number.isFinite(at) ? at : undefined;
}

function toSignals(node: any, fields: GitHubSignalFields): ChangeSignals {
  const signals: ChangeSignals = {};
  const pushedAt = Date.parse(node?.pushedAt);
  if (Number.isFinite(pushedAt)) signals.pushedAt = pushedAt;
  if (fields.issues) signals.issuesAt = newestAt(node, "issues");
  if (fields.pullRequests) signals.pullRequestsAt = newestAt(node, "pullRequests");
  if (fields.discussions) signals.discussionsAt = newestAt(node, "discussions");
  if (fields.releases && Array.isArray(node?.releases?.nodes)) {
    signals.releases = fingerprint(
      node.releases.nodes.map((release: any) => [
        release?.tagName ?? null,
        release?.updatedAt ?? null,
        !!release?.isDraft,
        !!release?.isPrerelease,
        release?.releaseAssets?.totalCount ?? null,
      ])
    );
  }
  for (const key of Object.keys(signals) as Array<keyof ChangeSignals>) {
    if (signals[key] === undefined) delete signals[key];
  }
  return signals;
}

/**
 * The GitHub signals of many repositories of one source, 50 to a query. A
 * repository GitHub cannot show (renamed, gone, no access) and every
 * repository of a query that failed are left out of the result.
 */
export async function readGitHubSignals(
  octokit: Octokit | GraphqlClient,
  repos: GitHubSignalRequest[],
  fields: GitHubSignalFields
): Promise<Map<string, ChangeSignals>> {
  const result = new Map<string, ChangeSignals>();
  const client = octokit as unknown as GraphqlClient;
  const fieldList = selection(fields);

  for (let i = 0; i < repos.length; i += SIGNAL_BATCH_SIZE) {
    const batch = repos.slice(i, i + SIGNAL_BATCH_SIZE);
    const aliases = batch
      .map((repo, index) => `r${index}: repository(owner: ${JSON.stringify(repo.owner)}, name: ${JSON.stringify(repo.name)}) {\n    ${fieldList}\n  }`)
      .join("\n  ");
    const query = `query {\n  rateLimit { cost remaining }\n  ${aliases}\n}`;

    let data: any;
    try {
      data = await client.graphql(query);
    } catch (error) {
      // An error that names some repositories (not found, no access) still
      // carries the others.
      const partial = (error as { data?: unknown })?.data;
      if (isRateLimitError(error) || !partial || typeof partial !== "object") {
        console.debug(
          `[Change detection] Could not read the GitHub signals of ${batch.length} repositories: ${
            error instanceof Error ? error.message : String(error)
          }`
        );
        // A used up budget fails the rest the same way.
        if (isRateLimitError(error)) return result;
        continue;
      }
      data = partial;
    }

    console.debug(
      `[Change detection] Read the GitHub signals of ${batch.length} repositories (GraphQL cost ${data?.rateLimit?.cost ?? "?"}, ${data?.rateLimit?.remaining ?? "?"} left)`
    );
    batch.forEach((repo, index) => {
      const node = data?.[`r${index}`];
      if (node) result.set(repo.key, toSignals(node, fields));
    });
  }
  return result;
}

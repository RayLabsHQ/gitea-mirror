/**
 * A wiki the source has and its mirror does not (#684).
 *
 * Gitea and Forgejo copy a source's wiki only when they create the pull
 * mirror: that is when the wiki repository on their disk is made, and their
 * mirror sync updates it only if it exists. A wiki started on the source
 * later, or wiki mirroring turned on later, is never copied, and their API
 * offers no way to add it afterwards. Gitea 1.27 adds the wiki's remote on a
 * credential update, but only to a wiki that already exists and on the
 * instance's default branch, which GitHub's `master` wikis do not use;
 * Forgejo ignores those fields. Deleting the mirror and mirroring again
 * copies the wiki, so the sync checks for this and says so.
 */
import { probeGitRemote } from "./source-providers/git-source";
import type { SourceProviderKind } from "./source-providers/kinds";
import { buildSourceAuthPayload } from "./utils/mirror-source-auth";

const DESTINATION_TIMEOUT_MS = 30_000;

/** What to do about it, with `{destination}` for the mirror's owner/name. */
export const WIKI_AFTER_MIRROR_HINT =
  "Gitea and Forgejo copy a wiki only when they create a mirror. To copy it, delete {destination} on the destination, then sync the repository in Gitea Mirror and, when that fails, click Retry, which creates the mirror again with its wiki.";

/** The wiki's clone URL next to a repository's, where Gitea and Forgejo look for it. */
export function wikiCloneUrl(cloneUrl: string): string {
  return `${cloneUrl.trim().replace(/\/+$/, "").replace(/\.git$/i, "")}.wiki.git`;
}

/**
 * Whether the mirror has no wiki while the source has one. The mirror is
 * asked first, one request; the source only when the mirror has none, with
 * the same credentials the mirror pulls with, through git's HTTP protocol, so
 * it costs no API quota. Anything but a clear answer from both counts as no,
 * and so does a source wiki without a single commit.
 */
export async function sourceWikiMissingOnMirror({
  destinationUrl,
  destinationToken,
  owner,
  repoName,
  cloneUrl,
  source,
  fetchImpl = fetch,
}: {
  destinationUrl: string;
  destinationToken: string;
  owner: string;
  repoName: string;
  cloneUrl: string;
  /** The repository's source, its token and the repository's owner there; null asks without credentials. */
  source: {
    provider: SourceProviderKind;
    token: string;
    username?: string | null;
    repositoryOwner?: string | null;
  } | null;
  fetchImpl?: typeof fetch;
}): Promise<boolean> {
  const response = await fetchImpl(
    `${destinationUrl.replace(/\/+$/, "")}/api/v1/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repoName)}/wiki/pages?limit=1`,
    {
      headers: { Authorization: `token ${destinationToken}`, Accept: "application/json" },
      signal: AbortSignal.timeout(DESTINATION_TIMEOUT_MS),
    }
  );
  // A small JSON answer either way; read it so the connection is released.
  await response.text();
  // 404 is what both servers answer for a repository without a wiki.
  if (response.status !== 404) return false;

  const auth = source
    ? buildSourceAuthPayload({
        provider: source.provider,
        token: source.token,
        username: source.username,
        repositoryOwner: source.repositoryOwner,
      })
    : {};
  const authorization =
    "auth_username" in auth
      ? `Basic ${Buffer.from(`${auth.auth_username}:${auth.auth_password}`).toString("base64")}`
      : null;
  const { info } = await probeGitRemote(wikiCloneUrl(cloneUrl), authorization, fetchImpl);
  // An empty wiki repository is no wiki: there is nothing to copy, and GitLab
  // has one for every project with the wiki turned on (#734).
  return info !== null && !info.empty;
}

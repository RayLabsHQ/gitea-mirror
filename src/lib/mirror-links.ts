/**
 * Links that name the mirror, kept pointing at it after it moves (#700).
 *
 * Two kinds of text the mirror writes link to the repository by owner and
 * name: the file and line a pull request's line comment is on, and the
 * comment a discussion's answer is. Gitea and Forgejo redirect the old
 * address after a rename or transfer, but only until another repository
 * takes the old name or its owner is deleted; after that the links lead
 * nowhere, or into the other repository.
 *
 * The metadata state records where the links were written for. When the
 * mirror is found anywhere else, by a move in this app or by hand in
 * Gitea, the comments and discussion issues are listed once and the links
 * that name another place are edited. Only Gitea is asked; GitHub is not.
 */

import { ANSWER_LINE, DISCUSSION_LABEL } from "./discussions";
import { giteaPageSize, readPage } from "./gitea-page-size";
import { httpGet, httpPatch } from "./http-client";
import type { RepositoryMetadataState } from "./metadata-state";
import { decryptConfigTokens } from "./utils/config-encryption";
import type { Config } from "@/types/config";

export interface MirrorName {
  owner: string;
  repo: string;
}

const REVIEW_COMMENT_START = /^<!--\s*gh-review-comment-id:\d+\s*-->\n/;
// The owner and name are the two path parts before what follows them, and
// the lazy start finds the first such place, before any file path.
const LINE_LINK = /\]\((\S*?)\/([^/\s()]+)\/([^/\s()]+)(\/src\/commit\/[0-9a-f]{7,64}\/)/;
const ANSWER_URL = /^(\S*?)\/([^/\s()]+)\/([^/\s()]+)(\/issues\/\d+#issuecomment-\d+)$/;

// A server that ignores `page` would otherwise be listed forever.
const MAX_PAGES = 10_000;

function decoded(part: string): string {
  try {
    return decodeURIComponent(part);
  } catch {
    return part;
  }
}

/** Gitea and Forgejo match owner and repository names without case. */
function names(owner: string, repo: string, mirror: MirrorName): boolean {
  return (
    decoded(owner).toLowerCase() === mirror.owner.toLowerCase() &&
    decoded(repo).toLowerCase() === mirror.repo.toLowerCase()
  );
}

function located(mirror: MirrorName): string {
  return `${encodeURIComponent(mirror.owner)}/${encodeURIComponent(mirror.repo)}`;
}

/**
 * A line comment's text with its file link on `mirror`, or null when it
 * has none or it already points there. Only the line naming who commented
 * where is read, so a link in the comment's own text is never changed.
 */
export function relinkReviewComment(body: string | null | undefined, mirror: MirrorName): string | null {
  const text = String(body ?? "");
  const start = text.match(REVIEW_COMMENT_START);
  if (!start) return null;
  const headerStart = start[0].length;
  const headerEnd = text.indexOf("\n", headerStart);
  const header = text.slice(headerStart, headerEnd === -1 ? undefined : headerEnd);
  const link = header.match(LINE_LINK);
  if (!link || names(link[2], link[3], mirror)) return null;
  const fixed = header.replace(LINE_LINK, `](${link[1]}/${located(mirror)}${link[4]}`);
  return text.slice(0, headerStart) + fixed + (headerEnd === -1 ? "" : text.slice(headerEnd));
}

/**
 * A discussion issue's text with its answer link on `mirror`, or null when
 * it has none or it already points there. Only the lines before the
 * discussion's own text are read, as when the link is looked up.
 */
export function relinkDiscussionAnswer(body: string | null | undefined, mirror: MirrorName): string | null {
  const text = String(body ?? "");
  const headerEnd = text.indexOf("\n\n");
  const header = headerEnd === -1 ? text : text.slice(0, headerEnd);
  let changed = false;
  const lines = header.split("\n").map((line) => {
    const answer = line.match(ANSWER_LINE);
    const url = answer?.[1].match(ANSWER_URL);
    if (!answer || !url || names(url[2], url[3], mirror)) return line;
    changed = true;
    return line.replace(answer[1], `${url[1]}/${located(mirror)}${url[4]}`);
  });
  if (!changed) return null;
  return lines.join("\n") + (headerEnd === -1 ? "" : text.slice(headerEnd));
}

interface GiteaRequests {
  get: typeof httpGet;
  patch: typeof httpPatch;
}

export interface RelinkResult {
  /** Links edited to name the mirror. */
  edited: number;
  /** False when something could not be listed or edited; the next sync tries again. */
  complete: boolean;
}

/**
 * Edits the links in the mirror's comments and discussion issues that name
 * another place. Lists every comment of the repository, keeps only those to
 * edit, then edits them.
 */
export async function relinkMirror({
  config,
  mirror,
  requests = { get: httpGet, patch: httpPatch },
}: {
  config: Partial<Config>;
  mirror: MirrorName;
  requests?: GiteaRequests;
}): Promise<RelinkResult> {
  const token = decryptConfigTokens(config as Config).giteaConfig.token;
  const auth = { Authorization: `token ${token}` };
  const base = `${config.giteaConfig!.url.replace(/\/+$/, "")}/api/v1/repos/${located(mirror)}`;
  let edited = 0;
  let complete = true;

  // Pages end at X-Total-Count, or a short page without it, as in
  // listDestinationPages. Only what `onItem` keeps stays in memory, as a
  // large repository holds tens of thousands of comments. False when a page
  // could not be read.
  const eachItem = async <T>(path: string, query: string, onItem: (item: T) => void): Promise<boolean> => {
    const pageSize = await giteaPageSize(base, (settings) => requests.get(settings, auth).then(({ data }) => data));
    let listed = 0;
    for (let page = 1; page <= MAX_PAGES; page++) {
      const response = await readPage(
        () => requests.get<T[]>(`${base}${path}?limit=${pageSize}&page=${page}${query}`, auth),
        `page ${page} of ${base}${path}`
      ).catch(() => null);
      const batch = response?.data;
      if (!Array.isArray(batch)) return false;
      batch.forEach(onItem);
      listed += batch.length;
      const total = Number(response?.headers?.get?.("x-total-count") ?? NaN);
      if (batch.length === 0 || (Number.isFinite(total) ? listed >= total : batch.length < pageSize)) {
        return true;
      }
    }
    return false;
  };

  // Edited after the listing, so a server that orders by when an item last
  // changed cannot move one past the pages still to come.
  const edits: Array<{ url: string; body: string }> = [];
  const commentsListed = await eachItem<{ id?: number; body?: string | null }>("/issues/comments", "", (comment) => {
    const body = typeof comment?.id === "number" ? relinkReviewComment(comment.body, mirror) : null;
    if (body !== null) edits.push({ url: `${base}/issues/comments/${comment.id}`, body });
  });
  const discussionsListed = await eachItem<{ number?: number; body?: string | null }>(
    "/issues",
    `&state=all&type=issues&labels=${encodeURIComponent(DISCUSSION_LABEL)}`,
    (issue) => {
      const body = typeof issue?.number === "number" ? relinkDiscussionAnswer(issue.body, mirror) : null;
      if (body !== null) edits.push({ url: `${base}/issues/${issue.number}`, body });
    }
  );
  if (!commentsListed || !discussionsListed) complete = false;

  for (const edit of edits) {
    try {
      await requests.patch(edit.url, { body: edit.body }, auth);
      edited++;
    } catch (error) {
      complete = false;
      console.debug(
        `[Links] Could not edit ${edit.url}: ${error instanceof Error ? error.message : String(error)}`
      );
    }
  }

  return { edited, complete };
}

/**
 * Before the metadata passes: when the links were written for another place
 * than where the mirror is now, point them here. Returns true when `state`
 * changed and should be saved.
 *
 * Nothing is listed while no links can exist yet, that is, no pull request
 * comments or discussions were copied and neither is turned on: the
 * location is only recorded, and the links written later are for it.
 */
export async function pointLinksAtMirror({
  config,
  mirror,
  state,
  copiesLinks,
  relink = relinkMirror,
}: {
  config: Partial<Config>;
  mirror: MirrorName;
  state: RepositoryMetadataState;
  /** Pull request comments or discussions are turned on for this repository. */
  copiesLinks: boolean;
  relink?: typeof relinkMirror;
}): Promise<boolean> {
  const location = `${mirror.owner}/${mirror.repo}`;
  if (state.linksLocation?.toLowerCase() === location.toLowerCase()) return false;

  const copied =
    Boolean(state.syncCursors.pullRequests?.comments) ||
    Boolean(state.passProgress.pullRequests?.comments) ||
    state.components.discussions ||
    Boolean(state.syncCursors.discussions);
  if (!copied && !copiesLinks) {
    state.linksLocation = location;
    return true;
  }

  try {
    const result = await relink({ config, mirror });
    if (result.edited > 0) {
      console.log(
        `[Links] Pointed ${result.edited} link${result.edited === 1 ? "" : "s"} in comments and discussions at ${location}${
          state.linksLocation ? `, moved from ${state.linksLocation}` : ""
        }`
      );
    }
    if (!result.complete) {
      console.warn(
        `[Links] Could not check every link in ${location}'s comments and discussions against its location; the next sync tries again`
      );
      return false;
    }
    state.linksLocation = location;
    return true;
  } catch (error) {
    console.warn(
      `[Links] Could not check the links in ${location}'s comments and discussions: ${
        error instanceof Error ? error.message : String(error)
      }; the next sync tries again`
    );
    return false;
  }
}

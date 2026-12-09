/**
 * GitHub discussions (#632).
 *
 * Gitea and Forgejo have no discussions, so each discussion of a repository
 * becomes an issue on its mirror, titled `[GH-DISCUSSION #n] title` like
 * mirrored issues are titled `[GH-ISSUE #n]`, and labeled `discussion`,
 * `category: <name>` and the discussion's own labels. Its comments follow as
 * comments, each reply right after the comment it answers, and the accepted
 * answer is named in the issue's text, linked to its comment there once that
 * is posted (#683), so it stays right when the answer changes. A closed
 * discussion closes its issue.
 *
 * Discussions are only offered through GitHub's GraphQL API, which has its
 * own budget. The listing is ordered by last update, and a new comment or
 * reply moves that, so later syncs read only the discussions that changed
 * and stop at the first older one. Each issue keeps, hidden, the version of
 * the discussion its comments were copied from, and comments are read again
 * only when that differs. A pass that runs out of GraphQL budget part way
 * goes on from where it stopped the next time.
 */

import type { Octokit } from "@octokit/rest";
import type { Config } from "@/types/config";
import type { Repository } from "./db/schema";
import { httpPatch, httpPost, httpPut } from "./http-client";
import { listDestinationPages } from "./destination-listing";
import { loadDestinationLabels } from "./destination-labels";
import { decryptConfigTokens } from "./utils/config-encryption";
import { isRateLimitError } from "./rate-limit-gate";
import { isAnonymousClient } from "./github-graphql-details";
import { formatDateShort } from "./utils";
import {
  advanceMetadataSyncCursor,
  planMetadataPass,
  type MetadataSyncCursor,
} from "./metadata-state";
import type { DestinationAttachment, UploadCopier } from "./issue-uploads";

export const DISCUSSION_LABEL = "discussion";
const DISCUSSION_LABEL_COLOR = "#8250df";
const DISCUSSION_LABEL_DESCRIPTION = "Mirrored from a GitHub discussion";
const CATEGORY_LABEL_COLOR = "#c5def5";

interface GitHubLogin {
  login?: string | null;
}

/** The fields of a GitHub discussion that the mirror reads. */
export interface SourceDiscussion {
  id: string;
  number: number;
  title: string;
  body?: string | null;
  url: string;
  createdAt: string;
  updatedAt: string;
  closed?: boolean | null;
  locked?: boolean | null;
  author?: GitHubLogin | null;
  category?: { name?: string | null } | null;
  labels?: { nodes?: Array<{ name: string; color?: string | null } | null> | null } | null;
  answer?: { databaseId?: number | null; author?: GitHubLogin | null; createdAt?: string | null } | null;
  comments?: { totalCount?: number | null } | null;
}

/** A comment of a discussion, or a reply to one. */
export interface SourceDiscussionComment {
  id: string;
  databaseId: number;
  url?: string | null;
  createdAt?: string | null;
  deletedAt?: string | null;
  body?: string | null;
  author?: GitHubLogin | null;
  replies?: {
    pageInfo?: { hasNextPage?: boolean; endCursor?: string | null } | null;
    nodes?: Array<SourceDiscussionComment | null> | null;
  } | null;
}

interface GiteaIssue {
  number: number;
  title: string;
  body?: string | null;
  state: "open" | "closed";
  labels?: Array<{ id: number; name?: string }> | null;
  /** Attachments, which hold the copies of GitHub uploads (#682). */
  assets?: DestinationAttachment[] | null;
}

const DISCUSSION_FIELDS = `
  id number title body url createdAt updatedAt closed locked
  author { login }
  category { name }
  labels(first: 20) { nodes { name color } }
  answer { databaseId author { login } createdAt }
  comments { totalCount }
`;

const LIST_QUERY = `
  query($owner: String!, $name: String!, $after: String) {
    repository(owner: $owner, name: $name) {
      hasDiscussionsEnabled
      discussions(first: 50, after: $after, orderBy: { field: UPDATED_AT, direction: DESC }) {
        pageInfo { hasNextPage endCursor }
        nodes { ${DISCUSSION_FIELDS} }
      }
    }
  }
`;

const COMMENT_FIELDS = `id databaseId url createdAt deletedAt body author { login }`;

const COMMENTS_QUERY = `
  query($id: ID!, $after: String) {
    node(id: $id) {
      ... on Discussion {
        comments(first: 50, after: $after) {
          pageInfo { hasNextPage endCursor }
          nodes {
            ${COMMENT_FIELDS}
            replies(first: 50) { pageInfo { hasNextPage endCursor } nodes { ${COMMENT_FIELDS} } }
          }
        }
      }
    }
  }
`;

const REPLIES_QUERY = `
  query($id: ID!, $after: String) {
    node(id: $id) {
      ... on DiscussionComment {
        replies(first: 50, after: $after) { pageInfo { hasNextPage endCursor } nodes { ${COMMENT_FIELDS} } }
      }
    }
  }
`;

const TITLE_MARKER = /^\[GH-DISCUSSION #(\d+)\]/i;
const COMMENT_MARKER = /^<!--\s*gh-discussion-comment-id:(\d+)\s*-->/i;
const SYNCED_MARKER = /^<!--\s*gh-discussion-synced:(\S+?)\s*-->\n/;
/** The answer line of a discussion issue: its link, then the GitHub comment id. */
export const ANSWER_LINE = /^Answer: \[the comment\]\((\S+?)\) .*<!-- gh-discussion-answer:(\d+) -->$/;

/**
 * An issue body that says its comments are copied as of this version of the
 * discussion (its `updatedAt`). Hidden, and at the start so text quoted in
 * the discussion cannot pose as it.
 */
export function markDiscussionSynced(body: string, updatedAt: string): string {
  return `<!-- gh-discussion-synced:${updatedAt} -->\n${body}`;
}

/** The discussion version an issue body says its comments are copied as of. */
export function discussionSyncedAt(body: string | null | undefined): string | null {
  const match = String(body ?? "").match(SYNCED_MARKER);
  return match ? match[1] : null;
}

/** The discussion number an issue title starts with, or null. */
export function discussionNumberFromTitle(title: string | null | undefined): number | null {
  const match = String(title ?? "").match(TITLE_MARKER);
  return match ? Number.parseInt(match[1], 10) : null;
}

/** GraphQL errors that mean the token may not read discussions, not that something broke. */
function isAccessError(error: unknown): boolean {
  const status = (error as { status?: number })?.status;
  if (status === 401 || status === 403 || status === 404) return true;
  const errors = (error as { errors?: Array<{ type?: string }> })?.errors;
  return Array.isArray(errors) && errors.some((e) => e?.type === "FORBIDDEN" || e?.type === "NOT_FOUND" || e?.type === "INSUFFICIENT_SCOPES");
}

/**
 * Discussions of one repository, newest update first. With `since`, stops at
 * the first discussion not updated since then. Answers null when the
 * repository has discussions turned off or the token may not read them.
 */
export async function listSourceDiscussions(
  octokit: Octokit,
  owner: string,
  repo: string,
  since?: string
): Promise<SourceDiscussion[] | null> {
  const sinceMs = since ? Date.parse(since) : NaN;
  const found: SourceDiscussion[] = [];
  let after: string | null = null;
  try {
    for (;;) {
      const data: {
        repository?: {
          hasDiscussionsEnabled?: boolean;
          discussions?: {
            pageInfo?: { hasNextPage?: boolean; endCursor?: string | null };
            nodes?: Array<SourceDiscussion | null>;
          };
        } | null;
      } = await octokit.graphql(LIST_QUERY, { owner, name: repo, after });
      const repository = data?.repository;
      if (!repository?.hasDiscussionsEnabled) return null;
      const page = repository.discussions;
      for (const node of page?.nodes ?? []) {
        if (!node) continue;
        if (Number.isFinite(sinceMs) && Date.parse(node.updatedAt) < sinceMs) return found;
        found.push(node);
      }
      if (!page?.pageInfo?.hasNextPage || !page.pageInfo.endCursor) return found;
      after = page.pageInfo.endCursor;
    }
  } catch (error) {
    if (isRateLimitError(error)) throw error;
    if (isAccessError(error)) {
      console.warn(
        `[Discussions] Cannot read the discussions of ${owner}/${repo}; skipping. A GitHub App needs the "Discussions" read permission.`
      );
      return null;
    }
    throw error;
  }
}

/** Every comment of a discussion with its replies, in the order GitHub shows them. */
export async function listDiscussionComments(
  octokit: Octokit,
  discussionId: string
): Promise<SourceDiscussionComment[]> {
  const comments: SourceDiscussionComment[] = [];
  let after: string | null = null;
  for (;;) {
    const data: {
      node?: {
        comments?: {
          pageInfo?: { hasNextPage?: boolean; endCursor?: string | null };
          nodes?: Array<SourceDiscussionComment | null>;
        };
      } | null;
    } = await octokit.graphql(COMMENTS_QUERY, { id: discussionId, after });
    const page = data?.node?.comments;
    for (const comment of page?.nodes ?? []) {
      if (!comment) continue;
      const replies = (comment.replies?.nodes ?? []).filter((r): r is SourceDiscussionComment => Boolean(r));
      let replyCursor = comment.replies?.pageInfo?.hasNextPage ? comment.replies.pageInfo.endCursor ?? null : null;
      while (replyCursor) {
        const more: {
          node?: {
            replies?: {
              pageInfo?: { hasNextPage?: boolean; endCursor?: string | null };
              nodes?: Array<SourceDiscussionComment | null>;
            };
          } | null;
        } = await octokit.graphql(REPLIES_QUERY, { id: comment.id, after: replyCursor });
        const replyPage = more?.node?.replies;
        replies.push(...(replyPage?.nodes ?? []).filter((r): r is SourceDiscussionComment => Boolean(r)));
        replyCursor = replyPage?.pageInfo?.hasNextPage ? replyPage.pageInfo.endCursor ?? null : null;
      }
      comments.push({ ...comment, replies: { nodes: replies } });
    }
    if (!page?.pageInfo?.hasNextPage || !page.pageInfo.endCursor) return comments;
    after = page.pageInfo.endCursor;
  }
}

function author(user: GitHubLogin | null | undefined): string {
  return `@${user?.login || "ghost"}`;
}

function onDate(at: string | null | undefined): string {
  const date = formatDateShort(at);
  return date ? ` (${date})` : "";
}

/** The first line of a comment, short, to say what a reply answers. */
function excerpt(body: string | null | undefined): string {
  const line = String(body ?? "")
    .split("\n")
    .map((l) => l.trim())
    .find((l) => l && !l.startsWith(">"));
  if (!line) return "";
  return line.length > 100 ? `${line.slice(0, 99)}…` : line;
}

/**
 * The title and body of the issue that mirrors one discussion. With
 * `answerUrl`, the address of the answer's comment on the mirror, the answer
 * line links to it, and says hidden which GitHub comment the link is for.
 */
export function renderDiscussionIssue(
  discussion: SourceDiscussion,
  answerUrl?: string | null
): { title: string; body: string } {
  const title = `[GH-DISCUSSION #${discussion.number}] ${discussion.title.trim()}`;
  const lines = [
    `Originally created by ${author(discussion.author)} on GitHub${onDate(discussion.createdAt)}.`,
    `Original GitHub discussion: ${discussion.url}`,
  ];
  if (discussion.category?.name) lines.push(`Category: ${discussion.category.name}`);
  const answer = discussion.answer;
  if (answer) {
    const by = `by ${author(answer.author)}${onDate(answer.createdAt)}`;
    lines.push(
      answerUrl && answer.databaseId
        ? `Answer: [the comment](${answerUrl}) ${by} <!-- gh-discussion-answer:${answer.databaseId} -->`
        : `Answer: the comment ${by}`
    );
  }
  if (discussion.locked) lines.push("Locked on GitHub.");
  const body = discussion.body?.trim() ? discussion.body : "No description provided.";
  return { title, body: `${lines.join("\n")}\n\n${body}` };
}

export interface DiscussionCommentEntry {
  id: number;
  body: string;
}

/**
 * What to post for a discussion's comments, oldest first, each reply right
 * after the comment it answers. Deleted comments are left out; their
 * replies stay and say whom they answered.
 */
export function buildDiscussionCommentEntries(comments: SourceDiscussionComment[]): DiscussionCommentEntry[] {
  const entries: DiscussionCommentEntry[] = [];
  const time = (value: string | null | undefined) => (value ? Date.parse(value) || 0 : 0);
  const sorted = [...comments].sort((a, b) => time(a.createdAt) - time(b.createdAt));
  for (const comment of sorted) {
    if (!comment.deletedAt) {
      entries.push({
        id: comment.databaseId,
        body: `<!-- gh-discussion-comment-id:${comment.databaseId} -->\n${author(comment.author)} commented on GitHub${onDate(comment.createdAt)}:\n\n${comment.body || "No text"}`,
      });
    }
    const replies = [...(comment.replies?.nodes ?? [])]
      .filter((reply): reply is SourceDiscussionComment => Boolean(reply) && !reply!.deletedAt)
      .sort((a, b) => time(a.createdAt) - time(b.createdAt));
    const about = comment.deletedAt ? "a deleted comment" : `${author(comment.author)}`;
    const quote = comment.deletedAt ? "" : excerpt(comment.body);
    for (const reply of replies) {
      entries.push({
        id: reply.databaseId,
        body: `<!-- gh-discussion-comment-id:${reply.databaseId} -->\n${author(reply.author)} replied to ${about} on GitHub${onDate(reply.createdAt)}:\n\n${quote ? `> ${quote}\n\n` : ""}${reply.body || "No text"}`,
      });
    }
  }
  return entries;
}

/**
 * The answer link an issue body already has for this GitHub comment, or null.
 * Only the lines before the discussion's own text are read, so text quoted in
 * the discussion cannot pose as one.
 */
export function answerLinkInBody(body: string | null | undefined, answerId: number): string | null {
  const header = String(body ?? "").replace(SYNCED_MARKER, "").split("\n\n")[0];
  for (const line of header.split("\n")) {
    const match = line.match(ANSWER_LINE);
    if (match && Number.parseInt(match[2], 10) === answerId) return match[1];
  }
  return null;
}

/** The ids of the discussion comments a list of Gitea comments already holds. */
export function mirroredDiscussionCommentIds(giteaComments: Array<{ body?: string | null }>): Set<number> {
  const ids = new Set<number>();
  for (const comment of giteaComments) {
    const match = String(comment?.body ?? "").match(COMMENT_MARKER);
    if (match) ids.add(Number.parseInt(match[1], 10));
  }
  return ids;
}

/** Said once per process at warn level; after that at debug. */
let warnedAboutAnonymous = false;

export interface DiscussionMirrorResult {
  listed: number;
  created: number;
  updated: number;
  comments: number;
  /** The cursor to store, or undefined to keep the old one. */
  cursor?: MetadataSyncCursor;
}

/**
 * Mirror the discussions of one GitHub repository as issues on its
 * destination. Throws when the destination cannot be read in full, so
 * nothing is created twice. When a discussion fails, the others still go
 * through and the cursor stays where it was. When GitHub's GraphQL limit
 * runs out, the pass stops there and the next sync goes on from it; the
 * rest of the repository's sync is not held up, since REST has its own limit.
 */
export async function mirrorDiscussionsToGitea({
  config,
  octokit,
  repository,
  giteaOwner,
  giteaRepoName,
  syncCursor,
  uploads,
}: {
  config: Partial<Config>;
  octokit: Octokit;
  repository: Repository;
  giteaOwner: string;
  giteaRepoName: string;
  syncCursor?: MetadataSyncCursor;
  /** Copies GitHub uploads into the mirror (#682); see issue-uploads.ts. */
  uploads?: UploadCopier;
}): Promise<DiscussionMirrorResult> {
  if (!config.giteaConfig?.url || !config.giteaConfig?.token) {
    throw new Error("Gitea config is required for mirroring discussions");
  }
  const result: DiscussionMirrorResult = { listed: 0, created: 0, updated: 0, comments: 0 };
  const [owner, repo] = repository.fullName.split("/");
  const limited = () =>
    console.debug(
      `[Discussions] ${repository.fullName}: GitHub's GraphQL limit is used up; discussions go on in a later sync`
    );

  if (await isAnonymousClient(octokit)) {
    (warnedAboutAnonymous ? console.debug : console.warn)(
      `[Discussions] Skipping ${repository.fullName}: GitHub only shows discussions to a signed-in token, and this source has none`
    );
    warnedAboutAnonymous = true;
    return result;
  }

  const plan = planMetadataPass(syncCursor);
  const startedAt = new Date();
  let discussions: SourceDiscussion[] | null;
  try {
    discussions = await listSourceDiscussions(
      octokit,
      owner,
      repo,
      plan.mode === "incremental" ? plan.since : undefined
    );
  } catch (error) {
    if (!isRateLimitError(error)) throw error;
    limited();
    return result;
  }
  const finished = (foundItems?: boolean) => advanceMetadataSyncCursor(syncCursor, plan.mode, startedAt, foundItems);
  if (discussions === null) {
    result.cursor = finished(false);
    return result;
  }
  result.listed = discussions.length;
  if (discussions.length === 0) {
    result.cursor = finished(plan.mode === "full" ? false : undefined);
    return result;
  }

  const token = decryptConfigTokens(config as Config).giteaConfig.token;
  const base = `${config.giteaConfig.url.replace(/\/+$/, "")}/api/v1/repos/${encodeURIComponent(giteaOwner)}/${encodeURIComponent(giteaRepoName)}`;
  const auth = { Authorization: `token ${token}` };

  // Read in full and with duplicates merged (#670), before the issues are
  // found by their label below.
  const labels = await loadDestinationLabels({ base, token, repository: `${giteaOwner}/${giteaRepoName}` });
  const labelId = (name: string, color: string, description = ""): Promise<number | null> =>
    labels.ensure(name, { color, description });
  // The label is how the issues are found again; without it every sync
  // would create them anew.
  const discussionLabelId = await labelId(DISCUSSION_LABEL, DISCUSSION_LABEL_COLOR, DISCUSSION_LABEL_DESCRIPTION);
  if (discussionLabelId === null) {
    throw new Error(`Could not create the "${DISCUSSION_LABEL}" label on ${giteaOwner}/${giteaRepoName}`);
  }

  // Only the labeled issues can be discussions. Without the full list a
  // missing issue would be created a second time, so stop instead.
  const listing = await listDestinationPages<GiteaIssue>({
    url: `${base}/issues`,
    token,
    query: { state: "all", type: "issues", labels: DISCUSSION_LABEL },
  });
  if (!listing.complete) {
    throw new Error(`Could not list the existing discussion issues of ${giteaOwner}/${giteaRepoName}`);
  }
  const existingByNumber = new Map<number, GiteaIssue>();
  for (const issue of listing.items) {
    const number = discussionNumberFromTitle(issue.title);
    if (number !== null && !existingByNumber.has(number)) existingByNumber.set(number, issue);
  }

  let failed = 0;
  let stoppedByLimit = false;
  // Oldest first, so new issues are numbered in the order GitHub has them.
  for (const discussion of [...discussions].sort((a, b) => a.number - b.number)) {
    try {
      const { title, body } = renderDiscussionIssue(discussion);
      const wantedLabels: number[] = [discussionLabelId];
      if (discussion.category?.name) {
        const id = await labelId(`category: ${discussion.category.name}`, CATEGORY_LABEL_COLOR);
        if (id) wantedLabels.push(id);
      }
      for (const label of discussion.labels?.nodes ?? []) {
        if (!label?.name) continue;
        const id = await labelId(label.name, label.color ? `#${label.color.replace(/^#/, "")}` : "#ededed");
        if (id && !wantedLabels.includes(id)) wantedLabels.push(id);
      }
      const closed = Boolean(discussion.closed);

      // Comments are read only while the issue does not say they are copied
      // as of this version of the discussion, so a pass that stopped part way
      // goes on where it was instead of reading everything again.
      let issue = existingByNumber.get(discussion.number);
      const needsComments =
        (discussion.comments?.totalCount ?? 1) > 0 && discussionSyncedAt(issue?.body) !== discussion.updatedAt;

      const newIssue = !issue;
      if (!issue) {
        // Marked only once its comments are in, in case they fail.
        const createdBody = needsComments ? body : markDiscussionSynced(body, discussion.updatedAt);
        const created = await httpPost<GiteaIssue>(
          `${base}/issues`,
          { title, body: createdBody, labels: wantedLabels, closed },
          auth
        );
        issue = { ...created.data, title, body: createdBody, labels: wantedLabels.map((id) => ({ id })) };
        result.created++;
      }

      // Where each copied comment is on the mirror, for the answer's link.
      const commentUrls = new Map<number, string>();
      let commentsListed = newIssue;
      const listMirroredComments = async () => {
        const existing = await listDestinationPages<{ body?: string | null; html_url?: string | null }>({
          url: `${base}/issues/${issue!.number}/comments`,
          token,
        });
        commentsListed = true;
        for (const item of existing.items) {
          const match = String(item?.body ?? "").match(COMMENT_MARKER);
          if (match && item.html_url) commentUrls.set(Number.parseInt(match[1], 10), item.html_url);
        }
        return existing;
      };

      if (needsComments) {
        const entries = buildDiscussionCommentEntries(await listDiscussionComments(octokit, discussion.id));
        if (entries.length > 0) {
          let posted = new Set<number>();
          if (!newIssue) {
            const existing = await listMirroredComments();
            if (!existing.complete) throw new Error("could not list the comments already in Gitea");
            posted = mirroredDiscussionCommentIds(existing.items);
          }
          for (const entry of entries) {
            if (posted.has(entry.id)) continue;
            const created = await httpPost<{ html_url?: string | null }>(
              `${base}/issues/${issue.number}/comments`,
              { body: entry.body },
              auth
            );
            if (created.data?.html_url) commentUrls.set(entry.id, created.data.html_url);
            posted.add(entry.id);
            result.comments++;
          }
        }
      }

      // The answer links to its comment on the mirror (#683): one copied or
      // listed above, else the link the issue already has for this answer,
      // else the comments are listed once to find it.
      const answerId = discussion.answer?.databaseId ?? null;
      let answerUrl: string | null = null;
      if (answerId) {
        answerUrl = commentUrls.get(answerId) ?? answerLinkInBody(issue.body, answerId);
        if (!answerUrl && !commentsListed) {
          await listMirroredComments();
          answerUrl = commentUrls.get(answerId) ?? null;
        }
      }
      const syncedBody = markDiscussionSynced(renderDiscussionIssue(discussion, answerUrl).body, discussion.updatedAt);
      // Uploads already copied link to their copies (#682); a new issue gets
      // its uploads from the sweep after the passes.
      const wantedBody =
        uploads && !newIssue
          ? await uploads.rewrite(syncedBody, { kind: "issue", number: issue.number, assets: issue.assets })
          : syncedBody;
      const patch: Record<string, unknown> = {};
      if (issue.title !== title) patch.title = title;
      if ((issue.body ?? "") !== wantedBody) patch.body = wantedBody;
      // Gitea may leave `closed` out on create, so a new issue is checked too.
      if ((issue.state === "closed") !== closed) patch.state = closed ? "closed" : "open";
      if (Object.keys(patch).length > 0) {
        await httpPatch(`${base}/issues/${issue.number}`, patch, auth);
        if (!newIssue) result.updated++;
      }
      const have = (issue.labels ?? []).map((label) => label.id).sort((a, b) => a - b).join(",");
      if (have !== [...wantedLabels].sort((a, b) => a - b).join(",")) {
        await httpPut(`${base}/issues/${issue.number}/labels`, { labels: wantedLabels }, auth);
      }
    } catch (error) {
      failed++;
      if (isRateLimitError(error)) {
        stoppedByLimit = true;
        limited();
        break;
      }
      console.warn(
        `[Discussions] Could not mirror discussion #${discussion.number} of ${repository.fullName}: ${
          error instanceof Error ? error.message : String(error)
        }; the next sync tries again`
      );
    }
  }

  // Shown at info only when something was written (#603).
  (result.created + result.updated + result.comments > 0 ? console.log : console.debug)(
    `[Discussions] ${repository.fullName}: ${result.listed} listed, ${result.created} created, ${result.updated} updated, ${result.comments} comment(s) copied` +
      (failed > 0 && !stoppedByLimit ? `, ${failed} failed` : "") +
      (stoppedByLimit ? ", stopped at GitHub's GraphQL limit" : "")
  );
  if (failed === 0) result.cursor = finished(true);
  return result;
}

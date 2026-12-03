/**
 * Comments, reviews and review comments of a pull request, written to the
 * Gitea issue the pull request is mirrored as (#630).
 *
 * Gitea posts every comment as the token's user, so each one starts with
 * who wrote it on GitHub and when, like mirrored issue comments do, and
 * carries a hidden marker with its GitHub id so a later sync never posts it
 * twice:
 *
 * - comments on the conversation: `<!-- gh-comment-id:N -->`, the same
 *   marker as issue comments (GitHub numbers both alike);
 * - reviews: `<!-- gh-review-id:N -->`, posted when they approve, request
 *   changes, were dismissed, or have text;
 * - comments on lines of code: `<!-- gh-review-comment-id:N -->`, with the
 *   file and line linked in the mirror and the last lines of the diff they
 *   were made on, so they still make sense when that commit is not in the
 *   mirror.
 *
 * This module only shapes the text; the pull request pass fetches and posts.
 */

import { formatDateShort } from "./utils";

/** The fields used from a GitHub user. */
interface GitHubUser {
  login?: string | null;
}

/** A conversation comment or a review, as the timeline endpoint lists them. */
export interface TimelineEvent {
  event?: string | null;
  id?: number | null;
  user?: GitHubUser | null;
  body?: string | null;
  created_at?: string | null;
  submitted_at?: string | null;
  /** Reviews only: approved, changes_requested, commented, dismissed, pending. */
  state?: string | null;
}

/** A comment on a line or a file of a pull request's diff. */
export interface ReviewComment {
  id: number;
  pull_request_review_id?: number | null;
  in_reply_to_id?: number | null;
  user?: GitHubUser | null;
  body?: string | null;
  created_at?: string | null;
  path?: string | null;
  diff_hunk?: string | null;
  line?: number | null;
  start_line?: number | null;
  original_line?: number | null;
  original_start_line?: number | null;
  side?: string | null;
  commit_id?: string | null;
  original_commit_id?: string | null;
  subject_type?: string | null;
  /** `https://api.github.com/repos/{owner}/{repo}/pulls/{number}`. */
  pull_request_url?: string | null;
}

/** Where the mirror lives, for links to files and lines in it. */
export interface MirrorLocation {
  /** Gitea's web address, such as `https://git.example.com`. */
  giteaUrl: string;
  owner: string;
  repo: string;
}

export interface PullRequestCommentEntry {
  /** `comment:N`, `review:N` or `review-comment:N`. */
  key: string;
  body: string;
}

/** How many lines of the diff a comment on a single line keeps. */
const DIFF_LINES_KEPT = 6;
/** The most diff lines any comment keeps, for one on a long range. */
const DIFF_LINES_MAX = 20;

/**
 * The marker this module writes, which always opens the comment. Only that
 * one counts: a copied comment whose GitHub text quotes another comment's
 * marker must not make that other comment look copied already.
 */
const LEADING_MARKER = /^<!--\s*gh-(comment|review|review-comment)-id:(\d+)\s*-->/i;

/** The keys of the GitHub comments a list of Gitea comments already holds. */
export function mirroredCommentKeys(giteaComments: Array<{ body?: string | null }>): Set<string> {
  const keys = new Set<string>();
  for (const comment of giteaComments) {
    const match = String(comment?.body ?? "").match(LEADING_MARKER);
    if (match) keys.add(`${match[1].toLowerCase()}:${match[2]}`);
  }
  return keys;
}

/** The pull request number a review comment belongs to, from its API link. */
export function reviewCommentPullNumber(comment: ReviewComment): number | null {
  const match = String(comment.pull_request_url ?? "").match(/\/pulls\/(\d+)$/);
  return match ? Number.parseInt(match[1], 10) : null;
}

function author(user: GitHubUser | null | undefined): string {
  return `@${user?.login || "unknown"}`;
}

function onDate(at: string | null | undefined): string {
  const date = formatDateShort(at ?? undefined);
  return date ? ` (${date})` : "";
}

const REVIEW_VERBS: Record<string, string> = {
  approved: "approved these changes",
  changes_requested: "requested changes",
  commented: "reviewed",
  dismissed: "reviewed (review dismissed)",
};

/** Whether a review is worth its own comment: a verdict, or some text. */
function reviewIsShown(event: TimelineEvent): boolean {
  const state = String(event.state ?? "").toLowerCase();
  if (state === "pending" || !REVIEW_VERBS[state]) return false;
  return state !== "commented" || Boolean(event.body?.trim());
}

/** A code fence longer than any run of backticks in the text. */
function fenceFor(text: string): string {
  const longest = Math.max(0, ...[...text.matchAll(/`+/g)].map((m) => m[0].length));
  return "`".repeat(Math.max(3, longest + 1));
}

function encodePath(path: string): string {
  return path.split("/").map(encodeURIComponent).join("/");
}

/** The file and lines a review comment is on, linked in the mirror when it can be. */
function describeLocation(comment: ReviewComment, mirror: MirrorLocation): string {
  const path = comment.path || "a file";
  const outdated = comment.line == null && comment.original_line != null;
  const line = comment.line ?? comment.original_line ?? null;
  const startLine = comment.line != null ? comment.start_line : comment.original_start_line;
  const commit = outdated ? comment.original_commit_id : comment.commit_id;
  const onFile = comment.subject_type === "file" || line == null;
  const range = !onFile && startLine && startLine !== line ? `lines ${startLine} to ${line}` : `line ${line}`;
  // Lines on the left side are in the old version of the file, which is
  // not at the comment's commit, so only the right side gets a link.
  const linkable = Boolean(commit && comment.path) && (onFile || comment.side !== "LEFT");
  const anchor = onFile ? "" : startLine && startLine !== line ? `#L${startLine}-L${line}` : `#L${line}`;
  const text = onFile
    ? `\`${path}\``
    : `\`${path}\` ${comment.side === "LEFT" ? `removed ${range}` : range}`;
  const where = linkable
    ? `[${text}](${mirror.giteaUrl.replace(/\/+$/, "")}/${encodeURIComponent(mirror.owner)}/${encodeURIComponent(mirror.repo)}/src/commit/${commit}/${encodePath(comment.path!)}${anchor})`
    : text;
  return outdated ? `${where} in an earlier version` : where;
}

/** The last lines of the diff a comment was made on. */
function diffExcerpt(comment: ReviewComment): string {
  const hunk = String(comment.diff_hunk ?? "").replace(/\s+$/, "");
  if (!hunk || comment.subject_type === "file") return "";
  const line = comment.line ?? comment.original_line;
  const start = comment.line != null ? comment.start_line : comment.original_start_line;
  const span = line && start && start < line ? line - start + 1 : 1;
  const keep = Math.min(DIFF_LINES_MAX, Math.max(DIFF_LINES_KEPT, span));
  const lines = hunk.split("\n");
  const kept = lines.length > keep ? lines.slice(-keep) : lines;
  const text = kept.join("\n");
  const fence = fenceFor(text);
  return `${fence}diff\n${text}\n${fence}\n\n`;
}

/**
 * Everything to post for one pull request, oldest first. A review's line
 * comments follow the review, in the order they were written, as GitHub
 * shows them; a reply goes where its own (hidden, empty) review was
 * submitted. Bodies that GitHub left empty read "No text".
 */
export function buildPullRequestCommentEntries({
  timeline,
  reviewComments,
  mirror,
}: {
  timeline: TimelineEvent[];
  reviewComments: ReviewComment[];
  mirror: MirrorLocation;
}): PullRequestCommentEntry[] {
  type Sortable = PullRequestCommentEntry & { at: number; group: number; created: number; id: number };
  const time = (value: string | null | undefined) => {
    const ms = value ? Date.parse(value) : NaN;
    return Number.isFinite(ms) ? ms : 0;
  };
  const entries: Sortable[] = [];
  const reviewSubmitted = new Map<number, number>();

  for (const event of timeline) {
    if (typeof event?.id !== "number") continue;
    if (event.event === "commented") {
      const at = time(event.created_at);
      entries.push({
        key: `comment:${event.id}`,
        body: `<!-- gh-comment-id:${event.id} -->\n${author(event.user)} commented on GitHub${onDate(event.created_at)}:\n\n${event.body || "No text"}`,
        at,
        group: 0,
        created: at,
        id: event.id,
      });
    } else if (event.event === "reviewed") {
      const at = time(event.submitted_at);
      reviewSubmitted.set(event.id, at);
      if (!reviewIsShown(event)) continue;
      const verb = REVIEW_VERBS[String(event.state).toLowerCase()];
      const text = event.body?.trim() ? `:\n\n${event.body}` : ".";
      entries.push({
        key: `review:${event.id}`,
        body: `<!-- gh-review-id:${event.id} -->\n${author(event.user)} ${verb} on GitHub${onDate(event.submitted_at)}${text}`,
        at,
        group: 0,
        created: at,
        id: event.id,
      });
    }
  }

  for (const comment of reviewComments) {
    if (typeof comment?.id !== "number") continue;
    const created = time(comment.created_at);
    const submitted =
      comment.pull_request_review_id != null ? reviewSubmitted.get(comment.pull_request_review_id) : undefined;
    const reply = comment.in_reply_to_id != null;
    const where = describeLocation(comment, mirror);
    const header = `${author(comment.user)} ${reply ? "replied" : "commented"} on ${where} on GitHub${onDate(comment.created_at)}:`;
    // A reply sits under the comment that shows the diff already.
    const excerpt = reply ? "" : diffExcerpt(comment);
    entries.push({
      key: `review-comment:${comment.id}`,
      body: `<!-- gh-review-comment-id:${comment.id} -->\n${header}\n\n${excerpt}${comment.body || "No text"}`,
      at: submitted ?? created,
      group: 1,
      created,
      id: comment.id,
    });
  }

  entries.sort((a, b) => a.at - b.at || a.group - b.group || a.created - b.created || a.id - b.id);
  return entries.map(({ key, body }) => ({ key, body }));
}

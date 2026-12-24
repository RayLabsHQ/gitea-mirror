/**
 * Issues, pull requests, labels and milestones from a Gitea or Forgejo source
 * (#720), for the passes in gitea.ts that copy them to the destination.
 *
 * Those passes were written for GitHub and call Octokit. This client answers
 * the calls they make (`paginate` and the dozen REST methods below) from the
 * source's own API, in GitHub's shapes, so the passes run unchanged. It has no
 * GraphQL, so the passes read everything through these methods.
 *
 * Where the two APIs differ:
 *
 * - Lists page with `limit`, 50 at most, and come newest first. They are read
 *   whole and sorted the way GitHub's `sort` and `direction` ask.
 * - Pull requests are listed through the issues endpoint, which supports
 *   `since` and which some instances answer while /pulls is behind a bot
 *   check. That listing has no branches: the pass reads each pull request
 *   anyway, and takes them from there.
 * - A pull request's conversation is its comments and its reviews, without
 *   review requests. Line comments are listed per review; a comment on a
 *   line that already has one is a reply to the first.
 * - Commits come newest first and are put oldest first, as GitHub lists them.
 * - Changed files say "changed" for modified and "deleted" for removed.
 * - Forgejo fails with a 500 to list the changed files of a pull request
 *   whose head repository was deleted, and Gitea did before 1.23.8 (#727).
 *   They are then read from the pull request's diff, and its commits, should
 *   they fail too, from a comparison of its merge base and head.
 * - Texts link uploads by path (`/attachments/<uuid>`). The links are made
 *   full links to the source, so they keep working in the mirror, and the
 *   files of an issue or comment that its text does not link are listed at
 *   the end, since the source shows them under it.
 */
import type { Octokit } from "@octokit/rest";
import { DiffFileCounter } from "./diff-files";
import { SourceApiError, SourceTooLargeError, sourceFetch, sourceFetchText, withQuery } from "./http";
import { SOURCE_PAGE_TIMEOUT_MS, giteaPageSize, readPage } from "@/lib/gitea-page-size";
import {
  byTime,
  isoTime,
  type IssueCommentsReader,
  listEndpoint,
  markdownText,
  metadataClient,
  type Params,
  type Query,
} from "./metadata-client";
import type { SourceConnection } from "./types";

export { metadataSourceName } from "./metadata-client";

/** Gitea caps page size at MAX_RESPONSE_ITEMS, 50 by default. */
const PAGE_SIZE = 50;
const MAX_PAGES = 1000;
/** Pull requests whose reviews are kept from the conversation call for the line comments call. */
const REVIEW_CACHE_SIZE = 32;
/** Server errors a read with a fallback handles itself, so they are logged at debug. */
const SERVER_ERRORS = [500, 502, 503, 504];
/** The largest diff read in place of a pull request's changed files list. */
const MAX_DIFF_BYTES = 64_000_000;

interface GiteaUser {
  login?: string;
  html_url?: string;
}

interface GiteaAsset {
  uuid?: string;
  name?: string;
  browser_download_url?: string;
}

interface GiteaLabel {
  name: string;
  color?: string;
  description?: string;
}

interface GiteaMilestone {
  id: number;
  title: string;
  description?: string;
  state?: string;
  due_on?: string | null;
  closed_at?: string | null;
  created_at?: string;
  updated_at?: string;
}

interface GiteaIssue {
  number: number;
  title: string;
  body?: string | null;
  state: string;
  html_url: string;
  user?: GiteaUser | null;
  original_author?: string;
  labels?: GiteaLabel[] | null;
  milestone?: GiteaMilestone | null;
  assignees?: GiteaUser[] | null;
  comments?: number;
  created_at: string;
  updated_at: string;
  closed_at?: string | null;
  pull_request?: { merged?: boolean; merged_at?: string | null; draft?: boolean; html_url?: string } | null;
  assets?: GiteaAsset[] | null;
}

interface GiteaComment {
  id: number;
  body?: string | null;
  html_url?: string;
  user?: GiteaUser | null;
  original_author?: string;
  created_at: string;
  updated_at?: string;
  assets?: GiteaAsset[] | null;
}

interface GiteaReview {
  id: number;
  user?: GiteaUser | null;
  body?: string | null;
  state?: string;
  submitted_at?: string;
  dismissed?: boolean;
  comments_count?: number;
}

interface GiteaReviewComment {
  id: number;
  body?: string | null;
  user?: GiteaUser | null;
  path?: string;
  diff_hunk?: string;
  position?: number;
  original_position?: number;
  commit_id?: string;
  original_commit_id?: string;
  created_at: string;
  pull_request_review_id?: number;
}

interface GiteaBranch {
  label?: string;
  ref?: string;
  sha?: string;
}

interface GiteaPullRequest {
  number: number;
  title: string;
  body?: string | null;
  html_url: string;
  state: string;
  draft?: boolean;
  user?: GiteaUser | null;
  merged?: boolean;
  merged_at?: string | null;
  merged_by?: GiteaUser | null;
  head?: GiteaBranch | null;
  base?: GiteaBranch | null;
  merge_base?: string;
  labels?: GiteaLabel[] | null;
  milestone?: GiteaMilestone | null;
  additions?: number;
  deletions?: number;
  changed_files?: number;
  review_comments?: number;
  comments?: number;
  created_at: string;
  updated_at: string;
  closed_at?: string | null;
}

interface GiteaCommit {
  sha: string;
  html_url: string;
  commit?: { message?: string };
}

interface GiteaChangedFile {
  filename: string;
  previous_filename?: string;
  status?: string;
  additions?: number;
  deletions?: number;
  changes?: number;
}

const UUID = String.raw`[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}`;
/** An upload linked by path, as Gitea and Forgejo write a pasted file. */
const ATTACHMENT_PATH = new RegExp(String.raw`(^|[\s("'=])(\/(?:[\w.~-]+\/)*attachments\/${UUID})`, "gi");

/**
 * A text from the source with its upload links made full links, and the
 * files the text does not link listed at the end. Null stays null when there
 * is nothing to list.
 */
export function sourceText(
  body: string | null | undefined,
  origin: string,
  assets?: GiteaAsset[] | null
): string | null {
  const text = typeof body === "string" ? body.replace(ATTACHMENT_PATH, (_m, lead: string, path: string) => `${lead}${origin}${path}`) : "";
  const lower = text.toLowerCase();
  const unlinked = (assets ?? []).filter(
    (asset) => asset?.uuid && asset.browser_download_url && !lower.includes(asset.uuid.toLowerCase())
  );
  if (unlinked.length === 0) return typeof body === "string" ? text : null;
  const list = unlinked
    .map((asset) => `- [${markdownText(asset.name || asset.uuid!)}](${asset.browser_download_url})`)
    .join("\n");
  return `${text}${text.trim() ? "\n\n" : ""}**Attachments**\n\n${list}`;
}

const REVIEW_STATES: Record<string, string> = {
  APPROVED: "approved",
  REQUEST_CHANGES: "changes_requested",
  COMMENT: "commented",
  PENDING: "pending",
};

const FILE_STATUSES: Record<string, string> = { changed: "modified", deleted: "removed" };

/**
 * Forgejo and Gitea refuse a token that lacks the scope a route needs, even
 * on a public repository. Issues, labels and milestones need read:issue,
 * which tokens made for importing repositories often do not have.
 */
function missingScope(error: unknown, host: string): SourceApiError | null {
  if (!(error instanceof SourceApiError) || error.status !== 403) return null;
  const scopes = error.body?.match(/required scope\(s\): \[([^\]]+)\]/)?.[1]?.trim();
  if (!scopes) return null;
  const needed = scopes.split(/\s+/).join(" or ");
  const reason = /issue/.test(scopes) ? "to read issues, labels and milestones, even for public repositories" : "for this request";
  return new SourceApiError(
    `The token saved for ${host} does not have the ${needed} scope, which ${host} requires ${reason}. ` +
      `Add ${needed} to a new token on ${host} and save it on the source.`,
    403,
    error.url,
    error.body
  );
}

/**
 * The error GitHub answers when it cannot make a pull request's diff, which
 * the pull request pass takes as a final answer rather than a gap to retry
 * (isDiffNotAvailable in gitea.ts).
 */
function diffNotAvailable(message: string): Error {
  return Object.assign(new Error(message), {
    status: 422,
    response: { data: { errors: [{ resource: "PullRequest", field: "diff", code: "not_available" }] } },
  });
}

class MetadataReader {
  readonly origin: string;
  private readonly apiRoot: string;
  private readonly reviews = new Map<string, Promise<GiteaReview[]>>();

  constructor(private readonly connection: SourceConnection) {
    this.origin = new URL(connection.url).origin;
    this.apiRoot = `${connection.url.replace(/\/+$/, "")}/api/v1`;
  }

  private headers(): Record<string, string> {
    const token = this.connection.token.trim();
    return token ? { Authorization: `token ${token}` } : {};
  }

  repoPath(params: Params): string {
    return `/repos/${encodeURIComponent(String(params.owner))}/${encodeURIComponent(String(params.repo))}`;
  }

  async get<T>(path: string, query: Query = {}, quietStatuses?: number[], page?: boolean) {
    const url = withQuery(`${this.apiRoot}${path}`, query);
    const read = () =>
      sourceFetch<T>(url, { headers: this.headers(), quietStatuses, ...(page ? { timeoutMs: SOURCE_PAGE_TIMEOUT_MS } : {}) });
    try {
      return await (page ? readPage(read, `page ${query.page} of ${this.apiRoot}${path}`, quietStatuses) : read());
    } catch (error) {
      throw missingScope(error, new URL(this.origin).host) ?? error;
    }
  }

  /**
   * A pull request's changed files from its diff, for when the files
   * endpoint failed with `failure` (#727). A diff that cannot be read either
   * leaves that failure to retry; one too large to read is said to be not
   * available, as GitHub says of a diff it cannot make, so it is not tried
   * again every sync.
   */
  async filesFromDiff(pullPath: string, failure: SourceApiError) {
    const counter = new DiffFileCounter();
    try {
      await sourceFetchText(`${this.apiRoot}${pullPath}.diff`, {
        headers: this.headers(),
        maxBytes: MAX_DIFF_BYTES,
        timeoutMs: 5 * 60_000,
        onText: (text) => counter.push(text),
      });
    } catch (error) {
      if (error instanceof SourceTooLargeError) {
        throw diffNotAvailable(`${failure.message}, and its diff is larger than ${MAX_DIFF_BYTES / 1_000_000} MB`);
      }
      console.debug(
        `[Metadata] Could not read ${pullPath}.diff either: ${error instanceof Error ? error.message : String(error)}`
      );
      throw failure;
    }
    console.debug(`[Metadata] Read the changed files of ${pullPath} from its diff (the files list failed with ${failure.status})`);
    return counter.end();
  }

  /**
   * A pull request's commits from a comparison of its merge base and head,
   * for when the commits endpoint failed with `failure`, which Forgejo does
   * when the base branch of an unmerged pull request is gone. Newest first,
   * as the commits endpoint lists them.
   */
  async commitsFromCompare(pullPath: string, repoPath: string, failure: SourceApiError): Promise<GiteaCommit[]> {
    try {
      const { data: pull } = await this.get<GiteaPullRequest>(pullPath);
      const base = pull.merge_base;
      const head = pull.head?.sha;
      if (!base || !head) throw failure;
      const { data } = await this.get<{ commits?: GiteaCommit[] }>(
        `${repoPath}/compare/${encodeURIComponent(base)}...${encodeURIComponent(head)}`,
        { files: false, verification: false }
      );
      if (!Array.isArray(data?.commits)) throw failure;
      console.debug(`[Metadata] Read the commits of ${pullPath} from a comparison (the commits list failed with ${failure.status})`);
      return data.commits;
    } catch (error) {
      if (error !== failure) {
        console.debug(`[Metadata] Could not compare the commits of ${pullPath} either: ${error instanceof Error ? error.message : String(error)}`);
      }
      throw failure;
    }
  }

  /** Items per page, as large as the server allows (#784). */
  pageSize(): Promise<number> {
    return giteaPageSize(`${this.apiRoot}/settings/api`, (settings) =>
      sourceFetch(settings, { headers: this.headers(), quietStatuses: [404] }).then(({ data }) => data)
    );
  }

  /** How many items a list holds, from X-Total-Count; undefined when the server does not say. */
  async total(path: string, query: Query = {}): Promise<number | undefined> {
    const { response } = await this.get<unknown>(path, { ...query, limit: 1, page: 1 });
    const total = Number(response.headers.get("x-total-count") ?? Number.NaN);
    return Number.isFinite(total) ? total : undefined;
  }

  /**
   * Every page of a list, or the first `maxItems` items, handed to `visit`
   * as each page is read. Returns how many items were read.
   */
  async each<T>(
    path: string,
    query: Query,
    visit: (page: T[]) => void,
    maxItems?: number,
    quietStatuses?: number[]
  ): Promise<number> {
    let count = 0;
    let previousFirst: unknown;
    const serverPage = await this.pageSize();
    // The same size for every page: the server finds page N at (N - 1) * size,
    // so a smaller last page would start inside the pages already read.
    const limit = maxItems === undefined ? serverPage : Math.min(serverPage, maxItems);
    for (let page = 1; page <= MAX_PAGES; page += 1) {
      const { data, response } = await this.get<T[]>(path, { ...query, limit, page }, quietStatuses, true);
      if (!Array.isArray(data) || data.length === 0) break;
      // Some lists, like an issue's comments, ignore paging and answer
      // everything every time.
      const first = (data[0] as { id?: unknown })?.id;
      if (page > 1 && first !== undefined && first === previousFirst) break;
      previousFirst = first;
      visit(maxItems === undefined ? data : data.slice(0, maxItems - count));
      count += data.length;
      const total = Number(response.headers.get("x-total-count") ?? Number.NaN);
      if (maxItems !== undefined && count >= maxItems) break;
      if (Number.isFinite(total) ? count >= total : data.length < limit) break;
    }
    return maxItems === undefined ? count : Math.min(count, maxItems);
  }

  /** Every page of a list, or the first `maxItems` items. */
  async list<T>(path: string, query: Query = {}, maxItems?: number, quietStatuses?: number[]): Promise<T[]> {
    const items: T[] = [];
    await this.each<T>(path, query, (page) => items.push(...page), maxItems, quietStatuses);
    return items;
  }

  user(user: GiteaUser | null | undefined, originalAuthor?: string) {
    const login = originalAuthor?.trim() || user?.login || "ghost";
    return { login, html_url: user?.html_url || `${this.origin}/${encodeURIComponent(login)}` };
  }

  labels(labels: GiteaLabel[] | null | undefined) {
    return (labels ?? []).map((label) => ({
      name: label.name,
      color: String(label.color ?? "").replace(/^#/, ""),
      description: label.description ?? null,
    }));
  }

  milestone(milestone: GiteaMilestone | null | undefined) {
    if (!milestone?.title) return null;
    return {
      number: milestone.id,
      title: milestone.title,
      description: milestone.description ?? null,
      state: milestone.state === "closed" ? "closed" : "open",
      due_on: isoTime(milestone.due_on),
      closed_at: isoTime(milestone.closed_at),
      created_at: isoTime(milestone.created_at),
      updated_at: isoTime(milestone.updated_at),
    };
  }

  issue(issue: GiteaIssue) {
    return {
      number: issue.number,
      title: issue.title,
      body: sourceText(issue.body, this.origin, issue.assets),
      state: issue.state === "closed" ? "closed" : "open",
      html_url: issue.html_url,
      user: this.user(issue.user, issue.original_author),
      labels: this.labels(issue.labels),
      milestone: this.milestone(issue.milestone),
      assignees: (issue.assignees ?? []).map((assignee) => ({ login: assignee.login ?? "ghost" })),
      comments: issue.comments ?? 0,
      created_at: isoTime(issue.created_at),
      updated_at: isoTime(issue.updated_at),
      closed_at: isoTime(issue.closed_at),
      ...(issue.pull_request
        ? {
            pull_request: {
              html_url: issue.pull_request.html_url ?? issue.html_url,
              merged_at: issue.pull_request.merged ? isoTime(issue.pull_request.merged_at) : null,
            },
          }
        : {}),
    };
  }

  /** A pull request as the issues endpoint lists it: no branches, which the pass reads from the pull request. */
  listedPullRequest(issue: GiteaIssue) {
    const mapped = this.issue(issue);
    return {
      number: mapped.number,
      title: mapped.title,
      body: mapped.body,
      state: mapped.state,
      html_url: mapped.pull_request?.html_url ?? mapped.html_url,
      user: mapped.user,
      labels: mapped.labels,
      milestone: mapped.milestone,
      draft: Boolean(issue.pull_request?.draft),
      created_at: mapped.created_at,
      updated_at: mapped.updated_at,
      closed_at: mapped.closed_at,
      merged_at: mapped.pull_request?.merged_at ?? null,
    };
  }

  comment(comment: GiteaComment) {
    return {
      id: comment.id,
      body: sourceText(comment.body, this.origin, comment.assets),
      html_url: comment.html_url,
      user: this.user(comment.user, comment.original_author),
      created_at: isoTime(comment.created_at),
      updated_at: isoTime(comment.updated_at),
    };
  }

  /** Branch names: a deleted branch's ref is `refs/pull/N/head`, and its label keeps the name. */
  branch(branch: GiteaBranch | null | undefined) {
    const ref = branch?.ref ?? "";
    return { ref: ref.startsWith("refs/") && branch?.label ? branch.label : ref };
  }

  pullRequest(pr: GiteaPullRequest) {
    return {
      number: pr.number,
      title: pr.title,
      body: sourceText(pr.body, this.origin),
      html_url: pr.html_url,
      state: pr.state === "closed" ? "closed" : "open",
      draft: Boolean(pr.draft),
      created_at: isoTime(pr.created_at),
      updated_at: isoTime(pr.updated_at),
      closed_at: isoTime(pr.closed_at),
      merged_at: pr.merged ? isoTime(pr.merged_at) : null,
      merged: Boolean(pr.merged),
      user: this.user(pr.user),
      merged_by: pr.merged_by ? this.user(pr.merged_by) : null,
      head: this.branch(pr.head),
      base: this.branch(pr.base),
      labels: this.labels(pr.labels),
      milestone: this.milestone(pr.milestone),
      additions: pr.additions ?? 0,
      deletions: pr.deletions ?? 0,
      changed_files: pr.changed_files ?? 0,
      comments: pr.comments ?? 0,
      ...(typeof pr.review_comments === "number" ? { review_comments: pr.review_comments } : {}),
    };
  }

  /** A pull request's reviews, without review requests, kept for the line comments call that follows. */
  reviewsOf(params: Params, number: number): Promise<GiteaReview[]> {
    const key = `${this.repoPath(params)}#${number}`;
    let reviews = this.reviews.get(key);
    if (!reviews) {
      reviews = this.list<GiteaReview>(`${this.repoPath(params)}/pulls/${number}/reviews`).then((all) =>
        all.filter((review) => review.state !== "REQUEST_REVIEW")
      );
      reviews.catch(() => this.reviews.delete(key));
      this.reviews.set(key, reviews);
      if (this.reviews.size > REVIEW_CACHE_SIZE) this.reviews.delete(this.reviews.keys().next().value!);
    }
    return reviews;
  }
}

/**
 * An Octokit stand-in for one Gitea or Forgejo source, with the members the
 * issue, pull request, label and milestone passes use.
 */
export function createGiteaMetadataClient(connection: SourceConnection): Octokit {
  const reader = new MetadataReader(connection);

  const at = (event: { created_at?: string | null; submitted_at?: string | null }) =>
    Date.parse(event.created_at ?? event.submitted_at ?? "") || 0;

  const timeline = async (params: Params) => {
    const number = Number(params.issue_number);
    const [comments, reviews] = await Promise.all([
      reader.list<GiteaComment>(`${reader.repoPath(params)}/issues/${number}/comments`),
      reader.reviewsOf(params, number),
    ]);
    return [
      ...comments.map((comment) => ({ event: "commented", ...reader.comment(comment) })),
      ...reviews.map((review) => ({
        event: "reviewed",
        id: review.id,
        user: reader.user(review.user),
        body: sourceText(review.body, reader.origin),
        submitted_at: isoTime(review.submitted_at),
        state: review.dismissed ? "dismissed" : (REVIEW_STATES[String(review.state)] ?? String(review.state ?? "").toLowerCase()),
      })),
    ].sort((a, b) => at(a) - at(b));
  };

  const reviewComments = async (params: Params) => {
    const number = Number(params.pull_number);
    const reviews = await reader.reviewsOf(params, number);
    const lists = await Promise.all(
      reviews
        .filter((review) => (review.comments_count ?? 1) > 0)
        .map((review) =>
          reader
            .get<GiteaReviewComment[]>(`${reader.repoPath(params)}/pulls/${number}/reviews/${review.id}/comments`)
            .then(({ data }) => (Array.isArray(data) ? data.map((comment) => ({ ...comment, pull_request_review_id: comment.pull_request_review_id ?? review.id })) : []))
        )
    );
    const comments = lists.flat().sort(byTime("created_at", "asc"));
    // Gitea threads comments by the line they are on.
    const threads = new Map<string, number>();
    return comments.map((comment) => {
      const right = (comment.position ?? 0) > 0;
      const line = right ? comment.position! : (comment.original_position ?? 0) > 0 ? comment.original_position! : null;
      const side = right ? "RIGHT" : "LEFT";
      const thread = `${comment.path}\u0000${side}\u0000${line}`;
      const root = threads.get(thread);
      if (root === undefined) threads.set(thread, comment.id);
      return {
        id: comment.id,
        pull_request_review_id: comment.pull_request_review_id ?? null,
        in_reply_to_id: root ?? null,
        user: reader.user(comment.user),
        body: sourceText(comment.body, reader.origin),
        created_at: isoTime(comment.created_at),
        path: comment.path ?? null,
        diff_hunk: comment.diff_hunk ?? null,
        line,
        side,
        commit_id: comment.commit_id || null,
        original_commit_id: comment.original_commit_id || null,
        subject_type: line === null ? "file" : "line",
      };
    });
  };

  /** The oldest `count` commits, oldest first, as GitHub lists them. */
  const oldestCommits = async (params: Params) => {
    const count = Math.max(1, Math.min(PAGE_SIZE, Number(params.per_page) || 30));
    const pullPath = `${reader.repoPath(params)}/pulls/${Number(params.pull_number)}`;
    const path = `${pullPath}/commits`;
    const query = { verification: false, files: false, limit: count };
    let commits: GiteaCommit[];
    try {
      const first = await reader.get<GiteaCommit[]>(path, { ...query, page: 1 }, SERVER_ERRORS);
      commits = Array.isArray(first.data) ? first.data : [];
      const total = Number(first.response.headers.get("x-total-count") ?? Number.NaN);
      if (Number.isFinite(total) && total > count) {
        // Newest first: the oldest ones are on the last two pages.
        const page = (n: number) =>
          reader.get<GiteaCommit[]>(path, { ...query, page: n }).then(({ data }) => (Array.isArray(data) ? data : []));
        const lastPage = Math.ceil(total / count);
        const [previous, last] = await Promise.all([lastPage === 2 ? commits : page(lastPage - 1), page(lastPage)]);
        commits = [...previous, ...last].slice(-count);
      }
    } catch (error) {
      if (!(error instanceof SourceApiError) || error.status < 500) throw error;
      commits = (await reader.commitsFromCompare(pullPath, reader.repoPath(params), error)).slice(-count);
    }
    return commits
      .slice()
      .reverse()
      .map((commit) => ({ sha: commit.sha, html_url: commit.html_url, commit: { message: commit.commit?.message ?? "" } }));
  };

  const sortedIssues = (listed: Params[], params: Params) =>
    listed.sort(byTime(params.sort === "updated" ? "updated_at" : "created_at", params.direction ?? "desc"));

  /**
   * The comments of the issues a pass copies them for, from one listing of
   * the repository's comments instead of a request per issue, when that
   * takes fewer requests. The listing holds every comment in the repository,
   * pull requests' too, so it pays off when most issues are read: a first
   * mirror or a full sync. Only the comments of `issues` are kept.
   */
  const issueComments: IssueCommentsReader = async ({ owner, repo, issues }) => {
    const pageSize = await reader.pageSize();
    const perIssue = issues.reduce((sum, issue) => sum + Math.max(1, Math.ceil(issue.comments / pageSize)), 0);
    if (perIssue <= 2) return undefined;
    const path = `${reader.repoPath({ owner, repo })}/issues/comments`;
    try {
      const total = await reader.total(path);
      if (total === undefined || Math.ceil(total / pageSize) >= perIssue) return undefined;
      const wanted = new Map(issues.map((issue) => [issue.number, issue.comments]));
      const byIssue = new Map<number, ReturnType<MetadataReader["comment"]>[]>();
      const read = await reader.each<GiteaComment & { issue_url?: string; pull_request_url?: string }>(
        path,
        {},
        (page) => {
          for (const comment of page) {
            const number = Number(/\/(\d+)$/.exec(comment.issue_url || comment.pull_request_url || "")?.[1]);
            if (!wanted.has(number)) continue;
            const comments = byIssue.get(number) ?? [];
            comments.push(reader.comment(comment));
            byIssue.set(number, comments);
          }
        }
      );
      console.debug(
        `[Issues] Read ${read} comment(s) in one listing of the repository's comments instead of ${perIssue} request(s) per issue`
      );
      return {
        async take(number) {
          const expected = wanted.get(number);
          if (expected === undefined) return undefined;
          wanted.delete(number);
          const comments = byIssue.get(number) ?? [];
          byIssue.delete(number);
          // Fewer than the issue listing counted, say one added since: read
          // this issue's own.
          if (comments.length < expected) return undefined;
          return comments.sort(byTime("created_at", "asc"));
        },
      };
    } catch (error) {
      console.debug(
        `[Issues] Could not list the repository's comments, reading them per issue: ${error instanceof Error ? error.message : String(error)}`
      );
      return undefined;
    }
  };

  return metadataClient(new URL(connection.url).host, {
    issues: {
      listForRepo: listEndpoint(async (params) => {
        const listed = await reader.list<GiteaIssue>(`${reader.repoPath(params)}/issues`, {
          state: params.state ?? "open",
          since: params.since,
        });
        return sortedIssues(listed.map((issue) => reader.issue(issue)), params);
      }),
      listComments: listEndpoint(async (params) => {
        const comments = await reader.list<GiteaComment>(
          `${reader.repoPath(params)}/issues/${Number(params.issue_number)}/comments`
        );
        return comments.map((comment) => reader.comment(comment)).sort(byTime("created_at", "asc"));
      }),
      listEventsForTimeline: listEndpoint(timeline),
      listLabelsForRepo: listEndpoint(async (params) =>
        reader.labels(await reader.list<GiteaLabel>(`${reader.repoPath(params)}/labels`))
      ),
      listMilestones: listEndpoint(async (params) => {
        const milestones = await reader.list<GiteaMilestone>(`${reader.repoPath(params)}/milestones`, {
          state: params.state ?? "open",
        });
        return milestones.map((milestone) => reader.milestone(milestone)).filter(Boolean);
      }),
    },
    pulls: {
      list: listEndpoint(async (params) => {
        const listed = await reader.list<GiteaIssue>(`${reader.repoPath(params)}/issues`, {
          state: params.state ?? "open",
          type: "pulls",
        });
        return sortedIssues(listed.map((issue) => reader.listedPullRequest(issue)), params);
      }),
      get: async (params: Params) => {
        const { data } = await reader.get<GiteaPullRequest>(`${reader.repoPath(params)}/pulls/${Number(params.pull_number)}`);
        return { data: reader.pullRequest(data) };
      },
      listCommits: listEndpoint(oldestCommits),
      listFiles: listEndpoint(async (params) => {
        const pullPath = `${reader.repoPath(params)}/pulls/${Number(params.pull_number)}`;
        let files: GiteaChangedFile[];
        try {
          files = await reader.list<GiteaChangedFile>(
            `${pullPath}/files`,
            {},
            Math.max(1, Number(params.per_page) || 30),
            SERVER_ERRORS
          );
        } catch (error) {
          if (!(error instanceof SourceApiError) || error.status < 500) throw error;
          // Every file: the pull request counts none when its head
          // repository is gone, so the body adds these up.
          return reader.filesFromDiff(pullPath, error);
        }
        return files.map((file) => ({
          filename: file.filename,
          previous_filename: file.previous_filename,
          status: FILE_STATUSES[String(file.status)] ?? String(file.status ?? "modified"),
          additions: file.additions ?? 0,
          deletions: file.deletions ?? 0,
          changes: file.changes ?? (file.additions ?? 0) + (file.deletions ?? 0),
        }));
      }),
      listReviewComments: listEndpoint(reviewComments),
    },
    repos: {
      get: async (params: Params) => reader.get<Record<string, unknown>>(reader.repoPath(params)).then(({ data }) => ({ data })),
    },
  }, issueComments);
}

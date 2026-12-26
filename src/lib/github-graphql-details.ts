/**
 * Pull request details and issue comments read through GitHub's GraphQL API,
 * many items to a query, and handed back in the shapes the REST endpoints
 * return, so the code that writes them to Gitea works the same either way.
 *
 * Through REST a new pull request costs four or five requests (the pull
 * request, its commits, its files, its timeline and its line comments), and
 * an issue with comments one more. One GraphQL query reads 20 pull requests
 * with all of that for about 7 points, or 50 issues' comments for about one,
 * from GraphQL's own hourly budget, so REST keeps its budget for the rest.
 *
 * Whatever GraphQL cannot give falls back to REST, item by item: a source
 * without a token (GitHub gives anonymous GraphQL no budget), a used up
 * budget, an error, or an item with more comments or reviews than one query
 * reads. GitHub stops a query after ten seconds; a batch that times out is
 * split and later batches stay smaller.
 */

import type { Octokit } from "@octokit/rest";
import type { ReviewComment, TimelineEvent } from "./pull-request-comments";
import { formatLogTime } from "./log-time";
import { isRateLimitError } from "./rate-limit-gate";

/**
 * Pull requests per query. On a busy repository's oldest pull requests, 25
 * took up to nine seconds of the ten GitHub allows and 100 timed out; the
 * points per pull request are the same at any size.
 */
export const PULL_REQUESTS_PER_QUERY = 20;
/** Issues per query; comments alone are light. */
export const ISSUES_PER_QUERY = 50;
/** A batch that times out is split down to this size before it gives up. */
const SMALLEST_BATCH = 5;

/** The fields used from a GitHub user, as REST gives them. */
export interface RestUser {
  login: string;
  html_url: string;
}

/** Commits as `pulls.listCommits` lists them, for the fields the mirror reads. */
export interface RestPullRequestCommit {
  sha: string;
  html_url: string;
  commit: { message: string };
}

/** Changed files as `pulls.listFiles` lists them, for the fields the mirror reads. */
export interface RestPullRequestFile {
  filename: string;
  status: string;
  additions: number;
  deletions: number;
}

/** Issue comments as `issues.listComments` lists them, for the fields the mirror reads. */
export interface RestIssueComment {
  id: number;
  body: string | null;
  created_at: string;
  user: RestUser;
}

/** A pull request as `pulls.get` returns it, for the fields the mirror reads. */
export interface RestPullRequestDetail {
  number: number;
  title: string;
  body: string | null;
  html_url: string;
  state: "open" | "closed";
  draft: boolean;
  created_at: string;
  updated_at: string;
  closed_at: string | null;
  merged_at: string | null;
  merged: boolean;
  user: RestUser;
  merged_by: RestUser | null;
  head: { ref: string };
  base: { ref: string };
  labels: Array<{ name: string; color: string; description: string | null }>;
  milestone: { number: number; title: string } | null;
  additions: number;
  deletions: number;
  changed_files: number;
  /** Only when every line comment was read. */
  review_comments?: number;
}

export interface PullRequestDetails {
  detail: RestPullRequestDetail;
  /** The first 10 commits, as REST lists them with `per_page=10`. */
  commits: RestPullRequestCommit[];
  /**
   * The first 100 changed files, as REST lists them with `per_page=100`, or
   * null when GitHub did not list them: GraphQL gives no files, and no
   * error, for a pull request whose diff it cannot make. REST then reads
   * them, and its error says why.
   */
  files: RestPullRequestFile[] | null;
  /**
   * Comments, reviews and line comments, or null when the pull request has
   * more of them than one query reads; REST then lists them.
   */
  conversation: { timeline: TimelineEvent[]; reviewComments: ReviewComment[] } | null;
}

/** Hands out what one batch query read, one item at a time. */
export interface DetailLoader<T> {
  /** The item's details, or undefined when REST has to read them. */
  take(number: number): Promise<T | undefined>;
}

type Actor = { __typename?: string; login?: string | null; url?: string | null } | null | undefined;

const ACTOR = "author { __typename login url }";

const PULL_REQUEST_FIELDS = `
  number title body url state isDraft createdAt updatedAt closedAt mergedAt
  additions deletions changedFiles headRefName baseRefName
  ${ACTOR}
  mergedBy { __typename login url }
  labels(first: 100) { nodes { name color description } }
  milestone { number title }
  commits(first: 10) { nodes { commit { oid message url } } }
  files(first: 100) { nodes { path additions deletions changeType } }
  comments(first: 100) { totalCount nodes { fullDatabaseId body createdAt ${ACTOR} } }
  reviews(first: 30) { totalCount nodes { fullDatabaseId state body submittedAt ${ACTOR} } }
  reviewThreads(first: 30) {
    totalCount
    nodes {
      diffSide
      comments(first: 20) {
        totalCount
        nodes {
          fullDatabaseId state body createdAt path diffHunk subjectType
          line startLine originalLine originalStartLine
          commit { oid } originalCommit { oid }
          replyTo { fullDatabaseId } pullRequestReview { fullDatabaseId }
          ${ACTOR}
        }
      }
    }
  }`;

const ISSUE_FIELDS = `
  number url
  comments(first: 100) { totalCount nodes { fullDatabaseId body createdAt ${ACTOR} } }`;

/**
 * Whether a client sends no credentials. GitHub gives anonymous GraphQL
 * requests no budget at all.
 */
export async function isAnonymousClient(octokit: Octokit): Promise<boolean> {
  try {
    const auth = (await (octokit as unknown as { auth?: () => Promise<{ type?: string }> }).auth?.()) ?? null;
    return auth?.type === "unauthenticated";
  } catch {
    // App strategies want options here; they are signed in either way.
    return false;
  }
}

/** Bots REST names differently from their app: both Copilot apps are "Copilot". */
const REST_BOT_LOGINS: Record<string, string> = {
  "copilot-pull-request-reviewer": "Copilot",
  "copilot-swe-agent": "Copilot",
};

/**
 * A user as REST shows it. GraphQL names bots without the `[bot]` that REST
 * adds, and gives no author for a deleted account, which REST shows as
 * `ghost`.
 */
function restUser(actor: Actor, webOrigin: string): RestUser {
  if (!actor?.login) return { login: "ghost", html_url: `${webOrigin}/ghost` };
  return {
    login:
      actor.__typename === "Bot" ? (REST_BOT_LOGINS[actor.login] ?? `${actor.login}[bot]`) : actor.login,
    html_url: actor.url ?? `${webOrigin}/${actor.login}`,
  };
}

function originOf(url: unknown): string {
  try {
    return new URL(String(url)).origin;
  } catch {
    return "https://github.com";
  }
}

/** REST ids are numbers; GraphQL's `fullDatabaseId` is a string, since many no longer fit in an Int. */
function restId(value: unknown): number | null {
  const id = typeof value === "string" || typeof value === "number" ? Number(value) : NaN;
  return Number.isSafeInteger(id) ? id : null;
}

const FILE_STATUS: Record<string, string> = { DELETED: "removed" };

/** One pull request from the query, in REST's shapes. */
export function toPullRequestDetails(node: any): PullRequestDetails {
  const webOrigin = originOf(node.url);
  const merged = node.mergedAt != null;
  const conversationComplete =
    node.comments.totalCount <= node.comments.nodes.length &&
    node.reviews.totalCount <= node.reviews.nodes.length &&
    node.reviewThreads.totalCount <= node.reviewThreads.nodes.length &&
    node.reviewThreads.nodes.every((thread: any) => thread.comments.totalCount <= thread.comments.nodes.length);
  // GraphQL also shows the token's own user the line comments of a review
  // they have not submitted; REST does not, and neither does the mirror.
  const reviewComments: ReviewComment[] = node.reviewThreads.nodes.flatMap((thread: any) =>
    thread.comments.nodes.filter((comment: any) => comment.state !== "PENDING").map(
      (comment: any): ReviewComment => ({
        id: restId(comment.fullDatabaseId) as number,
        pull_request_review_id: restId(comment.pullRequestReview?.fullDatabaseId),
        in_reply_to_id: restId(comment.replyTo?.fullDatabaseId),
        user: restUser(comment.author, webOrigin),
        body: comment.body,
        created_at: comment.createdAt,
        path: comment.path,
        diff_hunk: comment.diffHunk,
        line: comment.line,
        start_line: comment.startLine,
        original_line: comment.originalLine,
        original_start_line: comment.originalStartLine,
        side: thread.diffSide,
        commit_id: comment.commit?.oid ?? null,
        original_commit_id: comment.originalCommit?.oid ?? null,
        subject_type: typeof comment.subjectType === "string" ? comment.subjectType.toLowerCase() : null,
      })
    )
  );
  const timeline: TimelineEvent[] = [
    ...node.comments.nodes.map(
      (comment: any): TimelineEvent => ({
        event: "commented",
        id: restId(comment.fullDatabaseId),
        user: restUser(comment.author, webOrigin),
        body: comment.body,
        created_at: comment.createdAt,
      })
    ),
    // REST's timeline leaves out a review the token's own user has not submitted.
    ...node.reviews.nodes
      .filter((review: any) => review.state !== "PENDING")
      .map(
        (review: any): TimelineEvent => ({
          event: "reviewed",
          id: restId(review.fullDatabaseId),
          user: restUser(review.author, webOrigin),
          body: review.body,
          submitted_at: review.submittedAt,
          state: String(review.state).toLowerCase(),
        })
      ),
  ];

  return {
    detail: {
      number: node.number,
      title: node.title,
      body: node.body,
      html_url: node.url,
      state: node.state === "OPEN" ? "open" : "closed",
      draft: node.isDraft,
      created_at: node.createdAt,
      updated_at: node.updatedAt,
      closed_at: node.closedAt,
      merged_at: node.mergedAt,
      merged: merged,
      user: restUser(node.author, webOrigin),
      merged_by: merged ? restUser(node.mergedBy, webOrigin) : null,
      head: { ref: node.headRefName },
      base: { ref: node.baseRefName },
      labels: node.labels.nodes.map((label: any) => ({
        name: label.name,
        color: label.color,
        description: label.description,
      })),
      milestone: node.milestone ? { number: node.milestone.number, title: node.milestone.title } : null,
      additions: node.additions,
      deletions: node.deletions,
      changed_files: node.changedFiles,
      // Only known when every line comment was read; the REST fallback
      // lists them when it is missing.
      ...(conversationComplete ? { review_comments: reviewComments.length } : {}),
    },
    commits: node.commits.nodes.map((entry: any) => ({
      sha: entry.commit.oid,
      html_url: entry.commit.url,
      commit: { message: entry.commit.message },
    })),
    files: node.files
      ? node.files.nodes.map((file: any) => ({
          filename: file.path,
          status: FILE_STATUS[file.changeType] ?? String(file.changeType).toLowerCase(),
          additions: file.additions,
          deletions: file.deletions,
        }))
      : null,
    conversation:
      conversationComplete &&
      timeline.every((event) => event.id !== null) &&
      reviewComments.every((comment) => comment.id !== null)
        ? { timeline, reviewComments }
        : null,
  };
}

/** One issue's comments from the query, in REST's shape; null when there are more than one query reads. */
export function toIssueComments(node: any): RestIssueComment[] | null {
  if (node.comments.totalCount > node.comments.nodes.length) return null;
  const webOrigin = originOf(node.url);
  const comments: RestIssueComment[] = node.comments.nodes.map((comment: any) => ({
    id: restId(comment.fullDatabaseId),
    body: comment.body,
    created_at: comment.createdAt,
    user: restUser(comment.author, webOrigin),
  }));
  return comments.every((comment) => comment.id !== null) ? comments : null;
}

/** What a batch query read: the items it could read, and its cost. */
interface BatchResult<T> {
  items: Map<number, T>;
  cost?: number;
  remaining?: number;
  /** When the budget is full again. */
  resetAt?: string;
}

/**
 * Run one query for several items, each under its own alias. An error that
 * names some aliases (a pull request GitHub cannot show, a diff too big to
 * read) leaves those to REST and keeps the rest; any other error throws.
 */
async function queryByNumber<T>({
  octokit,
  owner,
  repo,
  field,
  fields,
  numbers,
  convert,
}: {
  octokit: Octokit;
  owner: string;
  repo: string;
  field: "pullRequest" | "issue";
  fields: string;
  numbers: number[];
  convert: (node: any) => T | null;
}): Promise<BatchResult<T>> {
  const aliases = numbers.map((number) => `n${number}: ${field}(number: ${number}) { ...Fields }`).join("\n");
  const type = field === "pullRequest" ? "PullRequest" : "Issue";
  const query = `query($owner: String!, $name: String!) {
  rateLimit { cost remaining resetAt }
  repository(owner: $owner, name: $name) {
${aliases}
  }
}
fragment Fields on ${type} {${fields}
}`;

  let data: any;
  const failed = new Set<string>();
  try {
    data = await (octokit as unknown as { graphql: (q: string, v: object) => Promise<any> }).graphql(query, {
      owner,
      name: repo,
    });
  } catch (error) {
    const partial = (error as { data?: any; errors?: unknown })?.data;
    const errors = (error as { errors?: unknown })?.errors;
    if (isRateLimitError(error) || !partial?.repository || !Array.isArray(errors)) throw error;
    for (const entry of errors as Array<{ path?: unknown[] }>) {
      const alias = Array.isArray(entry?.path) && entry.path[0] === "repository" ? entry.path[1] : undefined;
      if (typeof alias !== "string") throw error;
      failed.add(alias);
    }
    data = partial;
  }
  if (!data?.repository) throw new Error("GitHub returned no repository");

  const items = new Map<number, T>();
  for (const number of numbers) {
    const alias = `n${number}`;
    const node = data.repository[alias];
    if (!node || failed.has(alias)) continue;
    // An item in a shape the conversion does not expect goes to REST on its
    // own, not the whole pass (#678).
    let item: T | null;
    try {
      item = convert(node);
    } catch (error) {
      console.debug(
        `[GraphQL] Could not read ${field === "pullRequest" ? "pull request" : "issue"} #${number} ` +
          `(${error instanceof Error ? error.message : String(error)}); reading it through REST`
      );
      continue;
    }
    if (item !== null) items.set(number, item);
  }
  return { items, cost: data.rateLimit?.cost, remaining: data.rateLimit?.remaining, resetAt: data.rateLimit?.resetAt };
}

function isTimeout(error: unknown): boolean {
  const status = (error as { status?: unknown })?.status;
  if (status === 502 || status === 503 || status === 504) return true;
  const message = error instanceof Error ? error.message : String(error);
  return /timeout|timed out|something went wrong while executing your query/i.test(message);
}

/** How long items go to REST after a query failed, the first time and at most. */
const RETRY_FIRST_MS = 60 * 1000;
const RETRY_MAX_MS = 30 * 60 * 1000;
/** When a refusal does not say when the budget is back. */
const BUDGET_WAIT_MS = 10 * 60 * 1000;

/**
 * Hand out items read in batches, in the order the pass asks for them. The
 * first ask starts a query for that item and the next ones in `order` not
 * asked for yet; once half of a batch is taken, the next batch is read while
 * the pass writes.
 * After a used up budget or an error that is not a timeout, items go to REST
 * for a while: until the budget is back, or a minute that doubles while it
 * keeps failing. REST needs four or five requests for a pull request, so a
 * pass that stayed there for one failed lookup took ten times as long (#867).
 */
export function createBatchLoader<T>({
  order,
  batchSize,
  what,
  fetchBatch,
}: {
  /** The numbers the pass will ask for, in the order it asks. */
  order: number[];
  batchSize: number;
  /** "pull requests" or "issue comments", for the log. */
  what: string;
  fetchBatch: (numbers: number[]) => Promise<BatchResult<T>>;
}): DetailLoader<T> {
  const position = new Map(order.map((number, index) => [number, index]));
  const requested = new Set<number>();
  const pending = new Map<number, Promise<T | undefined>>();
  let size = batchSize;
  let pausedUntil = 0;
  let failures = 0;
  let remaining: number | undefined;
  let resetAt: string | undefined;
  let lastCost: number | undefined;
  let queries = 0;

  const paused = () => Date.now() < pausedUntil;

  const pause = (reason: "budget" | "error", error?: unknown) => {
    // A batch that was on its way when another one failed.
    if (paused()) return;
    const now = Date.now();
    if (reason === "budget") {
      type Headers = Record<string, unknown>;
      const refusal = error as { resetAt?: Date; headers?: Headers; response?: { headers?: Headers } } | undefined;
      const headers = refusal?.response?.headers ?? refusal?.headers;
      const back =
        refusal?.resetAt?.getTime() ??
        (Number(headers?.["x-ratelimit-reset"]) * 1000 || Date.parse(resetAt ?? ""));
      pausedUntil = Math.max(now + RETRY_FIRST_MS, back > now ? back + 1000 : now + BUDGET_WAIT_MS);
      remaining = undefined;
      console.log(
        `[GraphQL] GitHub's GraphQL budget is used up; reading ${what} through REST until ${formatLogTime(new Date(pausedUntil))}`
      );
      return;
    }
    const wait = Math.min(RETRY_FIRST_MS * 2 ** failures, RETRY_MAX_MS);
    pausedUntil = now + wait;
    failures++;
    const minutes = wait / 60_000;
    (failures === 1 ? console.warn : console.debug)(
      `[GraphQL] Could not read ${what} through GraphQL (${
        error instanceof Error ? error.message : String(error)
      }); reading them through REST, next try in ${minutes} minute${minutes === 1 ? "" : "s"}`
    );
  };

  const run = async (numbers: number[]): Promise<Map<number, T>> => {
    if (paused()) return new Map();
    // What was left counts only until the budget is full again.
    if (resetAt !== undefined && Date.parse(resetAt) <= Date.now()) remaining = undefined;
    // Not sent when the budget left would not cover it: a refused request
    // still counts against the account.
    if (remaining !== undefined && lastCost !== undefined && remaining < lastCost) {
      pause("budget");
      return new Map();
    }
    try {
      const result = await fetchBatch(numbers);
      queries++;
      remaining = result.remaining ?? remaining;
      lastCost = result.cost ?? lastCost;
      resetAt = result.resetAt ?? resetAt;
      if (pausedUntil > 0 && !paused()) {
        console.log(`[GraphQL] Reading ${what} through GraphQL again`);
        pausedUntil = 0;
        failures = 0;
      }
      console.debug(
        `[GraphQL] Read ${result.items.size} of ${numbers.length} ${what} in query ${queries}` +
          (result.cost !== undefined ? ` (cost ${result.cost}, ${result.remaining} left)` : "")
      );
      return result.items;
    } catch (error) {
      if (isRateLimitError(error)) {
        pause("budget", error);
        return new Map();
      }
      if (isTimeout(error)) {
        if (numbers.length <= SMALLEST_BATCH) {
          console.debug(`[GraphQL] ${what} ${numbers.join(", ")} timed out; reading them through REST`);
          return new Map();
        }
        size = Math.max(SMALLEST_BATCH, Math.floor(numbers.length / 2));
        console.debug(`[GraphQL] A query for ${numbers.length} ${what} timed out; trying ${size} at a time`);
        const items = new Map<number, T>();
        for (let i = 0; i < numbers.length; i += size) {
          for (const [number, item] of await run(numbers.slice(i, i + size))) items.set(number, item);
        }
        return items;
      }
      pause("error", error);
      return new Map();
    }
  };

  // The first position in `order` not asked for yet. Batches fill from here,
  // so they stay whole when the pass, working on several items at once, asks
  // for them a little out of order.
  let open = 0;
  const firstOpen = () => {
    while (open < order.length && requested.has(order[open])) open++;
    return open;
  };

  /** Start a batch with `first` (when given) and the next numbers not asked for yet. */
  const start = (first?: number) => {
    const numbers: number[] = first !== undefined ? [first] : [];
    for (let i = firstOpen(); i < order.length && numbers.length < size; i++) {
      const number = order[i];
      if (!requested.has(number) && number !== first) numbers.push(number);
    }
    if (numbers.length === 0) return;
    for (const number of numbers) requested.add(number);
    const batch = run(numbers);
    for (const number of numbers) pending.set(number, batch.then((items) => items.get(number)));
  };

  return {
    take(number) {
      if (!pending.has(number)) {
        if (paused()) {
          requested.add(number);
          return Promise.resolve(undefined);
        }
        start(number);
      }
      const item = pending.get(number)!;
      pending.delete(number);
      const index = position.get(number);
      if (index !== undefined && !paused()) {
        const next = firstOpen();
        if (next < order.length && index + Math.ceil(size / 2) >= next) start();
      }
      return item;
    },
  };
}

/** Whether this client can read through GraphQL at all. */
async function canUseGraphql(octokit: Octokit): Promise<boolean> {
  if (typeof (octokit as unknown as { graphql?: unknown })?.graphql !== "function") return false;
  return !(await isAnonymousClient(octokit));
}

/**
 * Details of the pull requests in `order`, read 20 to a query. Undefined
 * when this client cannot use GraphQL, so the pass reads everything through
 * REST as before.
 */
export async function createPullRequestDetailsLoader({
  octokit,
  owner,
  repo,
  order,
}: {
  octokit: Octokit;
  owner: string;
  repo: string;
  order: number[];
}): Promise<DetailLoader<PullRequestDetails> | undefined> {
  if (order.length === 0 || !(await canUseGraphql(octokit))) return undefined;
  return createBatchLoader({
    order,
    batchSize: PULL_REQUESTS_PER_QUERY,
    what: "pull requests",
    fetchBatch: (numbers) =>
      queryByNumber({
        octokit,
        owner,
        repo,
        field: "pullRequest",
        fields: PULL_REQUEST_FIELDS,
        numbers,
        convert: toPullRequestDetails,
      }),
  });
}

/**
 * Comments of the issues in `order`, read 50 issues to a query. Undefined
 * when this client cannot use GraphQL.
 */
export async function createIssueCommentsLoader({
  octokit,
  owner,
  repo,
  order,
}: {
  octokit: Octokit;
  owner: string;
  repo: string;
  order: number[];
}): Promise<DetailLoader<RestIssueComment[]> | undefined> {
  if (order.length === 0 || !(await canUseGraphql(octokit))) return undefined;
  return createBatchLoader({
    order,
    batchSize: ISSUES_PER_QUERY,
    what: "issue comments",
    fetchBatch: (numbers) =>
      queryByNumber({
        octokit,
        owner,
        repo,
        field: "issue",
        fields: ISSUE_FIELDS,
        numbers,
        convert: toIssueComments,
      }),
  });
}

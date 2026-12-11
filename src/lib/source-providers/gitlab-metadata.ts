/**
 * Issues, merge requests, labels and milestones from a GitLab source (#726),
 * for the passes in gitea.ts that copy them to the destination. Like the
 * Gitea reader (#720), this answers the Octokit calls those passes make from
 * GitLab's v4 API, in GitHub's shapes, so the passes run unchanged.
 *
 * Where GitLab differs:
 *
 * - One client reads one project, by its id when the repository has it (it
 *   survives renames and moves), so nested groups work; the owner and repo
 *   the passes send are not needed.
 * - Issues and merge requests are numbered apart, so issue #5 and merge
 *   request !5 can both exist. They are written as `[GH-ISSUE #5]` and
 *   `[PR #5]`, which never meet. GitHub's issue listing includes pull
 *   requests, and the pull request pass relies on it for the ones changed
 *   since its last run; a listing with `since` adds the merge requests
 *   changed since then for that reason.
 * - Confidential issues and internal notes are left out. Only project
 *   members see them on GitLab, and the mirror may be public.
 * - A merge request's conversation is its discussions. Notes on the diff
 *   become line comments, the rest comments; replies keep their thread. The
 *   system notes for approvals become approving reviews, and other system
 *   notes (pushes, label changes) are left out, as on issues.
 * - Commits come newest first and are put oldest first, as GitHub lists them.
 * - Changed files have no counts: they are counted from each file's diff.
 * - Texts link uploads by a path in the project (`/uploads/<secret>/<name>`).
 *   The links are made full links to the project, so they keep working in
 *   the mirror; gitLabUploadSource in issue-uploads.ts copies them.
 * - GitLab refuses anonymous reads of comments, labels and milestones, even
 *   on public projects. A public only source, which has no token, copies
 *   issues and merge requests without them; see tokenOnly.
 */
import type { Octokit } from "@octokit/rest";
import { SourceApiError, sourceFetch, withQuery } from "./http";
import { byTime, isoTime, listEndpoint, metadataClient, type Params, type Query } from "./metadata-client";
import type { SourceConnection } from "./types";

/** GitLab answers at most 100 items a page. */
const PAGE_SIZE = 100;
const MAX_PAGES = 1000;
/** Merge requests whose discussions are kept from the conversation call for the line comments call. */
const DISCUSSION_CACHE_SIZE = 32;

interface GitLabUser {
  username?: string;
  web_url?: string;
}

interface GitLabLabel {
  name: string;
  color?: string;
  description?: string | null;
}

interface GitLabMilestone {
  id: number;
  title: string;
  description?: string | null;
  state?: string;
  due_date?: string | null;
  created_at?: string;
  updated_at?: string;
}

interface GitLabIssue {
  iid: number;
  title: string;
  description?: string | null;
  state: string;
  web_url: string;
  author?: GitLabUser | null;
  labels?: Array<GitLabLabel | string> | null;
  milestone?: GitLabMilestone | null;
  assignees?: GitLabUser[] | null;
  user_notes_count?: number;
  confidential?: boolean;
  created_at: string;
  updated_at: string;
  closed_at?: string | null;
}

interface GitLabMergeRequest extends GitLabIssue {
  source_branch?: string;
  target_branch?: string;
  draft?: boolean;
  work_in_progress?: boolean;
  merged_at?: string | null;
  merged_by?: GitLabUser | null;
  merge_user?: GitLabUser | null;
  changes_count?: string | null;
}

interface GitLabLinePosition {
  old_line?: number | null;
  new_line?: number | null;
}

interface GitLabPosition extends GitLabLinePosition {
  head_sha?: string | null;
  old_path?: string | null;
  new_path?: string | null;
  position_type?: string | null;
  line_range?: { start?: GitLabLinePosition | null; end?: GitLabLinePosition | null } | null;
}

interface GitLabNote {
  id: number;
  type?: string | null;
  body?: string | null;
  author?: GitLabUser | null;
  created_at: string;
  updated_at?: string;
  system?: boolean;
  internal?: boolean;
  confidential?: boolean;
  position?: GitLabPosition | null;
}

interface GitLabDiscussion {
  id: string;
  notes?: GitLabNote[] | null;
}

interface GitLabCommit {
  id: string;
  message?: string;
  web_url?: string;
}

interface GitLabDiff {
  old_path?: string;
  new_path?: string;
  new_file?: boolean;
  renamed_file?: boolean;
  deleted_file?: boolean;
  diff?: string | null;
}

/** An upload linked by its path in the project, as GitLab writes a pasted file. */
const UPLOAD_PATH = /(^|[\s("'=])(\/uploads\/[0-9a-f]{16,64}\/[^\s)"'<>\]]+)/gi;

/** A text from GitLab with its upload links made full links to the project. */
export function gitLabSourceText(body: string | null | undefined, projectUrl: string): string | null {
  if (typeof body !== "string") return null;
  return body.replace(UPLOAD_PATH, (_match, lead: string, path: string) => `${lead}${projectUrl}${path}`);
}

/** The project's web address from an issue's or merge request's, which ends in `/-/issues/N`. */
function projectUrlOf(webUrl: string | undefined): string | null {
  const index = webUrl?.indexOf("/-/") ?? -1;
  return index > 0 ? webUrl!.slice(0, index) : null;
}

/** Added and removed lines in a GitLab diff, which has hunks and no file headers. */
export function countDiffLines(diff: string | null | undefined): { additions: number; deletions: number } {
  let additions = 0;
  let deletions = 0;
  for (const line of String(diff ?? "").split("\n")) {
    if (line.startsWith("+")) additions += 1;
    else if (line.startsWith("-")) deletions += 1;
  }
  return { additions, deletions };
}

/** Notes everyone can see: no system notes, no internal (once confidential) ones. */
function visibleNote(note: GitLabNote | null | undefined): note is GitLabNote {
  return Boolean(note) && !note!.system && !note!.internal && !note!.confidential;
}

/** Whether a discussion is a thread on the diff: any of its notes has a position. */
function onDiff(discussion: GitLabDiscussion): boolean {
  return (discussion.notes ?? []).some((note) => Boolean(note?.position));
}

/** System notes that stand for a review, by their text, which GitLab writes in English. */
const REVIEW_NOTES: Record<string, string> = {
  "approved this merge request": "approved",
  "requested changes": "changes_requested",
};

/**
 * GitLab refuses a token without read_api (or api) on every API route, with
 * `insufficient_scope`. A GitLab source made with only read_repository can
 * still clone, so the passes are the first to hit it.
 */
function missingScope(error: unknown, host: string): SourceApiError | null {
  if (!(error instanceof SourceApiError) || error.status !== 403) return null;
  if (!/insufficient_scope/.test(error.body ?? "")) return null;
  return new SourceApiError(
    `The token saved for ${host} does not have the read_api scope, which ${host} requires to read issues, merge requests, labels and milestones. ` +
      `Create a token with read_api on ${host} and save it on the source.`,
    403,
    error.url,
    error.body
  );
}

export interface GitLabProjectRef {
  /** The project's id when known, else its full path, such as `group/subgroup/project`. */
  project: string;
  /** The project's web address, for upload links until a listing gives the current one. */
  projectUrl: string;
}

class GitLabReader {
  readonly host: string;
  /** The project's web address, from the latest issue or merge request read. */
  projectUrl: string;
  private readonly apiRoot: string;
  private readonly projectPath: string;
  private readonly discussions = new Map<number, Promise<GitLabDiscussion[]>>();
  private features?: Promise<Record<string, unknown>>;
  private toldTokenNeeded = false;

  constructor(
    private readonly connection: SourceConnection,
    ref: GitLabProjectRef
  ) {
    const base = connection.url.replace(/\/+$/, "");
    this.host = new URL(base).host;
    this.apiRoot = `${base}/api/v4`;
    this.projectPath = `/projects/${encodeURIComponent(ref.project)}`;
    this.projectUrl = ref.projectUrl.replace(/\/+$/, "");
  }

  private headers(): Record<string, string> {
    const token = this.connection.token.trim();
    return token ? { "PRIVATE-TOKEN": token } : {};
  }

  async get<T>(path: string, query: Query = {}) {
    try {
      const token = this.connection.token.trim();
      return await sourceFetch<T>(withQuery(`${this.apiRoot}${this.projectPath}${path}`, query), {
        headers: this.headers(),
        // Without a token GitLab refuses what it shows only to one; see tokenOnly.
        quietStatuses: token ? [] : [401],
      });
    } catch (error) {
      throw missingScope(error, this.host) ?? error;
    }
  }

  /** Every page of a list, or the first `maxItems` items. */
  async list<T>(path: string, query: Query = {}, maxItems?: number): Promise<T[]> {
    const items: T[] = [];
    for (let page = 1; page <= MAX_PAGES; page += 1) {
      const perPage = maxItems === undefined ? PAGE_SIZE : Math.min(PAGE_SIZE, maxItems - items.length);
      if (perPage <= 0) break;
      const { data, response } = await this.get<T[]>(path, { ...query, per_page: perPage, page });
      if (!Array.isArray(data) || data.length === 0) break;
      items.push(...data);
      if (!response.headers.get("x-next-page")) break;
    }
    return maxItems === undefined ? items : items.slice(0, maxItems);
  }

  /**
   * Whether the project has a feature turned off, after GitLab refused to list
   * it. Issues or merge requests turned off on GitLab are nothing to copy.
   */
  async turnedOff(error: unknown, feature: "issues" | "merge_requests"): Promise<boolean> {
    const status = (error as { status?: unknown } | null)?.status;
    if (status !== 403 && status !== 404) return false;
    try {
      this.features ??= this.get<Record<string, unknown>>("").then(({ data }) => data);
      const project = await this.features;
      return project[`${feature}_access_level`] === "disabled" || project[`${feature}_enabled`] === false;
    } catch {
      return false;
    }
  }

  /**
   * A list GitLab shows only to a token. Without one, GitLab answers 401 for
   * notes, discussions, labels and milestones even on a public project, while
   * the issue and merge request listings work. Those then come across without
   * them, with one warning per repository instead of one error per issue.
   * After the first refusal they are not asked for again: every refusal
   * counts against the limit gitlab.com sets for requests without a token,
   * 500 a minute for the whole IP address (#735).
   */
  async tokenOnly<T>(read: () => Promise<T[]>): Promise<T[]> {
    if (this.toldTokenNeeded) return [];
    try {
      return await read();
    } catch (error) {
      if (this.connection.token.trim() || (error as { status?: unknown } | null)?.status !== 401) throw error;
      if (!this.toldTokenNeeded) {
        this.toldTokenNeeded = true;
        console.warn(
          `[Metadata] ${this.host} shows comments, labels and milestones only to a token, even on public projects, ` +
            `so issues and merge requests are copied without them. Save a token with read_api on the source to copy them too.`
        );
      }
      return [];
    }
  }

  learnProjectUrl(webUrl: string | undefined) {
    const url = projectUrlOf(webUrl);
    if (url) this.projectUrl = url;
  }

  text(body: string | null | undefined) {
    return gitLabSourceText(body, this.projectUrl);
  }

  user(user: GitLabUser | null | undefined) {
    const login = user?.username || "ghost";
    return { login, html_url: user?.web_url || `${this.connection.url.replace(/\/+$/, "")}/${encodeURIComponent(login)}` };
  }

  labels(labels: Array<GitLabLabel | string> | null | undefined) {
    return (labels ?? []).map((label) =>
      typeof label === "string"
        ? { name: label, color: "", description: null }
        : { name: label.name, color: String(label.color ?? "").replace(/^#/, ""), description: label.description ?? null }
    );
  }

  milestone(milestone: GitLabMilestone | null | undefined) {
    if (!milestone?.title) return null;
    return {
      number: milestone.id,
      title: milestone.title,
      description: milestone.description ?? null,
      state: milestone.state === "closed" ? "closed" : "open",
      due_on: milestone.due_date ? isoTime(`${milestone.due_date}T00:00:00Z`) : null,
      closed_at: null,
      created_at: isoTime(milestone.created_at),
      updated_at: isoTime(milestone.updated_at),
    };
  }

  issue(issue: GitLabIssue) {
    this.learnProjectUrl(issue.web_url);
    return {
      number: issue.iid,
      title: issue.title,
      body: this.text(issue.description),
      state: issue.state === "closed" ? "closed" : "open",
      html_url: issue.web_url,
      user: this.user(issue.author),
      labels: this.labels(issue.labels),
      milestone: this.milestone(issue.milestone),
      assignees: (issue.assignees ?? []).map((assignee) => ({ login: assignee.username ?? "ghost" })),
      comments: issue.user_notes_count ?? 0,
      created_at: isoTime(issue.created_at),
      updated_at: isoTime(issue.updated_at),
      closed_at: isoTime(issue.closed_at),
    };
  }

  /** A merge request as GitHub lists a pull request. */
  listedMergeRequest(mr: GitLabMergeRequest) {
    const mapped = this.issue(mr);
    const merged = mr.state === "merged";
    return {
      number: mapped.number,
      title: mapped.title,
      body: mapped.body,
      state: mr.state === "opened" || mr.state === "locked" ? "open" : "closed",
      html_url: mr.web_url,
      user: mapped.user,
      labels: mapped.labels,
      milestone: mapped.milestone,
      draft: Boolean(mr.draft ?? mr.work_in_progress),
      created_at: mapped.created_at,
      updated_at: mapped.updated_at,
      closed_at: merged ? isoTime(mr.merged_at) : mapped.closed_at,
      merged_at: merged ? isoTime(mr.merged_at) : null,
      head: { ref: mr.source_branch ?? "" },
      base: { ref: mr.target_branch ?? "" },
    };
  }

  /** A merge request changed since a time, as GitHub's issue listing gives a pull request. */
  mergeRequestAsIssue(mr: GitLabMergeRequest) {
    const listed = this.listedMergeRequest(mr);
    return {
      ...this.issue(mr),
      state: listed.state,
      closed_at: listed.closed_at,
      pull_request: { html_url: mr.web_url, merged_at: listed.merged_at },
    };
  }

  mergeRequest(mr: GitLabMergeRequest) {
    const listed = this.listedMergeRequest(mr);
    const mergedBy = mr.merge_user ?? mr.merged_by;
    return {
      ...listed,
      merged: listed.merged_at !== null,
      merged_by: mergedBy ? this.user(mergedBy) : null,
      // GitLab gives no line counts for a merge request; the body adds up
      // the files'.
      additions: 0,
      deletions: 0,
      changed_files: Number.parseInt(String(mr.changes_count ?? ""), 10) || 0,
      comments: mr.user_notes_count ?? 0,
    };
  }

  /** A merge request's discussions, kept for the line comments call that follows the conversation's. */
  discussionsOf(number: number): Promise<GitLabDiscussion[]> {
    let discussions = this.discussions.get(number);
    if (!discussions) {
      discussions = this.tokenOnly(() => this.list<GitLabDiscussion>(`/merge_requests/${number}/discussions`));
      discussions.catch(() => this.discussions.delete(number));
      this.discussions.set(number, discussions);
      if (this.discussions.size > DISCUSSION_CACHE_SIZE) this.discussions.delete(this.discussions.keys().next().value!);
    }
    return discussions;
  }
}

function gitLabState(state: unknown): string | undefined {
  if (state === "open") return "opened";
  if (state === "closed") return "closed";
  return undefined;
}

/**
 * An Octokit stand-in for one project on a GitLab source, with the members
 * the issue, pull request, label and milestone passes use.
 */
export function createGitLabMetadataClient(connection: SourceConnection, ref: GitLabProjectRef): Octokit {
  const reader = new GitLabReader(connection, ref);

  const listQuery = (params: Params): Query => ({
    scope: "all",
    state: gitLabState(params.state ?? "open"),
    with_labels_details: true,
    order_by: params.sort === "updated" ? "updated_at" : "created_at",
    sort: params.direction === "asc" ? "asc" : "desc",
    updated_after: params.since,
  });
  const sorted = (listed: Params[], params: Params) =>
    listed.sort(byTime(params.sort === "updated" ? "updated_at" : "created_at", params.direction ?? "desc"));

  const listIssues = async (params: Params) => {
    try {
      const issues = await reader.list<GitLabIssue>("/issues", listQuery(params));
      return issues.filter((issue) => !issue.confidential);
    } catch (error) {
      if (await reader.turnedOff(error, "issues")) return [];
      throw error;
    }
  };

  const listMergeRequests = async (params: Params) => {
    try {
      return await reader.list<GitLabMergeRequest>("/merge_requests", listQuery(params));
    } catch (error) {
      if (await reader.turnedOff(error, "merge_requests")) return [];
      throw error;
    }
  };

  const timeline = async (params: Params) => {
    const discussions = await reader.discussionsOf(Number(params.issue_number));
    const events: Params[] = [];
    for (const discussion of discussions) {
      // A thread on the diff is line comments, replies included.
      if (onDiff(discussion)) continue;
      for (const note of discussion.notes ?? []) {
        if (!note || note.internal || note.confidential) continue;
        if (note.system) {
          const state = REVIEW_NOTES[String(note.body ?? "").trim().toLowerCase()];
          if (state) {
            events.push({ event: "reviewed", id: note.id, user: reader.user(note.author), body: null, submitted_at: isoTime(note.created_at), state });
          }
          continue;
        }
        events.push({
          event: "commented",
          id: note.id,
          body: reader.text(note.body),
          user: reader.user(note.author),
          created_at: isoTime(note.created_at),
          updated_at: isoTime(note.updated_at),
        });
      }
    }
    const at = (event: Params) => Date.parse(event.created_at ?? event.submitted_at ?? "") || 0;
    return events.sort((a, b) => at(a) - at(b) || a.id - b.id);
  };

  const reviewComments = async (params: Params) => {
    const discussions = await reader.discussionsOf(Number(params.pull_number));
    const comments: Params[] = [];
    for (const discussion of discussions) {
      if (!onDiff(discussion)) continue;
      const notes = (discussion.notes ?? []).filter(visibleNote);
      const position = notes.find((note) => note.position)?.position;
      if (!position) continue;
      const onFile =
        position.position_type === "file" ||
        position.position_type === "image" ||
        (position.new_line == null && position.old_line == null);
      // A line only in the old version is on the left; the rest, files
      // included, are on the right.
      const right = onFile || position.new_line != null;
      const line = onFile ? null : right ? position.new_line! : position.old_line!;
      const start = position.line_range?.start;
      const startLine = start ? (right ? start.new_line : start.old_line) ?? null : null;
      const root = notes[0].id;
      for (const note of notes) {
        comments.push({
          id: note.id,
          pull_request_review_id: null,
          in_reply_to_id: note.id === root ? null : root,
          user: reader.user(note.author),
          body: reader.text(note.body),
          created_at: isoTime(note.created_at),
          path: (right ? position.new_path : position.old_path) ?? position.new_path ?? null,
          diff_hunk: null,
          line,
          start_line: line !== null && startLine !== null && startLine !== line ? startLine : null,
          side: right ? "RIGHT" : "LEFT",
          commit_id: position.head_sha ?? null,
          original_commit_id: position.head_sha ?? null,
          subject_type: onFile ? "file" : "line",
        });
      }
    }
    return comments.sort(byTime("created_at", "asc"));
  };

  /** The oldest `count` commits, oldest first, as GitHub lists them. */
  const oldestCommits = async (params: Params) => {
    const count = Math.max(1, Math.min(PAGE_SIZE, Number(params.per_page) || 30));
    const path = `/merge_requests/${Number(params.pull_number)}/commits`;
    const first = await reader.get<GitLabCommit[]>(path, { per_page: count, page: 1 });
    let commits = Array.isArray(first.data) ? first.data : [];
    const total = Number(first.response.headers.get("x-total") ?? Number.NaN);
    if (Number.isFinite(total) && total > count) {
      // Newest first: the oldest ones are on the last two pages.
      const page = (n: number) =>
        reader.get<GitLabCommit[]>(path, { per_page: count, page: n }).then(({ data }) => (Array.isArray(data) ? data : []));
      const lastPage = Math.ceil(total / count);
      const [previous, last] = await Promise.all([lastPage === 2 ? commits : page(lastPage - 1), page(lastPage)]);
      commits = [...previous, ...last].slice(-count);
    }
    return commits
      .slice()
      .reverse()
      .map((commit) => ({
        sha: commit.id,
        html_url: commit.web_url || `${reader.projectUrl}/-/commit/${commit.id}`,
        commit: { message: commit.message ?? "" },
      }));
  };

  /** Changed files from /diffs, or /changes on GitLab before 15.7. */
  const changedFiles = async (params: Params) => {
    const number = Number(params.pull_number);
    const wanted = Math.max(1, Number(params.per_page) || 30);
    let diffs: GitLabDiff[];
    try {
      diffs = await reader.list<GitLabDiff>(`/merge_requests/${number}/diffs`, {}, wanted);
    } catch (error) {
      if ((error as { status?: unknown } | null)?.status !== 404) throw error;
      const { data } = await reader.get<{ changes?: GitLabDiff[] }>(`/merge_requests/${number}/changes`);
      diffs = (data?.changes ?? []).slice(0, wanted);
    }
    return diffs.map((diff) => {
      const { additions, deletions } = countDiffLines(diff.diff);
      const status = diff.new_file ? "added" : diff.deleted_file ? "removed" : diff.renamed_file ? "renamed" : "modified";
      return {
        filename: (diff.deleted_file ? diff.old_path : diff.new_path) ?? diff.old_path ?? "",
        ...(diff.renamed_file ? { previous_filename: diff.old_path } : {}),
        status,
        additions,
        deletions,
        changes: additions + deletions,
      };
    });
  };

  return metadataClient(reader.host, {
    issues: {
      listForRepo: listEndpoint(async (params) => {
        const [issues, mergeRequests] = await Promise.all([
          listIssues(params),
          // Only a listing of changes asks for these; see the top of the file.
          params.since ? listMergeRequests(params) : Promise.resolve([]),
        ]);
        return sorted(
          [...issues.map((issue) => reader.issue(issue)), ...mergeRequests.map((mr) => reader.mergeRequestAsIssue(mr))],
          params
        );
      }),
      listComments: listEndpoint(async (params) => {
        const number = Number(params.issue_number);
        const notes = await reader.tokenOnly(() =>
          reader.list<GitLabNote>(`/issues/${number}/notes`, { sort: "asc", order_by: "created_at" })
        );
        return notes
          .filter(visibleNote)
          .map((note) => ({
            id: note.id,
            body: reader.text(note.body),
            html_url: `${reader.projectUrl}/-/issues/${number}#note_${note.id}`,
            user: reader.user(note.author),
            created_at: isoTime(note.created_at),
            updated_at: isoTime(note.updated_at),
          }))
          .sort(byTime("created_at", "asc"));
      }),
      listEventsForTimeline: listEndpoint(timeline),
      listLabelsForRepo: listEndpoint(async () => reader.labels(await reader.tokenOnly(() => reader.list<GitLabLabel>("/labels")))),
      listMilestones: listEndpoint(async (params) => {
        const milestones = await reader.tokenOnly(() =>
          reader.list<GitLabMilestone>("/milestones", {
            state: params.state === "closed" ? "closed" : params.state === "all" ? undefined : "active",
            // Group milestones too, which issues can carry. Deprecated for
            // include_ancestors in 16.7, and still read; the new name is
            // ignored by older GitLab.
            include_parent_milestones: true,
          })
        );
        return milestones.map((milestone) => reader.milestone(milestone)).filter(Boolean);
      }),
    },
    pulls: {
      list: listEndpoint(async (params) =>
        sorted(
          (await listMergeRequests(params)).map((mr) => reader.listedMergeRequest(mr)),
          params
        )
      ),
      get: async (params: Params) => {
        const { data } = await reader.get<GitLabMergeRequest>(`/merge_requests/${Number(params.pull_number)}`);
        return { data: reader.mergeRequest(data) };
      },
      listCommits: listEndpoint(oldestCommits),
      listFiles: listEndpoint(changedFiles),
      listReviewComments: listEndpoint(reviewComments),
    },
    repos: {
      get: async () => {
        const { data } = await reader.get<Record<string, unknown>>("");
        return {
          data: {
            ...data,
            has_issues: data.issues_access_level !== "disabled" && data.issues_enabled !== false,
            has_pull_requests: data.merge_requests_access_level !== "disabled" && data.merge_requests_enabled !== false,
          },
        };
      },
    },
  });
}

/**
 * Fake GitHub API server for E2E testing.
 *
 * Implements the subset of the GitHub REST API that gitea-mirror uses: the
 * user, its repositories, starred repositories and organizations, and per
 * repository the branches, compare, issues (pull requests included, as on
 * GitHub), issue comments, pull requests with their commits, files, timeline
 * and review comments, labels, milestones, releases and release asset
 * downloads. There is no GraphQL endpoint, so the app reads everything
 * through REST.
 *
 * Branches and compare come from the bare repositories in GIT_REPOS_DIR
 * (tests/e2e/git-repos by default) when one exists for the repository, so
 * force-push detection sees the real history.
 *
 * Management API:
 *   - POST  /___mgmt/seed                              (replace entire store)
 *   - POST  /___mgmt/add-repo                          (add a single repo)
 *   - POST  /___mgmt/add-org                           (add an organization)
 *   - PATCH /___mgmt/repos/:owner/:repo/issues/:number (edit an issue)
 *   - POST  /___mgmt/reset                             (reset to defaults)
 *   - GET   /___mgmt/health                            (liveness check)
 *
 * Start:
 *   npx tsx tests/e2e/fake-github-server.ts          # default port 4580
 *   PORT=4580 npx tsx tests/e2e/fake-github-server.ts
 */
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import http from "node:http";
import { dirname, join, resolve } from "node:path";
import { URL, fileURLToPath } from "node:url";

// ─── Clone URL Configuration ─────────────────────────────────────────────────
// When GIT_SERVER_URL is set, clone_url fields will point to a real git HTTP
// server (e.g. http://git-server) so Gitea can actually clone the repos.
// When unset, clone_url uses the unreachable https://fake-github.test/ default.
let GIT_CLONE_BASE_URL =
  process.env.GIT_SERVER_URL || "https://fake-github.test";
// For html_url we always use the fake domain (it's cosmetic / not cloned)
const HTML_BASE_URL = "https://fake-github.test";

// Where the bare repositories live, for branches and compare.
const GIT_REPOS_DIR =
  process.env.GIT_REPOS_DIR ||
  join(dirname(fileURLToPath(import.meta.url)), "git-repos");

// ─── Types ───────────────────────────────────────────────────────────────────

interface FakeUser {
  login: string;
  id: number;
  avatar_url: string;
  type: "User";
  name: string;
  email: string;
}

interface FakeRepo {
  id: number;
  name: string;
  full_name: string;
  owner: {
    login: string;
    id: number;
    type: "User" | "Organization";
    avatar_url: string;
  };
  private: boolean;
  html_url: string;
  clone_url: string;
  description: string | null;
  fork: boolean;
  archived: boolean;
  disabled: boolean;
  visibility: "public" | "private";
  default_branch: string;
  language: string | null;
  size: number;
  has_issues: boolean;
  has_wiki: boolean;
  topics: string[];
  created_at: string;
  updated_at: string;
  pushed_at: string;
}

interface FakeOrg {
  login: string;
  id: number;
  avatar_url: string;
  description: string;
  public_repos: number;
  total_private_repos: number;
}

interface FakeLabel {
  id: number;
  name: string;
  color: string;
  description: string;
}

interface FakeIssue {
  id: number;
  number: number;
  title: string;
  body: string;
  state: "open" | "closed";
  labels: FakeLabel[];
  user: { login: string; id: number };
  assignees: { login: string; id: number }[];
  comments: number;
  created_at: string;
  updated_at: string;
  closed_at?: string | null;
  milestone?: FakeMilestone | null;
}

interface FakePullRequest {
  id: number;
  number: number;
  title: string;
  body: string;
  state: "open" | "closed" | "merged";
  merged: boolean;
  merge_commit_sha: string | null;
  head: { ref: string; sha: string };
  base: { ref: string; sha: string };
  user: { login: string; id: number };
  labels: FakeLabel[];
  commits: number;
  additions: number;
  deletions: number;
  changed_files: number;
  created_at: string;
  updated_at: string;
  closed_at?: string | null;
  merged_at?: string | null;
}

interface FakeRelease {
  id: number;
  tag_name: string;
  name: string;
  body: string;
  draft: boolean;
  prerelease: boolean;
  created_at: string;
  published_at: string;
  assets: {
    id: number;
    name: string;
    size: number;
    browser_download_url: string;
  }[];
}

interface FakeComment {
  id: number;
  body: string;
  user: { login: string; id: number };
  created_at: string;
  updated_at: string;
}

/** A timeline entry: a conversation comment ("commented") or a review ("reviewed"). */
interface FakeTimelineEvent {
  event: "commented" | "reviewed";
  id: number;
  body: string;
  user: { login: string; id: number };
  created_at?: string;
  submitted_at?: string;
  state?: string;
}

interface FakeReviewComment {
  id: number;
  pull_request_review_id: number | null;
  in_reply_to_id?: number | null;
  body: string;
  user: { login: string; id: number };
  created_at: string;
  path: string;
  diff_hunk: string;
  line: number | null;
  original_line?: number | null;
  side: string;
  commit_id: string;
  original_commit_id?: string;
  subject_type?: string;
}

interface FakeBranch {
  name: string;
  commit: { sha: string; url: string };
  protected: boolean;
}

interface FakeMilestone {
  id: number;
  number: number;
  title: string;
  description: string;
  state: "open" | "closed";
  due_on: string | null;
  created_at: string;
  updated_at: string;
}

interface FakeRepoData {
  repo: FakeRepo;
  branches: FakeBranch[];
  issues: FakeIssue[];
  pullRequests: FakePullRequest[];
  releases: FakeRelease[];
  labels: FakeLabel[];
  milestones: FakeMilestone[];
  /** Conversation comments of issues, by issue number. */
  issueComments: Record<string, FakeComment[]>;
  /** Timelines of pull requests, by number. */
  timelines: Record<string, FakeTimelineEvent[]>;
  /** Line comments of pull requests, by number. */
  reviewComments: Record<string, FakeReviewComment[]>;
  /** Release asset bytes, base64, by "<tag>/<name>". */
  assetContent: Record<string, string>;
}

interface Store {
  user: FakeUser;
  repos: Map<string, FakeRepoData>; // keyed by "owner/name"
  starredRepoKeys: Set<string>;
  orgs: Map<string, FakeOrg>;
  orgRepoKeys: Map<string, string[]>; // org login -> repo keys
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

let nextId = 1000;
function genId(): number {
  return nextId++;
}

function now(): string {
  return new Date().toISOString();
}

// ─── Git-backed branches ─────────────────────────────────────────────────────

/** The bare repository behind a fake repo, when the test fixtures made one. */
function bareRepoPath(owner: string, repo: string): string | null {
  const path = resolve(GIT_REPOS_DIR, owner, `${repo}.git`);
  return existsSync(path) ? path : null;
}

function gitIn(bare: string, args: string[]): string | null {
  try {
    return execFileSync("git", args, {
      cwd: bare,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return null;
  }
}

function gitBranches(bare: string): FakeBranch[] {
  const out = gitIn(bare, ["for-each-ref", "--format=%(refname:short) %(objectname)", "refs/heads"]) ?? "";
  return out
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const [name, sha] = line.split(" ");
      return { name, commit: { sha, url: "" }, protected: false };
    });
}

function commitExists(bare: string, sha: string): boolean {
  return gitIn(bare, ["cat-file", "-e", `${sha}^{commit}`]) !== null;
}

function isAncestor(bare: string, ancestor: string, descendant: string): boolean {
  return gitIn(bare, ["merge-base", "--is-ancestor", ancestor, descendant]) !== null;
}

function countCommits(bare: string, range: string): number {
  return Number(gitIn(bare, ["rev-list", "--count", range]) ?? 0);
}

// ─── Issue and pull request views ────────────────────────────────────────────

function prState(pr: FakePullRequest): "open" | "closed" {
  return pr.state === "open" ? "open" : "closed";
}

function prMergedAt(pr: FakePullRequest): string | null {
  return pr.merged || pr.state === "merged" ? (pr.merged_at ?? pr.updated_at) : null;
}

/** A pull request as GitHub's pulls endpoints answer. */
function pullView(rd: FakeRepoData, pr: FakePullRequest) {
  const key = String(pr.number);
  return {
    ...pr,
    state: prState(pr),
    merged: prMergedAt(pr) !== null,
    merged_at: prMergedAt(pr),
    closed_at: pr.closed_at ?? (prState(pr) === "closed" ? pr.updated_at : null),
    html_url: `${rd.repo.html_url}/pull/${pr.number}`,
    comments: (rd.timelines[key] ?? []).filter((e) => e.event === "commented").length,
    review_comments: (rd.reviewComments[key] ?? []).length,
  };
}

/** A pull request as the issues listing shows it on GitHub. */
function pullAsIssue(rd: FakeRepoData, pr: FakePullRequest) {
  const view = pullView(rd, pr);
  return {
    id: pr.id,
    number: pr.number,
    title: pr.title,
    body: pr.body,
    state: view.state,
    labels: pr.labels,
    user: pr.user,
    assignees: [],
    milestone: null,
    comments: view.comments,
    created_at: pr.created_at,
    updated_at: pr.updated_at,
    closed_at: view.closed_at,
    html_url: view.html_url,
    pull_request: {
      url: `${HTML_BASE_URL}/api/repos/${rd.repo.full_name}/pulls/${pr.number}`,
      html_url: view.html_url,
      merged_at: view.merged_at,
    },
  };
}

function issueView(rd: FakeRepoData, issue: FakeIssue) {
  return {
    milestone: null,
    closed_at: issue.state === "closed" ? issue.updated_at : null,
    ...issue,
    comments: (rd.issueComments[String(issue.number)] ?? []).length || issue.comments,
    html_url: `${rd.repo.html_url}/issues/${issue.number}`,
  };
}

/** GitHub's issue listing: issues and pull requests, filtered and sorted. */
function listIssues(rd: FakeRepoData, query: URLSearchParams) {
  const state = query.get("state") || "open";
  const since = query.get("since");
  const sort = query.get("sort") || "created";
  const direction = query.get("direction") || "desc";
  let items: any[] = [
    ...rd.issues.map((issue) => issueView(rd, issue)),
    ...rd.pullRequests.map((pr) => pullAsIssue(rd, pr)),
  ];
  if (state !== "all") items = items.filter((item) => item.state === state);
  if (since) items = items.filter((item) => item.updated_at >= since);
  const field = sort === "updated" ? "updated_at" : "created_at";
  items.sort((a, b) => (a[field] === b[field] ? a.number - b.number : a[field] < b[field] ? -1 : 1));
  if (direction === "desc") items.reverse();
  return items;
}

function findRepo(params: Record<string, string>): FakeRepoData | undefined {
  return store.repos.get(`${params.owner}/${params.repo}`);
}

const NOT_FOUND = { status: 404, body: { message: "Not Found" } };

function makeRepo(
  overrides: Partial<FakeRepo> & { name: string; owner_login: string },
): FakeRepo {
  const ownerLogin = overrides.owner_login;
  const ownerType = overrides.owner?.type ?? "User";
  const ts = now();
  return {
    id: overrides.id ?? genId(),
    name: overrides.name,
    full_name: `${ownerLogin}/${overrides.name}`,
    owner: {
      login: ownerLogin,
      id: overrides.owner?.id ?? genId(),
      type: ownerType,
      avatar_url:
        overrides.owner?.avatar_url ??
        `https://fake-github.test/avatars/${ownerLogin}`,
    },
    private: overrides.private ?? false,
    html_url: `${HTML_BASE_URL}/${ownerLogin}/${overrides.name}`,
    clone_url:
      overrides.clone_url ??
      `${GIT_CLONE_BASE_URL}/${ownerLogin}/${overrides.name}.git`,
    description: overrides.description ?? `Fake repo ${overrides.name}`,
    fork: overrides.fork ?? false,
    archived: overrides.archived ?? false,
    disabled: overrides.disabled ?? false,
    visibility: overrides.visibility ?? "public",
    default_branch: overrides.default_branch ?? "main",
    language: overrides.language ?? "TypeScript",
    size: overrides.size ?? 128,
    has_issues: overrides.has_issues ?? true,
    has_wiki: overrides.has_wiki ?? true,
    topics: overrides.topics ?? [],
    created_at: overrides.created_at ?? ts,
    updated_at: overrides.updated_at ?? ts,
    pushed_at: overrides.pushed_at ?? ts,
  };
}

function makeRepoData(repo: FakeRepo): FakeRepoData {
  const sha = "a".repeat(40);
  return {
    repo,
    branches: [
      { name: repo.default_branch, commit: { sha, url: "" }, protected: false },
    ],
    issues: [],
    pullRequests: [],
    releases: [],
    issueComments: {},
    timelines: {},
    reviewComments: {},
    assetContent: {},
    labels: [
      {
        id: genId(),
        name: "bug",
        color: "d73a4a",
        description: "Something isn't working",
      },
      {
        id: genId(),
        name: "enhancement",
        color: "a2eeef",
        description: "New feature",
      },
    ],
    milestones: [],
  };
}

function defaultStore(): Store {
  const user: FakeUser = {
    login: "e2e-test-user",
    id: 1,
    avatar_url: "https://fake-github.test/avatars/e2e-test-user",
    type: "User",
    name: "E2E Test User",
    email: "e2e@test.local",
  };

  const repos = new Map<string, FakeRepoData>();
  const starredRepoKeys = new Set<string>();
  const orgs = new Map<string, FakeOrg>();
  const orgRepoKeys = new Map<string, string[]>();

  // Create a few personal repos
  for (const repoName of ["my-project", "dotfiles", "notes"]) {
    const repo = makeRepo({ name: repoName, owner_login: user.login });
    repos.set(`${user.login}/${repoName}`, makeRepoData(repo));
  }

  // Add an issue and PR to my-project
  const myProject = repos.get(`${user.login}/my-project`)!;
  myProject.issues.push({
    id: genId(),
    number: 1,
    title: "Initial issue for testing",
    body: "This is a test issue created by the fake GitHub server.",
    state: "open",
    labels: [myProject.labels[0]],
    user: { login: user.login, id: user.id },
    assignees: [{ login: user.login, id: user.id }],
    comments: 0,
    created_at: now(),
    updated_at: now(),
  });
  myProject.pullRequests.push({
    id: genId(),
    number: 2,
    title: "Add README",
    body: "Adding a README file.\n\nCloses #1",
    state: "open",
    merged: false,
    merge_commit_sha: null,
    head: { ref: "add-readme", sha: "b".repeat(40) },
    base: { ref: "main", sha: "a".repeat(40) },
    user: { login: user.login, id: user.id },
    labels: [],
    commits: 1,
    additions: 10,
    deletions: 0,
    changed_files: 1,
    created_at: now(),
    updated_at: now(),
  });
  myProject.releases.push({
    id: genId(),
    tag_name: "v1.0.0",
    name: "v1.0.0",
    body: "Initial release",
    draft: false,
    prerelease: false,
    created_at: now(),
    published_at: now(),
    assets: [],
  });
  myProject.milestones.push({
    id: genId(),
    number: 1,
    title: "v1.0",
    description: "First milestone",
    state: "open",
    due_on: null,
    created_at: now(),
    updated_at: now(),
  });

  // Create a starred repo from another user
  const starredRepo = makeRepo({
    name: "popular-lib",
    owner_login: "other-user",
    description: "A popular library that we starred",
  });
  const starredKey = "other-user/popular-lib";
  repos.set(starredKey, makeRepoData(starredRepo));
  starredRepoKeys.add(starredKey);

  // Create an organization with a repo
  const orgLogin = "test-org";
  orgs.set(orgLogin, {
    login: orgLogin,
    id: genId(),
    avatar_url: `https://fake-github.test/avatars/${orgLogin}`,
    description: "A test organization",
    public_repos: 1,
    total_private_repos: 0,
  });
  const orgRepo = makeRepo({
    name: "org-tool",
    owner_login: orgLogin,
    owner: {
      login: orgLogin,
      id: genId(),
      type: "Organization",
      avatar_url: "",
    },
  });
  const orgRepoKey = `${orgLogin}/org-tool`;
  repos.set(orgRepoKey, makeRepoData(orgRepo));
  orgRepoKeys.set(orgLogin, [orgRepoKey]);

  return { user, repos, starredRepoKeys, orgs, orgRepoKeys };
}

// ─── Routing ─────────────────────────────────────────────────────────────────

let store: Store = defaultStore();

type RouteHandler = (
  params: Record<string, string>,
  query: URLSearchParams,
  body: any,
) => { status: number; body: any; raw?: Buffer; headers?: Record<string, string> };

interface Route {
  method: string;
  pattern: RegExp;
  paramNames: string[];
  handler: RouteHandler;
}

function route(method: string, path: string, handler: RouteHandler): Route {
  // Convert :param segments to named capture groups
  const paramNames: string[] = [];
  const patternStr = path.replace(/:([a-zA-Z_]+)/g, (_m, name) => {
    paramNames.push(name);
    return "([^/]+)";
  });
  return {
    method,
    pattern: new RegExp(`^${patternStr}$`),
    paramNames,
    handler,
  };
}

function paginate<T>(items: T[], query: URLSearchParams): T[] {
  const page = parseInt(query.get("page") || "1", 10);
  const perPage = Math.min(parseInt(query.get("per_page") || "30", 10), 100);
  const start = (page - 1) * perPage;
  return items.slice(start, start + perPage);
}

function rateLimitHeaders(): Record<string, string> {
  const resetTime = Math.floor(Date.now() / 1000) + 3600;
  return {
    "x-ratelimit-limit": "5000",
    "x-ratelimit-remaining": "4999",
    "x-ratelimit-used": "1",
    "x-ratelimit-reset": resetTime.toString(),
  };
}

const boards = new Map<string, Array<{ board: any; options: any[]; items: any[] }>>();
const findBoard = ({ owner, number }: Record<string, string>) =>
  boards.get(owner)?.find(({ board }) => String(board.number) === number);

const routes: Route[] = [
  // ── Authenticated user ──────────────────────────────────────────
  route("GET", "/user", () => ({
    status: 200,
    body: store.user,
    headers: rateLimitHeaders(),
  })),

  // ── User repos ──────────────────────────────────────────────────
  route("GET", "/user/repos", (_p, query) => {
    const userRepos = Array.from(store.repos.values())
      .filter((rd) => rd.repo.owner.login === store.user.login)
      .map((rd) => rd.repo);
    return {
      status: 200,
      body: paginate(userRepos, query),
      headers: rateLimitHeaders(),
    };
  }),

  // ── Starred repos ───────────────────────────────────────────────
  route("GET", "/user/starred", (_p, query) => {
    const starred = Array.from(store.starredRepoKeys)
      .map((key) => store.repos.get(key)?.repo)
      .filter(Boolean);
    return {
      status: 200,
      body: paginate(starred as FakeRepo[], query),
      headers: rateLimitHeaders(),
    };
  }),

  // ── User organizations ──────────────────────────────────────────
  route("GET", "/user/orgs", (_p, query) => {
    const orgList = Array.from(store.orgs.values()).map((o) => ({
      login: o.login,
      id: o.id,
      avatar_url: o.avatar_url,
      description: o.description,
    }));
    return {
      status: 200,
      body: paginate(orgList, query),
      headers: rateLimitHeaders(),
    };
  }),

  // ── Org membership ──────────────────────────────────────────────
  route("GET", "/user/memberships/orgs/:org", (params) => {
    const org = store.orgs.get(params.org);
    if (!org) return { status: 404, body: { message: "Not Found" } };
    return {
      status: 200,
      body: {
        url: `https://fake-github.test/user/memberships/orgs/${params.org}`,
        state: "active",
        role: "admin",
        organization: org,
        user: store.user,
      },
      headers: rateLimitHeaders(),
    };
  }),

  // ── Single repo ─────────────────────────────────────────────────
  route("GET", "/repos/:owner/:repo", (params) => {
    const key = `${params.owner}/${params.repo}`;
    const rd = store.repos.get(key);
    if (!rd) return { status: 404, body: { message: "Not Found" } };
    return { status: 200, body: rd.repo, headers: rateLimitHeaders() };
  }),

  // ── Repo branches (from the bare repository when there is one) ──
  route("GET", "/repos/:owner/:repo/branches", (params, query) => {
    const rd = findRepo(params);
    if (!rd) return NOT_FOUND;
    const bare = bareRepoPath(params.owner, params.repo);
    const branches = bare ? gitBranches(bare) : rd.branches;
    return { status: 200, body: paginate(branches, query), headers: rateLimitHeaders() };
  }),

  route("GET", "/repos/:owner/:repo/branches/:branch", (params) => {
    const rd = findRepo(params);
    if (!rd) return NOT_FOUND;
    const bare = bareRepoPath(params.owner, params.repo);
    const branches = bare ? gitBranches(bare) : rd.branches;
    const branch = branches.find((b) => b.name === params.branch);
    if (!branch) return { status: 404, body: { message: "Branch not found" } };
    return { status: 200, body: branch, headers: rateLimitHeaders() };
  }),

  // ── Compare two commits: "ahead" when head contains base ────────
  route("GET", "/repos/:owner/:repo/compare/:basehead", (params) => {
    const rd = findRepo(params);
    if (!rd) return NOT_FOUND;
    const bare = bareRepoPath(params.owner, params.repo);
    const [base, head] = params.basehead.split("...");
    if (!bare || !base || !head || !commitExists(bare, base) || !commitExists(bare, head)) {
      return { status: 404, body: { message: "Not Found" } };
    }
    const status =
      base === head
        ? "identical"
        : isAncestor(bare, base, head)
          ? "ahead"
          : isAncestor(bare, head, base)
            ? "behind"
            : "diverged";
    const aheadBy = countCommits(bare, `${base}..${head}`);
    return {
      status: 200,
      body: {
        status,
        ahead_by: aheadBy,
        behind_by: countCommits(bare, `${head}..${base}`),
        total_commits: aheadBy,
        commits: [],
        files: [],
      },
      headers: rateLimitHeaders(),
    };
  }),

  // ── Git refs ────────────────────────────────────────────────────
  route("GET", "/repos/:owner/:repo/git/refs", (params) => {
    const rd = findRepo(params);
    if (!rd) return NOT_FOUND;
    const refs = rd.branches.map((b) => ({
      ref: `refs/heads/${b.name}`,
      node_id: "",
      url: "",
      object: { sha: b.commit.sha, type: "commit", url: "" },
    }));
    return { status: 200, body: refs, headers: rateLimitHeaders() };
  }),

  // ── Issues: pull requests included, as on GitHub ────────────────
  route("GET", "/repos/:owner/:repo/issues", (params, query) => {
    const rd = findRepo(params);
    if (!rd) return NOT_FOUND;
    return { status: 200, body: paginate(listIssues(rd, query), query), headers: rateLimitHeaders() };
  }),

  // ── Issue comments ──────────────────────────────────────────────
  route("GET", "/repos/:owner/:repo/issues/:issue_number/comments", (params, query) => {
    const rd = findRepo(params);
    if (!rd) return NOT_FOUND;
    const comments = rd.issueComments[params.issue_number] ?? [];
    return { status: 200, body: paginate(comments, query), headers: rateLimitHeaders() };
  }),

  // ── Timeline: conversation comments and reviews ─────────────────
  route("GET", "/repos/:owner/:repo/issues/:issue_number/timeline", (params, query) => {
    const rd = findRepo(params);
    if (!rd) return NOT_FOUND;
    const events = rd.timelines[params.issue_number] ?? [];
    return { status: 200, body: paginate(events, query), headers: rateLimitHeaders() };
  }),

  // ── Pull requests ───────────────────────────────────────────────
  route("GET", "/repos/:owner/:repo/pulls", (params, query) => {
    const rd = findRepo(params);
    if (!rd) return NOT_FOUND;
    const state = query.get("state") || "open";
    const pulls = rd.pullRequests
      .map((pr) => pullView(rd, pr))
      .filter((pr) => state === "all" || pr.state === state)
      .sort((a, b) => a.number - b.number);
    if ((query.get("direction") || "desc") === "desc") pulls.reverse();
    return { status: 200, body: paginate(pulls, query), headers: rateLimitHeaders() };
  }),

  route("GET", "/repos/:owner/:repo/pulls/:pull_number", (params) => {
    const rd = findRepo(params);
    if (!rd) return NOT_FOUND;
    const pr = rd.pullRequests.find((p) => p.number === parseInt(params.pull_number, 10));
    if (!pr) return NOT_FOUND;
    return { status: 200, body: pullView(rd, pr), headers: rateLimitHeaders() };
  }),

  route("GET", "/repos/:owner/:repo/pulls/:pull_number/commits", (params) => {
    const rd = findRepo(params);
    const pr = rd?.pullRequests.find((p) => p.number === parseInt(params.pull_number, 10));
    if (!rd || !pr) return NOT_FOUND;
    return {
      status: 200,
      body: [
        {
          sha: pr.head.sha,
          commit: { message: pr.title, author: { name: pr.user.login, date: pr.created_at } },
          author: { login: pr.user.login },
        },
      ],
      headers: rateLimitHeaders(),
    };
  }),

  route("GET", "/repos/:owner/:repo/pulls/:pull_number/files", (params) => {
    const rd = findRepo(params);
    const pr = rd?.pullRequests.find((p) => p.number === parseInt(params.pull_number, 10));
    if (!rd || !pr) return NOT_FOUND;
    return {
      status: 200,
      body: [
        {
          sha: "d".repeat(40),
          filename: "README.md",
          status: "modified",
          additions: pr.additions,
          deletions: pr.deletions,
          changes: pr.additions + pr.deletions,
        },
      ],
      headers: rateLimitHeaders(),
    };
  }),

  // ── Line comments of one pull request ───────────────────────────
  route("GET", "/repos/:owner/:repo/pulls/:pull_number/comments", (params, query) => {
    const rd = findRepo(params);
    if (!rd) return NOT_FOUND;
    const comments = rd.reviewComments[params.pull_number] ?? [];
    return { status: 200, body: paginate(comments, query), headers: rateLimitHeaders() };
  }),

  // ── Releases ────────────────────────────────────────────────────
  route("GET", "/repos/:owner/:repo/releases", (params, query) => {
    const rd = findRepo(params);
    if (!rd) return NOT_FOUND;
    return { status: 200, body: paginate(rd.releases, query), headers: rateLimitHeaders() };
  }),

  route("GET", "/repos/:owner/:repo/releases/:release_id/assets", (params) => {
    const rd = findRepo(params);
    const release = rd?.releases.find((r) => String(r.id) === params.release_id);
    if (!rd || !release) return NOT_FOUND;
    return { status: 200, body: release.assets, headers: rateLimitHeaders() };
  }),

  // ── Release asset download (browser_download_url) ───────────────
  route("GET", "/:owner/:repo/releases/download/:tag/:name", (params) => {
    const rd = findRepo(params);
    const content = rd?.assetContent[`${params.tag}/${params.name}`];
    if (content === undefined) return NOT_FOUND;
    return {
      status: 200,
      body: null,
      raw: Buffer.from(content, "base64"),
      headers: { "Content-Type": "application/octet-stream" },
    };
  }),

  // ── Labels ──────────────────────────────────────────────────────
  route("GET", "/repos/:owner/:repo/labels", (params, query) => {
    const key = `${params.owner}/${params.repo}`;
    const rd = store.repos.get(key);
    if (!rd) return { status: 404, body: { message: "Not Found" } };
    return {
      status: 200,
      body: paginate(rd.labels, query),
      headers: rateLimitHeaders(),
    };
  }),

  // ── Milestones ──────────────────────────────────────────────────
  route("GET", "/repos/:owner/:repo/milestones", (params, query) => {
    const key = `${params.owner}/${params.repo}`;
    const rd = store.repos.get(key);
    if (!rd) return { status: 404, body: { message: "Not Found" } };
    return {
      status: 200,
      body: paginate(rd.milestones, query),
      headers: rateLimitHeaders(),
    };
  }),

  // ── Project boards ──────────────────────────────────────────────
  // Set with POST /___mgmt/boards/:owner: [{ board, options, items }].
  route("POST", "/___mgmt/boards/:owner", (params, _query, body) => {
    boards.set(params.owner, body);
    return { status: 200, body: { message: "Boards set" } };
  }),
  ...["users", "orgs"].flatMap((kind) => [
    route("GET", `/${kind}/:owner/projectsV2`, (params) => ({
      status: 200,
      body: (boards.get(params.owner) ?? []).map(({ board }) => board).filter((board) => board.state === "open"),
    })),
    route("GET", `/${kind}/:owner/projectsV2/:number`, (params) => {
      const found = findBoard(params);
      return found ? { status: 200, body: found.board } : { status: 404, body: { message: "Not Found" } };
    }),
    route("GET", `/${kind}/:owner/projectsV2/:number/fields`, (params) => ({
      status: 200,
      body: [{ id: 5, name: "Status", data_type: "single_select", options: findBoard(params)?.options ?? [] }],
    })),
    route("GET", `/${kind}/:owner/projectsV2/:number/items`, (params) => ({
      status: 200,
      body: findBoard(params)?.items ?? [],
    })),
  ]),

  // ── Organization details ────────────────────────────────────────
  route("GET", "/orgs/:org", (params) => {
    const org = store.orgs.get(params.org);
    if (!org) return { status: 404, body: { message: "Not Found" } };
    return { status: 200, body: org, headers: rateLimitHeaders() };
  }),

  // ── Organization repos ──────────────────────────────────────────
  route("GET", "/orgs/:org/repos", (params, query) => {
    const keys = store.orgRepoKeys.get(params.org) ?? [];
    const orgRepos = keys.map((k) => store.repos.get(k)?.repo).filter(Boolean);
    return {
      status: 200,
      body: paginate(orgRepos as FakeRepo[], query),
      headers: rateLimitHeaders(),
    };
  }),

  // ── Rate limit ──────────────────────────────────────────────────
  route("GET", "/rate_limit", () => {
    const resetTime = Math.floor(Date.now() / 1000) + 3600;
    return {
      status: 200,
      body: {
        resources: {
          core: { limit: 5000, remaining: 4999, reset: resetTime, used: 1 },
          search: { limit: 30, remaining: 30, reset: resetTime, used: 0 },
        },
        rate: { limit: 5000, remaining: 4999, reset: resetTime, used: 1 },
      },
      headers: rateLimitHeaders(),
    };
  }),

  // ─── Management API ─────────────────────────────────────────────
  route("GET", "/___mgmt/health", () => ({
    status: 200,
    body: {
      status: "ok",
      repos: store.repos.size,
      orgs: store.orgs.size,
      starredCount: store.starredRepoKeys.size,
      gitCloneBaseUrl: GIT_CLONE_BASE_URL,
    },
  })),

  // Set the git clone base URL at runtime (for when the git-server starts later)
  route("POST", "/___mgmt/set-clone-url", (_p, _q, body) => {
    if (!body || !body.url) {
      return { status: 400, body: { message: "url is required" } };
    }
    const oldUrl = GIT_CLONE_BASE_URL;
    GIT_CLONE_BASE_URL = body.url.replace(/\/$/, "");

    // Update clone_url on all existing repos
    for (const rd of store.repos.values()) {
      const owner = rd.repo.owner.login;
      const name = rd.repo.name;
      rd.repo.clone_url = `${GIT_CLONE_BASE_URL}/${owner}/${name}.git`;
    }

    console.log(
      `[FakeGitHub] Clone base URL changed: ${oldUrl} → ${GIT_CLONE_BASE_URL}`,
    );
    return {
      status: 200,
      body: {
        message: "Clone URL base updated",
        oldUrl,
        newUrl: GIT_CLONE_BASE_URL,
        reposUpdated: store.repos.size,
      },
    };
  }),

  route("POST", "/___mgmt/reset", () => {
    nextId = 1000;
    store = defaultStore();
    return {
      status: 200,
      body: {
        message: "Store reset to defaults",
        gitCloneBaseUrl: GIT_CLONE_BASE_URL,
      },
    };
  }),

  route("POST", "/___mgmt/add-repo", (_p, _q, body) => {
    if (!body || !body.name || !body.owner_login) {
      return {
        status: 400,
        body: { message: "name and owner_login required" },
      };
    }
    const repo = makeRepo(body);
    const key = repo.full_name;
    const repoData = makeRepoData(repo);

    // Merge in optional pre-populated data
    if (body.issues && Array.isArray(body.issues)) {
      repoData.issues = body.issues;
    }
    if (body.pullRequests && Array.isArray(body.pullRequests)) {
      repoData.pullRequests = body.pullRequests;
    }
    if (body.releases && Array.isArray(body.releases)) {
      repoData.releases = body.releases;
    }
    if (body.labels && Array.isArray(body.labels)) {
      repoData.labels = body.labels;
    }
    if (body.milestones && Array.isArray(body.milestones)) {
      repoData.milestones = body.milestones;
    }
    if (body.branches && Array.isArray(body.branches)) {
      repoData.branches = body.branches;
    }
    for (const field of ["issueComments", "timelines", "reviewComments", "assetContent"] as const) {
      if (body[field] && typeof body[field] === "object") {
        repoData[field] = body[field];
      }
    }

    store.repos.set(key, repoData);

    if (body.starred) {
      store.starredRepoKeys.add(key);
    }

    // If the owner is an org, track the repo under that org
    if (repo.owner.type === "Organization") {
      const orgKeys = store.orgRepoKeys.get(repo.owner.login) ?? [];
      orgKeys.push(key);
      store.orgRepoKeys.set(repo.owner.login, orgKeys);
    }

    return { status: 201, body: { message: "Repo added", key } };
  }),

  // Edit an issue the way an edit on GitHub would: the given fields change
  // and updated_at moves to now.
  route("PATCH", "/___mgmt/repos/:owner/:repo/issues/:number", (params, _q, body) => {
    const rd = findRepo(params);
    const issue = rd?.issues.find((i) => i.number === parseInt(params.number, 10));
    if (!rd || !issue) return NOT_FOUND;
    for (const field of ["title", "body", "state"] as const) {
      if (typeof body?.[field] === "string") (issue as any)[field] = body[field];
    }
    issue.updated_at = now();
    issue.closed_at = issue.state === "closed" ? issue.updated_at : null;
    return { status: 200, body: issue };
  }),

  route("POST", "/___mgmt/add-org", (_p, _q, body) => {
    if (!body || !body.login) {
      return { status: 400, body: { message: "login required" } };
    }
    const org: FakeOrg = {
      login: body.login,
      id: body.id ?? genId(),
      avatar_url:
        body.avatar_url ?? `https://fake-github.test/avatars/${body.login}`,
      description: body.description ?? "",
      public_repos: body.public_repos ?? 0,
      total_private_repos: body.total_private_repos ?? 0,
    };
    store.orgs.set(org.login, org);
    if (!store.orgRepoKeys.has(org.login)) {
      store.orgRepoKeys.set(org.login, []);
    }
    return { status: 201, body: { message: "Org added", login: org.login } };
  }),

  route("POST", "/___mgmt/seed", (_p, _q, body) => {
    if (!body) {
      return { status: 400, body: { message: "Body required" } };
    }
    nextId = 1000;
    store = defaultStore();

    // Override user if provided
    if (body.user) {
      store.user = { ...store.user, ...body.user };
    }

    // Clear default repos if custom repos are provided
    if (body.repos && Array.isArray(body.repos)) {
      store.repos.clear();
      store.starredRepoKeys.clear();
      for (const r of body.repos) {
        const repo = makeRepo(r);
        const rd = makeRepoData(repo);
        if (r.issues) rd.issues = r.issues;
        if (r.pullRequests) rd.pullRequests = r.pullRequests;
        if (r.releases) rd.releases = r.releases;
        if (r.labels) rd.labels = r.labels;
        if (r.milestones) rd.milestones = r.milestones;
        if (r.branches) rd.branches = r.branches;
        store.repos.set(repo.full_name, rd);
        if (r.starred) store.starredRepoKeys.add(repo.full_name);
      }
    }

    // Clear/set orgs if provided
    if (body.orgs && Array.isArray(body.orgs)) {
      store.orgs.clear();
      store.orgRepoKeys.clear();
      for (const o of body.orgs) {
        const org: FakeOrg = {
          login: o.login,
          id: o.id ?? genId(),
          avatar_url: o.avatar_url ?? "",
          description: o.description ?? "",
          public_repos: o.public_repos ?? 0,
          total_private_repos: o.total_private_repos ?? 0,
        };
        store.orgs.set(org.login, org);
        store.orgRepoKeys.set(org.login, []);
      }
    }

    return {
      status: 200,
      body: {
        message: "Store seeded",
        repos: store.repos.size,
        orgs: store.orgs.size,
      },
    };
  }),
];

// ─── Server ──────────────────────────────────────────────────────────────────

function matchRoute(
  method: string,
  pathname: string,
): { route: Route; params: Record<string, string> } | null {
  // Try matching the pathname directly first
  for (const r of routes) {
    if (r.method !== method) continue;
    const match = pathname.match(r.pattern);
    if (match) {
      const params: Record<string, string> = {};
      r.paramNames.forEach((name, i) => {
        params[name] = decodeURIComponent(match[i + 1]);
      });
      return { route: r, params };
    }
  }

  // If no match, try stripping /api/v3 prefix (Octokit adds this for custom baseUrl)
  const apiV3Prefix = "/api/v3";
  if (pathname.startsWith(apiV3Prefix)) {
    const strippedPath = pathname.slice(apiV3Prefix.length) || "/";
    for (const r of routes) {
      if (r.method !== method) continue;
      const match = strippedPath.match(r.pattern);
      if (match) {
        const params: Record<string, string> = {};
        r.paramNames.forEach((name, i) => {
          params[name] = decodeURIComponent(match[i + 1]);
        });
        return { route: r, params };
      }
    }
  }

  return null;
}

async function readBody(req: http.IncomingMessage): Promise<any> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      if (!raw) return resolve(null);
      try {
        resolve(JSON.parse(raw));
      } catch {
        resolve(raw);
      }
    });
  });
}

const PORT = parseInt(
  process.env.PORT || process.env.FAKE_GITHUB_PORT || "4580",
  10,
);

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || "/", `http://localhost:${PORT}`);
  const method = (req.method || "GET").toUpperCase();
  const pathname = url.pathname;

  // CORS for local development
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader(
    "Access-Control-Allow-Methods",
    "GET, POST, PUT, DELETE, PATCH, OPTIONS",
  );
  res.setHeader(
    "Access-Control-Allow-Headers",
    "Content-Type, Authorization, Accept",
  );

  if (method === "OPTIONS") {
    res.writeHead(204);
    res.end();
    return;
  }

  const matched = matchRoute(method, pathname);

  if (!matched) {
    // Log unmatched requests for debugging
    console.warn(`[FakeGitHub] 404 ${method} ${pathname}`);
    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        message: "Not Found",
        documentation_url: "https://docs.github.com/rest",
      }),
    );
    return;
  }

  try {
    const body =
      method === "POST" || method === "PUT" || method === "PATCH"
        ? await readBody(req)
        : null;

    const result = matched.route.handler(
      matched.params,
      url.searchParams,
      body,
    );

    if (result.raw) {
      res.writeHead(result.status, {
        "Content-Length": String(result.raw.length),
        ...result.headers,
      });
      res.end(result.raw);
      return;
    }

    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      ...result.headers,
    };

    // Add link header for pagination (simplified)
    if (Array.isArray(result.body)) {
      const page = parseInt(url.searchParams.get("page") || "1", 10);
      const perPage = parseInt(url.searchParams.get("per_page") || "30", 10);
      // If we returned a full page, indicate there might be more
      if (result.body.length === perPage) {
        headers["link"] =
          `<${url.origin}${pathname}?page=${page + 1}&per_page=${perPage}>; rel="next"`;
      }
    }

    res.writeHead(result.status, headers);
    res.end(JSON.stringify(result.body));
  } catch (err) {
    console.error(`[FakeGitHub] Error handling ${method} ${pathname}:`, err);
    res.writeHead(500, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ message: "Internal Server Error" }));
  }
});

// "::" takes IPv4 and IPv6, so "localhost" works whichever one it resolves to.
server.listen(PORT, "::", () => {
  console.log(`[FakeGitHub] Fake GitHub API server running on port ${PORT}`);
  console.log(
    `[FakeGitHub] Management API: POST http://localhost:${PORT}/___mgmt/{seed,add-repo,add-org,reset}`,
  );
  console.log(
    `[FakeGitHub] Health check:   GET  http://localhost:${PORT}/___mgmt/health`,
  );
  console.log(`[FakeGitHub] Default user: ${store.user.login}`);
  console.log(
    `[FakeGitHub] Default repos: ${Array.from(store.repos.keys()).join(", ")}`,
  );
  console.log(
    `[FakeGitHub] Default starred: ${Array.from(store.starredRepoKeys).join(", ") || "(none)"}`,
  );
  console.log(
    `[FakeGitHub] Default orgs: ${Array.from(store.orgs.keys()).join(", ") || "(none)"}`,
  );
});

// Graceful shutdown
process.on("SIGTERM", () => {
  console.log("[FakeGitHub] Received SIGTERM, shutting down...");
  server.close(() => process.exit(0));
});
process.on("SIGINT", () => {
  console.log("[FakeGitHub] Received SIGINT, shutting down...");
  server.close(() => process.exit(0));
});

export { server, store, defaultStore };

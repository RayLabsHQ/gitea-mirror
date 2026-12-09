/**
 * The repository the metadata spec mirrors: a bare git repository built on
 * the spot, and the GitHub side the fake serves for it.
 *
 * Sized past the limits that broke real mirrors before: more issues than
 * one Gitea page (50) and more labels than Gitea's unpaged listing returns
 * (30, #670). Every timestamp falls in the few minutes before the fixture
 * is built: an incremental pass lists again what changed shortly before the
 * last pass, so the second sync gets every issue and pull request back and
 * has to match each one to what the first sync created.
 */

import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";

export const TRACKER_OWNER = "e2e-test-user";
export const TRACKER_REPO = "tracker";

export const ISSUE_COUNT = 60;
export const LABEL_COUNT = 35;
/** Issues 1 to this have two comments each. */
export const COMMENTED_ISSUES = 10;
export const RELEASE_TAG = "v1.0.0";
export const ASSET_NAME = "tracker-linux-amd64.tar.gz";

const AUTHOR = { login: "e2e-test-user", id: 1 };
const ALICE = { login: "alice", id: 501 };
const BOB = { login: "bob", id: 502 };

export const labelName = (i: number) => `topic-${String(i).padStart(2, "0")}`;
export const issueTitle = (n: number) => `Issue ${n}: tracker item ${n}`;
/** The title a mirrored issue gets on the destination. */
export const mirroredTitle = (n: number, title = issueTitle(n)) => `[GH-ISSUE #${n}] ${title}`;

function git(args: string[], cwd: string): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "E2E",
      GIT_AUTHOR_EMAIL: "e2e@test.local",
      GIT_COMMITTER_NAME: "E2E",
      GIT_COMMITTER_EMAIL: "e2e@test.local",
    },
  }).trim();
}

/**
 * Build <gitReposDir>/e2e-test-user/tracker.git with two commits and the
 * release tag, ready for dumb HTTP. Returns the head commit.
 */
export function createTrackerRepo(gitReposDir: string): string {
  const bare = join(gitReposDir, TRACKER_OWNER, `${TRACKER_REPO}.git`);
  const work = join(gitReposDir, ".work-tracker");
  rmSync(bare, { recursive: true, force: true });
  rmSync(work, { recursive: true, force: true });
  mkdirSync(work, { recursive: true });
  try {
    git(["init", "-q", "-b", "main"], work);
    git(["commit", "-q", "--allow-empty", "-m", "Initial commit"], work);
    execFileSync("sh", ["-c", "printf '# Tracker\\n\\nLine two\\n' > README.md"], { cwd: work });
    git(["add", "README.md"], work);
    git(["commit", "-q", "-m", "Add README"], work);
    git(["tag", RELEASE_TAG], work);
    git(["clone", "-q", "--bare", work, bare], gitReposDir);
    git(["update-server-info"], bare);
    return git(["rev-parse", "HEAD"], work);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

/** The bytes of the release asset, the same every run. */
export function assetBytes(): Buffer {
  const bytes = Buffer.alloc(200 * 1024);
  for (let i = 0; i < bytes.length; i++) bytes[i] = (i * 31 + 7) % 251;
  return bytes;
}

/** The body for the fake's /___mgmt/add-repo. */
export function trackerRepoBody(headSha: string, fakeGitHubUrl: string) {
  // Offsets are seconds; the largest (300) still lands before now.
  const base = Date.now() - 6 * 60_000;
  const at = (seconds: number) => new Date(base + seconds * 1000).toISOString();

  const labels = Array.from({ length: LABEL_COUNT }, (_, i) => ({
    id: 9000 + i,
    name: labelName(i + 1),
    color: ["d73a4a", "a2eeef", "0e8a16", "fbca04", "5319e7"][i % 5],
    description: `Topic ${i + 1}`,
  }));

  const milestones = [
    { number: 1, title: "v1.0", state: "closed", due_on: "2026-02-01T12:00:00Z" },
    { number: 2, title: "v1.1", state: "open", due_on: null },
    { number: 3, title: "v2.0", state: "open", due_on: null },
  ].map((m) => ({
    id: 8000 + m.number,
    description: `Milestone ${m.title}`,
    created_at: at(0),
    updated_at: at(1),
    ...m,
  })) as any[];

  const issueComments: Record<string, any[]> = {};
  const issues = Array.from({ length: ISSUE_COUNT }, (_, i) => {
    const n = i + 1;
    if (n <= COMMENTED_ISSUES) {
      issueComments[String(n)] = [
        { id: 70000 + n * 10, body: `First comment on issue ${n}`, user: ALICE, created_at: at(n + 1), updated_at: at(n + 1) },
        { id: 70000 + n * 10 + 1, body: `Second comment on issue ${n}`, user: BOB, created_at: at(n + 2), updated_at: at(n + 2) },
      ];
    }
    return {
      id: 60000 + n,
      number: n,
      title: issueTitle(n),
      body: `Body of issue ${n}.`,
      state: n % 5 === 0 ? "closed" : "open",
      labels: [labels[i % LABEL_COUNT], labels[(i + 7) % LABEL_COUNT]],
      milestone: n % 3 === 0 ? milestones[(n / 3) % 3] : null,
      user: AUTHOR,
      assignees: [],
      comments: issueComments[String(n)]?.length ?? 0,
      created_at: at(n),
      updated_at: at(n + 3),
      closed_at: n % 5 === 0 ? at(n + 3) : null,
    };
  });

  const pr = (number: number, title: string, state: "open" | "closed" | "merged") => ({
    id: 61000 + number,
    number,
    title,
    body: `Pull request ${number}.`,
    state,
    merged: state === "merged",
    merged_at: state === "merged" ? at(200 + number) : null,
    merge_commit_sha: state === "merged" ? headSha : null,
    head: { ref: `feature-${number}`, sha: headSha },
    base: { ref: "main", sha: headSha },
    user: ALICE,
    labels: [labels[0]],
    commits: 1,
    additions: 3,
    deletions: 1,
    changed_files: 1,
    created_at: at(100 + number),
    updated_at: at(200 + number),
  });
  const firstPr = ISSUE_COUNT + 1;
  const pullRequests = [
    pr(firstPr, "Add search", "merged"),
    pr(firstPr + 1, "Try a new parser", "closed"),
    pr(firstPr + 2, "Draft: dark mode", "open"),
  ];

  const timelines: Record<string, any[]> = {
    [firstPr]: [
      { event: "commented", id: 80001, body: "Search works on my machine.", user: BOB, created_at: at(150) },
      { event: "reviewed", id: 80002, body: "Looks good.", state: "approved", user: BOB, submitted_at: at(160) },
    ],
    [firstPr + 1]: [{ event: "commented", id: 80003, body: "Closing in favor of another approach.", user: ALICE, created_at: at(170) }],
  };
  const reviewComments: Record<string, any[]> = {
    [firstPr]: [
      {
        id: 80010,
        pull_request_review_id: 80002,
        body: "Should this line mention search?",
        user: BOB,
        created_at: at(158),
        path: "README.md",
        diff_hunk: "@@ -1,1 +1,3 @@\n # Tracker",
        line: 1,
        side: "RIGHT",
        commit_id: headSha,
      },
      {
        id: 80011,
        pull_request_review_id: 80002,
        in_reply_to_id: 80010,
        body: "It does now.",
        user: ALICE,
        created_at: at(159),
        path: "README.md",
        diff_hunk: "@@ -1,1 +1,3 @@\n # Tracker",
        line: 1,
        side: "RIGHT",
        commit_id: headSha,
      },
    ],
  };

  const bytes = assetBytes();
  const releases = [
    {
      id: 7001,
      tag_name: RELEASE_TAG,
      name: "Tracker 1.0.0",
      body: "First release.",
      draft: false,
      prerelease: false,
      created_at: at(300),
      published_at: at(300),
      assets: [
        {
          id: 7101,
          name: ASSET_NAME,
          size: bytes.length,
          content_type: "application/gzip",
          url: `${fakeGitHubUrl}/repos/${TRACKER_OWNER}/${TRACKER_REPO}/releases/assets/7101`,
          browser_download_url: `${fakeGitHubUrl}/${TRACKER_OWNER}/${TRACKER_REPO}/releases/download/${RELEASE_TAG}/${ASSET_NAME}`,
        },
      ],
    },
  ];

  return {
    name: TRACKER_REPO,
    owner_login: TRACKER_OWNER,
    description: "Issues, pull requests and a release for the metadata spec",
    topics: ["e2e", "tracker"],
    created_at: at(0),
    updated_at: at(300),
    pushed_at: at(300),
    labels,
    milestones,
    issues,
    issueComments,
    pullRequests,
    timelines,
    reviewComments,
    releases,
    assetContent: { [`${RELEASE_TAG}/${ASSET_NAME}`]: bytes.toString("base64") },
  };
}

/** Comments each pull request should end up with in Gitea. */
export const PR_COMMENT_COUNTS: Record<number, number> = {
  [ISSUE_COUNT + 1]: 4, // a comment, the review, two line comments
  [ISSUE_COUNT + 2]: 1,
  [ISSUE_COUNT + 3]: 0,
};

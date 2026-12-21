/**
 * 03 – Force-push protection.
 *
 * Rewrites my-project's main branch on the source and syncs under the two
 * strategies that watch for it:
 *
 *   - Smart (on-force-push): a fast-forward syncs without a snapshot; a
 *     force-push takes a snapshot first, then syncs.
 *   - Block & Approve (block-on-force-push): a force-push holds the sync
 *     with the mirror untouched until it is approved, and the approval takes
 *     a snapshot before it syncs.
 *
 * Detection asks the fake GitHub for branches and compares, which it answers
 * from the bare repositories, so it sees the real rewritten history. Each
 * snapshot is checked by cloning the bundle and finding the commit the
 * force-push dropped, and the Smart one is restored into a new repository
 * through the API (#810).
 */

import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { test, expect, type APIRequestContext } from "@playwright/test";
import {
  APP_URL,
  GITEA_URL,
  GITEA_MIRROR_ORG,
  GiteaAPI,
  findRepository,
  getAppSessionCookies,
  runRepoJob,
  saveConfig,
  waitFor,
} from "./helpers";

const GIT_REPOS_DIR = join(resolve(dirname(fileURLToPath(import.meta.url))), "git-repos");
const SOURCE = join(GIT_REPOS_DIR, "e2e-test-user", "my-project.git");
const REPO = "my-project";

function git(args: string[], cwd: string): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Force Push Bot",
      GIT_AUTHOR_EMAIL: "force-push@test.local",
      GIT_COMMITTER_NAME: "Force Push Bot",
      GIT_COMMITTER_EMAIL: "force-push@test.local",
    },
  }).trim();
}

const sourceHead = () => git(["rev-parse", "refs/heads/main"], SOURCE);

/**
 * Change the source's main branch in a working copy and push it back.
 * `rewrite` drops the last commit before committing, so the push is a
 * force-push. Returns the new head.
 */
function pushToSource(label: string, { rewrite }: { rewrite: boolean }): string {
  const work = mkdtempSync(join(tmpdir(), "e2e-force-push-"));
  try {
    git(["clone", "-q", SOURCE, work], tmpdir());
    if (rewrite) git(["reset", "-q", "--hard", "HEAD~1"], work);
    execFileSync("sh", ["-c", `printf '%s\\n' "$1" >> history.txt`, "sh", label], { cwd: work });
    git(["add", "history.txt"], work);
    git(["commit", "-q", "-m", label], work);
    git(["push", "-q", "--force", "origin", "HEAD:main"], work);
    git(["update-server-info"], SOURCE);
    return git(["rev-parse", "HEAD"], work);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

/** Snapshot activity rows for my-project, newest first. */
async function snapshots(request: APIRequestContext, cookies: string): Promise<any[]> {
  const query = new URLSearchParams({ name: REPO, limit: "1000", summary: "0" });
  const resp = await request.get(`${APP_URL}/api/activities?${query}`, { headers: { Cookie: cookies } });
  expect(resp.status()).toBe(200);
  const { activities } = await resp.json();
  return activities.filter(
    (a: any) => a.repositoryName === REPO && /snapshot created/i.test(a.message ?? ""),
  );
}

/** The bundle a snapshot activity names must restore `commit`. */
function expectBundleHas(activity: any, commit: string): void {
  const bundle = /at (\S+\.bundle)\.?$/.exec(activity.details ?? "")?.[1];
  expect(bundle, `bundle path in "${activity.details}"`).toBeTruthy();
  expect(existsSync(bundle!), `${bundle} should exist`).toBe(true);
  const restored = mkdtempSync(join(tmpdir(), "e2e-bundle-"));
  try {
    git(["clone", "-q", "--mirror", bundle!, restored], tmpdir());
    expect(git(["cat-file", "-t", commit], restored), `${commit} in ${bundle}`).toBe("commit");
  } finally {
    rmSync(restored, { recursive: true, force: true });
  }
}

test.describe("E2E: Force-push protection", () => {
  test.describe.configure({ mode: "serial", timeout: 300_000 });

  let giteaApi: GiteaAPI;
  let cookies = "";
  let repoId = "";
  /** The head the Smart force-push dropped, which its snapshot holds. */
  let smartDropped = "";

  const mirrorHead = async () => (await giteaApi.getBranch(GITEA_MIRROR_ORG, REPO, "main"))?.commit?.id;
  const waitForMirrorHead = (sha: string) =>
    waitFor(async () => (await mirrorHead()) === sha, {
      timeout: 30_000,
      interval: 1_000,
      label: `mirror main at ${sha.slice(0, 7)}`,
    });
  const useStrategy = async (request: APIRequestContext, backupStrategy: string) =>
    saveConfig(request, await giteaApi.createToken(), cookies, {
      giteaConfig: { backupStrategy, backupRetentionCount: 20 },
    });

  test.beforeAll(async () => {
    giteaApi = new GiteaAPI(GITEA_URL);
  });

  test.afterAll(async () => {
    await giteaApi.dispose();
  });

  test("Setup: my-project is mirrored at the source's head", async ({ request }) => {
    cookies = await getAppSessionCookies(request);
    const row = await findRepository(request, cookies, `e2e-test-user/${REPO}`);
    expect(row?.mirroredLocation, "spec 01 must have mirrored my-project").toBeTruthy();
    repoId = row.id;
    await waitForMirrorHead(sourceHead());
  });

  test("Smart: a fast-forward syncs without a snapshot", async ({ request }) => {
    await useStrategy(request, "on-force-push");
    const before = (await snapshots(request, cookies)).length;
    const head = pushToSource("fast-forward", { rewrite: false });

    const row = await runRepoJob(request, cookies, repoId, "sync-repo");
    expect(row.status, row.errorMessage ?? "").toBe("synced");
    await waitForMirrorHead(head);
    expect((await snapshots(request, cookies)).length).toBe(before);
  });

  test("Smart: a force-push takes a snapshot, then syncs", async ({ request }) => {
    const dropped = sourceHead();
    const before = (await snapshots(request, cookies)).length;
    const head = pushToSource("rewritten under Smart", { rewrite: true });

    const row = await runRepoJob(request, cookies, repoId, "sync-repo");
    expect(row.status, row.errorMessage ?? "").toBe("synced");
    const after = await snapshots(request, cookies);
    expect(after.length).toBe(before + 1);
    expectBundleHas(after[0], dropped);
    await waitForMirrorHead(head);
    smartDropped = dropped;
  });

  test("Restore: the snapshot becomes a new private repository with the dropped history", async ({ request }) => {
    const headers = { Cookie: cookies };
    const list = await request.get(`${APP_URL}/api/snapshots?repositoryId=${repoId}`, { headers });
    expect(list.status(), await list.text()).toBe(200);
    const [newest] = (await list.json()).snapshots;
    expect(newest?.reason).toBe("force-push");
    expect(newest?.defaultBranch).toBe("main");

    const name = `${REPO}-restored`;
    const restore = (data: object) =>
      request.post(`${APP_URL}/api/snapshots/restore`, { headers, data, failOnStatusCode: false });
    await giteaApi.deleteRepo(GITEA_MIRROR_ORG, name);
    try {
      const resp = await restore({ snapshotId: newest.id, owner: GITEA_MIRROR_ORG, name });
      expect(resp.status(), await resp.text()).toBe(202);
      const { jobId } = await resp.json();

      let job: any;
      await waitFor(
        async () => {
          const query = new URLSearchParams({ repositoryId: repoId, limit: "200", summary: "0" });
          const activities = (await (await request.get(`${APP_URL}/api/activities?${query}`, { headers })).json()).activities;
          job = activities.find((a: any) => a.id === jobId);
          return Boolean(job && !job.inProgress);
        },
        { timeout: 60_000, interval: 1_000, label: "restore finished" },
      );
      expect(job.status, job.details).toBe("synced");

      const restored = await giteaApi.getRepo(GITEA_MIRROR_ORG, name);
      expect(restored?.mirror).toBe(false);
      expect(restored?.private).toBe(true);
      expect(restored?.has_actions).toBe(false);
      expect(restored?.default_branch).toBe("main");
      // Forgejo lists a pushed branch a moment after the push is done.
      await waitFor(
        async () => (await giteaApi.getBranch(GITEA_MIRROR_ORG, name, "main"))?.commit?.id === smartDropped,
        { timeout: 30_000, interval: 1_000, label: "restored main at the dropped commit" },
      );

      // A name that is taken is refused before anything runs.
      const again = await restore({ snapshotId: newest.id, owner: GITEA_MIRROR_ORG, name });
      expect(again.status()).toBe(409);
    } finally {
      await giteaApi.deleteRepo(GITEA_MIRROR_ORG, name);
    }
  });

  test("Block & Approve: a force-push holds the sync until approved", async ({ request }) => {
    await useStrategy(request, "block-on-force-push");
    const dropped = sourceHead();
    const head = pushToSource("rewritten under Block & Approve", { rewrite: true });

    const held = await runRepoJob(request, cookies, repoId, "sync-repo");
    expect(held.status, held.errorMessage ?? "").toBe("pending-approval");
    expect(held.errorMessage).toContain("Force-push detected");
    expect(await mirrorHead(), "the mirror keeps the old history while held").toBe(dropped);

    const before = (await snapshots(request, cookies)).length;
    const approved = await runRepoJob(request, cookies, repoId, { approve: "approve" });
    expect(approved.status, approved.errorMessage ?? "").toBe("synced");
    const after = await snapshots(request, cookies);
    expect(after.length).toBe(before + 1);
    expectBundleHas(after[0], dropped);
    await waitForMirrorHead(head);
  });

  test("Cleanup: back to no snapshots for the specs after this one", async ({ request }) => {
    await useStrategy(request, "disabled");
  });
});

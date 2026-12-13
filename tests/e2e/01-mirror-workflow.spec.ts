/**
 * 01 – The first mirror, end to end.
 *
 * Signs up, saves the GitHub and destination settings, imports the
 * repositories from the fake GitHub and mirrors them, then checks the
 * mirrors on the destination against the source repositories: branches,
 * tags, commits and files. A repository created on the source afterwards is
 * imported by the next sync, and a commit pushed to the source reaches its
 * mirror when the repository syncs.
 */

import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { test, expect } from "@playwright/test";
import {
  APP_URL,
  GITEA_URL,
  GITEA_MIRROR_ORG,
  GiteaAPI,
  fakeGitHub,
  findRepository,
  getAppSessionCookies,
  getRepositoryIds,
  runRepoJob,
  saveConfig,
  signInViaBrowser,
  triggerMirrorJobs,
  waitFor,
} from "./helpers";

const GIT_REPOS_DIR = join(resolve(dirname(fileURLToPath(import.meta.url))), "git-repos");
const SOURCE_OWNER = "e2e-test-user";
const PERSONAL = ["my-project", "dotfiles", "notes"];
const NEW_REPO = "added-later";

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

const bare = (name: string) => join(GIT_REPOS_DIR, SOURCE_OWNER, `${name}.git`);

/** Commit a file to a bare source repository's main branch; returns the new head. */
function commitToSource(name: string, file: string, content: string): string {
  const work = join(GIT_REPOS_DIR, `.work-${name}`);
  rmSync(work, { recursive: true, force: true });
  try {
    git(["clone", "-q", bare(name), work], GIT_REPOS_DIR);
    execFileSync("sh", ["-c", `printf '%s' "$1" > "$2"`, "sh", content, file], { cwd: work });
    git(["add", file], work);
    git(["commit", "-q", "-m", `Update ${file}`], work);
    git(["push", "-q", "origin", "HEAD:main"], work);
    git(["update-server-info"], bare(name));
    return git(["rev-parse", "HEAD"], work);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

test.describe("E2E: Mirror workflow", () => {
  test.describe.configure({ mode: "serial", timeout: 300_000 });

  let giteaApi: GiteaAPI;
  let cookies = "";

  test.beforeAll(async () => {
    giteaApi = new GiteaAPI(GITEA_URL);
  });

  test.afterAll(async () => {
    await giteaApi.dispose();
  });

  test("Step 1: destination admin, token and organization", async () => {
    await giteaApi.ensureAdminUser();
    expect(await giteaApi.createToken()).toBeTruthy();
    await giteaApi.ensureOrg(GITEA_MIRROR_ORG);
    expect(await giteaApi.getJson(`/orgs/${GITEA_MIRROR_ORG}`)).toBeTruthy();
  });

  test("Step 2: sign up and save the settings", async ({ request }) => {
    cookies = await getAppSessionCookies(request);
    await saveConfig(request, giteaApi.getTokenValue(), cookies);

    const resp = await request.get(`${APP_URL}/api/config`, { headers: { Cookie: cookies } });
    expect(resp.status()).toBe(200);
    const config = await resp.json();
    expect(config.giteaConfig?.url).toBe(GITEA_URL);
    expect(config.giteaConfig?.organization).toBe(GITEA_MIRROR_ORG);
  });

  test("Step 3: import the repositories from GitHub", async ({ request }) => {
    const resp = await request.post(`${APP_URL}/api/sync`, {
      headers: { "Content-Type": "application/json", Cookie: cookies },
      failOnStatusCode: false,
    });
    expect(resp.status(), await resp.text()).toBe(200);

    const { repos } = await getRepositoryIds(request, cookies);
    const names = repos.map((r: any) => r.fullName);
    console.log(`[Import] ${names.join(", ")}`);
    for (const name of [...PERSONAL.map((n) => `${SOURCE_OWNER}/${n}`), "other-user/popular-lib"]) {
      expect(names, `${name} should be imported`).toContain(name);
    }
    for (const repo of repos) expect(repo.status, repo.fullName).toBe("imported");
  });

  test("Step 4: mirror them all", async ({ request }) => {
    const { ids } = await getRepositoryIds(request, cookies);
    expect(await triggerMirrorJobs(request, cookies, ids, 0)).toBe(200);

    let repos: any[] = [];
    await waitFor(
      async () => {
        repos = (await getRepositoryIds(request, cookies)).repos;
        return repos.every((r: any) => ["mirrored", "failed"].includes(r.status));
      },
      { timeout: 120_000, interval: 2_000, label: "every repository mirrored" },
    );
    for (const repo of repos) {
      expect(repo.status, `${repo.fullName}: ${repo.errorMessage ?? ""}`).toBe("mirrored");
      expect(repo.mirroredLocation, repo.fullName).toBeTruthy();
    }
  });

  test("Step 5: the mirrors match their sources", async () => {
    for (const name of PERSONAL) {
      const mirror = await giteaApi.getRepo(GITEA_MIRROR_ORG, name);
      expect(mirror, `${GITEA_MIRROR_ORG}/${name} should exist`).toBeTruthy();
      expect(mirror.mirror, `${name} should be a pull mirror`).toBe(true);

      // Every branch at the same commit as on the source.
      const sourceBranches = git(["for-each-ref", "--format=%(refname:short) %(objectname)", "refs/heads"], bare(name))
        .split("\n")
        .map((line) => line.split(" "));
      await waitFor(
        async () => {
          const branches = await giteaApi.listBranches(GITEA_MIRROR_ORG, name);
          const bySha = new Map(branches.map((b: any) => [b.name, b.commit?.id]));
          return sourceBranches.every(([branch, sha]) => bySha.get(branch) === sha);
        },
        { timeout: 30_000, interval: 2_000, label: `${name} branches match the source` },
      );
    }

    const tags = (await giteaApi.listTags(GITEA_MIRROR_ORG, "my-project")).map((t: any) => t.name);
    expect(tags.sort()).toEqual(["v1.0.0", "v1.1.0"]);
    expect(await giteaApi.getFileContent(GITEA_MIRROR_ORG, "my-project", "README.md")).toContain("My Project");
    expect(await giteaApi.getFileContent(GITEA_MIRROR_ORG, "dotfiles", ".bashrc")).toBeTruthy();
  });

  test("Step 6: a repository created on the source is imported by the next sync", async ({ request }) => {
    // A new bare repository with one commit, and GitHub listing it.
    rmSync(bare(NEW_REPO), { recursive: true, force: true });
    const work = join(GIT_REPOS_DIR, `.work-${NEW_REPO}`);
    rmSync(work, { recursive: true, force: true });
    mkdirSync(work, { recursive: true });
    git(["init", "-q", "-b", "main"], work);
    execFileSync("sh", ["-c", "printf 'new\\n' > README.md"], { cwd: work });
    git(["add", "README.md"], work);
    git(["commit", "-q", "-m", "First commit"], work);
    git(["clone", "-q", "--bare", work, bare(NEW_REPO)], GIT_REPOS_DIR);
    git(["update-server-info"], bare(NEW_REPO));
    const head = git(["rev-parse", "HEAD"], work);
    rmSync(work, { recursive: true, force: true });
    await fakeGitHub(request, "POST", "/add-repo", { name: NEW_REPO, owner_login: SOURCE_OWNER });

    const resp = await request.post(`${APP_URL}/api/sync`, {
      headers: { "Content-Type": "application/json", Cookie: cookies },
      failOnStatusCode: false,
    });
    expect(resp.status(), await resp.text()).toBe(200);
    const row = await findRepository(request, cookies, `${SOURCE_OWNER}/${NEW_REPO}`);
    expect(row, "the new repository should be imported").toBeTruthy();
    expect(row.status).toBe("imported");

    const mirrored = await runRepoJob(request, cookies, row.id, "mirror-repo");
    expect(mirrored.status, mirrored.errorMessage ?? "").toBe("mirrored");
    await waitFor(
      async () => (await giteaApi.getBranch(GITEA_MIRROR_ORG, NEW_REPO, "main"))?.commit?.id === head,
      { timeout: 30_000, interval: 2_000, label: `${NEW_REPO} mirrored with its commit` },
    );
  });

  test("Step 7: a commit pushed to the source reaches the mirror on sync", async ({ request }) => {
    const head = commitToSource("dotfiles", "CHANGELOG.md", "Pushed after the first mirror\n");
    const row = await findRepository(request, cookies, `${SOURCE_OWNER}/dotfiles`);
    const synced = await runRepoJob(request, cookies, row.id, "sync-repo");
    expect(synced.status, synced.errorMessage ?? "").toBe("synced");

    await waitFor(
      async () => (await giteaApi.getBranch(GITEA_MIRROR_ORG, "dotfiles", "main"))?.commit?.id === head,
      { timeout: 30_000, interval: 2_000, label: "dotfiles main at the pushed commit" },
    );
    expect(await giteaApi.getFileContent(GITEA_MIRROR_ORG, "dotfiles", "CHANGELOG.md")).toContain(
      "Pushed after the first mirror",
    );
  });

  test("Step 8: the web interface shows the mirrored repositories", async ({ page }) => {
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await signInViaBrowser(page);

    await page.goto(`${APP_URL}/repositories`);
    for (const name of PERSONAL) {
      await expect(
        page.getByText(name, { exact: true }).filter({ visible: true }).first(),
        `${name} on the Repositories page`,
      ).toBeVisible({ timeout: 30_000 });
    }
    await expect(page.locator("[data-sonner-toast]", { hasText: /error/i })).toHaveCount(0);
    expect(errors).toEqual([]);
  });
});

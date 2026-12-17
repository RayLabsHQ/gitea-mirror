/**
 * 07 – Issues and pull requests from a Gitea or Forgejo source (#720).
 *
 * The source is a second instance of the destination's image (source-e2e in
 * docker-compose.e2e.yml), so the Gitea run reads from Gitea and the Forgejo
 * run from Forgejo. The spec builds a repository there through the API, with
 * labels, a milestone, issues, a comment, an uploaded file, a pull request
 * with a conversation comment and a line comment, and a pull request from a
 * fork that is then deleted, whose changed files Forgejo fails to list
 * (#727). It connects the source with
 * the read scopes the docs list, mirrors the repository, and checks each item
 * on the destination. A second sync must create nothing new.
 */

import { test, expect, type APIRequestContext } from "@playwright/test";
import {
  APP_URL,
  GITEA_ADMIN_PASS,
  GITEA_ADMIN_USER,
  GITEA_URL,
  GiteaAPI,
  SOURCE_URL,
  getAppSessionCookies,
  getRepository,
  runRepoJob,
  saveConfig,
} from "./helpers";

const ORG = "forge-team";
const REPO = "forge-tracker";
const SOURCE_HOST = new URL(SOURCE_URL).host;
/** The source's ROOT_URL, which its API uses for every link it returns. */
const SOURCE_ROOT = "https://forge-source";
const LOG_TEXT = "panic: index out of range\n";

const METADATA_ON = {
  mirrorReleases: false,
  mirrorMetadata: true,
  issueComments: true,
  pullRequestComments: true,
  uploads: true,
  metadataComponents: { issues: true, pullRequests: true, labels: true, milestones: true },
};

interface Snapshot {
  issues: number;
  comments: number;
  labels: number;
  milestones: number;
  assets: number;
}

test.describe("E2E: Gitea or Forgejo source", () => {
  test.describe.configure({ mode: "serial", timeout: 300_000 });

  let giteaApi: GiteaAPI;
  let sourceApi: GiteaAPI;
  let cookies = "";
  let sourceId = "";
  let repoId = "";
  let repoPath = "";
  let afterFirst: Snapshot;

  /** One call to the source's API with the admin token. */
  async function source(request: APIRequestContext, method: string, path: string, data?: unknown) {
    const resp = await request.fetch(`${SOURCE_URL}/api/v1${path}`, {
      method,
      headers: { Authorization: `token ${await sourceApi.createToken()}` },
      data,
      failOnStatusCode: false,
    });
    expect(resp.ok(), `${method} ${path}: ${resp.status()} ${await resp.text()}`).toBeTruthy();
    return resp.status() === 204 ? null : resp.json();
  }

  const issues = () => giteaApi.listAll(`${repoPath}/issues?state=all&type=issues`);
  const byTitle = async (title: string) => {
    const all = await issues();
    const matches = all.filter((i: any) => i.title === title);
    expect(matches.length, `issues titled "${title}" among ${all.map((i: any) => i.title).join(", ")}`).toBe(1);
    return matches[0];
  };
  const comments = (number: number) => giteaApi.listAll(`${repoPath}/issues/${number}/comments`);

  async function snapshot(): Promise<Snapshot> {
    const all = await issues();
    let assets = 0;
    for (const issue of all) assets += (issue.assets ?? []).length;
    return {
      issues: all.length,
      comments: all.reduce((sum: number, i: any) => sum + (i.comments ?? 0), 0),
      labels: (await giteaApi.listAll(`${repoPath}/labels`)).length,
      milestones: (await giteaApi.listAll(`${repoPath}/milestones?state=all`)).length,
      assets,
    };
  }

  test.beforeAll(async () => {
    giteaApi = new GiteaAPI(GITEA_URL);
    sourceApi = new GiteaAPI(SOURCE_URL);
  });

  test.afterAll(async () => {
    await giteaApi.dispose();
    await sourceApi.dispose();
  });

  test("Step 1: build a repository on the source", async ({ request }) => {
    await sourceApi.ensureOrg(ORG);
    await source(request, "POST", `/orgs/${ORG}/repos`, {
      name: REPO,
      auto_init: true,
      default_branch: "main",
      private: false,
    });
    const repo = `/repos/${ORG}/${REPO}`;

    const bug = await source(request, "POST", `${repo}/labels`, { name: "bug", color: "#d73a4a", description: "Something is broken" });
    await source(request, "POST", `${repo}/labels`, { name: "android", color: "#2a8726" });
    const milestone = await source(request, "POST", `${repo}/milestones`, { title: "v1.0", description: "First release" });

    // Issue 1: a label, the milestone, a comment, and an uploaded file linked
    // the way the web editor links it, by path.
    await source(request, "POST", `${repo}/issues`, {
      title: "Crash on start",
      body: "It crashes when it starts.",
      labels: [bug.id],
      milestone: milestone.id,
    });
    const upload = await request.post(`${SOURCE_URL}/api/v1${repo}/issues/1/assets`, {
      headers: { Authorization: `token ${await sourceApi.createToken()}` },
      multipart: { attachment: { name: "crash.txt", mimeType: "text/plain", buffer: Buffer.from(LOG_TEXT) } },
      failOnStatusCode: false,
    });
    expect(upload.ok(), `upload: ${upload.status()} ${await upload.text()}`).toBeTruthy();
    const { uuid } = await upload.json();
    await source(request, "PATCH", `${repo}/issues/1`, { body: `It crashes when it starts.\n\nLog: [crash.txt](/attachments/${uuid})` });
    await source(request, "POST", `${repo}/issues/1/comments`, { body: "Same here on Android." });

    // Issue 2: closed.
    await source(request, "POST", `${repo}/issues`, { title: "Typo in README", body: "Second line." });
    await source(request, "PATCH", `${repo}/issues/2`, { state: "closed" });

    // Pull request 3: one commit on a new branch, a conversation comment and
    // a review with a line comment.
    await source(request, "POST", `${repo}/contents/src/search.txt`, {
      content: Buffer.from("line one\nline two\n").toString("base64"),
      message: "Add search",
      branch: "main",
      new_branch: "feature/search",
    });
    const pull = await source(request, "POST", `${repo}/pulls`, {
      head: "feature/search",
      base: "main",
      title: "Add search",
      body: "Adds search.",
    });
    expect(pull.number).toBe(3);
    await source(request, "POST", `${repo}/issues/3/comments`, { body: "Looks good so far." });
    await source(request, "POST", `${repo}/pulls/3/reviews`, {
      event: "COMMENT",
      body: "One note.",
      comments: [{ path: "src/search.txt", body: "Name this better.", new_position: 2 }],
    });

    // Pull request 4: from a fork, deleted afterwards as forks often are once
    // merged. Forgejo then answers its changed files with a 500 (#727).
    const fork = await source(request, "POST", `${repo}/forks`, {});
    await source(request, "POST", `/repos/${fork.full_name}/contents/docs/fork.txt`, {
      content: Buffer.from("from a fork\nsecond line\n").toString("base64"),
      message: "Add notes from a fork",
      branch: "main",
      new_branch: "fork-notes",
    });
    const forkPull = await source(request, "POST", `${repo}/pulls`, {
      head: `${fork.owner.login}:fork-notes`,
      base: "main",
      title: "Notes from a fork",
      body: "From a fork.",
    });
    expect(forkPull.number).toBe(4);
    await source(request, "DELETE", `/repos/${fork.full_name}`);
  });

  test("Step 2: connect the source with read scopes and mirror the repository", async ({ request }) => {
    cookies = await getAppSessionCookies(request);
    await saveConfig(request, await giteaApi.createToken(), cookies, { mirrorOptions: METADATA_ON });

    // The scopes the docs list for a Gitea or Forgejo source.
    const tokenResp = await request.post(`${SOURCE_URL}/api/v1/users/${GITEA_ADMIN_USER}/tokens`, {
      headers: { Authorization: `Basic ${btoa(`${GITEA_ADMIN_USER}:${GITEA_ADMIN_PASS}`)}` },
      data: { name: `gitea-mirror-${Date.now()}`, scopes: ["read:repository", "read:user", "read:organization", "read:issue"] },
      failOnStatusCode: false,
    });
    expect(tokenResp.ok(), `token: ${tokenResp.status()} ${await tokenResp.text()}`).toBeTruthy();
    const readToken = (await tokenResp.json()).sha1;

    const sourceResp = await request.post(`${APP_URL}/api/sources`, {
      headers: { "Content-Type": "application/json", Cookie: cookies },
      data: { name: "E2E source", provider: "gitea", url: SOURCE_URL, token: readToken },
      failOnStatusCode: false,
    });
    expect(sourceResp.ok(), `add source: ${sourceResp.status()} ${await sourceResp.text()}`).toBeTruthy();
    sourceId = (await sourceResp.json()).source?.id ?? "";

    const importResp = await request.post(`${APP_URL}/api/sync/repository`, {
      headers: { "Content-Type": "application/json", Cookie: cookies },
      data: { owner: ORG, repo: REPO, host: SOURCE_HOST },
      failOnStatusCode: false,
    });
    expect(importResp.ok(), `import: ${importResp.status()} ${await importResp.text()}`).toBeTruthy();
    const imported = (await importResp.json()).repository;
    expect(imported?.sourceProvider).toBe("gitea");
    expect(imported?.cloneUrl).toBe(`${SOURCE_ROOT}/${ORG}/${REPO}.git`);
    repoId = imported.id;

    const row = await runRepoJob(request, cookies, repoId, "mirror-repo", { timeout: 240_000 });
    expect(row.status, row.errorMessage ?? "").toBe("mirrored");
    expect(row.mirroredLocation).toBeTruthy();
    repoPath = `/repos/${row.mirroredLocation}`;
  });

  test("Step 3: issues arrive with their labels, milestone, comment and file", async () => {
    const titles = (await issues()).map((i: any) => i.title).sort();
    expect(titles).toEqual([
      "[GH-ISSUE #1] Crash on start",
      "[GH-ISSUE #2] Typo in README",
      "[PR #3] Add search",
      // Deleting the fork may close the pull request.
      expect.stringMatching(/^\[PR #4\] (\[CLOSED\] )?Notes from a fork$/),
    ]);

    const crash = await byTitle("[GH-ISSUE #1] Crash on start");
    expect(crash.state).toBe("open");
    expect(crash.labels.map((l: any) => l.name)).toContain("bug");
    expect(crash.milestone?.title).toBe("v1.0");
    expect(crash.body).toContain(`Originally created by @${GITEA_ADMIN_USER} on ${SOURCE_HOST}`);
    expect(crash.body).toContain(`Original issue: ${SOURCE_ROOT}/${ORG}/${REPO}/issues/1`);
    expect(crash.body).not.toContain("GitHub");

    // The uploaded file is copied onto the destination and the link follows it.
    expect(crash.assets, "the uploaded file should be attached on the destination").toHaveLength(1);
    const copy = crash.assets[0];
    expect(crash.body).toContain(`[crash.txt](/attachments/${copy.uuid})`);
    expect((await giteaApi.download(copy.browser_download_url)).toString()).toBe(LOG_TEXT);

    const crashComments = await comments(crash.number);
    expect(crashComments).toHaveLength(1);
    expect(crashComments[0].body).toContain(`@${GITEA_ADMIN_USER} commented on ${SOURCE_HOST}`);
    expect(crashComments[0].body).toContain("Same here on Android.");

    expect((await byTitle("[GH-ISSUE #2] Typo in README")).state).toBe("closed");

    // With issues on, labels are created as issues use them, as for GitHub:
    // "android" is on no issue, so it stays behind.
    const labels = (await giteaApi.listAll(`${repoPath}/labels`)).map((l: any) => l.name);
    expect(labels.sort()).toEqual(["bug", "pull-request"]);
    const milestones = await giteaApi.listAll(`${repoPath}/milestones?state=all`);
    expect(milestones.map((m: any) => m.title)).toEqual(["v1.0"]);
    expect(milestones[0].description).toBe("First release");
  });

  test("Step 4: the pull request arrives with its commit, file and comments", async () => {
    const pull = await byTitle("[PR #3] Add search");
    expect(pull.state).toBe("open");
    expect(pull.body).toContain(`**Original PR:** ${SOURCE_ROOT}/${ORG}/${REPO}/pulls/3`);
    expect(pull.body).toContain("**Base:** `main` ← **Head:** `feature/search`");
    expect(pull.body).toContain("### 📝 Commits (1)");
    expect(pull.body).toContain("Add search");
    expect(pull.body).toContain("➕ `src/search.txt`");
    expect(pull.body).toContain(`This issue represents a pull request on ${SOURCE_HOST}.`);
    expect(pull.body).not.toContain("GitHub");

    const bodies = (await comments(pull.number)).map((c: any) => c.body as string);
    expect(bodies.some((b) => b.includes("Looks good so far.")), bodies.join("\n---\n")).toBe(true);
    expect(bodies.some((b) => b.includes("One note.")), bodies.join("\n---\n")).toBe(true);
    const line = bodies.find((b) => b.includes("Name this better."));
    expect(line, bodies.join("\n---\n")).toBeTruthy();
    expect(line).toContain("`src/search.txt` line 2");
    expect(line).toContain(`on ${SOURCE_HOST}`);

  });

  test("Step 4b: the pull request from the deleted fork arrives with its changed files", async () => {
    const pull = (await issues()).find((i: any) => i.title.startsWith('[PR #4]'));
    expect(pull, "the issue for pull request 4").toBeTruthy();
    expect(pull.body).toContain("### 📝 Commits (1)");
    expect(pull.body).toContain("Add notes from a fork");
    expect(pull.body).toContain("**1 file changed** (+2 additions, -0 deletions)");
    expect(pull.body).toContain("➕ `docs/fork.txt` (+2 -0)");
    expect(pull.body).not.toContain("did not return");
    expect(pull.body).not.toContain("cannot show");

    afterFirst = await snapshot();
  });

  test("Step 5: a second sync creates nothing new", async ({ request }) => {
    const row = await runRepoJob(request, cookies, repoId, "sync-repo", { timeout: 240_000 });
    expect(row.status, row.errorMessage ?? "").toBe("synced");
    expect(await snapshot()).toEqual(afterFirst);
    expect((await getRepository(request, cookies, repoId)).status).toBe("synced");
  });

  test("Step 6: remove the source", async ({ request }) => {
    expect(sourceId, "the source id").toBeTruthy();
    const resp = await request.delete(`${APP_URL}/api/sources/${sourceId}?confirmRemoveSource=true`, {
      headers: { Cookie: cookies },
      failOnStatusCode: false,
    });
    expect(resp.status(), `remove source: ${await resp.text()}`).toBe(200);
  });
});

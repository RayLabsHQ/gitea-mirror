/**
 * 02 – Issues, pull requests, labels, milestones and releases.
 *
 * Mirrors the tracker repository (metadata-fixture.ts) with every metadata
 * option on, then checks the destination item by item: more issues than one
 * page, more labels than an unpaged listing returns, comments, pull
 * requests with their conversation and line comments, and a release asset
 * byte for byte. A second sync must create nothing new, and an issue edited
 * on GitHub must change on the destination.
 *
 * The fake GitHub has no GraphQL endpoint, so this covers the REST reads.
 */

import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { test, expect } from "@playwright/test";
import {
  APP_URL,
  FAKE_GITHUB_URL,
  GITEA_URL,
  GITEA_MIRROR_ORG,
  GiteaAPI,
  fakeGitHub,
  findRepository,
  getAppSessionCookies,
  runRepoJob,
  saveConfig,
} from "./helpers";
import { supportsProjectBoards } from "../../src/lib/project-board-support";
import {
  ASSET_NAME,
  COMMENTED_ISSUES,
  ISSUE_COUNT,
  LABEL_COUNT,
  PR_COMMENT_COUNTS,
  RELEASE_TAG,
  TRACKER_OWNER,
  TRACKER_REPO,
  assetBytes,
  createTrackerRepo,
  labelName,
  mirroredTitle,
  trackerRepoBody,
} from "./metadata-fixture";

const GIT_REPOS_DIR = join(resolve(dirname(fileURLToPath(import.meta.url))), "git-repos");
const REPO_PATH = `/repos/${GITEA_MIRROR_ORG}/${TRACKER_REPO}`;
const FIRST_PR = ISSUE_COUNT + 1;

const PR_TITLES: Record<number, string> = {
  [FIRST_PR]: `[PR #${FIRST_PR}] [MERGED] Add search`,
  [FIRST_PR + 1]: `[PR #${FIRST_PR + 1}] [CLOSED] Try a new parser`,
  [FIRST_PR + 2]: `[PR #${FIRST_PR + 2}] Draft: dark mode`,
};

const METADATA_ON = {
  mirrorReleases: true,
  mirrorMetadata: true,
  issueComments: true,
  pullRequestComments: true,
  metadataComponents: { issues: true, pullRequests: true, labels: true, milestones: true, wiki: true },
};

interface Snapshot {
  issues: number;
  comments: number;
  labels: number;
  milestones: number;
  assets: number;
}

test.describe("E2E: Metadata", () => {
  test.describe.configure({ mode: "serial", timeout: 300_000 });

  let giteaApi: GiteaAPI;
  let cookies = "";
  let repoId = "";
  let headSha = "";
  let afterFirst: Snapshot;

  const issues = () => giteaApi.listAll(`${REPO_PATH}/issues?state=all&type=issues`);
  const byTitle = async (title: string) => {
    const matches = (await issues()).filter((i: any) => i.title === title);
    expect(matches.length, `issues titled "${title}"`).toBe(1);
    return matches[0];
  };
  const comments = (number: number) => giteaApi.listAll(`${REPO_PATH}/issues/${number}/comments`);

  async function snapshot(): Promise<Snapshot> {
    const all = await issues();
    const release = await giteaApi.getJson(`${REPO_PATH}/releases/tags/${RELEASE_TAG}`);
    return {
      issues: all.length,
      comments: all.reduce((sum: number, i: any) => sum + (i.comments ?? 0), 0),
      labels: (await giteaApi.listAll(`${REPO_PATH}/labels`)).length,
      milestones: (await giteaApi.listAll(`${REPO_PATH}/milestones?state=all`)).length,
      assets: release?.assets?.length ?? 0,
    };
  }

  test.beforeAll(async () => {
    giteaApi = new GiteaAPI(GITEA_URL);
  });

  test.afterAll(async () => {
    await giteaApi.dispose();
  });

  test("Step 1: import the tracker repository with metadata on", async ({ request }) => {
    cookies = await getAppSessionCookies(request);
    headSha = createTrackerRepo(GIT_REPOS_DIR);
    await fakeGitHub(request, "POST", "/add-repo", trackerRepoBody(headSha, FAKE_GITHUB_URL));
    await saveConfig(request, await giteaApi.createToken(), cookies, { mirrorOptions: METADATA_ON });

    const resp = await request.post(`${APP_URL}/api/sync`, {
      headers: { "Content-Type": "application/json", Cookie: cookies },
      failOnStatusCode: false,
    });
    expect(resp.status(), await resp.text()).toBe(200);
    const row = await findRepository(request, cookies, `${TRACKER_OWNER}/${TRACKER_REPO}`);
    expect(row, "tracker should be imported").toBeTruthy();
    repoId = row.id;
  });

  test("Step 2: the first mirror copies everything", async ({ request }) => {
    const row = await runRepoJob(request, cookies, repoId, "mirror-repo", { timeout: 240_000 });
    expect(row.status, row.errorMessage ?? "").toBe("mirrored");

    // Issues and pull requests: every one once, past the first page.
    const all = await issues();
    const titles = all.map((i: any) => i.title);
    const expected = [
      ...Array.from({ length: ISSUE_COUNT }, (_, i) => mirroredTitle(i + 1)),
      ...Object.values(PR_TITLES),
    ];
    expect(titles.slice().sort()).toEqual(expected.slice().sort());

    // Labels: all 35, none twice (#670).
    const labels = (await giteaApi.listAll(`${REPO_PATH}/labels`)).map((l: any) => l.name);
    expect(new Set(labels).size, `duplicate labels: ${labels.join(", ")}`).toBe(labels.length);
    for (let i = 1; i <= LABEL_COUNT; i++) expect(labels).toContain(labelName(i));

    // Topics.
    expect((await giteaApi.getJson(`${REPO_PATH}/topics`)).topics.sort()).toEqual(["e2e", "tracker"]);

    // Milestones with their state.
    const milestones = await giteaApi.listAll(`${REPO_PATH}/milestones?state=all`);
    expect(milestones.map((m: any) => m.title).sort()).toEqual(["v1.0", "v1.1", "v2.0"]);
    expect(milestones.find((m: any) => m.title === "v1.0").state).toBe("closed");

    // One issue in detail: labels, milestone, comments.
    const issue3 = await byTitle(mirroredTitle(3));
    expect(issue3.labels.map((l: any) => l.name).sort()).toEqual([labelName(3), labelName(10)]);
    expect(issue3.milestone?.title).toBe("v1.1");
    expect((await byTitle(mirroredTitle(5))).state).toBe("closed");

    const issue4Comments = (await comments((await byTitle(mirroredTitle(4))).number)).map((c: any) => c.body);
    expect(issue4Comments).toHaveLength(2);
    expect(issue4Comments[0]).toContain("First comment on issue 4");
    expect(issue4Comments[1]).toContain("Second comment on issue 4");
    const commented = all.filter((i: any) => i.comments > 0 && i.title.startsWith("[GH-ISSUE"));
    expect(commented).toHaveLength(COMMENTED_ISSUES);

    // Pull requests: the conversation, the review and the line comments.
    for (const [number, title] of Object.entries(PR_TITLES)) {
      const prIssue = await byTitle(title);
      expect(prIssue.labels.map((l: any) => l.name)).toContain("pull-request");
      expect(await comments(prIssue.number), title).toHaveLength(PR_COMMENT_COUNTS[Number(number)]);
    }
    const merged = await comments((await byTitle(PR_TITLES[FIRST_PR])).number);
    const bodies = merged.map((c: any) => c.body).join("\n---\n");
    expect(bodies).toContain("Search works on my machine.");
    expect(bodies).toContain("approved");
    expect(bodies).toContain("Should this line mention search?");
    expect(bodies).toContain("It does now.");

    // The line comment links to the line in the mirror, and the link works.
    const link = `${GITEA_URL}/${GITEA_MIRROR_ORG}/${TRACKER_REPO}/src/commit/${headSha}/README.md#L1`;
    expect(bodies).toContain(`(${link})`);
    const page = await request.get(link.split("#")[0], { failOnStatusCode: false });
    expect(page.status(), link).toBe(200);

    // The release asset, byte for byte.
    const release = await giteaApi.getJson(`${REPO_PATH}/releases/tags/${RELEASE_TAG}`);
    expect(release, "the release should exist").toBeTruthy();
    expect(release.assets.map((a: any) => a.name)).toEqual([ASSET_NAME]);
    const asset = release.assets[0];
    expect(asset.size).toBe(assetBytes().length);
    expect((await giteaApi.download(asset.browser_download_url)).equals(assetBytes())).toBe(true);

    afterFirst = await snapshot();
    console.log(`[Metadata] After the first mirror: ${JSON.stringify(afterFirst)}`);
  });

  test("Step 3: a second sync creates nothing new", async ({ request }) => {
    const row = await runRepoJob(request, cookies, repoId, "sync-repo", { timeout: 180_000 });
    expect(row.status, row.errorMessage ?? "").toBe("synced");
    expect(await snapshot()).toEqual(afterFirst);
  });

  test("Step 4: an issue edited on GitHub changes on the destination", async ({ request }) => {
    const renamed = "Issue 7: renamed on GitHub";
    await fakeGitHub(request, "PATCH", `/repos/${TRACKER_OWNER}/${TRACKER_REPO}/issues/7`, {
      title: renamed,
      body: "Edited body of issue 7.",
      state: "closed",
    });

    const row = await runRepoJob(request, cookies, repoId, "sync-repo", { timeout: 180_000 });
    expect(row.status, row.errorMessage ?? "").toBe("synced");

    const titles = (await issues()).map((i: any) => i.title);
    expect(titles).not.toContain(mirroredTitle(7));
    const edited = await byTitle(mirroredTitle(7, renamed));
    expect(edited.state).toBe("closed");
    expect(edited.body).toContain("Edited body of issue 7.");
    expect(await snapshot()).toEqual(afterFirst);
  });

  test("Step 5: a project board holds the mirrored issues (Gitea 28 and later)", async ({ request }) => {
    const { version } = await giteaApi.getJson("/version");
    test.skip(!supportsProjectBoards(version), `${version} has no API for project boards`);

    const option = (id: string, name: string) => ({ id, name: { raw: name, html: name }, color: "GREEN" });
    const item = (number: number, status: string | null) => ({
      id: number,
      content_type: "Issue",
      archived_at: null,
      content: { number, repository_url: `${FAKE_GITHUB_URL}/repos/${TRACKER_OWNER}/${TRACKER_REPO}` },
      fields: [{ id: 5, name: "Status", data_type: "single_select", value: status ? { id: status } : null }],
    });
    const setBoard = (updated_at: string, items: unknown[]) =>
      fakeGitHub(request, "POST", "/boards/e2e-test-user", [
        {
          board: { node_id: "PVT_e2e", number: 1, title: "E2E roadmap", short_description: "", public: true, state: "open", updated_at },
          options: [option("a", "Todo"), option("b", "Done")],
          items,
        },
      ]);
    const columns = async () => {
      const board = (await giteaApi.listAll(`/orgs/${GITEA_MIRROR_ORG}/projects`)).find((b: any) => b.title === "E2E roadmap");
      if (!board) return null;
      const path = `/orgs/${GITEA_MIRROR_ORG}/projects/${board.id}/columns`;
      return Promise.all(
        (await giteaApi.listAll(path)).map(async (column: any) => [
          column.title,
          (await giteaApi.listAll(`${path}/${column.id}/issues`)).map((issue: any) => issue.title),
        ]),
      );
    };
    const sync = async () => {
      const row = await runRepoJob(request, cookies, repoId, "sync-repo", { timeout: 180_000 });
      expect(row.status, row.errorMessage ?? "").toBe("synced");
    };

    await setBoard("2026-01-01T00:00:00Z", [item(3, "a"), item(1, "a"), item(2, null)]);
    await saveConfig(request, await giteaApi.createToken(), cookies, {
      mirrorOptions: { ...METADATA_ON, metadataComponents: { ...METADATA_ON.metadataComponents, projectBoards: true } },
    });
    await sync();
    // Boards follow once the sync is done.
    await expect.poll(columns, { timeout: 60_000 }).toEqual([
      ["No status", [mirroredTitle(2)]],
      ["Todo", [mirroredTitle(3), mirroredTitle(1)]],
      ["Done", []],
    ]);

    await setBoard("2026-01-02T00:00:00Z", [item(1, "a"), item(3, "b")]);
    await sync();
    await expect.poll(columns, { timeout: 60_000 }).toEqual([
      ["No status", []],
      ["Todo", [mirroredTitle(1)]],
      ["Done", [mirroredTitle(3)]],
    ]);
  });
});

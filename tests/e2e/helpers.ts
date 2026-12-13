/**
 * Shared helpers for E2E tests.
 *
 * Exports constants, the GiteaAPI wrapper, auth helpers (sign-up / sign-in),
 * the saveConfig helper, and a generic waitFor polling utility.
 */

import {
  expect,
  request as playwrightRequest,
  type Page,
  type APIRequestContext,
} from "@playwright/test";

// ─── Constants ───────────────────────────────────────────────────────────────

export const APP_URL = process.env.APP_URL || "http://localhost:4321";
export const GITEA_URL = process.env.GITEA_URL || "http://localhost:3333";
/** A second instance of the destination's image, used as a Gitea or Forgejo source. */
export const SOURCE_URL = process.env.SOURCE_URL || "http://localhost:3334";
export const FAKE_GITHUB_URL =
  process.env.FAKE_GITHUB_URL || "http://localhost:4580";
export const GIT_SERVER_URL =
  process.env.GIT_SERVER_URL || "http://localhost:4590";

export const GITEA_ADMIN_USER = "e2e_admin";
export const GITEA_ADMIN_PASS = "e2eAdminPass123!";
export const GITEA_ADMIN_EMAIL = "admin@e2e-test.local";

export const APP_USER_EMAIL = "e2e@test.local";
export const APP_USER_PASS = "E2eTestPass123!";
export const APP_USER_NAME = "e2e-tester";

export const GITEA_MIRROR_ORG = "github-mirrors";

// ─── waitFor ─────────────────────────────────────────────────────────────────

/** Retry a function until it returns truthy or timeout is reached. */
export async function waitFor(
  fn: () => Promise<boolean>,
  {
    timeout = 60_000,
    interval = 2_000,
    label = "condition",
  }: { timeout?: number; interval?: number; label?: string } = {},
): Promise<void> {
  const deadline = Date.now() + timeout;
  let lastErr: Error | undefined;
  while (Date.now() < deadline) {
    try {
      if (await fn()) return;
    } catch (e) {
      lastErr = e instanceof Error ? e : new Error(String(e));
    }
    await new Promise((r) => setTimeout(r, interval));
  }
  throw new Error(
    `waitFor("${label}") timed out after ${timeout}ms` +
      (lastErr ? `: ${lastErr.message}` : ""),
  );
}

// ─── GiteaAPI ────────────────────────────────────────────────────────────────

/**
 * Direct HTTP helper for talking to Gitea's API.
 *
 * Uses a manually-created APIRequestContext so it can be shared across
 * beforeAll / afterAll / individual tests without hitting Playwright's
 * "fixture from beforeAll cannot be reused" restriction.
 */
export class GiteaAPI {
  private token = "";
  private ctx: APIRequestContext | null = null;

  constructor(private baseUrl: string) {}

  /** Lazily create (and cache) a Playwright APIRequestContext. */
  private async getCtx(): Promise<APIRequestContext> {
    if (!this.ctx) {
      this.ctx = await playwrightRequest.newContext({
        baseURL: this.baseUrl,
      });
    }
    return this.ctx;
  }

  /** Dispose of the underlying context – call in afterAll. */
  async dispose(): Promise<void> {
    if (this.ctx) {
      await this.ctx.dispose();
      this.ctx = null;
    }
  }

  /** Create the admin user via Gitea's sign-up form (first user becomes admin). */
  async ensureAdminUser(): Promise<void> {
    const ctx = await this.getCtx();

    // Check if admin already exists by trying basic-auth
    try {
      const resp = await ctx.get(`/api/v1/user`, {
        headers: {
          Authorization: `Basic ${btoa(`${GITEA_ADMIN_USER}:${GITEA_ADMIN_PASS}`)}`,
        },
        failOnStatusCode: false,
      });
      if (resp.ok()) {
        console.log("[GiteaAPI] Admin user already exists");
        return;
      }
    } catch {
      // Expected on first run
    }

    // Register through the form – first user auto-becomes admin
    console.log("[GiteaAPI] Creating admin via sign-up form...");
    const signUpResp = await ctx.post(`/user/sign_up`, {
      form: {
        user_name: GITEA_ADMIN_USER,
        password: GITEA_ADMIN_PASS,
        retype: GITEA_ADMIN_PASS,
        email: GITEA_ADMIN_EMAIL,
      },
      failOnStatusCode: false,
      maxRedirects: 5,
    });
    console.log(`[GiteaAPI] Sign-up response status: ${signUpResp.status()}`);

    // Verify
    const check = await ctx.get(`/api/v1/user`, {
      headers: {
        Authorization: `Basic ${btoa(`${GITEA_ADMIN_USER}:${GITEA_ADMIN_PASS}`)}`,
      },
      failOnStatusCode: false,
    });
    if (!check.ok()) {
      throw new Error(
        `Failed to verify admin user after creation (status ${check.status()})`,
      );
    }
    console.log("[GiteaAPI] Admin user verified");
  }

  /** Generate a Gitea API token for the admin user. */
  async createToken(): Promise<string> {
    if (this.token) return this.token;
    const ctx = await this.getCtx();

    const tokenName = `e2e-token-${Date.now()}`;
    const resp = await ctx.post(`/api/v1/users/${GITEA_ADMIN_USER}/tokens`, {
      headers: {
        Authorization: `Basic ${btoa(`${GITEA_ADMIN_USER}:${GITEA_ADMIN_PASS}`)}`,
        "Content-Type": "application/json",
      },
      data: {
        name: tokenName,
        scopes: [
          "read:user",
          "write:user",
          "read:organization",
          "write:organization",
          "read:repository",
          "write:repository",
          "read:issue",
          "write:issue",
          "read:misc",
          "write:misc",
          "read:admin",
          "write:admin",
        ],
      },
    });
    expect(
      resp.ok(),
      `Failed to create Gitea token: ${resp.status()}`,
    ).toBeTruthy();
    const data = await resp.json();
    this.token = data.sha1 || data.token;
    console.log(`[GiteaAPI] Created token: ${tokenName}`);
    return this.token;
  }

  /** Create an organization in Gitea. */
  async ensureOrg(orgName: string): Promise<void> {
    const ctx = await this.getCtx();
    const token = await this.createToken();

    // Check if org exists
    const check = await ctx.get(`/api/v1/orgs/${orgName}`, {
      headers: { Authorization: `token ${token}` },
      failOnStatusCode: false,
    });
    if (check.ok()) {
      console.log(`[GiteaAPI] Org ${orgName} already exists`);
      return;
    }

    const resp = await ctx.post(`/api/v1/orgs`, {
      headers: {
        Authorization: `token ${token}`,
        "Content-Type": "application/json",
      },
      data: {
        username: orgName,
        full_name: orgName,
        description: "E2E test mirror organization",
        visibility: "public",
      },
    });
    expect(resp.ok(), `Failed to create org: ${resp.status()}`).toBeTruthy();
    console.log(`[GiteaAPI] Created org: ${orgName}`);
  }

  /** List repos in a Gitea org. */
  async listOrgRepos(orgName: string): Promise<any[]> {
    const ctx = await this.getCtx();
    const token = await this.createToken();
    const resp = await ctx.get(`/api/v1/orgs/${orgName}/repos`, {
      headers: { Authorization: `token ${token}` },
      failOnStatusCode: false,
    });
    if (!resp.ok()) return [];
    return resp.json();
  }

  /** List repos for the admin user. */
  async listUserRepos(): Promise<any[]> {
    const ctx = await this.getCtx();
    const token = await this.createToken();
    const resp = await ctx.get(`/api/v1/users/${GITEA_ADMIN_USER}/repos`, {
      headers: { Authorization: `token ${token}` },
      failOnStatusCode: false,
    });
    if (!resp.ok()) return [];
    return resp.json();
  }

  /** Get a specific repo. */
  async getRepo(owner: string, name: string): Promise<any | null> {
    const ctx = await this.getCtx();
    const token = await this.createToken();
    const resp = await ctx.get(`/api/v1/repos/${owner}/${name}`, {
      headers: { Authorization: `token ${token}` },
      failOnStatusCode: false,
    });
    if (!resp.ok()) return null;
    return resp.json();
  }

  /** List branches for a repo. */
  async listBranches(owner: string, name: string): Promise<any[]> {
    const ctx = await this.getCtx();
    const token = await this.createToken();
    const resp = await ctx.get(`/api/v1/repos/${owner}/${name}/branches`, {
      headers: { Authorization: `token ${token}` },
      failOnStatusCode: false,
    });
    if (!resp.ok()) return [];
    return resp.json();
  }

  /** List tags for a repo. */
  async listTags(owner: string, name: string): Promise<any[]> {
    const ctx = await this.getCtx();
    const token = await this.createToken();
    const resp = await ctx.get(`/api/v1/repos/${owner}/${name}/tags`, {
      headers: { Authorization: `token ${token}` },
      failOnStatusCode: false,
    });
    if (!resp.ok()) return [];
    return resp.json();
  }

  /** List commits for a repo (on default branch). */
  async listCommits(
    owner: string,
    name: string,
    opts?: { sha?: string; limit?: number },
  ): Promise<any[]> {
    const ctx = await this.getCtx();
    const token = await this.createToken();
    const params = new URLSearchParams();
    if (opts?.sha) params.set("sha", opts.sha);
    if (opts?.limit) params.set("limit", String(opts.limit));
    const qs = params.toString() ? `?${params.toString()}` : "";
    const resp = await ctx.get(
      `/api/v1/repos/${owner}/${name}/commits${qs}`,
      {
        headers: { Authorization: `token ${token}` },
        failOnStatusCode: false,
      },
    );
    if (!resp.ok()) return [];
    return resp.json();
  }

  /** Get a single branch (includes the commit SHA). */
  async getBranch(
    owner: string,
    name: string,
    branch: string,
  ): Promise<any | null> {
    const ctx = await this.getCtx();
    const token = await this.createToken();
    const resp = await ctx.get(
      `/api/v1/repos/${owner}/${name}/branches/${branch}`,
      {
        headers: { Authorization: `token ${token}` },
        failOnStatusCode: false,
      },
    );
    if (!resp.ok()) return null;
    return resp.json();
  }

  /** Get file content from a repo. */
  async getFileContent(
    owner: string,
    name: string,
    filePath: string,
    ref?: string,
  ): Promise<string | null> {
    const ctx = await this.getCtx();
    const token = await this.createToken();
    const refQuery = ref ? `?ref=${encodeURIComponent(ref)}` : "";
    const resp = await ctx.get(
      `/api/v1/repos/${owner}/${name}/raw/${filePath}${refQuery}`,
      {
        headers: { Authorization: `token ${token}` },
        failOnStatusCode: false,
      },
    );
    if (!resp.ok()) return null;
    return resp.text();
  }

  /** Get a commit by SHA. */
  async getCommit(
    owner: string,
    name: string,
    sha: string,
  ): Promise<any | null> {
    const ctx = await this.getCtx();
    const token = await this.createToken();
    const resp = await ctx.get(
      `/api/v1/repos/${owner}/${name}/git/commits/${sha}`,
      {
        headers: { Authorization: `token ${token}` },
        failOnStatusCode: false,
      },
    );
    if (!resp.ok()) return null;
    return resp.json();
  }

  /** Trigger mirror sync for a repo via the Gitea API directly. */
  async triggerMirrorSync(owner: string, name: string): Promise<boolean> {
    const ctx = await this.getCtx();
    const token = await this.createToken();
    const resp = await ctx.post(
      `/api/v1/repos/${owner}/${name}/mirror-sync`,
      {
        headers: { Authorization: `token ${token}` },
        failOnStatusCode: false,
      },
    );
    return resp.ok() || resp.status() === 200;
  }

  /** Delete a repo on Gitea directly (the app is not told). */
  async deleteRepo(owner: string, name: string): Promise<boolean> {
    const ctx = await this.getCtx();
    const token = await this.createToken();
    const resp = await ctx.delete(`/api/v1/repos/${owner}/${name}`, {
      headers: { Authorization: `token ${token}` },
      failOnStatusCode: false,
    });
    return resp.ok() || resp.status() === 404;
  }

  getTokenValue(): string {
    return this.token;
  }

  /** One API call with the admin token; null on 404. */
  async getJson(path: string): Promise<any | null> {
    const ctx = await this.getCtx();
    const token = await this.createToken();
    const resp = await ctx.get(`/api/v1${path}`, {
      headers: { Authorization: `token ${token}` },
      failOnStatusCode: false,
    });
    if (resp.status() === 404) return null;
    expect(resp.ok(), `GET ${path}: ${resp.status()} ${await resp.text()}`).toBeTruthy();
    return resp.json();
  }

  /**
   * Every item of a paged listing. Gitea pages with `limit`, at most 50 a
   * page, and an unpaged call stops at 30 on some versions (#670).
   */
  async listAll(path: string): Promise<any[]> {
    const items: any[] = [];
    const joiner = path.includes("?") ? "&" : "?";
    for (let page = 1; page <= 100; page++) {
      const batch = (await this.getJson(`${path}${joiner}limit=50&page=${page}`)) ?? [];
      items.push(...batch);
      if (batch.length < 50) return items;
    }
    throw new Error(`${path} has more than 100 pages`);
  }

  /** Download a file from Gitea with the admin token. */
  async download(url: string): Promise<Buffer> {
    const ctx = await this.getCtx();
    const token = await this.createToken();
    const resp = await ctx.get(url, {
      headers: { Authorization: `token ${token}` },
      failOnStatusCode: false,
    });
    expect(resp.ok(), `GET ${url}: ${resp.status()}`).toBeTruthy();
    return resp.body();
  }
}

// ─── App auth helpers ────────────────────────────────────────────────────────

/**
 * POST to a Better Auth endpoint, waiting out its rate limit. Sign-in and
 * sign-up allow 3 requests per 10 seconds in production, which specs that
 * run back to back can exceed; a 429 names the wait in X-Retry-After.
 */
async function postAuth(
  request: APIRequestContext,
  path: string,
  data: Record<string, unknown>,
): Promise<Awaited<ReturnType<APIRequestContext["post"]>>> {
  for (let attempt = 1; ; attempt++) {
    const resp = await request.post(`${APP_URL}/api/auth${path}`, {
      data,
      failOnStatusCode: false,
    });
    if (resp.status() !== 429 || attempt === 3) return resp;
    const waitSeconds = Number(resp.headers()["x-retry-after"]) || 10;
    console.log(`[App] ${path} rate limited, retrying in ${waitSeconds}s`);
    await new Promise((r) => setTimeout(r, (Math.min(waitSeconds, 15) + 0.5) * 1000));
  }
}

/**
 * Sign up + sign in to the gitea-mirror app using the Better Auth REST API
 * and return the session cookie string.
 */
export async function getAppSessionCookies(
  request: APIRequestContext,
): Promise<string> {
  // 1. Try sign-in first (user may already exist from a previous test / run)
  const signInResp = await postAuth(request, "/sign-in/email", {
    email: APP_USER_EMAIL,
    password: APP_USER_PASS,
  });

  if (signInResp.ok()) {
    const cookies = extractSetCookies(signInResp);
    if (cookies) {
      console.log("[App] Signed in (existing user)");
      return cookies;
    }
  }

  // 2. Register
  const signUpResp = await postAuth(request, "/sign-up/email", {
    name: APP_USER_NAME,
    email: APP_USER_EMAIL,
    password: APP_USER_PASS,
  });
  const signUpStatus = signUpResp.status();
  console.log(`[App] Sign-up response: ${signUpStatus}`);

  // After sign-up Better Auth may already set a session cookie
  const signUpCookies = extractSetCookies(signUpResp);
  if (signUpCookies) {
    console.log("[App] Got session from sign-up response");
    return signUpCookies;
  }

  // 3. Sign in after registration
  const postRegSignIn = await postAuth(request, "/sign-in/email", {
    email: APP_USER_EMAIL,
    password: APP_USER_PASS,
  });
  if (!postRegSignIn.ok()) {
    const body = await postRegSignIn.text();
    throw new Error(
      `Sign-in after registration failed (${postRegSignIn.status()}): ${body}`,
    );
  }
  const cookies = extractSetCookies(postRegSignIn);
  if (!cookies) {
    throw new Error("Sign-in succeeded but no session cookie was returned");
  }
  console.log("[App] Signed in (after registration)");
  return cookies;
}

/**
 * Extract session cookies from a response's `set-cookie` headers.
 */
export function extractSetCookies(
  resp: Awaited<ReturnType<APIRequestContext["post"]>>,
): string {
  const raw = resp
    .headersArray()
    .filter((h) => h.name.toLowerCase() === "set-cookie");
  if (raw.length === 0) return "";

  const pairs: string[] = [];
  for (const header of raw) {
    const nv = header.value.split(";")[0].trim();
    if (nv) pairs.push(nv);
  }

  return pairs.join("; ");
}

/**
 * Signs the browser in and opens the dashboard. Fails unless the dashboard
 * loads the settings from the API: the API checks elsewhere cannot see a
 * web interface that never reaches the server (#766).
 */
export async function signInViaBrowser(page: Page): Promise<string> {
  // page.request shares the browser's cookies.
  const signInResp = await postAuth(page.request, "/sign-in/email", {
    email: APP_USER_EMAIL,
    password: APP_USER_PASS,
  });
  expect(signInResp.ok(), `sign-in answered ${signInResp.status()}`).toBe(true);

  const settings = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === "/api/config" && response.request().method() === "GET",
    { timeout: 30_000 },
  );
  await page.goto(`${APP_URL}/`);
  const response = await settings.catch(() => null);
  expect(response, "the dashboard never asked the API for the settings").toBeTruthy();
  expect(response!.status(), "the dashboard could not load the settings").toBe(200);

  const cookies = await page.context().cookies();
  return cookies.map((c) => `${c.name}=${c.value}`).join("; ");
}

// ─── Config helper ───────────────────────────────────────────────────────────

/** Save app config via the API. */
export async function saveConfig(
  request: APIRequestContext,
  giteaToken: string,
  cookies: string,
  overrides: Record<string, any> = {},
): Promise<void> {
  const giteaConfigDefaults = {
    url: GITEA_URL,
    username: GITEA_ADMIN_USER,
    token: giteaToken,
    organization: GITEA_MIRROR_ORG,
    visibility: "public",
    starredReposOrg: "github-stars",
    preserveOrgStructure: false,
    mirrorStrategy: "single-org",
    backupStrategy: "disabled",
    blockSyncOnBackupFailure: false,
  };

  const configPayload = {
    githubConfig: {
      username: "e2e-test-user",
      token: "fake-github-token-for-e2e",
      privateRepositories: false,
      mirrorStarred: true,
    },
    giteaConfig: { ...giteaConfigDefaults, ...(overrides.giteaConfig || {}) },
    scheduleConfig: {
      enabled: false,
      interval: 3600,
    },
    cleanupConfig: {
      enabled: false,
      retentionDays: 86400,
      deleteIfNotInGitHub: false,
      orphanedRepoAction: "skip",
      dryRun: true,
    },
    mirrorOptions: {
      mirrorReleases: false,
      mirrorLFS: false,
      mirrorMetadata: false,
      ...(overrides.mirrorOptions || {}),
      metadataComponents: {
        issues: false,
        pullRequests: false,
        labels: false,
        milestones: false,
        wiki: false,
        ...(overrides.mirrorOptions?.metadataComponents || {}),
      },
    },
    advancedOptions: {
      skipForks: false,
      starredCodeOnly: false,
    },
  };

  const resp = await request.post(`${APP_URL}/api/config`, {
    data: configPayload,
    headers: {
      "Content-Type": "application/json",
      Cookie: cookies,
    },
    failOnStatusCode: false,
  });

  // 201 when the first save creates the configuration, 200 after.
  expect([200, 201], `Config save: ${resp.status()} ${await resp.text()}`).toContain(resp.status());
}

// ─── Dashboard / repo helpers ────────────────────────────────────────────────

/**
 * Fetch the list of repository IDs from the app's dashboard API.
 * Optionally filter to repos with a given status.
 */
export async function getRepositoryIds(
  request: APIRequestContext,
  cookies: string,
  opts?: { status?: string },
): Promise<{ ids: string[]; repos: any[] }> {
  const dashResp = await request.get(`${APP_URL}/api/dashboard`, {
    headers: { Cookie: cookies },
    failOnStatusCode: false,
  });
  if (!dashResp.ok()) return { ids: [], repos: [] };

  const dashData = await dashResp.json();
  const repos: any[] = dashData.repositories ?? dashData.repos ?? [];

  const filtered = opts?.status
    ? repos.filter((r: any) => r.status === opts.status)
    : repos;

  return {
    ids: filtered.map((r: any) => r.id),
    repos: filtered,
  };
}

/**
 * Trigger mirror jobs for the given repository IDs via the app API,
 * then wait for a specified delay for async processing.
 */
export async function triggerMirrorJobs(
  request: APIRequestContext,
  cookies: string,
  repositoryIds: string[],
  waitMs = 30_000,
): Promise<number> {
  const mirrorResp = await request.post(`${APP_URL}/api/job/mirror-repo`, {
    headers: {
      "Content-Type": "application/json",
      Cookie: cookies,
    },
    data: { repositoryIds },
    failOnStatusCode: false,
  });

  const status = mirrorResp.status();
  if (waitMs > 0) {
    await new Promise((r) => setTimeout(r, waitMs));
  }
  return status;
}

/**
 * Trigger sync-repo (re-sync already-mirrored repos) for the given
 * repository IDs, then wait for processing.
 */
export async function triggerSyncRepo(
  request: APIRequestContext,
  cookies: string,
  repositoryIds: string[],
  waitMs = 25_000,
): Promise<number> {
  const syncResp = await request.post(`${APP_URL}/api/job/sync-repo`, {
    headers: {
      "Content-Type": "application/json",
      Cookie: cookies,
    },
    data: { repositoryIds },
    failOnStatusCode: false,
  });

  const status = syncResp.status();
  if (waitMs > 0) {
    await new Promise((r) => setTimeout(r, waitMs));
  }
  return status;
}

// ─── Waiting for one repository's job ───────────────────────────────────────

/** The app's row for one repository. */
export async function getRepository(
  request: APIRequestContext,
  cookies: string,
  id: string,
): Promise<any> {
  const resp = await request.get(`${APP_URL}/api/repositories/${id}`, {
    headers: { Cookie: cookies },
    failOnStatusCode: false,
  });
  expect(resp.status(), await resp.text()).toBe(200);
  return (await resp.json()).repository;
}

/** The app's row for a source repository, by owner/name. */
export async function findRepository(
  request: APIRequestContext,
  cookies: string,
  fullName: string,
): Promise<any | undefined> {
  const { repos } = await getRepositoryIds(request, cookies);
  return repos.find((r: any) => r.fullName?.toLowerCase() === fullName.toLowerCase());
}

const FINISHED = ["mirrored", "synced", "failed", "pending-approval"];

/**
 * Start a mirror, sync or approval for one repository and wait until its
 * row is written with a finished status. Rows keep updatedAt in whole
 * seconds, so the call waits a moment first: any write after it lands in a
 * later second than the row it started from.
 */
export async function runRepoJob(
  request: APIRequestContext,
  cookies: string,
  id: string,
  job: "mirror-repo" | "sync-repo" | { approve: "approve" | "dismiss" },
  { timeout = 120_000 }: { timeout?: number } = {},
): Promise<any> {
  const before = await getRepository(request, cookies, id);
  await new Promise((r) => setTimeout(r, 1_100));
  const [path, data] =
    typeof job === "string"
      ? [`/api/job/${job}`, { repositoryIds: [id] }]
      : ["/api/job/approve-sync", { repositoryIds: [id], action: job.approve }];
  const resp = await request.post(`${APP_URL}${path}`, {
    headers: { "Content-Type": "application/json", Cookie: cookies },
    data,
    failOnStatusCode: false,
  });
  expect(resp.status(), `${path}: ${await resp.text()}`).toBe(200);
  if (typeof job !== "string" && job.approve === "dismiss") {
    return getRepository(request, cookies, id);
  }

  let row: any;
  await waitFor(
    async () => {
      row = await getRepository(request, cookies, id);
      return FINISHED.includes(row.status) && row.updatedAt !== before.updatedAt;
    },
    { timeout, interval: 1_000, label: `${before.fullName} ${typeof job === "string" ? job : "approval"}` },
  );
  return row;
}

// ─── Fake GitHub management ─────────────────────────────────────────────────

export async function fakeGitHub(
  request: APIRequestContext,
  method: "POST" | "PATCH",
  path: string,
  data: unknown,
): Promise<any> {
  const resp = await request.fetch(`${FAKE_GITHUB_URL}/___mgmt${path}`, {
    method,
    headers: { "Content-Type": "application/json" },
    data,
    failOnStatusCode: false,
  });
  expect(resp.ok(), `${method} ${path}: ${resp.status()} ${await resp.text()}`).toBeTruthy();
  return resp.json();
}

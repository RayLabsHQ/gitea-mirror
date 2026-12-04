/**
 * 09-watched-users.spec.ts - End-to-end tests for watched GitHub users.
 *
 * These tests watch a public GitHub account on the fake GitHub API, which
 * serves `watched-user` with three public repositories (one of them a fork).
 *
 * What is covered:
 * - Watching an account registers its public repositories right away
 * - The watch and its repositories show up in the watched users list and the dashboard
 * - A second discovery pass picks up a repository the account published later
 * - Duplicate watches, organizations and unknown accounts are refused
 * - Settings can be changed, and stopping a watch removes its repositories
 *
 * Nothing here mirrors: every watch is created with automatic mirroring off, so
 * the tests never need a working destination and no repository is queued.
 */

import { test, expect } from "@playwright/test";
import {
  APP_URL,
  FAKE_GITHUB_URL,
  getAppSessionCookies,
  saveConfig,
} from "./helpers";

const WATCHED_USER = "watched-user";

/** Calls an app endpoint with the session cookie and returns status + body. */
async function call(
  request: any,
  method: string,
  path: string,
  cookies: string,
  data?: Record<string, unknown>,
) {
  const response = await request.fetch(`${APP_URL}${path}`, {
    method,
    headers: { Cookie: cookies },
    data,
    failOnStatusCode: false,
  });
  const text = await response.text();
  let body: any = {};
  try {
    body = text ? JSON.parse(text) : {};
  } catch {
    body = { raw: text };
  }
  return { status: response.status(), body };
}

/** The repositories the app knows about for one owner. */
async function repositoriesOf(request: any, cookies: string, owner: string) {
  const { status, body } = await call(request, "GET", "/api/dashboard", cookies);
  expect(status).toBe(200);
  const repositories = body.repositories ?? [];
  return repositories.filter((repo: any) => repo.owner === owner);
}

/** The stored watch for the watched account, or null when it is not watched. */
async function findWatch(request: any, cookies: string) {
  const { body } = await call(request, "GET", "/api/watched-users", cookies);
  return (
    (body.watchedUsers ?? []).find((entry: any) => entry.login === WATCHED_USER) ?? null
  );
}

/** The account's watch, registering it when an earlier test left nothing behind. */
async function ensureWatch(request: any, cookies: string) {
  const existing = await findWatch(request, cookies);
  if (existing) return existing;
  const { status, body } = await call(request, "POST", "/api/watched-users", cookies, {
    user: WATCHED_USER,
    autoMirror: false,
  });
  expect(status).toBe(201);
  return body.watchedUser;
}

test.describe("Watched GitHub users", () => {
  let cookies: string;

  test.beforeAll(async ({ request }) => {
    cookies = await getAppSessionCookies(request);

    // A saved configuration is required before a user can be watched. The token
    // is a placeholder: these tests never mirror, so it is never used.
    await saveConfig(request, "e2e-watched-users-token", cookies);
  });

  test("watching an account registers its public repositories", async ({ request }) => {
    // A watch left over from an earlier run would answer 409 instead.
    const stale = await findWatch(request, cookies);
    if (stale) {
      await call(request, "DELETE", `/api/watched-users/${stale.id}`, cookies);
    }

    const { status, body } = await call(request, "POST", "/api/watched-users", cookies, {
      user: WATCHED_USER,
      autoMirror: false,
    });
    expect(status).toBe(201);
    expect(body.error).toBeUndefined();

    const watch = body.watchedUser;
    const watchId = watch.id;
    expect(watch.login).toBe(WATCHED_USER);
    expect(watch.enabled).toBe(true);
    // No interval was asked for, so the watch follows the scheduler interval.
    expect(watch.discoveryInterval).toBeNull();

    // The first pass ran with the watch, so the account's repositories are already registered.
    expect(body.discovery).toBeTruthy();
    expect(body.discovery.listed).toBeGreaterThanOrEqual(2);
    expect(body.discovery.imported).toBeGreaterThanOrEqual(2);
    expect(watch.repositoryCount).toBeGreaterThanOrEqual(2);
    expect(watch.lastDiscoveredAt).toBeTruthy();

    const listed = await call(request, "GET", "/api/watched-users", cookies);
    expect(listed.status).toBe(200);
    const found = (listed.body.watchedUsers ?? []).find((entry: any) => entry.id === watchId);
    expect(found).toBeTruthy();
    expect(found.login).toBe(WATCHED_USER);

    const registered = await repositoriesOf(request, cookies, WATCHED_USER);
    const names = registered.map((repo: any) => repo.name);
    expect(names).toContain("watched-alpha");
    expect(names).toContain("watched-beta");
    // Registered, not mirrored: automatic mirroring was off.
    for (const repo of registered) {
      expect(repo.status).toBe("imported");
    }
  });

  test("a second pass finds a repository published later", async ({ request }) => {
    const watch = await ensureWatch(request, cookies);
    // A name of its own, so an earlier run of this file cannot make it known.
    const lateName = `watched-late-${Date.now()}`;

    const added = await request.post(`${FAKE_GITHUB_URL}/___mgmt/add-repo`, {
      data: {
        name: lateName,
        owner_login: WATCHED_USER,
        description: "Published after the first discovery pass",
      },
      failOnStatusCode: false,
    });
    expect(added.ok()).toBeTruthy();

    const { status, body } = await call(
      request,
      "POST",
      `/api/watched-users/${watch.id}/discover`,
      cookies,
    );
    expect(status).toBe(200);
    expect(body.discovery.imported).toBeGreaterThanOrEqual(1);
    expect(body.discovery.alreadyTracked).toBeGreaterThanOrEqual(2);
    expect(body.watchedUser.repositoryCount).toBeGreaterThanOrEqual(3);

    const names = (await repositoriesOf(request, cookies, WATCHED_USER)).map((r: any) => r.name);
    expect(names).toContain(lateName);
  });

  test("duplicate watches, organizations and unknown accounts are refused", async ({
    request,
  }) => {
    const duplicate = await call(request, "POST", "/api/watched-users", cookies, {
      user: WATCHED_USER,
    });
    expect(duplicate.status).toBe(409);

    // An organization belongs on the organizations list, not here.
    const organization = await call(request, "POST", "/api/watched-users", cookies, {
      user: "test-org",
    });
    expect(organization.status).toBe(404);

    const unknown = await call(request, "POST", "/api/watched-users", cookies, {
      user: "account-that-does-not-exist",
    });
    expect(unknown.status).toBe(404);

    const invalid = await call(request, "POST", "/api/watched-users", cookies, {
      user: "not a username",
    });
    expect(invalid.status).toBe(400);
  });

  test("settings can be changed", async ({ request }) => {
    const watch = await ensureWatch(request, cookies);

    const { status, body } = await call(
      request,
      "PATCH",
      `/api/watched-users/${watch.id}`,
      cookies,
      { discoveryInterval: "30m", autoMirror: true, destinationOrg: "archive" },
    );
    expect(status).toBe(200);
    expect(body.watchedUser.discoveryInterval).toBe("30m");
    expect(body.watchedUser.autoMirror).toBe(true);
    expect(body.watchedUser.destinationOrg).toBe("archive");

    // A bad interval is refused and leaves the stored value alone.
    const bad = await call(request, "PATCH", `/api/watched-users/${watch.id}`, cookies, {
      discoveryInterval: "every 30 minutes",
    });
    expect(bad.status).toBe(400);
    const after = await call(request, "GET", "/api/watched-users", cookies);
    const stored = (after.body.watchedUsers ?? []).find((entry: any) => entry.id === watch.id);
    expect(stored.discoveryInterval).toBe("30m");
  });

  test("stopping a watch removes its repositories", async ({ request }) => {
    const watch = await ensureWatch(request, cookies);

    const before = await repositoriesOf(request, cookies, WATCHED_USER);
    expect(before.length).toBeGreaterThanOrEqual(3);

    const { status } = await call(request, "DELETE", `/api/watched-users/${watch.id}`, cookies);
    expect(status).toBe(200);

    const listed = await call(request, "GET", "/api/watched-users", cookies);
    expect(
      (listed.body.watchedUsers ?? []).some((entry: any) => entry.id === watch.id),
    ).toBe(false);
    expect(await repositoriesOf(request, cookies, WATCHED_USER)).toHaveLength(0);

    // The account can be watched again from scratch.
    const again = await call(request, "POST", "/api/watched-users", cookies, {
      user: WATCHED_USER,
      autoMirror: false,
    });
    expect(again.status).toBe(201);
    expect(again.body.watchedUser.repositoryCount).toBeGreaterThanOrEqual(3);
    await call(request, "DELETE", `/api/watched-users/${again.body.watchedUser.id}`, cookies);
  });
});

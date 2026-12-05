import { describe, expect, test } from "bun:test";
import {
  GITHUB_LOGIN,
  SNOOZE_DAYS,
  bannerVisible,
  checkSponsorship,
  quietCheckDue,
  snoozeUntil,
  type GraphQL,
} from "./supporter";

const DAY = 86_400_000;
const now = new Date("2026-12-05T12:00:00Z");
const daysAgo = (days: number) => new Date(now.getTime() - days * DAY);

describe("bannerVisible", () => {
  const row = { createdAt: daysAgo(30), supporterSince: null, supporterSnoozedUntil: null };

  test("shows for an account past its first week", () => {
    expect(bannerVisible(row, now)).toBe(true);
    expect(bannerVisible({ ...row, createdAt: null }, now)).toBe(true);
  });

  test("waits a week after the account is made", () => {
    expect(bannerVisible({ ...row, createdAt: daysAgo(3) }, now)).toBe(false);
    expect(bannerVisible({ ...row, createdAt: daysAgo(8) }, now)).toBe(true);
  });

  test("hides for a supporter for good", () => {
    expect(bannerVisible({ ...row, supporterSince: daysAgo(400) }, now)).toBe(false);
  });

  test("hides until a snooze runs out", () => {
    expect(bannerVisible({ ...row, supporterSnoozedUntil: new Date(now.getTime() + DAY) }, now)).toBe(false);
    expect(bannerVisible({ ...row, supporterSnoozedUntil: daysAgo(1) }, now)).toBe(true);
  });

  test("Not now lasts 15 days", () => {
    expect(SNOOZE_DAYS).toBe(15);
    expect(snoozeUntil(now).getTime() - now.getTime()).toBe(15 * DAY);
  });
});

describe("quietCheckDue", () => {
  const row = { createdAt: daysAgo(30), supporterSince: null, supporterSnoozedUntil: null, supporterCheckedAt: null };

  test("asks once, when the banner is first due and there is a token", () => {
    expect(quietCheckDue(row, true, now)).toBe(true);
    expect(quietCheckDue({ ...row, supporterCheckedAt: daysAgo(1) }, true, now)).toBe(false);
    expect(quietCheckDue(row, false, now)).toBe(false);
  });

  test("waits while the banner would not show", () => {
    expect(quietCheckDue({ ...row, createdAt: daysAgo(2) }, true, now)).toBe(false);
    expect(quietCheckDue({ ...row, supporterSince: daysAgo(10) }, true, now)).toBe(false);
    expect(quietCheckDue({ ...row, supporterSnoozedUntil: new Date(now.getTime() + DAY) }, true, now)).toBe(false);
  });
});

describe("GITHUB_LOGIN", () => {
  test("takes GitHub's logins and nothing else", () => {
    for (const login of ["octocat", "a", "a-b", "A1-b2-c3", "x".repeat(39)]) expect(GITHUB_LOGIN.test(login)).toBe(true);
    for (const login of ["", "-a", "a-", "a--b", "a b", "a_b", "@octocat", "x".repeat(40)]) {
      expect(GITHUB_LOGIN.test(login)).toBe(false);
    }
  });
});

type Page<T> = { nodes: T[]; pageInfo: { hasNextPage: boolean; endCursor: string | null } };

/** A fake GitHub for one token, recording the queries it answers. */
function fakeGitHub({
  viewer,
  sponsoring = [[]],
  sponsors = [[]],
  viewerError,
  sponsorsError,
}: {
  viewer: string;
  sponsoring?: string[][];
  sponsors?: string[][];
  viewerError?: unknown;
  sponsorsError?: unknown;
}) {
  const calls: string[] = [];
  const page = <T,>(pages: T[][], after: unknown, wrap: (item: T) => unknown): Page<unknown> => {
    const index = after ? Number(after) : 0;
    return {
      nodes: (pages[index] ?? []).map(wrap),
      pageInfo: { hasNextPage: index + 1 < pages.length, endCursor: index + 1 < pages.length ? String(index + 1) : null },
    };
  };
  const graphql: GraphQL = async (query, variables) => {
    if (query.includes("viewer")) {
      calls.push(`viewer:${variables.after ?? 0}`);
      if (viewerError) throw viewerError;
      return {
        viewer: {
          login: viewer,
          sponsorshipsAsSponsor: page(sponsoring, variables.after, (login) => ({ sponsorable: { login } })),
        },
      };
    }
    calls.push(`sponsors:${variables.login}:${variables.after ?? 0}`);
    if (sponsorsError) throw sponsorsError;
    return { user: { sponsorshipsAsMaintainer: page(sponsors, variables.after, (login) => ({ sponsorEntity: { login } })) } };
  };
  return { graphql, calls };
}

describe("checkSponsorship", () => {
  test("finds the account's own sponsorship, whatever the case, in one query", async () => {
    const github = fakeGitHub({ viewer: "octocat", sponsoring: [["someone", "ArunaVo4"]] });
    expect(await checkSponsorship({ clients: [github.graphql] })).toEqual({ result: "found", login: "octocat" });
    expect(github.calls).toEqual(["viewer:0"]);
  });

  test("trusts the account's own list when it is complete", async () => {
    const github = fakeGitHub({ viewer: "octocat", sponsoring: [["someone"]], sponsors: [["octocat"]] });
    expect(await checkSponsorship({ clients: [github.graphql] })).toEqual({ result: "not-found", login: "octocat" });
    expect(github.calls).toEqual(["viewer:0"]);
  });

  test("reads every page of the account's sponsorships", async () => {
    const github = fakeGitHub({ viewer: "octocat", sponsoring: [["a", "b"], ["arunavo4"]] });
    expect(await checkSponsorship({ clients: [github.graphql] })).toEqual({ result: "found", login: "octocat" });
    expect(github.calls).toEqual(["viewer:0", "viewer:1"]);
  });

  test("checks each saved token", async () => {
    const first = fakeGitHub({ viewer: "work" });
    const second = fakeGitHub({ viewer: "home", sponsoring: [["arunavo4"]] });
    expect(await checkSponsorship({ clients: [first.graphql, second.graphql] })).toEqual({ result: "found", login: "home" });
  });

  test("falls back to the public list for a token that cannot list its sponsorships", async () => {
    const partial = Object.assign(new Error("Resource not accessible by personal access token"), {
      data: { viewer: { login: "Octocat", sponsorshipsAsSponsor: null } },
    });
    const github = fakeGitHub({ viewer: "octocat", viewerError: partial, sponsors: [["someone"], ["octocat"]] });
    expect(await checkSponsorship({ clients: [github.graphql] })).toEqual({ result: "found", login: "octocat" });
    expect(github.calls).toEqual(["viewer:0", "sponsors:arunavo4:0", "sponsors:arunavo4:1"]);
  });

  test("checks another username against the public list only, keeping GitHub's spelling", async () => {
    const github = fakeGitHub({ viewer: "octocat", sponsors: [["Other-Account"]] });
    expect(await checkSponsorship({ clients: [github.graphql], login: "other-account" })).toEqual({
      result: "found",
      login: "Other-Account",
    });
    expect(await checkSponsorship({ clients: [github.graphql], login: "nobody" })).toEqual({
      result: "not-found",
      login: "nobody",
    });
    expect(github.calls.some((call) => call.startsWith("viewer"))).toBe(false);
  });

  test("reports an error, not a missing sponsorship, when GitHub cannot be asked", async () => {
    const down = fakeGitHub({ viewer: "octocat", viewerError: new Error("fetch failed"), sponsorsError: new Error("fetch failed") });
    expect(await checkSponsorship({ clients: [down.graphql] })).toEqual({ result: "error" });
    expect(await checkSponsorship({ clients: [down.graphql], login: "octocat" })).toEqual({ result: "error" });
    expect(await checkSponsorship({ clients: [] })).toEqual({ result: "error" });
  });

  test("uses a token that works when another fails", async () => {
    const broken = fakeGitHub({ viewer: "old", viewerError: new Error("Bad credentials") });
    const good = fakeGitHub({ viewer: "octocat" });
    expect(await checkSponsorship({ clients: [broken.graphql, good.graphql] })).toEqual({
      result: "not-found",
      login: "octocat",
    });
  });
});

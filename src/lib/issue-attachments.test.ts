import { beforeEach, describe, expect, mock, test } from "bun:test";
import { runsIsolated } from "@/tests/isolated";

// Other files mock the HTTP client, and those mocks leak into this one, so
// it runs in its own process with its own mock that records the writes.
const isChild = runsIsolated(import.meta.path);

const requests: Array<{ method: string; url: string; body?: unknown }> = [];
if (isChild) {
  const real = await import("@/lib/http-client");
  mock.module("@/lib/http-client", () => ({
    ...real,
    httpPatch: async (url: string, body?: unknown) => {
      requests.push({ method: "PATCH", url, body });
      return { data: {}, status: 200, statusText: "OK", headers: new Headers() };
    },
    httpDelete: async (url: string) => {
      requests.push({ method: "DELETE", url });
      return { data: {}, status: 204, statusText: "No Content", headers: new Headers() };
    },
  }));
}

const { createLinkCheck, originalLinksForCopy, removeCopiesOverLimit, replaceCopyLink, summarizeIssueAttachments } =
  await import("./issue-attachments");

const UUID = "4a6c875b-cc68-4017-bd0d-8133a8969d6c";
const OTHER = "2f126962-c858-4556-9ace-d19298ce3cf9";
const MB = 1024 * 1024;

describe.skipIf(!isChild)("originalLinksForCopy (#777)", () => {
  test("rebuilds the links a copy's name keeps", () => {
    expect(originalLinksForCopy(`${UUID}.png`)).toEqual([`https://github.com/user-attachments/assets/${UUID}`]);
    expect(originalLinksForCopy(`${UUID}.mp4`, "https://git.example.com/")).toEqual([
      `https://git.example.com/attachments/${UUID}`,
      `https://github.com/user-attachments/assets/${UUID}`,
    ]);
    expect(originalLinksForCopy("36192455-issue-data.md")).toEqual([
      "https://github.com/user-attachments/files/36192455/issue-data.md",
    ]);
  });

  test("gives nothing for names that do not keep the link", () => {
    expect(originalLinksForCopy("0123456789abcdef0123456789abcdef.png")).toEqual([]);
    expect(originalLinksForCopy("screenshot.png")).toEqual([]);
    expect(originalLinksForCopy(undefined)).toEqual([]);
  });
});

describe.skipIf(!isChild)("replaceCopyLink (#777)", () => {
  test("replaces the path and the full address, and nothing else", () => {
    const text = `![a](/attachments/${UUID}) and https://gitea.example.com/attachments/${UUID} but /attachments/${OTHER}`;
    expect(replaceCopyLink(text, `/attachments/${UUID}`, "https://github.com/x", "https://gitea.example.com")).toBe(
      `![a](https://github.com/x) and https://github.com/x but /attachments/${OTHER}`
    );
  });
});

describe.skipIf(!isChild)("removeCopiesOverLimit (#777)", () => {
  beforeEach(() => {
    requests.length = 0;
  });

  test("puts the original back, then deletes only the mirror's copies whose original answers", async () => {

    const big = { id: 1, name: `${UUID}.png`, size: 30 * MB, uuid: "d1", browser_download_url: "https://gitea.example.com/attachments/d1" };
    const small = { id: 2, name: `${OTHER}.png`, size: MB, uuid: "d2", browser_download_url: "https://gitea.example.com/attachments/d2" };
    const unknown = { id: 3, name: "0123456789abcdef0123456789abcdef.png", size: 30 * MB, uuid: "d3" };
    const listing = {
      issues: [
        {
          number: 7,
          title: "[GH-ISSUE #7] Crash",
          user: { login: "Mirror" },
          body: "see /attachments/d1 and /attachments/d2",
          assets: [big, small],
        },
        { number: 8, title: "[GH-ISSUE #8] Theirs", user: { login: "someone" }, body: "/attachments/d1", assets: [big] },
      ],
      comments: [
        { id: 40, user: { login: "mirror" }, body: "<!-- gh-comment-id:40 -->\n/attachments/d3", assets: [unknown] },
      ],
    };
    const checked: string[] = [];

    const result = await removeCopiesOverLimit({
      baseUrl: "https://gitea.example.com",
      token: "t",
      owner: "acme",
      repo: "app",
      account: "mirror",
      limitBytes: 25 * MB,
      listing,
      checkLink: async (url) => {
        checked.push(url);
        return true;
      },
    });

    expect(result).toEqual({ removed: 1, removedBytes: 30 * MB, kept: 1, failed: 0 });
    expect(checked).toEqual([`https://github.com/user-attachments/assets/${UUID}`]);
    expect(requests.map(({ method, url }) => `${method} ${url}`)).toEqual([
      "PATCH https://gitea.example.com/api/v1/repos/acme/app/issues/7",
      "DELETE https://gitea.example.com/api/v1/repos/acme/app/issues/7/assets/1",
    ]);
    expect(requests[0].body).toEqual({
      body: `see https://github.com/user-attachments/assets/${UUID} and /attachments/d2`,
    });
  });

  test("keeps a copy whose original does not answer", async () => {

    const result = await removeCopiesOverLimit({
      baseUrl: "https://gitea.example.com",
      token: "t",
      owner: "acme",
      repo: "app",
      account: "mirror",
      limitBytes: MB,
      listing: {
        issues: [
          {
            number: 1,
            title: "[PR #1] Fix",
            user: { login: "mirror" },
            body: "/attachments/d1",
            assets: [{ id: 1, name: `${UUID}.png`, size: 2 * MB, uuid: "d1" }],
          },
        ],
        comments: [],
      },
      checkLink: async () => false,
    });

    expect(result).toEqual({ removed: 0, removedBytes: 0, kept: 1, failed: 0 });
    expect(requests).toEqual([]);
  });
});

describe.skipIf(!isChild)("createLinkCheck (#777)", () => {
  test("passes only a link that serves a file of the copy's size", async () => {
    const answers: Record<string, Response> = {
      "http://203.0.113.5/a": new Response(null, { status: 206, headers: { "Content-Range": "bytes 0-0/2048" } }),
      "http://203.0.113.5/b": new Response(null, { status: 200, headers: { "Content-Length": "2048" } }),
      "http://203.0.113.5/login": new Response(null, { status: 200, headers: { "Content-Length": "5120" } }),
      "http://203.0.113.5/gone": new Response(null, { status: 404 }),
    };
    const check = createLinkCheck({
      fetchImpl: (async (input: RequestInfo | URL) => answers[String(input)]) as unknown as typeof fetch,
    });

    expect(await check("http://203.0.113.5/a", 2048)).toBe(true);
    expect(await check("http://203.0.113.5/a", 4096)).toBe(false);
    expect(await check("http://203.0.113.5/b", 2048)).toBe(true);
    expect(await check("http://203.0.113.5/login", 2048)).toBe(false);
    expect(await check("http://203.0.113.5/gone", 2048)).toBe(false);
  });
});

describe.skipIf(!isChild)("summarizeIssueAttachments (#776)", () => {
  test("counts every file on issues and comments", () => {
    expect(
      summarizeIssueAttachments({
        issues: [{ number: 1, assets: [{ size: 10 }, { size: 5 }] }, { number: 2, assets: null }],
        comments: [{ id: 3, assets: [{ size: 1 }, {}] }],
      })
    ).toEqual({ count: 4, bytes: 16 });
  });
});

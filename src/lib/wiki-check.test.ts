import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { sourceWikiMissingOnMirror, wikiCloneUrl } from "./wiki-check";

const SHA = "ffd269952ae2d30d47c8ecb89291ac5d912cfc1c";
const pkt = (line: string) => (line.length + 4).toString(16).padStart(4, "0") + line;
const advertisement =
  pkt("# service=git-upload-pack\n") +
  "0000" +
  pkt(`${SHA} HEAD\0side-band-64k symref=HEAD:refs/heads/master\n`) +
  pkt(`${SHA} refs/heads/master\n`) +
  "0000";

/** One server for both sides: the destination's API and the source's git HTTP. */
let server: ReturnType<typeof Bun.serve>;
let base = "";
let destinationStatus = 404;
let sourceHasWiki = true;
/** The answer GitLab gives for the wiki of a project with the wiki on and no pages (#734). */
let sourceWikiEmpty = false;
const emptyAdvertisement =
  pkt("# service=git-upload-pack\n") +
  "0000" +
  pkt(`${"0".repeat(40)} capabilities^{}\0multi_ack thin-pack side-band side-band-64k ofs-delta shallow agent=git/2.47.1\n`) +
  "0000";
let requests: Array<{ path: string; authorization: string | null }> = [];

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    fetch(req) {
      const url = new URL(req.url);
      requests.push({ path: url.pathname + url.search, authorization: req.headers.get("authorization") });
      if (url.pathname === "/api/v1/repos/mirrors/demo/wiki/pages") {
        return destinationStatus === 200
          ? Response.json([{ title: "Home" }])
          : Response.json({ message: "no such file or directory" }, { status: destinationStatus });
      }
      if (url.pathname === "/acme/demo.wiki.git/info/refs" && sourceHasWiki) {
        return new Response(sourceWikiEmpty ? emptyAdvertisement : advertisement, {
          headers: { "Content-Type": "application/x-git-upload-pack-advertisement" },
        });
      }
      return new Response("Repository not found.", { status: 404 });
    },
  });
  base = `http://127.0.0.1:${server.port}`;
});

afterAll(() => {
  server.stop(true);
});

beforeEach(() => {
  destinationStatus = 404;
  sourceHasWiki = true;
  sourceWikiEmpty = false;
  requests = [];
});

const check = (source: Parameters<typeof sourceWikiMissingOnMirror>[0]["source"] = null) =>
  sourceWikiMissingOnMirror({
    destinationUrl: `${base}/`,
    destinationToken: "dest-token",
    owner: "mirrors",
    repoName: "demo",
    cloneUrl: `${base}/acme/demo.git`,
    source,
    fetchImpl: Bun.fetch as unknown as typeof fetch,
  });

describe("wikiCloneUrl", () => {
  test("puts .wiki.git where Gitea and Forgejo look for it", () => {
    expect(wikiCloneUrl("https://github.com/acme/demo.git")).toBe("https://github.com/acme/demo.wiki.git");
    expect(wikiCloneUrl("https://gitlab.com/group/sub/demo")).toBe("https://gitlab.com/group/sub/demo.wiki.git");
    expect(wikiCloneUrl("https://git.example.org/acme/demo.git/")).toBe("https://git.example.org/acme/demo.wiki.git");
  });
});

describe("sourceWikiMissingOnMirror (#684)", () => {
  test("is true when the mirror has no wiki and the source has one", async () => {
    expect(await check()).toBe(true);
    expect(requests.map((r) => r.path)).toEqual([
      "/api/v1/repos/mirrors/demo/wiki/pages?limit=1",
      "/acme/demo.wiki.git/info/refs?service=git-upload-pack",
    ]);
    expect(requests[0].authorization).toBe("token dest-token");
    expect(requests[1].authorization).toBeNull();
  });

  test("asks the source with the credentials the mirror pulls with", async () => {
    await check({ provider: "github", token: "ghp_source", username: "alice", repositoryOwner: "acme" });
    expect(requests[1].authorization).toBe(`Basic ${Buffer.from("alice:ghp_source").toString("base64")}`);
  });

  test("uses Gitee credentials when probing a Gitee wiki", async () => {
    expect(
      await check({ provider: "gitee", token: "gt_secret", username: "alice", repositoryOwner: "acme" })
    ).toBe(true);
    expect(requests[1].authorization).toBe(`Basic ${Buffer.from("alice:gt_secret").toString("base64")}`);
  });

  test("does not ask the source when the mirror has a wiki", async () => {
    destinationStatus = 200;
    expect(await check()).toBe(false);
    expect(requests).toHaveLength(1);
  });

  test("is false when the source has no wiki either", async () => {
    sourceHasWiki = false;
    expect(await check()).toBe(false);
  });

  test("is false when the source's wiki is an empty repository, as GitLab's is without pages (#734)", async () => {
    sourceWikiEmpty = true;
    expect(await check({ provider: "gitlab", token: "", username: "", repositoryOwner: "acme" })).toBe(false);
    expect(requests).toHaveLength(2);
  });

  test("is false when the mirror does not answer clearly", async () => {
    destinationStatus = 500;
    expect(await check()).toBe(false);
    expect(requests).toHaveLength(1);
  });
});

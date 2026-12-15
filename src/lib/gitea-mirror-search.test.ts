/**
 * The search for a mirror of a repository's source on the destination
 * (#400, #800). It runs the real findGiteaMirrorBySource against a stubbed
 * global fetch, so the file runs in its own process: elsewhere in the shared
 * run @/lib/http-client is mocked process wide.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { runsIsolated } from "@/tests/isolated";
import type { Config } from "@/types/config";
import type { GiteaRepoInfo } from "./gitea-enhanced";

const isChild = runsIsolated(import.meta.path);

const { findGiteaMirrorBySource } = isChild
  ? await import("./gitea-enhanced")
  : ({} as typeof import("./gitea-enhanced"));

const config: Partial<Config> = {
  giteaConfig: { url: "https://gitea.example.com", token: "t" } as any,
};

const repository = {
  name: "widget",
  url: "https://github.com/OctoOrg/widget",
  cloneUrl: "https://github.com/OctoOrg/widget.git",
};

const SOURCE = "https://github.com/OctoOrg/widget.git";

function hit(owner: string, name: string, originalUrl = SOURCE): GiteaRepoInfo {
  return {
    id: 1,
    name,
    owner: { login: owner },
    mirror: true,
    original_url: originalUrl,
  } as unknown as GiteaRepoInfo;
}

const underMirror = (h: GiteaRepoInfo) =>
  (typeof h.owner === "string" ? h.owner : h.owner?.login) === "mirror";

const realFetch = globalThis.fetch;
let fetchUrls: string[] = [];

/** Answer each search request with the page it asks for. */
function serve(pages: GiteaRepoInfo[][]): void {
  fetchUrls = [];
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input instanceof Request ? input.url : input);
    fetchUrls.push(url);
    const page = Number(new URL(url).searchParams.get("page") ?? "1");
    return new Response(JSON.stringify({ ok: true, data: pages[page - 1] ?? [] }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;
}

afterEach(() => {
  globalThis.fetch = realFetch;
});

describe.skipIf(!isChild)("findGiteaMirrorBySource", () => {
  test("scans past a hit under another owner", async () => {
    serve([[hit("other", "widget"), hit("mirror", "widget-x")]]);

    const accepted = await findGiteaMirrorBySource({ config, repository, accept: underMirror });
    expect(accepted?.name).toBe("widget-x");
    expect((accepted?.owner as { login: string }).login).toBe("mirror");

    const first = await findGiteaMirrorBySource({ config, repository });
    expect(first?.name).toBe("widget");
    expect((first?.owner as { login: string }).login).toBe("other");
  });

  test("finds the match on a later page", async () => {
    const page1 = Array.from({ length: 50 }, (_, i) => hit("other", `widget-${i}`));
    serve([page1, [hit("mirror", "widget")]]);

    const found = await findGiteaMirrorBySource({ config, repository, accept: underMirror });

    expect(found?.name).toBe("widget");
    expect((found?.owner as { login: string }).login).toBe("mirror");
    expect(fetchUrls).toHaveLength(2);
  });

  test("matches a lowercase .git original_url", async () => {
    serve([[hit("mirror", "octoorg-widget", "https://github.com/octoorg/widget.git")]]);

    const found = await findGiteaMirrorBySource({ config, repository });

    expect(found?.name).toBe("octoorg-widget");
  });
});

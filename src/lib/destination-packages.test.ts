/**
 * Container images measured on the destination (#679), against a local
 * server that answers Gitea's package listing and file lists. Runs in its own
 * process: other files mock the HTTP client.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { runsIsolated } from "@/tests/isolated";

const isolated = runsIsolated(import.meta.path);

describe.skipIf(!isolated)("destination packages (#679)", async () => {
  const { containerVersionsForMirror, measureContainerImages, measureContainerPackageVersions } = await import(
    "./destination-packages"
  );

  const versions = [
    { name: "tool", version: "latest", type: "container" },
    { name: "tool", version: "sha256:abc", type: "container" },
    { name: "tool-cli", version: "1.0", type: "container" },
  ];
  const files: Record<string, unknown> = {
    "tool/latest": [{ name: "manifest.json", sha256: "m1", size: 10 }, { name: "layer", sha256: "base", size: 1000 }],
    "tool/sha256:abc": [{ name: "manifest.json", sha256: "m2", size: 12 }, { name: "layer", sha256: "base", size: 1000 }],
    "tool-cli/1.0": [{ name: "manifest.json", sha256: "m3", size: 8 }, { name: "layer", sha256: "cli", size: 300 }],
  };
  const requests: string[] = [];
  let server: ReturnType<typeof Bun.serve>;
  let baseUrl = "";

  beforeAll(() => {
    server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req) {
        const url = new URL(req.url);
        requests.push(`${url.pathname}${url.search}`);
        if (req.headers.get("authorization") !== "token dest") return new Response("no", { status: 401 });
        const parts = url.pathname.split("/").map(decodeURIComponent);
        if (url.pathname === "/api/v1/packages/acme") {
          // Gitea matches part of a name.
          const query = url.searchParams.get("q") ?? "";
          const page = Number(url.searchParams.get("page") ?? "1");
          const matching = versions.filter((v) => v.name.includes(query));
          return Response.json(page === 1 ? matching : [], { headers: { "x-total-count": String(matching.length) } });
        }
        if (parts[5] === "container" && parts[8] === "files") {
          const answer = files[`${parts[6]}/${parts[7]}`];
          return answer === undefined ? new Response("missing", { status: 404 }) : Response.json(answer);
        }
        return new Response("unexpected", { status: 500 });
      },
    });
    baseUrl = `http://127.0.0.1:${server.port}/`;
  });
  afterAll(() => server.stop());

  test("an image is its distinct files, a layer its tags share counted once", async () => {
    requests.length = 0;
    expect(await measureContainerImages({ baseUrl, token: "dest", owner: "acme", names: ["Tool"] })).toEqual({
      bytes: 10 + 12 + 1000,
      images: 1,
    });
    // tool-cli matches the query but is another image, so its files are not read.
    expect(requests.some((r) => r.includes("/container/tool-cli/"))).toBe(false);
    expect(requests).toContain("/api/v1/packages/acme/container/tool/sha256%3Aabc/files");
  });

  test("several images together, each file once", async () => {
    expect(await measureContainerImages({ baseUrl, token: "dest", owner: "acme", names: ["tool", "tool-cli", "tool"] })).toEqual({
      bytes: 10 + 12 + 1000 + 8 + 300,
      images: 2,
    });
  });

  test("reads Forgejo's file size, which it names Size", async () => {
    files["forgejo/1.0"] = [{ name: "manifest.json", sha256: "f1", Size: 9 }, { name: "layer", sha256: "fl", Size: 500 }];
    expect(
      await measureContainerPackageVersions({ baseUrl, token: "dest", owner: "acme", versions: [{ name: "forgejo", version: "1.0" }] })
    ).toEqual({ bytes: 509, images: 1 });
  });

  test("an image the destination does not have adds nothing", async () => {
    expect(await measureContainerImages({ baseUrl, token: "dest", owner: "acme", names: ["gone"] })).toEqual({
      bytes: 0,
      images: 0,
    });
  });

  test("answers null when a file list cannot be read, or the listing is refused", async () => {
    expect(
      await measureContainerPackageVersions({
        baseUrl,
        token: "dest",
        owner: "acme",
        versions: [...versions, { name: "tool", version: "deleted" }],
      })
    ).toBeNull();
    expect(await measureContainerImages({ baseUrl, token: "wrong", owner: "acme", names: ["tool"] })).toBeNull();
  });

  test("a mirror's versions are those attached to it, and those attached to nothing that carry its name", () => {
    const listing = [
      { name: "app", version: "1", repository: { name: "App" } },
      { name: "app-worker", version: "1", repository: { name: "app" } },
      { name: "app", version: "2", repository: null },
      { name: "app", version: "3", repository: { name: "fork" } },
      { name: "other", version: "1", repository: null },
    ];
    expect(containerVersionsForMirror(listing, "APP").map((v) => `${v.name}:${v.version}`)).toEqual([
      "app:1",
      "app-worker:1",
      "app:2",
    ]);
  });
});

/**
 * Container images from GitHub Packages (#633): which tags are picked, and the
 * whole pass against a fake GitHub API, a fake ghcr.io and a fake Gitea.
 * Runs in its own process: other files mock http-client, outbound-url and
 * config-encryption, which the pass uses.
 */
import { afterAll, afterEach, beforeAll, describe, expect, mock, test } from "bun:test";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { runsIsolated } from "@/tests/isolated";
import { addMultiPlatformImage, createFakeRegistry, type FakeRegistry } from "@/tests/fake-registry";

const isolated = runsIsolated(import.meta.path);

describe.skipIf(!isolated)("container images (#633)", async () => {
  // What the copy records for the Storage page (#679).
  const recorded: Array<{ id: unknown; storage: { bytes: number; images: number } }> = [];
  if (isolated) {
    mock.module("./repository-storage-store", () => ({
      recordReleaseAssetStorage: async () => {},
      recordContainerImageStorage: async (id: unknown, storage: { bytes: number; images: number }) => {
        recorded.push({ id, storage });
      },
    }));
  }
  const {
    KEEP_TAG_PAGES,
    MAX_PUBLIC_TAG_PAGES,
    containerImageRules,
    githubContainerRegistryUrl,
    isSignatureTag,
    mirrorContainerImagesToGitea,
    registryImageVersions,
    resetContainerImageWarningsForTests,
    selectContainerImageTags,
  } = await import("./container-images");
  const { compileReleaseTagPatterns } = await import("./utils/mirror-overrides");

  let dataDir: string;
  beforeAll(async () => {
    dataDir = await mkdtemp(path.join(tmpdir(), "images-test-"));
    process.env.DATABASE_URL = `sqlite://${path.join(dataDir, "gitea-mirror.db")}`;
  });
  afterAll(async () => {
    await rm(dataDir, { recursive: true, force: true });
  });

  describe("which tags are copied", () => {
    const versions = [
      { digest: "sha256:e", tags: ["edge", "5f4b990"] },
      { digest: "sha256:p", tags: ["pr-655"] },
      { digest: "sha256:d", tags: ["3fb79a3"] },
      { digest: "sha256:r", tags: ["v3.62.2", "latest"] },
      { digest: "sha256:o", tags: ["v3.62.1"] },
    ];
    const rules = (limit: number, skip: string[] = [], keep: string[] = []) => ({
      limit,
      skip: compileReleaseTagPatterns(skip),
      keep,
    });

    test("the newest images with all their tags, up to the number", () => {
      const picked = selectContainerImageTags(versions, rules(2));
      expect([...picked.tags]).toEqual([
        ["edge", "sha256:e"],
        ["5f4b990", "sha256:e"],
        ["pr-655", "sha256:p"],
      ]);
      expect(picked.images).toBe(2);
    });

    test("skipped tags are left out, and an image with only skipped tags does not count", () => {
      const picked = selectContainerImageTags(versions, rules(2, ["pr-*", "/^[0-9a-f]{7}$/"]));
      expect([...picked.tags]).toEqual([
        ["edge", "sha256:e"],
        ["v3.62.2", "sha256:r"],
        ["latest", "sha256:r"],
      ]);
    });

    test("keep tags come along wherever they are, even when a skip pattern matches them, with their image's other tags", () => {
      const picked = selectContainerImageTags(versions, rules(1, ["latest", "pr-*"], ["latest", "stable"]));
      expect([...picked.tags]).toEqual([
        ["edge", "sha256:e"],
        ["5f4b990", "sha256:e"],
        ["latest", "sha256:r"],
        ["v3.62.2", "sha256:r"],
      ]);
      expect(picked.images).toBe(1);
      expect(picked.missingKeepTags).toEqual(["stable"]);
    });

    test("the other tags of a keep tag's image still leave out skipped ones (#732)", () => {
      const picked = selectContainerImageTags(
        [{ digest: "sha256:s", tags: ["latest", "12.4", "12.4.1", "nightly-1"] }],
        rules(0, ["nightly-*"], ["latest"])
      );
      expect([...picked.tags]).toEqual([
        ["latest", "sha256:s"],
        ["12.4", "sha256:s"],
        ["12.4.1", "sha256:s"],
      ]);
    });

    test("0 copies only the images of the keep tags, with their other tags", () => {
      const picked = selectContainerImageTags(versions, rules(0, [], ["latest"]));
      expect([...picked.tags]).toEqual([
        ["latest", "sha256:r"],
        ["v3.62.2", "sha256:r"],
      ]);
      expect(picked.images).toBe(0);
    });

    test("signature and attestation tags are not images", () => {
      expect(isSignatureTag(`sha256-${"a".repeat(64)}.sig`)).toBe(true);
      expect(isSignatureTag(`sha256-${"a".repeat(64)}.att`)).toBe(true);
      expect(isSignatureTag(`sha256-${"a".repeat(64)}`)).toBe(true);
      expect(isSignatureTag("sha256-short")).toBe(false);
      expect(isSignatureTag("v1.0")).toBe(false);
      const signed = [{ digest: "sha256:s", tags: [`sha256-${"b".repeat(64)}.sig`] }, ...versions];
      expect([...selectContainerImageTags(signed, rules(1)).tags.keys()]).toEqual(["edge", "5f4b990"]);
    });

    test("from a tag list, the newest images are the tags pushed last", async () => {
      // Oldest first, as ghcr.io lists them; latest was created first and moved since.
      const tags = ["latest", "v3.62.1", "pr-655", "3fb79a3", "v3.62.2", "5f4b990", `sha256-${"c".repeat(64)}.sig`, "pr-656", "c5e1aa0", "v3.63.0", "1d114b4"];
      const digests: Record<string, string> = {
        "v3.62.1": "sha256:1", "3fb79a3": "sha256:2", "v3.62.2": "sha256:2", "5f4b990": "sha256:3",
        "c5e1aa0": "sha256:4", "v3.63.0": "sha256:5", "1d114b4": "sha256:5",
      };
      const asked: string[] = [];
      const lookup = async (tag: string) => {
        asked.push(tag);
        return digests[tag] ?? null;
      };

      const picked = await registryImageVersions(tags, rules(2, ["pr-*"], ["latest"]), lookup);
      expect(picked).toEqual([
        { digest: "sha256:5", tags: ["1d114b4", "v3.63.0"] },
        { digest: "sha256:4", tags: ["c5e1aa0"] },
      ]);
      // Stops at the first tag of a third image; never asks for skipped, kept or signature tags.
      expect(asked).toEqual(["1d114b4", "v3.63.0", "c5e1aa0", "5f4b990"]);
      expect(await registryImageVersions(tags, rules(0, [], []), lookup)).toEqual([]);
    });

    test("the settings fall back to 3 images and latest", () => {
      expect(containerImageRules({})).toEqual({ limit: 3, skip: [], keep: ["latest"] });
      expect(containerImageRules(undefined)).toEqual({ limit: 3, skip: [], keep: ["latest"] });
      const set = containerImageRules({ containerImageLimit: 0, containerImageSkipTags: ["pr-*"], containerImageKeepTags: [] });
      expect(set.limit).toBe(0);
      expect(set.keep).toEqual([]);
      expect(set.skip.map(String)).toEqual(["/^(?:pr-.*)$/i"]);
    });

    test("the registry follows the GitHub host", () => {
      expect(githubContainerRegistryUrl("https://api.github.com")).toBe("https://ghcr.io");
      expect(githubContainerRegistryUrl("https://api.acme.ghe.com")).toBe("https://containers.acme.ghe.com");
      expect(githubContainerRegistryUrl("https://ghe.example.com/api/v3")).toBe("https://containers.ghe.example.com");
      expect(githubContainerRegistryUrl("http://127.0.0.1:3996")).toBe("https://ghcr.io");
    });
  });

  describe("the pass", () => {
    const running: FakeRegistry[] = [];
    const warnings: string[] = [];
    const logs: string[] = [];
    const saved = { warn: console.warn, log: console.log };
    afterEach(() => {
      recorded.length = 0;
      for (const server of running.splice(0)) server.stop();
      Object.assign(console, saved);
      warnings.length = 0;
      logs.length = 0;
      resetContainerImageWarningsForTests();
    });

    const capture = () => {
      console.warn = (...args: unknown[]) => warnings.push(args.map(String).join(" "));
      console.log = (...args: unknown[]) => logs.push(args.map(String).join(" "));
    };

    interface Version {
      digest: string;
      tags: string[];
    }

    /** The REST routes the pass uses, answered from memory. */
    const fakeOctokit = ({
      packages = [{ name: "tool", repository: { full_name: "Acme/Tool" } }],
      versions = {} as Record<string, Version[]>,
      tokenless = false,
      token = "ghp_source",
      error,
    }: {
      packages?: Array<{ name: string; repository: { full_name: string } | null }>;
      versions?: Record<string, Version[]>;
      tokenless?: boolean;
      token?: string;
      error?: Error;
    } = {}) => {
      const requests: string[] = [];
      const request: any = async (route: string, params: { page?: number; per_page?: number }) => {
        requests.push(`${route} page=${params.page}`);
        if (error) throw error;
        const perPage = params.per_page ?? 30;
        const page = (list: unknown[]) => list.slice(((params.page ?? 1) - 1) * perPage, (params.page ?? 1) * perPage);
        const versionRoute = /^GET \/(orgs|users)\/[^/]+\/packages\/container\/([^/]+)\/versions$/.exec(route);
        if (versionRoute) {
          const list = versions[decodeURIComponent(versionRoute[2])] ?? [];
          return { data: page(list.map((v) => ({ name: v.digest, metadata: { container: { tags: v.tags } } }))) };
        }
        if (/^GET \/(orgs|users)\/[^/]+\/packages$/.test(route)) return { data: page(packages) };
        throw new Error(`unexpected ${route}`);
      };
      request.endpoint = { DEFAULTS: { baseUrl: "https://api.github.com" } };
      const octokit = {
        request,
        auth: async () => (tokenless ? { type: "unauthenticated" } : { type: "token", token }),
      };
      return { octokit: octokit as any, requests };
    };

    const repository = (overrides: Record<string, unknown> = {}) =>
      ({ id: "r1", name: "Tool", fullName: "Acme/Tool", owner: "Acme", organization: "Acme", ...overrides }) as any;

    const setup = (
      gitea: Record<string, unknown> = {},
      destinationOptions: Parameters<typeof createFakeRegistry>[0] = {},
      sourceOptions: Parameters<typeof createFakeRegistry>[0] = {}
    ) => {
      const source = createFakeRegistry({ credentials: { password: "ghp_source" }, ...sourceOptions });
      const destination = createFakeRegistry({ credentials: { password: "gitea_token" }, ...destinationOptions });
      running.push(source, destination);
      const config = {
        userId: "user-1",
        githubConfig: { owner: "someone" },
        giteaConfig: { url: destination.url, token: "gitea_token", defaultOwner: "mirror", ...gitea },
      } as any;
      const run = (octokit: unknown, repo = repository(), imageOptions?: Record<string, unknown>) =>
        mirrorContainerImagesToGitea({
          config,
          octokit: octokit as any,
          repository: repo,
          giteaOwner: "Mirror",
          giteaRepoName: "Tool",
          imageOptions: imageOptions ?? config.giteaConfig,
          sourceRegistryUrl: source.url,
        });
      return { source, destination, run };
    };

    /** Versions newest first: `count` single-tag builds with the given versions spliced in at their positions. */
    const builds = (count: number, at: Record<number, Version>) => {
      const list: Version[] = [];
      for (let i = 0; i < count; i++) {
        list.push(at[i] ?? { digest: `sha256:${String(i).padStart(64, "0")}`, tags: [`nightly-${count - i}`] });
      }
      return list;
    };

    test("reads past the newest images for the image of an Always copy tag, which comes with its other tags (#732)", async () => {
      capture();
      const { source, destination, run } = setup({ containerImageLimit: 1 });
      const nightly = addMultiPlatformImage(source, "acme/tool", ["nightly-new"], "n", "base");
      const stable = addMultiPlatformImage(source, "acme/tool", ["latest", "12.4"], "s", "base");
      const { octokit, requests } = fakeOctokit({
        versions: {
          tool: builds(251, {
            0: { digest: nightly.digest, tags: ["nightly-new"] },
            180: { digest: stable.digest, tags: ["latest", "12.4"] },
          }),
        },
      });

      expect(await run(octokit)).toEqual({ packages: 1, copied: 3, upToDate: 0, failed: 0 });
      const stored = destination.manifests.get("mirror/tool")!;
      expect(digestOf(stored.get("nightly-new"))).toBe(nightly.digest);
      expect(digestOf(stored.get("latest"))).toBe(stable.digest);
      expect(digestOf(stored.get("12.4"))).toBe(stable.digest);
      expect(requests).toEqual([
        "GET /orgs/Acme/packages page=1",
        "GET /orgs/Acme/packages/container/tool/versions page=1",
        "GET /orgs/Acme/packages/container/tool/versions page=2",
      ]);
    });

    test("stops looking for an Always copy tag that no image has after a few pages", async () => {
      capture();
      const { source, run } = setup({ containerImageLimit: 1, containerImageKeepTags: ["stable"] });
      const nightly = addMultiPlatformImage(source, "acme/tool", ["nightly-new"], "n", "base");
      const { octokit, requests } = fakeOctokit({
        versions: { tool: builds(900, { 0: { digest: nightly.digest, tags: ["nightly-new"] } }) },
      });

      expect(await run(octokit)).toEqual({ packages: 1, copied: 1, upToDate: 0, failed: 0 });
      expect(requests.filter((r) => r.includes("/versions"))).toHaveLength(KEEP_TAG_PAGES);
    });

    test("with Keep latest at 0, the images of the Always copy tags still come with their other tags", async () => {
      capture();
      const { source, destination, run } = setup({ containerImageLimit: 0 });
      const stable = addMultiPlatformImage(source, "acme/tool", ["latest", "12.4"], "s", "base");
      const { octokit, requests } = fakeOctokit({
        versions: { tool: builds(30, { 12: { digest: stable.digest, tags: ["latest", "12.4"] } }) },
      });

      expect(await run(octokit)).toEqual({ packages: 1, copied: 2, upToDate: 0, failed: 0 });
      const stored = destination.manifests.get("mirror/tool")!;
      expect([...stored.keys()].filter((key) => !key.startsWith("sha256:")).sort()).toEqual(["12.4", "latest"]);
      expect(requests.filter((r) => r.includes("/versions"))).toHaveLength(1);
    });

    test("copies the picked tags, attaches the package to the mirror, and a second pass copies nothing", async () => {
      capture();
      const { source, destination, run } = setup({ containerImageLimit: 1, containerImageSkipTags: ["pr-*"] });
      const edge = addMultiPlatformImage(source, "acme/tool", ["edge"], "e", "base");
      const pr = addMultiPlatformImage(source, "acme/tool", ["pr-9"], "p", "base");
      const release = addMultiPlatformImage(source, "acme/tool", ["v1.0", "latest"], "r", "base");
      const { octokit, requests } = fakeOctokit({
        versions: {
          tool: [
            { digest: pr.digest, tags: ["pr-9"] },
            { digest: edge.digest, tags: ["edge"] },
            { digest: release.digest, tags: ["v1.0", "latest"] },
          ],
        },
      });

      expect(await run(octokit)).toEqual({ packages: 1, copied: 3, upToDate: 0, failed: 0 });
      const stored = destination.manifests.get("mirror/tool")!;
      expect(digestOf(stored.get("edge"))).toBe(edge.digest);
      expect(digestOf(stored.get("latest"))).toBe(release.digest);
      // The other tag of the image latest names comes with it (#732).
      expect(digestOf(stored.get("v1.0"))).toBe(release.digest);
      expect(stored.has("pr-9")).toBe(false);
      expect(destination.links.get("Mirror/tool")).toBe("Tool");
      expect(requests).toEqual([
        "GET /orgs/Acme/packages page=1",
        "GET /orgs/Acme/packages/container/tool/versions page=1",
      ]);
      expect(logs.find((line) => line.startsWith("[Container images] tool: copied edge, latest, v1.0"))).toBeDefined();
      expect(warnings).toEqual([]);
      // Nothing left in the temp directory.
      expect(await readdir(path.join(dataDir, "tmp", "release-assets"))).toEqual([]);

      const blobUploads = () => destination.requests.filter((r) => r.method === "PUT" && r.path.includes("/uploads/")).length;
      const manifestPuts = () => destination.requests.filter((r) => r.method === "PUT" && r.path.includes("/manifests/")).length;
      const uploads = blobUploads();
      const puts = manifestPuts();
      const linkPosts = destination.requests.filter((r) => r.method === "POST" && r.path.includes("/-/link/")).length;
      expect(await run(octokit)).toEqual({ packages: 1, copied: 0, upToDate: 3, failed: 0 });
      expect(blobUploads()).toBe(uploads);
      expect(manifestPuts()).toBe(puts);
      expect(destination.requests.filter((r) => r.method === "POST" && r.path.includes("/-/link/")).length).toBe(linkPosts);
      expect(source.requests.filter((r) => r.path.includes("/blobs/"))).toHaveLength(edge.blobCount + release.blobCount - 1);
    });

    test("a repository's own Keep latest, Always copy and Skip tags win over the global ones (#694)", async () => {
      const { source, destination, run } = setup({ containerImageLimit: 3, containerImageKeepTags: ["latest"] });
      const edge = addMultiPlatformImage(source, "acme/tool", ["edge"], "e", "base");
      const stable = addMultiPlatformImage(source, "acme/tool", ["stable"], "s", "base");
      const nightly = addMultiPlatformImage(source, "acme/tool", ["nightly-1"], "n", "base");
      const { octokit } = fakeOctokit({
        versions: {
          tool: [
            { digest: nightly.digest, tags: ["nightly-1"] },
            { digest: edge.digest, tags: ["edge"] },
            { digest: stable.digest, tags: ["stable"] },
          ],
        },
      });

      // Resolved for this repository: one image, nightlies skipped, and stable instead of latest.
      await run(octokit, repository(), {
        containerImageLimit: 1,
        containerImageKeepTags: ["stable"],
        containerImageSkipTags: ["nightly-*"],
      });
      const stored = destination.manifests.get("mirror/tool")!;
      expect([...stored.keys()].filter((key) => !key.startsWith("sha256:")).sort()).toEqual(["edge", "stable"]);
    });

    test("measures the images on the destination after a copy, and not again until one sends something (#679)", async () => {
      const { source, destination, run } = setup({ containerImageLimit: 2 });
      // Both images share their base layer, which the destination stores once.
      const edge = addMultiPlatformImage(source, "acme/tool", ["edge"], "e", "base");
      const release = addMultiPlatformImage(source, "acme/tool", ["v1.0", "latest"], "r", "base");
      const versions = { tool: [{ digest: release.digest, tags: ["v1.0", "latest"] }] };
      const listings = () => destination.requests.filter((r) => r.method === "GET" && r.path.split("?")[0] === "/api/v1/packages/Mirror").length;

      await run(fakeOctokit({ versions }).octokit);
      expect(recorded).toEqual([{ id: "r1", storage: { bytes: storedBytes(destination, "mirror/tool"), images: 1 } }]);
      expect(listings()).toBe(1);

      // Up to date and measured: nothing is read.
      recorded.length = 0;
      await run(fakeOctokit({ versions }).octokit, repository({ containerImagesSize: 1 }));
      expect(recorded).toEqual([]);
      expect(listings()).toBe(1);

      // Up to date but never measured, as after the upgrade: measured once.
      await run(fakeOctokit({ versions }).octokit, repository({ containerImagesSize: null }));
      expect(recorded).toHaveLength(1);

      // A new tag is copied: measured again, the shared base layer once.
      recorded.length = 0;
      const before = storedBytes(destination, "mirror/tool");
      await run(
        fakeOctokit({ versions: { tool: [{ digest: edge.digest, tags: ["edge"] }, ...versions.tool] } }).octokit,
        repository({ containerImagesSize: 1 })
      );
      const after = storedBytes(destination, "mirror/tool");
      expect(after).toBeGreaterThan(before);
      expect(recorded).toEqual([{ id: "r1", storage: { bytes: after, images: 1 } }]);
    });

    test("keeps the stored size when the destination cannot list its packages", async () => {
      const { source, run } = setup({}, { failPackageListing: true });
      const image = addMultiPlatformImage(source, "acme/tool", ["latest"], "a");

      expect(await run(fakeOctokit({ versions: { tool: [{ digest: image.digest, tags: ["latest"] }] } }).octokit)).toMatchObject({ copied: 1 });
      expect(recorded).toEqual([]);
    });

    test("with the packages API, Image names are added to the linked packages and read through it (#680)", async () => {
      const { source, destination, run } = setup({ containerImageLimit: 1 });
      const tool = addMultiPlatformImage(source, "acme/tool", ["v1"], "t");
      const other = addMultiPlatformImage(source, "acme/other", ["v9"], "o");
      const { octokit, requests } = fakeOctokit({
        versions: { tool: [{ digest: tool.digest, tags: ["v1"] }], other: [{ digest: other.digest, tags: ["v9"] }] },
      });

      expect(await run(octokit, repository({ mirrorOverrides: { containerImageNames: ["other", "tool"] } }))).toMatchObject({
        packages: 2,
        copied: 2,
        failed: 0,
      });
      expect(digestOf(destination.manifests.get("mirror/other")!.get("v9"))).toBe(other.digest);
      expect(requests).toContain("GET /orgs/Acme/packages/container/other/versions page=1");
      // Pulled with the token, so a private image under a listed name works too.
      expect(source.tokenRequests.every((r) => r.authorization !== null)).toBe(true);
    });

    test("a keep tag the listing did not reach is looked up in the registry", async () => {
      const { source, destination, run } = setup({ containerImageLimit: 1, containerImageKeepTags: ["stable", "gone"] });
      const newest = addMultiPlatformImage(source, "acme/tool", ["edge"], "e");
      const stable = addMultiPlatformImage(source, "acme/tool", ["stable"], "s");
      const { octokit } = fakeOctokit({ versions: { tool: [{ digest: newest.digest, tags: ["edge"] }] } });

      expect(await run(octokit)).toMatchObject({ copied: 2, failed: 0 });
      expect(digestOf(destination.manifests.get("mirror/tool")!.get("stable"))).toBe(stable.digest);
    });

    test("stops listing versions once it has enough", async () => {
      const { source, run } = setup({ containerImageLimit: 2, containerImageKeepTags: [] });
      const image = addMultiPlatformImage(source, "acme/tool", ["a"], "a");
      const many = Array.from({ length: 250 }, (_, i) => ({ digest: image.digest, tags: [`t${i}`] }));
      const { octokit, requests } = fakeOctokit({ versions: { tool: many } });

      expect(await run(octokit)).toMatchObject({ copied: 2 });
      expect(requests.filter((r) => r.includes("/versions"))).toEqual([
        "GET /orgs/Acme/packages/container/tool/versions page=1",
      ]);
    });

    test("only packages linked to this repository, through the user routes for a personal repository", async () => {
      const { source, destination, run } = setup();
      const image = addMultiPlatformImage(source, "someone/tool", ["latest"], "a");
      const { octokit, requests } = fakeOctokit({
        packages: [
          { name: "tool", repository: { full_name: "someone/tool" } },
          { name: "other", repository: { full_name: "someone/other" } },
          { name: "loose", repository: null },
        ],
        versions: { tool: [{ digest: image.digest, tags: ["latest"] }] },
      });

      const result = await run(octokit, repository({ fullName: "someone/tool", owner: "someone", organization: null }));
      expect(result).toMatchObject({ packages: 1, copied: 1 });
      expect(requests[0]).toBe("GET /users/someone/packages page=1");
      expect([...destination.manifests.keys()]).toEqual(["mirror/tool"]);
    });

    test("with Only these images, only the named images are copied, not the others GitHub links (#743)", async () => {
      const { source, destination, run } = setup({ containerImageLimit: 1 });
      const tool = addMultiPlatformImage(source, "acme/tool", ["v1"], "t");
      const dev = addMultiPlatformImage(source, "acme/tool-dev", ["v1"], "d");
      const { octokit, requests } = fakeOctokit({
        packages: [
          { name: "tool", repository: { full_name: "Acme/Tool" } },
          { name: "tool-dev", repository: { full_name: "Acme/Tool" } },
        ],
        versions: { tool: [{ digest: tool.digest, tags: ["v1"] }], "tool-dev": [{ digest: dev.digest, tags: ["v1"] }] },
      });
      const repo = repository({ mirrorOverrides: { containerImageNames: ["tool"], containerImageNamesOnly: true } });

      expect(await run(octokit, repo)).toMatchObject({ packages: 1, copied: 1, failed: 0 });
      expect(digestOf(destination.manifests.get("mirror/tool")!.get("v1"))).toBe(tool.digest);
      expect(destination.manifests.has("mirror/tool-dev")).toBe(false);
      expect(requests.some((request) => request.includes("/tool-dev/"))).toBe(false);
    });

    test("without Only these images, every linked image is copied (#743)", async () => {
      const { source, destination, run } = setup({ containerImageLimit: 1 });
      const tool = addMultiPlatformImage(source, "acme/tool", ["v1"], "t");
      const dev = addMultiPlatformImage(source, "acme/tool-dev", ["v1"], "d");
      const { octokit } = fakeOctokit({
        packages: [
          { name: "tool", repository: { full_name: "Acme/Tool" } },
          { name: "tool-dev", repository: { full_name: "Acme/Tool" } },
        ],
        versions: { tool: [{ digest: tool.digest, tags: ["v1"] }], "tool-dev": [{ digest: dev.digest, tags: ["v1"] }] },
      });
      // The switch means nothing without a name, so it is off.
      const repo = repository({ mirrorOverrides: { containerImageNamesOnly: true } });

      expect(await run(octokit, repo)).toMatchObject({ packages: 2, copied: 2, failed: 0 });
      expect(digestOf(destination.manifests.get("mirror/tool-dev")!.get("v1"))).toBe(dev.digest);
    });

    test("Only these images falls back to public images when the token cannot read packages (#743)", async () => {
      const { source, destination, run } = setup({}, {}, { anonymousPull: true });
      addMultiPlatformImage(source, "acme/tool", ["latest"], "t");
      const mods = addMultiPlatformImage(source, "acme/mods", ["latest"], "m");
      const { octokit } = fakeOctokit({ error: Object.assign(new Error("Forbidden"), { status: 403 }) });
      const repo = repository({ mirrorOverrides: { containerImageNames: ["mods"], containerImageNamesOnly: true } });

      expect(await run(octokit, repo)).toMatchObject({ packages: 1, failed: 0 });
      expect(digestOf(destination.manifests.get("mirror/mods")!.get("latest"))).toBe(mods.digest);
      expect(destination.manifests.has("mirror/tool")).toBe(false);
    });

    describe("Remove old tags (#745)", () => {
      const tagsOf = (registry: FakeRegistry, name: string) =>
        [...(registry.manifests.get(name)?.keys() ?? [])].filter((key) => !key.startsWith("sha256:")).sort();
      const deletes = (registry: FakeRegistry) => registry.requests.filter((r) => r.method === "DELETE");

      /** pr-9 is copied first; then pr-* is skipped. */
      const skippedLater = (gitea: Record<string, unknown> = {}, destinationOptions = {}) => {
        const world = setup({ containerImageLimit: 2, ...gitea }, destinationOptions);
        const edge = addMultiPlatformImage(world.source, "acme/tool", ["edge"], "e", "base");
        const pr = addMultiPlatformImage(world.source, "acme/tool", ["pr-9"], "p", "base");
        const release = addMultiPlatformImage(world.source, "acme/tool", ["v1.0", "latest"], "r", "base");
        const { octokit } = fakeOctokit({
          versions: {
            tool: [
              { digest: pr.digest, tags: ["pr-9"] },
              { digest: edge.digest, tags: ["edge"] },
              { digest: release.digest, tags: ["v1.0", "latest"] },
            ],
          },
        });
        const later = { ...world, edge, pr, release, octokit };
        return later;
      };

      test("deletes the tags the settings no longer pick, with their platform manifests", async () => {
        capture();
        const { destination, run, octokit, pr, edge, release } = skippedLater();
        expect(await run(octokit)).toMatchObject({ copied: 4 });
        expect(tagsOf(destination, "mirror/tool")).toEqual(["edge", "latest", "pr-9", "v1.0"]);

        const options = { containerImageLimit: 2, containerImageSkipTags: ["pr-*"], pruneOldContainerImageTags: true };
        expect(await run(octokit, repository(), options)).toEqual({
          packages: 1,
          copied: 0,
          upToDate: 3,
          failed: 0,
          removed: 1,
        });
        const stored = destination.manifests.get("mirror/tool")!;
        expect(tagsOf(destination, "mirror/tool")).toEqual(["edge", "latest", "v1.0"]);
        for (const child of pr.children) expect(stored.has(child)).toBe(false);
        for (const child of [...edge.children, ...release.children]) expect(stored.has(child)).toBe(true);
        expect(logs).toContain("[Container images] tool: removed old tags pr-9");
        expect(warnings).toEqual([]);

        // Nothing left to remove: the next pass deletes nothing.
        const before = deletes(destination).length;
        expect(await run(octokit, repository(), options)).toMatchObject({ removed: 0 });
        expect(deletes(destination)).toHaveLength(before);
      });

      test("is off unless turned on", async () => {
        const { destination, run, octokit } = skippedLater();
        await run(octokit);
        const result = await run(octokit, repository(), { containerImageLimit: 2, containerImageSkipTags: ["pr-*"] });
        expect(result).toEqual({ packages: 1, copied: 0, upToDate: 3, failed: 0 });
        expect(tagsOf(destination, "mirror/tool")).toContain("pr-9");
        expect(deletes(destination)).toEqual([]);
      });

      test("keeps tags GitHub does not have with the same image: pushed to the destination, or moved since", async () => {
        capture();
        const { source, destination, run, octokit } = skippedLater();
        await run(octokit);
        addMultiPlatformImage(destination, "mirror/tool", ["local-build"], "x", "base");
        // pr-9 moved to a new build on GitHub after it was copied.
        addMultiPlatformImage(source, "acme/tool", ["pr-9"], "q", "base");

        const options = { containerImageLimit: 2, containerImageSkipTags: ["pr-*"], pruneOldContainerImageTags: true };
        expect(await run(octokit, repository(), options)).toMatchObject({ removed: 0 });
        expect(tagsOf(destination, "mirror/tool")).toEqual(["edge", "latest", "local-build", "pr-9", "v1.0"]);
        expect(deletes(destination)).toEqual([]);
      });

      test("a platform manifest a remaining tag still uses stays", async () => {
        const { source, destination, run } = setup({ containerImageLimit: 1 });
        const release = addMultiPlatformImage(source, "acme/tool", ["v1.0", "pr-1"], "r");
        const { octokit } = fakeOctokit({ versions: { tool: [{ digest: release.digest, tags: ["v1.0", "pr-1"] }] } });
        await run(octokit);
        expect(tagsOf(destination, "mirror/tool")).toEqual(["pr-1", "v1.0"]);

        const options = { containerImageLimit: 1, containerImageSkipTags: ["pr-*"], pruneOldContainerImageTags: true };
        expect(await run(octokit, repository(), options)).toMatchObject({ removed: 1 });
        const stored = destination.manifests.get("mirror/tool")!;
        expect(tagsOf(destination, "mirror/tool")).toEqual(["v1.0"]);
        for (const child of release.children) expect(stored.has(child)).toBe(true);
      });

      test("with Only these images, an image it leaves out loses the tags copied from GitHub (#743)", async () => {
        capture();
        const { source, destination, run } = setup({ containerImageLimit: 1 });
        const tool = addMultiPlatformImage(source, "acme/tool", ["v1"], "t");
        const dev = addMultiPlatformImage(source, "acme/tool-dev", ["v1"], "d");
        const { octokit } = fakeOctokit({
          packages: [
            { name: "tool", repository: { full_name: "Acme/Tool" } },
            { name: "tool-dev", repository: { full_name: "Acme/Tool" } },
          ],
          versions: { tool: [{ digest: tool.digest, tags: ["v1"] }], "tool-dev": [{ digest: dev.digest, tags: ["v1"] }] },
        });
        await run(octokit);
        expect(tagsOf(destination, "mirror/tool-dev")).toEqual(["v1"]);

        const repo = repository({ mirrorOverrides: { containerImageNames: ["tool"], containerImageNamesOnly: true } });
        expect(
          await run(octokit, repo, { containerImageLimit: 1, pruneOldContainerImageTags: true })
        ).toMatchObject({ packages: 1, removed: 1 });
        expect(tagsOf(destination, "mirror/tool-dev")).toEqual([]);
        for (const child of dev.children) expect(destination.manifests.get("mirror/tool-dev")!.has(child)).toBe(false);
        expect(tagsOf(destination, "mirror/tool")).toEqual(["v1"]);
        expect(logs).toContain("[Container images] tool-dev: removed v1, since Only these images leaves this image out");
      });

      test("without the packages API, Only these images leaves out the image named after the repository (#743)", async () => {
        const { source, destination, run } = setup({}, {}, { anonymousPull: true });
        addMultiPlatformImage(source, "acme/tool", ["latest"], "t");
        addMultiPlatformImage(source, "acme/mods", ["latest"], "m");
        const { octokit } = fakeOctokit({ tokenless: true });
        await run(octokit);
        expect(tagsOf(destination, "mirror/tool")).toEqual(["latest"]);

        const repo = repository({ mirrorOverrides: { containerImageNames: ["mods"], containerImageNamesOnly: true } });
        expect(await run(octokit, repo, { pruneOldContainerImageTags: true })).toMatchObject({ removed: 1 });
        expect(tagsOf(destination, "mirror/tool")).toEqual([]);
        expect(tagsOf(destination, "mirror/mods")).toEqual(["latest"]);
      });

      test("an image that belongs to another repository on the destination is left alone", async () => {
        const { destination, run, octokit } = skippedLater();
        await run(octokit);
        destination.links.set("Mirror/tool", "Elsewhere");

        const options = { containerImageLimit: 2, containerImageSkipTags: ["pr-*"], pruneOldContainerImageTags: true };
        expect(await run(octokit, repository(), options)).toMatchObject({ removed: 0 });
        expect(tagsOf(destination, "mirror/tool")).toContain("pr-9");
        expect(deletes(destination)).toEqual([]);
      });

      test("an image attached to no repository was put there some other way and is left alone", async () => {
        const { source, destination, run } = setup({ containerImageLimit: 1 });
        const tool = addMultiPlatformImage(source, "acme/tool", ["v1"], "t");
        const dev = addMultiPlatformImage(source, "acme/tool-dev", ["v1"], "d");
        // The same image as on GitHub, pushed by someone else and never attached.
        addMultiPlatformImage(destination, "mirror/tool-dev", ["v1"], "d");
        const { octokit } = fakeOctokit({
          packages: [
            { name: "tool", repository: { full_name: "Acme/Tool" } },
            { name: "tool-dev", repository: { full_name: "Acme/Tool" } },
          ],
          versions: { tool: [{ digest: tool.digest, tags: ["v1"] }], "tool-dev": [{ digest: dev.digest, tags: ["v1"] }] },
        });
        const repo = repository({ mirrorOverrides: { containerImageNames: ["tool"], containerImageNamesOnly: true } });

        expect(await run(octokit, repo, { containerImageLimit: 1, pruneOldContainerImageTags: true })).toMatchObject({ removed: 0 });
        expect(tagsOf(destination, "mirror/tool-dev")).toEqual(["v1"]);
        expect(deletes(destination)).toEqual([]);
      });

      test("past the tag page limit of a public image nothing is removed", async () => {
        const { source, destination, run } = setup({ containerImageLimit: 3 }, {}, { anonymousPull: true, tagPageSize: 1 });
        addMultiPlatformImage(source, "acme/tool", ["latest"], "l");
        const filler = Array.from({ length: MAX_PUBLIC_TAG_PAGES }, (_, i) => `build-${i}`);
        addMultiPlatformImage(source, "acme/tool", filler, "f");
        // Copied when the list was shorter: the same image as on GitHub.
        addMultiPlatformImage(destination, "mirror/tool", ["build-0"], "f");
        destination.links.set("Mirror/tool", "Tool");
        const { octokit } = fakeOctokit({ tokenless: true });

        expect(await run(octokit, repository(), { containerImageLimit: 3, pruneOldContainerImageTags: true })).toMatchObject({
          removed: 0,
        });
        expect(tagsOf(destination, "mirror/tool")).toEqual(["build-0", "latest"]);
      });

      test("a destination that refuses the delete gets one warning, and the copy goes on", async () => {
        capture();
        const { destination, run, octokit } = skippedLater({}, { refuseDeletes: true });
        await run(octokit);
        const options = { containerImageLimit: 2, containerImageSkipTags: ["pr-*"], pruneOldContainerImageTags: true };

        expect(await run(octokit, repository(), options)).toEqual({ packages: 1, copied: 0, upToDate: 3, failed: 0, removed: 0 });
        expect(warnings).toHaveLength(1);
        expect(warnings[0]).toStartWith("[Container images] Could not remove the old tags of tool:");
        await run(octokit, repository(), options);
        expect(warnings).toHaveLength(1);
        expect(tagsOf(destination, "mirror/tool")).toContain("pr-9");
      });
    });

    describe("without a token GitHub lists packages for, the public image named after the repository", () => {
      /** An image pushed over time, the way ghcr.io lists its tags: oldest first. */
      const publicImage = (source: FakeRegistry) => {
        const old = addMultiPlatformImage(source, "acme/tool", ["v1.0", "latest"], "o", "base");
        const pr = addMultiPlatformImage(source, "acme/tool", ["pr-9"], "p", "base");
        const edge = addMultiPlatformImage(source, "acme/tool", ["edge", "5f4b990"], "e", "base");
        // A cosign signature of the edge image, pushed after it.
        addMultiPlatformImage(source, "acme/tool", [`sha256-${"e".repeat(64)}.sig`], "s", "base");
        return { old, pr, edge };
      };
      const rules = { containerImageLimit: 1, containerImageSkipTags: ["pr-*"] };

      test("a source without a token copies the newest public image and latest, with one note", async () => {
        capture();
        const { source, destination, run } = setup(rules, {}, { anonymousPull: true, tagPageSize: 2 });
        const { old, edge } = publicImage(source);
        const { octokit, requests } = fakeOctokit({ tokenless: true });

        expect(await run(octokit)).toEqual({ packages: 1, copied: 3, upToDate: 0, failed: 0 });
        const stored = destination.manifests.get("mirror/tool")!;
        expect(digestOf(stored.get("edge"))).toBe(edge.digest);
        expect(digestOf(stored.get("5f4b990"))).toBe(edge.digest);
        expect(digestOf(stored.get("latest"))).toBe(old.digest);
        expect(stored.has("pr-9")).toBe(false);
        expect(stored.has(`sha256-${"e".repeat(64)}.sig`)).toBe(false);
        // No GitHub API request, and every registry request without credentials.
        expect(requests).toEqual([]);
        expect(source.tokenRequests.every((r) => r.authorization === null)).toBe(true);
        expect(warnings).toEqual([]);

        expect(await run(octokit)).toMatchObject({ copied: 0, upToDate: 3 });
      });

      test("a fine-grained token never asks the packages API and gets the public image", async () => {
        const { source, destination, run } = setup(rules, {}, { anonymousPull: true });
        const { edge } = publicImage(source);
        const { octokit, requests } = fakeOctokit({ token: "github_pat_11AAAA" });

        expect(await run(octokit)).toMatchObject({ copied: 3, failed: 0 });
        expect(requests).toEqual([]);
        expect(digestOf(destination.manifests.get("mirror/tool")!.get("edge"))).toBe(edge.digest);
      });

      test("a classic token without read:packages falls back with one note and no warning", async () => {
        capture();
        const { source, run } = setup(rules, {}, { anonymousPull: true });
        publicImage(source);
        const refused = Object.assign(new Error("You need at least read:packages scope to list packages."), { status: 403 });
        const { octokit } = fakeOctokit({ error: refused });

        expect(await run(octokit)).toMatchObject({ copied: 3 });
        await run(octokit);
        expect(warnings).toEqual([]);
        const notes = logs.filter((line) => line.includes("only public images named after their repository"));
        expect(notes).toHaveLength(1);
      });

      test("a repository with no public image costs one request and logs nothing above debug", async () => {
        capture();
        const { source, destination, run } = setup(rules, {}, { anonymousPull: true, privateNames: new Set(["acme/tool"]) });
        publicImage(source);
        const { octokit } = fakeOctokit({ tokenless: true });

        expect(await run(octokit)).toEqual({ packages: 0, copied: 0, upToDate: 0, failed: 0 });
        expect(await run(octokit, repository({ fullName: "Acme/Nothing", name: "Nothing" }))).toMatchObject({ packages: 0 });
        expect(destination.requests).toEqual([]);
        expect(source.tokenRequests).toHaveLength(2);
        expect(warnings).toEqual([]);
        // Only the note that explains the fallback, once.
        expect(logs.filter((line) => line.includes("[Container images]"))).toEqual([
          "[Container images] This GitHub source has no token, so only public images named after their repository or listed in its Image names are copied",
        ]);
      });

      test("Image names are copied too, anonymously, and a name with no public image is skipped (#680)", async () => {
        const { source, destination, run } = setup(rules, {}, { anonymousPull: true });
        const { edge } = publicImage(source);
        const mods = addMultiPlatformImage(source, "acme/mods", ["latest"], "m");
        const { octokit, requests } = fakeOctokit({ tokenless: true });
        const repo = repository({ mirrorOverrides: { containerImageNames: ["Mods", "gone", "tool"] } });

        expect(await run(octokit, repo)).toEqual({ packages: 2, copied: 4, upToDate: 0, failed: 0 });
        expect(digestOf(destination.manifests.get("mirror/tool")!.get("edge"))).toBe(edge.digest);
        expect(digestOf(destination.manifests.get("mirror/mods")!.get("latest"))).toBe(mods.digest);
        expect(destination.links.get("Mirror/mods")).toBe("Tool");
        expect(destination.manifests.has("mirror/gone")).toBe(false);
        expect(requests).toEqual([]);
        expect(source.tokenRequests.every((r) => r.authorization === null)).toBe(true);
      });

      test("a listed name the registry answers 404 for is skipped without asking GitHub (#680)", async () => {
        // No sign-in at all, so a missing image is a 404 on its tag list rather than a refused token.
        const { source, destination, run } = setup(rules, {}, { credentials: undefined });
        const { edge } = publicImage(source);
        const { octokit, requests } = fakeOctokit({ tokenless: true });

        expect(await run(octokit, repository({ mirrorOverrides: { containerImageNames: ["gone"] } }))).toMatchObject({
          packages: 1,
          failed: 0,
        });
        expect(digestOf(destination.manifests.get("mirror/tool")!.get("edge"))).toBe(edge.digest);
        expect(requests).toEqual([]);
      });

      test("Image names find an image when none is named after the repository (#680)", async () => {
        const { source, destination, run } = setup(rules, {}, { anonymousPull: true });
        const mods = addMultiPlatformImage(source, "acme/mods", ["v2", "latest"], "m");
        const { octokit } = fakeOctokit({ tokenless: true });
        const repo = repository({ fullName: "Acme/docker-mods", name: "docker-mods", mirrorOverrides: { containerImageNames: ["mods"] } });

        expect(await run(octokit, repo)).toMatchObject({ packages: 1, copied: 2, failed: 0 });
        expect(digestOf(destination.manifests.get("mirror/mods")!.get("v2"))).toBe(mods.digest);
      });

      test("with Only these images, the image named after the repository is not added (#743)", async () => {
        const { source, destination, run } = setup(rules, {}, { anonymousPull: true });
        publicImage(source);
        const mods = addMultiPlatformImage(source, "acme/mods", ["latest"], "m");
        const { octokit } = fakeOctokit({ tokenless: true });
        const repo = repository({ mirrorOverrides: { containerImageNames: ["mods"], containerImageNamesOnly: true } });

        expect(await run(octokit, repo)).toMatchObject({ packages: 1, failed: 0 });
        expect(digestOf(destination.manifests.get("mirror/mods")!.get("latest"))).toBe(mods.digest);
        expect(destination.manifests.has("mirror/tool")).toBe(false);
      });

      test("past the tag page limit only the keep tags are copied", async () => {
        capture();
        const { source, destination, run } = setup({ containerImageLimit: 3 }, {}, { anonymousPull: true, tagPageSize: 1 });
        const latest = addMultiPlatformImage(source, "acme/tool", ["latest"], "l");
        const filler = Array.from({ length: MAX_PUBLIC_TAG_PAGES }, (_, i) => `build-${i}`);
        addMultiPlatformImage(source, "acme/tool", filler, "f");
        const { octokit } = fakeOctokit({ tokenless: true });

        expect(await run(octokit)).toMatchObject({ copied: 1 });
        expect([...destination.manifests.get("mirror/tool")!.keys()].filter((key) => !key.startsWith("sha256:"))).toEqual(["latest"]);
        expect(digestOf(destination.manifests.get("mirror/tool")!.get("latest"))).toBe(latest.digest);
        expect(logs.find((line) => line.includes(`more than ${MAX_PUBLIC_TAG_PAGES * 1000} tags`))).toBeDefined();
      });
    });

    test("a rate limit is passed on, so the sync is retried after the reset", async () => {
      const { run } = setup();
      const { octokit } = fakeOctokit({ error: Object.assign(new Error("API rate limit exceeded"), { status: 403, response: { headers: { "x-ratelimit-remaining": "0" } } }) });
      await expect(run(octokit)).rejects.toThrow("rate limit");
    });

    test("a destination without a registry gets one warning", async () => {
      capture();
      const { source, run } = setup({}, { noRegistry: true });
      const image = addMultiPlatformImage(source, "acme/tool", ["latest"], "a");
      const { octokit } = fakeOctokit({ versions: { tool: [{ digest: image.digest, tags: ["latest"] }] } });

      await run(octokit);
      await run(octokit);
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain("No container registry at");
      expect(warnings[0]).toContain("[packages] ENABLED");
    });

    test("an image whose index lists deleted images is warned about once, and copied once the tag moves (#707)", async () => {
      capture();
      const { source, destination, run } = setup({ containerImageLimit: 1 });
      const broken = addMultiPlatformImage(source, "acme/tool", ["1.6.1", "latest"], "a");
      // What deleting "untagged" versions on ghcr.io does to a multi-platform tag.
      source.manifests.get("acme/tool")!.delete(broken.children[1]);
      const before = fakeOctokit({ versions: { tool: [{ digest: broken.digest, tags: ["1.6.1", "latest"] }] } });

      expect(await run(before.octokit)).toEqual({ packages: 1, copied: 0, upToDate: 0, failed: 2 });
      expect(await run(before.octokit)).toEqual({ packages: 1, copied: 0, upToDate: 0, failed: 2 });
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain("Could not copy tool:latest, 1.6.1");
      expect(warnings[0]).toContain("acme/tool:latest lists images the registry no longer has, so docker pull fails for it too");
      expect(destination.manifests.get("mirror/tool")?.size ?? 0).toBe(0);

      const fixed = addMultiPlatformImage(source, "acme/tool", ["latest"], "b");
      const after = fakeOctokit({
        versions: {
          tool: [
            { digest: fixed.digest, tags: ["latest"] },
            { digest: broken.digest, tags: ["1.6.1"] },
          ],
        },
      });
      // latest moved to a working image; 1.6.1 is still the broken one, said once already.
      expect(await run(after.octokit)).toEqual({ packages: 1, copied: 1, upToDate: 0, failed: 1 });
      expect(digestOf(destination.manifests.get("mirror/tool")!.get("latest"))).toBe(fixed.digest);
      expect(warnings).toHaveLength(1);
    });

    test("a destination token without write:package stops the pass with a warning that says so", async () => {
      capture();
      const { source, run } = setup({}, { refuseTokens: true });
      const image = addMultiPlatformImage(source, "acme/tool", ["latest"], "a");
      const { octokit } = fakeOctokit({
        packages: [
          { name: "tool", repository: { full_name: "Acme/Tool" } },
          { name: "tool-cli", repository: { full_name: "Acme/Tool" } },
        ],
        versions: { tool: [{ digest: image.digest, tags: ["latest"] }] },
      });

      expect(await run(octokit)).toMatchObject({ packages: 1, copied: 0, failed: 1 });
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain("needs the write:package scope");
    });
  });

  /** What the destination stores for an image: every manifest and blob once. */
  function storedBytes(registry: FakeRegistry, name: string): number {
    const sizes = new Map<string, number>();
    for (const stored of registry.manifests.get(name)!.values()) {
      sizes.set(digestOf(stored)!, stored.bytes.length);
      const parsed = JSON.parse(new TextDecoder().decode(stored.bytes));
      for (const blob of [parsed.config, ...(parsed.layers ?? [])]) {
        if (blob) sizes.set(blob.digest, registry.blobs.get(blob.digest)!.length);
      }
    }
    return [...sizes.values()].reduce((sum, size) => sum + size, 0);
  }

  function digestOf(manifest: { bytes: Uint8Array } | undefined): string | undefined {
    return manifest ? `sha256:${new Bun.CryptoHasher("sha256").update(manifest.bytes).digest("hex")}` : undefined;
  }
});

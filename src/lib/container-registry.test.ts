/**
 * Copying images between registries (#633), against fake registries on local
 * ports. Runs in its own process: other files mock outbound-url, which every
 * request here goes through.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { runsIsolated } from "@/tests/isolated";
import {
  addMultiPlatformImage,
  bytesOf,
  createFakeRegistry,
  createFakeStorage,
  type FakeRegistry,
  type FakeStorage,
} from "@/tests/fake-registry";

const isolated = runsIsolated(import.meta.path);

describe.skipIf(!isolated)("container registry copy (#633)", async () => {
  const { KnownBlobs, RegistryClient, RegistryError, copyImage } = await import("./container-registry");
  const running: Array<FakeRegistry | FakeStorage> = [];
  const dirs: string[] = [];
  const registry = (options: Parameters<typeof createFakeRegistry>[0] = {}) => {
    const fake = createFakeRegistry(options);
    running.push(fake);
    return fake;
  };
  const tempDir = async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "registry-test-"));
    dirs.push(dir);
    return dir;
  };
  afterEach(async () => {
    for (const server of running.splice(0)) server.stop();
    for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
  });

  const clients = (source: FakeRegistry, destination: FakeRegistry, destinationOptions: { password?: string } = {}) => ({
    source: new RegistryClient({ url: source.url, username: "someone", password: "ghp_source", actions: "pull" }),
    destination: new RegistryClient({
      url: destination.url,
      username: "anybody",
      password: destinationOptions.password ?? "gitea_token",
      actions: "pull,push",
      pinToOrigin: true,
    }),
  });

  test("copies an index, its platform manifests and their layers byte for byte, and the tags point at it", async () => {
    const source = registry({ credentials: { password: "ghp_source" } });
    const destination = registry({ credentials: { password: "gitea_token" } });
    const image = addMultiPlatformImage(source, "acme/tool", ["v1", "latest"], "a");
    const { source: from, destination: to } = clients(source, destination);
    const dir = await tempDir();

    const result = await copyImage({
      source: from,
      destination: to,
      sourceName: "acme/tool",
      destinationName: "mirror/tool",
      digest: image.digest,
      tags: ["v1", "latest"],
      tempDir: dir,
    });

    expect(result.blobs).toBe(image.blobCount);
    expect(await to.manifestDigest("mirror/tool", "v1")).toBe(image.digest);
    expect(await to.manifestDigest("mirror/tool", "latest")).toBe(image.digest);
    for (const child of image.children) expect(await to.manifestDigest("mirror/tool", child)).toBe(child);
    // The layer both platforms share went over once.
    expect(source.requests.filter((r) => r.method === "GET" && r.path.includes("/blobs/"))).toHaveLength(image.blobCount);
    // Nothing is left behind in the temp directory.
    expect(await readdir(dir)).toEqual([]);
  });

  test("an image on the same base mounts the layers another image already sent, as Gitea keeps them per image (#749)", async () => {
    const source = registry();
    const destination = registry({ blobsPerImage: true });
    const main = addMultiPlatformImage(source, "acme/tool", ["latest"], "a");
    const branch = addMultiPlatformImage(source, "acme/tool/branch", ["b1"], "b", "a");
    const { source: from, destination: to } = clients(source, destination);
    const dir = await tempDir();
    const knownBlobs = new KnownBlobs(to);

    await copyImage({ source: from, destination: to, sourceName: "acme/tool", destinationName: "mirror/tool", digest: main.digest, tags: ["latest"], tempDir: dir, knownBlobs });
    const blobGets = () => source.requests.filter((r) => r.method === "GET" && r.path.includes("/blobs/")).length;
    const before = blobGets();
    const result = await copyImage({
      source: from,
      destination: to,
      sourceName: "acme/tool/branch",
      destinationName: "mirror/tool/branch",
      digest: branch.digest,
      tags: ["b1"],
      tempDir: dir,
      knownBlobs,
    });

    // The shared base layer was mounted, not downloaded and sent again.
    expect(result.blobs).toBe(branch.blobCount - 1);
    expect(blobGets() - before).toBe(branch.blobCount - 1);
    const mounts = destination.requests.filter((r) => r.method === "POST" && r.path.includes("mount="));
    expect(mounts).toHaveLength(1);
    expect(mounts[0].path).toContain("from=mirror%2Ftool");
    expect(await to.manifestDigest("mirror/tool/branch", "b1")).toBe(branch.digest);
  });

  test("an image already on the destination is read for its layers only when a copy needs one", async () => {
    const source = registry();
    const destination = registry({ blobsPerImage: true });
    const main = addMultiPlatformImage(source, "acme/tool", ["latest"], "a");
    const branch = addMultiPlatformImage(source, "acme/tool/branch", ["b1"], "b", "a");
    const { source: from, destination: to } = clients(source, destination);
    const dir = await tempDir();
    await copyImage({ source: from, destination: to, sourceName: "acme/tool", destinationName: "mirror/tool", digest: main.digest, tags: ["latest"], tempDir: dir });

    // A later pass: the main image is up to date, the branch image is new.
    const knownBlobs = new KnownBlobs(to);
    knownBlobs.addImage("mirror/tool", main.digest);
    knownBlobs.addImage("mirror/tool", main.digest);
    const manifestReads = () => destination.requests.filter((r) => r.method === "GET" && r.path.startsWith("/v2/mirror/tool/manifests/")).length;
    const readsBefore = manifestReads();
    const result = await copyImage({
      source: from,
      destination: to,
      sourceName: "acme/tool/branch",
      destinationName: "mirror/tool/branch",
      digest: branch.digest,
      tags: ["b1"],
      tempDir: dir,
      knownBlobs,
    });

    expect(result.blobs).toBe(branch.blobCount - 1);
    // The index and each manifest it lists, once.
    expect(manifestReads() - readsBefore).toBe(1 + main.children.length);
    expect(destination.requests.filter((r) => r.method === "POST" && r.path.includes("mount="))).toHaveLength(1);
  });

  test("a mount the registry turns into an upload is cancelled, and the blob is sent", async () => {
    const destination = registry({ blobsPerImage: true });
    const to = new RegistryClient({ url: destination.url, actions: "pull,push", pinToOrigin: true });
    const { digest } = destination.addBlob(bytesOf("not in mirror/tool"));

    expect(await to.mountBlob("mirror/other", digest, "mirror/tool")).toBe(false);
    expect(destination.requests.filter((r) => r.method === "POST")).toHaveLength(1);
    expect(destination.requests.find((r) => r.method === "DELETE")?.path).toStartWith("/v2/mirror/other/blobs/uploads/");
  });

  test("a second copy sends nothing, and a new build sends only what changed", async () => {
    const source = registry();
    const destination = registry();
    const first = addMultiPlatformImage(source, "acme/tool", ["v1"], "a");
    const { source: from, destination: to } = clients(source, destination);
    const dir = await tempDir();
    const copy = (digest: string, tag: string) =>
      copyImage({ source: from, destination: to, sourceName: "acme/tool", destinationName: "mirror/tool", digest, tags: [tag], tempDir: dir });

    await copy(first.digest, "v1");
    const blobGets = () => source.requests.filter((r) => r.method === "GET" && r.path.includes("/blobs/")).length;
    const before = blobGets();
    expect((await copy(first.digest, "v1")).blobs).toBe(0);
    expect(blobGets()).toBe(before);

    // A new build on the same base: new configs and top layers, same base layer.
    const next = addMultiPlatformImage(source, "acme/tool", ["v2"], "b", "a");
    expect((await copy(next.digest, "v2")).blobs).toBe(next.blobCount - 1);
    expect(await to.manifestDigest("mirror/tool", "v2")).toBe(next.digest);
    expect(await to.manifestDigest("mirror/tool", "v1")).toBe(first.digest);
  });

  test("asks for one token per image with its credentials, and only at its own address when pinned", async () => {
    // The destination names a public address nobody can reach, as a Gitea
    // behind a proxy does, and hands out upload addresses on it too.
    const destination = registry({
      credentials: { password: "gitea_token" },
      realmOrigin: "http://gitea.public.invalid",
      uploadOrigin: "http://gitea.public.invalid",
    });
    const source = registry({ credentials: { password: "ghp_source" } });
    const image = addMultiPlatformImage(source, "acme/tool", ["v1"], "a");
    const { source: from, destination: to } = clients(source, destination);

    await copyImage({
      source: from,
      destination: to,
      sourceName: "acme/tool",
      destinationName: "mirror/tool",
      digest: image.digest,
      tags: ["v1"],
      tempDir: await tempDir(),
    });

    expect(source.tokenRequests.map((r) => r.scope)).toEqual(["repository:acme/tool:pull"]);
    expect(destination.tokenRequests.map((r) => r.scope)).toEqual(["repository:mirror/tool:pull,push"]);
    expect(destination.tokenRequests[0].authorization).toBe(
      `Basic ${Buffer.from("anybody:gitea_token").toString("base64")}`
    );
  });

  test("a blob served from storage on another host gets no token there", async () => {
    const storage = createFakeStorage();
    running.push(storage);
    const source = registry({ credentials: { password: "ghp_source" }, storage });
    const destination = registry();
    const image = addMultiPlatformImage(source, "acme/tool", ["v1"], "a");
    const { source: from, destination: to } = clients(source, destination);

    await copyImage({
      source: from,
      destination: to,
      sourceName: "acme/tool",
      destinationName: "mirror/tool",
      digest: image.digest,
      tags: ["v1"],
      tempDir: await tempDir(),
    });

    expect(storage.requests).toHaveLength(image.blobCount);
    expect(storage.requests.every((r) => r.authorization === null)).toBe(true);
    expect(await to.manifestDigest("mirror/tool", "v1")).toBe(image.digest);
  });

  test("a blob shorter than its manifest says fails the copy and stores no tag", async () => {
    const source = registry();
    const destination = registry();
    const image = addMultiPlatformImage(source, "acme/tool", ["v1"], "a");
    const layer = [...source.blobs.entries()].find(([, bytes]) => bytes.length === 300_000)![0];
    source.truncate.add(layer);
    const { source: from, destination: to } = clients(source, destination);

    const copy = copyImage({
      source: from,
      destination: to,
      sourceName: "acme/tool",
      destinationName: "mirror/tool",
      digest: image.digest,
      tags: ["v1"],
      tempDir: await tempDir(),
    });
    await expect(copy).rejects.toThrow("has 299999 bytes, its manifest says 300000");
    expect(await to.manifestDigest("mirror/tool", "v1")).toBeNull();
  });

  describe("an image past the limits is refused before anything is written", () => {
    const writes = (fake: FakeRegistry) => fake.requests.filter((r) => r.method === "PUT" || r.method === "POST");
    const ociManifest = (layers: Array<{ digest: string; size: number }>) => ({
      bytes: bytesOf(
        JSON.stringify({
          schemaVersion: 2,
          mediaType: "application/vnd.oci.image.manifest.v1+json",
          layers: layers.map((layer) => ({ mediaType: "application/vnd.oci.image.layer.v1.tar+gzip", ...layer })),
        })
      ),
      mediaType: "application/vnd.oci.image.manifest.v1+json",
    });
    const ociIndex = (children: string[]) => ({
      bytes: bytesOf(
        JSON.stringify({
          schemaVersion: 2,
          mediaType: "application/vnd.oci.image.index.v1+json",
          manifests: children.map((digest) => ({ mediaType: "application/vnd.oci.image.manifest.v1+json", digest, size: 1 })),
        })
      ),
      mediaType: "application/vnd.oci.image.index.v1+json",
    });
    const attempt = async (source: FakeRegistry, destination: FakeRegistry, digest: string) => {
      const { source: from, destination: to } = clients(source, destination);
      return copyImage({
        source: from,
        destination: to,
        sourceName: "acme/tool",
        destinationName: "mirror/tool",
        digest,
        tags: ["v1"],
        tempDir: await tempDir(),
      }).catch((caught) => caught);
    };

    test("a layer over 10 GiB, even in the last platform of an index", async () => {
      const source = registry();
      const destination = registry();
      const fine = source.addManifest("acme/tool", [], ociManifest([source.addBlob(bytesOf("small layer"))]));
      const huge = source.addManifest("acme/tool", [], ociManifest([{ digest: `sha256:${"a".repeat(64)}`, size: 11 * 1024 ** 3 }]));
      const index = source.addManifest("acme/tool", ["v1"], ociIndex([fine, huge]));

      const error = await attempt(source, destination, index);
      expect(error).toBeInstanceOf(RegistryError);
      expect(error.message).toContain("over the 10 GiB limit");
      expect(writes(destination)).toEqual([]);
    });

    test("more layers than any image that runs", async () => {
      const source = registry();
      const destination = registry();
      const layer = source.addBlob(bytesOf("layer"));
      const digest = source.addManifest("acme/tool", ["v1"], ociManifest(Array.from({ length: 257 }, () => layer)));

      const error = await attempt(source, destination, digest);
      expect(error.message).toContain("has 257 layers, more than the 256 copied");
      expect(writes(destination)).toEqual([]);
    });

    test("an index listing more manifests than any real image", async () => {
      const source = registry();
      const destination = registry();
      const children = Array.from({ length: 129 }, (_, i) => `sha256:${i.toString(16).padStart(64, "0")}`);
      const index = source.addManifest("acme/tool", ["v1"], ociIndex(children));

      const error = await attempt(source, destination, index);
      expect(error.message).toContain("lists 129 manifests, more than the 128 copied");
      expect(destination.requests).toEqual([]);
    });
  });

  test("a manifest that does not match the digest asked for is refused", async () => {
    const source = registry();
    const name = "acme/tool";
    const real = bytesOf(JSON.stringify({ schemaVersion: 2, mediaType: "application/vnd.oci.image.manifest.v1+json", layers: [] }));
    const digest = source.addManifest(name, ["v1"], { bytes: real, mediaType: "application/vnd.oci.image.manifest.v1+json" });
    const other = `sha256:${"0".repeat(64)}`;
    source.manifests.get(name)!.set(other, { bytes: real, mediaType: "application/vnd.oci.image.manifest.v1+json" });
    const client = new RegistryClient({ url: source.url, actions: "pull" });

    expect((await client.getManifest(name, digest))?.digest).toBe(digest);
    await expect(client.getManifest(name, other)).rejects.toThrow(`came back as ${digest}`);
  });

  test("a destination that refuses the token says so as a refusal from that registry", async () => {
    const source = registry();
    const destination = registry({ credentials: { password: "gitea_token" }, refuseTokens: true });
    const image = addMultiPlatformImage(source, "acme/tool", ["v1"], "a");
    const { source: from, destination: to } = clients(source, destination);

    const error = await copyImage({
      source: from,
      destination: to,
      sourceName: "acme/tool",
      destinationName: "mirror/tool",
      digest: image.digest,
      tags: ["v1"],
      tempDir: await tempDir(),
    }).catch((caught) => caught);
    expect(error).toBeInstanceOf(RegistryError);
    expect(error.refused).toBe(true);
    expect(error.registry).toBe(destination.url);
  });

  describe("tag lists", () => {
    test("every page in the order the registry gives, anonymously for a public image", async () => {
      const source = registry({ credentials: { password: "ghp_source" }, anonymousPull: true, tagPageSize: 2 });
      addMultiPlatformImage(source, "acme/tool", ["v1", "latest"], "a");
      addMultiPlatformImage(source, "acme/tool", ["v2", "edge", "v3"], "b");
      const client = new RegistryClient({ url: source.url, actions: "pull" });

      expect(await client.listTags("acme/tool", 10)).toEqual({ tags: ["v1", "latest", "v2", "edge", "v3"], complete: true });
      expect(await client.listTags("acme/tool", 2)).toEqual({ tags: ["v1", "latest", "v2", "edge"], complete: false });
      expect(source.tokenRequests.every((r) => r.authorization === null)).toBe(true);
    });

    test("a private or missing image is refused at the token, as ghcr.io does", async () => {
      const source = registry({ credentials: { password: "ghp_source" }, anonymousPull: true, privateNames: new Set(["acme/secret"]) });
      addMultiPlatformImage(source, "acme/secret", ["latest"], "a");
      const client = new RegistryClient({ url: source.url, actions: "pull" });

      for (const name of ["acme/secret", "acme/missing"]) {
        const error = await client.listTags(name, 10).catch((caught) => caught);
        expect(error).toBeInstanceOf(RegistryError);
        expect(error.refused).toBe(true);
      }
    });

    test("a page that never ends is cut off instead of filling memory", async () => {
      const chunk = new TextEncoder().encode(`"${"x".repeat(1022)}",`);
      const endless = Bun.serve({
        port: 0,
        hostname: "127.0.0.1",
        fetch(req) {
          if (new URL(req.url).pathname === "/v2/") return new Response("{}");
          let sent = 0;
          return new Response(
            new ReadableStream({
              pull(controller) {
                // Stops on its own past 8 MB so a failing test still ends.
                if (sent++ > 8192) return controller.close();
                controller.enqueue(chunk);
              },
            }),
            { headers: { "content-type": "application/json" } }
          );
        },
      });
      try {
        const client = new RegistryClient({ url: `http://127.0.0.1:${endless.port}`, actions: "pull" });
        await expect(client.listTags("acme/tool", 1)).rejects.toThrow("larger than 1024 KB");
      } finally {
        endless.stop(true);
      }
    });
  });

  test("a destination that offers Basic after Bearer still gets a token from the Bearer address (#676)", async () => {
    const source = registry({ credentials: { password: "ghp_source" } });
    const destination = registry({ credentials: { password: "gitea_token" }, alsoBasic: true });
    const image = addMultiPlatformImage(source, "acme/tool", ["v1"], "a");
    const { source: from, destination: to } = clients(source, destination);

    // Both challenges arrive, joined into one header.
    const ping = await fetch(`${destination.url}/v2/`);
    expect(ping.headers.get("www-authenticate")).toBe(
      `Bearer realm="${destination.url}/v2/token",service="fake-registry",scope="*", Basic realm="Gitea Container Registry"`
    );

    await copyImage({
      source: from,
      destination: to,
      sourceName: "acme/tool",
      destinationName: "mirror/tool",
      digest: image.digest,
      tags: ["v1"],
      tempDir: await tempDir(),
    });

    expect(await to.manifestDigest("mirror/tool", "v1")).toBe(image.digest);
    expect(destination.tokenRequests.map((r) => r.scope)).toEqual(["repository:mirror/tool:pull,push"]);
  });

  test("a token address that is not a URL is named in the error", async () => {
    const destination = registry({ credentials: { password: "gitea_token" }, realm: "Gitea Container Registry" });
    const client = new RegistryClient({ url: destination.url, password: "gitea_token", actions: "pull,push", pinToOrigin: true });

    const error = await client.manifestDigest("mirror/tool", "v1").catch((caught) => caught);

    expect(error).toBeInstanceOf(RegistryError);
    expect(error.message).toBe(
      `${destination.url} gave "Gitea Container Registry" as the address to get a token from, which is not a URL`
    );
  });

  test("a server without a registry is reported as such", async () => {
    const destination = registry({ noRegistry: true });
    const client = new RegistryClient({ url: `${destination.url}/gitea`, password: "t", actions: "pull,push" });
    const error = await client.ping().catch((caught) => caught);
    expect(error).toBeInstanceOf(RegistryError);
    expect(error.code).toBe("NO_REGISTRY");
    expect(error.message).toBe(`No container registry at ${destination.url}/v2/`);
  });
});

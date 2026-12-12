/**
 * A container registry on a local port for the container image tests (#633).
 * It speaks the parts of the distribution API the copy uses, the bearer token
 * handshake included, checks digests and referenced blobs the way Gitea does,
 * and records every request. It can also answer Gitea's package API: the
 * owner listing, files, linking and deleting a version.
 */

export interface StoredManifest {
  bytes: Uint8Array;
  mediaType: string;
}

export interface FakeRegistryOptions {
  /** Require a bearer token, fetched from /token with these credentials. */
  credentials?: { username?: string; password: string };
  /** Name another host in the challenge, as Gitea names its ROOT_URL. */
  realmOrigin?: string;
  /** Put this in the challenge as the token address instead. */
  realm?: string;
  /**
   * Offer Basic too, after Bearer, as Gitea 1.26 and later do when signing
   * in is required (#676).
   */
  alsoBasic?: boolean;
  /** Give upload addresses on another host, as Gitea does behind a proxy. */
  uploadOrigin?: string;
  /** Answer blob GETs with a redirect to this storage server. */
  storage?: FakeStorage;
  /** Answer /v2/ with 404, as a Gitea with packages off does. */
  noRegistry?: boolean;
  /** Refuse tokens with 403, as for a token without write:package. */
  refuseTokens?: boolean;
  /**
   * Hand out tokens without credentials for images that exist and are not
   * private, and refuse the rest with 403 DENIED, as ghcr.io does.
   */
  anonymousPull?: boolean;
  /** Images an anonymous token is refused for. */
  privateNames?: Set<string>;
  /** Tags per page of the tag list, at most; ghcr.io stops at 1000. */
  tagPageSize?: number;
  /** Answer the owner's package listing with 500. */
  failPackageListing?: boolean;
  /** Answer deleting a package version with 403, as for a token that may not. */
  refuseDeletes?: boolean;
  /**
   * Keep blobs per image, as Gitea does: an image has only the blobs pushed
   * or mounted into it, and a blob of another image is mounted with
   * `?mount=<digest>&from=<image>`.
   */
  blobsPerImage?: boolean;
}

export interface FakeRequest {
  method: string;
  path: string;
  authorization: string | null;
}

const encoder = new TextEncoder();

export function digestOf(bytes: Uint8Array): string {
  return `sha256:${new Bun.CryptoHasher("sha256").update(bytes).digest("hex")}`;
}

export function bytesOf(text: string): Uint8Array {
  return encoder.encode(text);
}

export interface FakeStorage {
  url: string;
  requests: FakeRequest[];
  put(key: string, bytes: Uint8Array): void;
  stop(): void;
}

/** Signed storage on another host, where ghcr.io sends blob downloads. */
export function createFakeStorage(): FakeStorage {
  const files = new Map<string, Uint8Array>();
  const requests: FakeRequest[] = [];
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req) {
      const path = new URL(req.url).pathname;
      requests.push({ method: req.method, path, authorization: req.headers.get("authorization") });
      const bytes = files.get(path.slice(1));
      return bytes ? new Response(bytes as unknown as BodyInit) : new Response("missing", { status: 404 });
    },
  });
  return {
    url: `http://127.0.0.1:${server.port}`,
    requests,
    put: (key, bytes) => files.set(key, bytes),
    stop: () => server.stop(true),
  };
}

export interface FakeRegistry {
  url: string;
  requests: FakeRequest[];
  tokenRequests: Array<{ scope: string | null; authorization: string | null }>;
  blobs: Map<string, Uint8Array>;
  manifests: Map<string, Map<string, StoredManifest>>;
  /** Package links made through Gitea's API: "owner/name" to repository. */
  links: Map<string, string>;
  /** Serve a blob shorter than its digest says, to test the size check. */
  truncate: Set<string>;
  addBlob(bytes: Uint8Array): { digest: string; size: number };
  addManifest(name: string, references: string[], manifest: StoredManifest): string;
  stop(): void;
}

export function createFakeRegistry(options: FakeRegistryOptions = {}): FakeRegistry {
  const requests: FakeRequest[] = [];
  const tokenRequests: FakeRegistry["tokenRequests"] = [];
  const blobs = new Map<string, Uint8Array>();
  const manifests = new Map<string, Map<string, StoredManifest>>();
  const uploads = new Map<string, string>();
  const links = new Map<string, string>();
  const truncate = new Set<string>();
  const held = new Map<string, Set<string>>();
  const holds = (name: string, digest: string) => !options.blobsPerImage || !!held.get(name)?.has(digest);
  const hold = (name: string, digest: string) => {
    let digests = held.get(name);
    if (!digests) held.set(name, (digests = new Set()));
    digests.add(digest);
  };
  let origin = "";

  const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
  // Two WWW-Authenticate headers when Basic is offered too, as Gitea sends them.
  const challenge = (body: unknown, service: string) => {
    const realm = options.realm ?? `${options.realmOrigin ?? origin}/v2/token`;
    const response = json(body, 401, { "www-authenticate": `Bearer realm="${realm}",${service}` });
    if (options.alsoBasic) response.headers.append("www-authenticate", 'Basic realm="Gitea Container Registry"');
    return response;
  };
  const registryError = (status: number, code: string) => json({ errors: [{ code, message: code.toLowerCase() }] }, status);

  const store = (name: string) => {
    let byRef = manifests.get(name);
    if (!byRef) manifests.set(name, (byRef = new Map()));
    return byRef;
  };

  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const url = new URL(req.url);
      const path = url.pathname;
      const authorization = req.headers.get("authorization");
      requests.push({ method: req.method, path: `${path}${url.search}`, authorization });

      if (path === "/v2/token" || path === "/token") {
        tokenRequests.push({ scope: url.searchParams.get("scope"), authorization });
        if (options.refuseTokens) return registryError(403, "DENIED");
        if (options.anonymousPull && !authorization) {
          const scopeName = url.searchParams.get("scope")?.split(":")[1] ?? "";
          if (!manifests.has(scopeName) || options.privateNames?.has(scopeName)) return registryError(403, "DENIED");
          return json({ token: `token-for:${url.searchParams.get("scope")}`, expires_in: 300 });
        }
        const expected = options.credentials
          ? `Basic ${Buffer.from(`${options.credentials.username ?? ""}:${options.credentials.password}`).toString("base64")}`
          : null;
        // Like Gitea and ghcr.io, the name is not checked, only the secret.
        const given = authorization?.startsWith("Basic ")
          ? Buffer.from(authorization.slice(6), "base64").toString().split(":").slice(1).join(":")
          : null;
        if (expected && given !== options.credentials!.password) return registryError(401, "UNAUTHORIZED");
        return json({ token: `token-for:${url.searchParams.get("scope")}`, expires_in: 300 });
      }

      if (path === "/v2/" || path === "/v2") {
        if (options.noRegistry) return new Response("not found", { status: 404 });
        if (!options.credentials) return json({});
        return challenge({}, 'service="fake-registry",scope="*"');
      }

      // Gitea's package listing of an owner: every stored reference of its
      // images is a version, as Gitea lists tags and digests (#679).
      const ownerPackages = /^\/api\/v1\/packages\/([^/]+)$/.exec(path);
      if (ownerPackages && req.method === "GET") {
        if (options.failPackageListing) return json({ message: "internal error" }, 500);
        const owner = decodeURIComponent(ownerPackages[1]);
        const query = url.searchParams.get("q") ?? "";
        const versions: unknown[] = [];
        for (const [name, byReference] of manifests) {
          const slash = name.indexOf("/");
          const image = name.slice(slash + 1);
          if (name.slice(0, slash) !== owner.toLowerCase() || !image.includes(query)) continue;
          const repository = links.get(`${owner}/${image}`);
          for (const version of byReference.keys()) {
            versions.push({ name: image, version, type: "container", repository: repository ? { name: repository } : null });
          }
        }
        const limit = Number(url.searchParams.get("limit")) || 50;
        const page = Number(url.searchParams.get("page")) || 1;
        return json(versions.slice((page - 1) * limit, page * limit), 200, { "x-total-count": String(versions.length) });
      }

      // Gitea's package API, for linking a package to a repository.
      const packageApi = /^\/api\/v1\/packages\/([^/]+)\/container\/([^/]+)\/(.+)$/.exec(path);
      if (packageApi) {
        const key = `${packageApi[1]}/${decodeURIComponent(packageApi[2])}`;
        const rest = packageApi[3];
        // The files of a version: its manifest and the blobs it names.
        if (req.method === "GET" && rest.endsWith("/files")) {
          const version = decodeURIComponent(rest.slice(0, -"/files".length));
          const stored = manifests.get(key.toLowerCase())?.get(version);
          if (!stored) return json({ message: "package does not exist" }, 404);
          const hex = (digest: string) => digest.replace(/^sha256:/, "");
          const files = [{ name: "manifest.json", sha256: hex(digestOf(stored.bytes)), size: stored.bytes.length }];
          const parsed = JSON.parse(new TextDecoder().decode(stored.bytes)) as {
            config?: { digest: string; size: number };
            layers?: Array<{ digest: string; size: number }>;
          };
          for (const blob of [parsed.config, ...(parsed.layers ?? [])]) {
            if (blob) files.push({ name: blob.digest, sha256: hex(blob.digest), size: blob.size });
          }
          return json(files);
        }
        // Deleting a version, a tag or a digest, deletes only that reference,
        // as Gitea keeps the platform manifests of a deleted index (#745).
        if (req.method === "DELETE") {
          if (options.refuseDeletes) return json({ message: "forbidden" }, 403);
          const byReference = manifests.get(key.toLowerCase());
          const version = decodeURIComponent(rest);
          if (!byReference?.delete(version)) return json({ message: "package does not exist" }, 404);
          return new Response(null, { status: 204 });
        }
        if (req.method === "POST" && rest.startsWith("-/link/")) {
          if (links.has(key)) return json({ message: "invalid argument" }, 400);
          links.set(key, decodeURIComponent(rest.slice("-/link/".length)));
          return new Response(null, { status: 201 });
        }
        if (req.method === "GET") {
          const repository = links.get(key);
          return json({ name: key, version: rest, repository: repository ? { name: repository } : null });
        }
      }

      if (options.credentials) {
        if (!authorization?.startsWith("Bearer token-for:")) {
          return challenge({ errors: [{ code: "UNAUTHORIZED" }] }, 'service="fake-registry"');
        }
      }

      // Tags in the order they were first stored, as ghcr.io lists them.
      const tagList = /^\/v2\/(.+)\/tags\/list$/.exec(path);
      if (tagList) {
        const byRef = manifests.get(tagList[1]);
        if (!byRef) return registryError(404, "NAME_UNKNOWN");
        const all = [...byRef.keys()].filter((reference) => !reference.startsWith("sha256:"));
        const size = Math.min(Number(url.searchParams.get("n")) || 100, options.tagPageSize ?? 1000);
        const last = url.searchParams.get("last");
        const start = last ? all.indexOf(last) + 1 : 0;
        const page = all.slice(start, start + size);
        const headers: Record<string, string> =
          start + size < all.length
            ? { link: `</v2/${tagList[1]}/tags/list?last=${encodeURIComponent(page[page.length - 1])}&n=${size}>; rel="next"` }
            : {};
        return json({ name: tagList[1], tags: page }, 200, headers);
      }

      const upload = /^\/v2\/(.+)\/blobs\/uploads\/([^/]*)$/.exec(path);
      if (upload) {
        const [, name, id] = upload;
        if (req.method === "POST") {
          const mount = url.searchParams.get("mount");
          const from = url.searchParams.get("from");
          if (mount && from && blobs.has(mount) && holds(from, mount)) {
            hold(name, mount);
            return new Response(null, {
              status: 201,
              headers: { location: `/v2/${name}/blobs/${mount}`, "docker-content-digest": mount },
            });
          }
          const uploadId = crypto.randomUUID();
          uploads.set(uploadId, name);
          const location = `/v2/${name}/blobs/uploads/${uploadId}`;
          return new Response(null, {
            status: 202,
            headers: { location: options.uploadOrigin ? `${options.uploadOrigin}${location}` : location },
          });
        }
        if (req.method === "PUT" && uploads.get(id) === name) {
          const bytes = new Uint8Array(await req.arrayBuffer());
          const digest = url.searchParams.get("digest");
          if (digestOf(bytes) !== digest) return registryError(400, "DIGEST_INVALID");
          blobs.set(digest!, bytes);
          hold(name, digest!);
          uploads.delete(id);
          return new Response(null, { status: 201, headers: { "docker-content-digest": digest! } });
        }
        if (req.method === "DELETE" && uploads.get(id) === name) {
          uploads.delete(id);
          return new Response(null, { status: 204 });
        }
        return registryError(404, "BLOB_UPLOAD_UNKNOWN");
      }

      const item = /^\/v2\/(.+)\/(manifests|blobs)\/([^/]+)$/.exec(path);
      if (!item) return new Response("not found", { status: 404 });
      const [, name, kind, reference] = item;

      if (kind === "blobs") {
        const bytes = blobs.get(reference);
        if (!bytes || !holds(name, reference)) return registryError(404, "BLOB_UNKNOWN");
        if (req.method === "HEAD") return new Response(null, { status: 200, headers: { "content-length": String(bytes.length) } });
        if (options.storage) {
          return new Response(null, { status: 307, headers: { location: `${options.storage.url}/${reference}` } });
        }
        return new Response((truncate.has(reference) ? bytes.subarray(0, bytes.length - 1) : bytes) as unknown as BodyInit);
      }

      const byRef = store(name);
      if (req.method === "PUT") {
        const bytes = new Uint8Array(await req.arrayBuffer());
        const mediaType = req.headers.get("content-type") ?? "";
        const document = JSON.parse(new TextDecoder().decode(bytes));
        // Gitea refuses a manifest whose blobs or children it does not have.
        for (const blob of [document.config, ...(document.layers ?? [])].filter(Boolean)) {
          if (!blobs.has(blob.digest) || !holds(name, blob.digest)) return registryError(400, "MANIFEST_BLOB_UNKNOWN");
        }
        for (const child of document.manifests ?? []) {
          if (!byRef.has(child.digest)) return registryError(400, "MANIFEST_UNKNOWN");
        }
        const digest = digestOf(bytes);
        byRef.set(reference, { bytes, mediaType });
        byRef.set(digest, { bytes, mediaType });
        return new Response(null, { status: 201, headers: { "docker-content-digest": digest } });
      }
      const manifest = byRef.get(reference);
      if (!manifest) return registryError(404, "MANIFEST_UNKNOWN");
      const headers = { "content-type": manifest.mediaType, "docker-content-digest": digestOf(manifest.bytes) };
      if (req.method === "HEAD") return new Response(null, { status: 200, headers });
      return new Response(manifest.bytes as unknown as BodyInit, { headers });
    },
  });
  origin = `http://127.0.0.1:${server.port}`;

  return {
    url: origin,
    requests,
    tokenRequests,
    blobs,
    manifests,
    links,
    truncate,
    addBlob(bytes) {
      const digest = digestOf(bytes);
      blobs.set(digest, bytes);
      options.storage?.put(digest, bytes);
      return { digest, size: bytes.length };
    },
    addManifest(name, references, manifest) {
      const digest = digestOf(manifest.bytes);
      const byRef = store(name);
      byRef.set(digest, manifest);
      for (const reference of references) byRef.set(reference, manifest);
      return digest;
    },
    stop: () => server.stop(true),
  };
}

/**
 * A two platform image like buildx pushes: an OCI index with an amd64 and an
 * arm64 manifest that share their first layer, plus an attestation manifest.
 * Images made with the same `baseSeed` share that layer, like two builds on
 * one base image.
 */
export function addMultiPlatformImage(
  registry: FakeRegistry,
  name: string,
  tags: string[],
  seed: string,
  baseSeed = seed
) {
  const blob = (text: string) => registry.addBlob(bytesOf(text));
  const shared = registry.addBlob(new Uint8Array(300_000).fill(baseSeed.charCodeAt(0)));
  const platform = (arch: string) => {
    const config = blob(JSON.stringify({ architecture: arch, os: "linux", seed }));
    const layer = blob(`${seed}-${arch}-layer`);
    const bytes = bytesOf(
      JSON.stringify({
        schemaVersion: 2,
        mediaType: "application/vnd.oci.image.manifest.v1+json",
        config: { mediaType: "application/vnd.oci.image.config.v1+json", ...config },
        layers: [
          { mediaType: "application/vnd.oci.image.layer.v1.tar+gzip", ...shared },
          { mediaType: "application/vnd.oci.image.layer.v1.tar+gzip", ...layer },
        ],
      })
    );
    const manifest = { bytes, mediaType: "application/vnd.oci.image.manifest.v1+json" };
    return { digest: registry.addManifest(name, [], manifest), size: bytes.length, arch };
  };
  const amd64 = platform("amd64");
  const arm64 = platform("arm64");
  const attestation = platform("unknown");
  const index = bytesOf(
    JSON.stringify({
      schemaVersion: 2,
      mediaType: "application/vnd.oci.image.index.v1+json",
      manifests: [amd64, arm64, attestation].map((child) => ({
        mediaType: "application/vnd.oci.image.manifest.v1+json",
        digest: child.digest,
        size: child.size,
        platform: { architecture: child.arch, os: child.arch === "unknown" ? "unknown" : "linux" },
      })),
    })
  );
  const digest = registry.addManifest(name, tags, { bytes: index, mediaType: "application/vnd.oci.image.index.v1+json" });
  return { digest, children: [amd64.digest, arm64.digest, attestation.digest], blobCount: 7 };
}

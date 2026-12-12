/**
 * Just enough of the OCI distribution API (the Docker registry v2 API) to copy
 * an image from one registry to another (#633): from GitHub's ghcr.io into the
 * container registry built into Gitea and Forgejo.
 *
 * An image is a manifest that names a config blob and its layer blobs, or an
 * index that names one such manifest per platform, plus the build attestations
 * Docker's buildx adds. Copying one means copying every blob the destination
 * lacks, then every manifest, children before the index, byte for byte so each
 * keeps its digest, and the top one under its tags last. A pull from the copy
 * then gets exactly what a pull from the source gets.
 *
 * Layers run to hundreds of megabytes. Each one goes to a file under data/tmp
 * on the way and is sent from there, never held in memory as a whole, the same
 * as release assets (#523).
 */
import { rm } from "node:fs/promises";
import path from "node:path";
import { downloadWithLimits, type DownloadLimits } from "@/lib/utils/bounded-download";
import { fileStreamBody } from "@/lib/utils/multipart-file-body";
import { guardedFetch } from "@/lib/utils/outbound-url";

export const OCI_INDEX = "application/vnd.oci.image.index.v1+json";
export const DOCKER_MANIFEST_LIST = "application/vnd.docker.distribution.manifest.list.v2+json";
export const OCI_MANIFEST = "application/vnd.oci.image.manifest.v1+json";
export const DOCKER_MANIFEST = "application/vnd.docker.distribution.manifest.v2+json";

const INDEX_TYPES = new Set([OCI_INDEX, DOCKER_MANIFEST_LIST]);
const MANIFEST_TYPES = new Set([OCI_INDEX, DOCKER_MANIFEST_LIST, OCI_MANIFEST, DOCKER_MANIFEST]);
const MANIFEST_ACCEPT = [...MANIFEST_TYPES].join(", ");

/** The distribution spec asks registries to accept manifests up to 4 MB. */
const MAX_MANIFEST_BYTES = 4 * 1024 * 1024;
/** Anything that is not a layer: tokens, manifests, checks, error bodies. */
const REQUEST_TIMEOUT_MS = 60_000;
/** ghcr.io answers at most 1000 tags a page whatever is asked for. */
const TAG_PAGE_SIZE = 1000;
/** A page of 1000 tags of up to 128 characters is about 130 KB. */
const MAX_TAG_PAGE_BYTES = 1024 * 1024;
const DIGEST = /^sha256:[a-f0-9]{64}$/;

/**
 * Limits on what one image may ask for, checked before anything is copied.
 * The sizes in a manifest come from whoever pushed the image. GitHub's
 * registry takes no layer over 10 GB, and images past 127 layers do not run
 * on overlayfs, so no real image comes near these.
 */
export const MAX_BLOB_BYTES = 10 * 1024 ** 3;
export const MAX_IMAGE_LAYERS = 256;
export const MAX_INDEX_MANIFESTS = 128;

/** Two minutes without a byte is a dead connection, as for release assets. */
export const LAYER_DOWNLOAD_LIMITS: Omit<DownloadLimits, "maxBytes"> = { stallTimeoutMs: 2 * 60_000 };

/**
 * The code of the error for an index that lists an image the registry no
 * longer has. Publishers that delete "untagged" versions on ghcr.io delete
 * the platform images of their multi-platform tags this way (#707).
 */
export const BROKEN_INDEX = "BROKEN_INDEX";

export class RegistryError extends Error {
  constructor(
    message: string,
    /** The HTTP status, or 0 when the problem is in what came back. */
    readonly status: number,
    /** The registry that answered, as an origin. */
    readonly registry: string,
    /** The registry's error code, such as DENIED or MANIFEST_BLOB_UNKNOWN. */
    readonly code?: string
  ) {
    super(message);
    this.name = "RegistryError";
  }

  /** The registry wants other credentials, or more rights than they carry. */
  get refused(): boolean {
    return this.status === 401 || this.status === 403 || this.code === "DENIED" || this.code === "UNAUTHORIZED";
  }
}

export interface RegistryManifest {
  bytes: Uint8Array;
  mediaType: string;
  digest: string;
}

export interface BlobDescriptor {
  digest: string;
  size: number;
}

interface Challenge {
  scheme: "bearer" | "basic";
  realm?: string;
  service?: string;
}

export interface RegistryClientOptions {
  /** The registry's address; only its origin is used, as the API lives at /v2/. */
  url: string;
  username?: string;
  password?: string;
  /** What the tokens are asked for. A destination needs push. */
  actions: "pull" | "pull,push";
  /**
   * Ask for tokens at this registry's own address, whatever host the challenge
   * names, and do the same with upload addresses. Gitea names its public
   * ROOT_URL there, which this app may not reach: it often talks to Gitea over
   * a Docker network or a LAN address.
   */
  pinToOrigin?: boolean;
  /** Injected in tests. */
  fetchImpl?: typeof fetch;
}

export function sha256Digest(bytes: Uint8Array): string {
  return `sha256:${new Bun.CryptoHasher("sha256").update(bytes).digest("hex")}`;
}

/**
 * The challenge to answer, from a WWW-Authenticate header. A server can offer
 * several, and fetch joins their headers with ", ": Gitea 1.26 and later add
 * `Basic realm="Gitea Container Registry"` after the Bearer one when signing
 * in is required (#676). Bearer is answered when offered.
 */
function parseChallenge(header: string | null): Challenge | null {
  if (!header) return null;
  // Another challenge starts at a comma followed by a scheme and a parameter.
  const challenges = header.split(/,(?=\s*[A-Za-z][\w-]*\s+[\w-]+=)/).map((part) => {
    const params: Record<string, string> = {};
    for (const match of part.matchAll(/(\w+)="([^"]*)"/g)) params[match[1].toLowerCase()] = match[2];
    return { scheme: part.trim().split(/\s+/, 1)[0]?.toLowerCase(), params };
  });
  const bearer = challenges.find((challenge) => challenge.scheme === "bearer" && challenge.params.realm);
  if (bearer) return { scheme: "bearer", realm: bearer.params.realm, service: bearer.params.service };
  if (challenges.some((challenge) => challenge.scheme === "basic")) return { scheme: "basic" };
  return null;
}

/** A request signal that gives up after the usual timeout or when `abort` is called. */
function cappedSignal(): { signal: AbortSignal; abort: () => void } {
  const controller = new AbortController();
  return {
    signal: AbortSignal.any([controller.signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]),
    abort: () => controller.abort(),
  };
}

/**
 * Reads a body of at most `max` bytes. Past that the request is aborted
 * (cancelling the body alone leaves Bun's socket reading), so a server that
 * sends without end cannot fill memory.
 */
async function readCapped(response: Response, max: number, abort: () => void, what: string, registry: string): Promise<Uint8Array> {
  const tooLarge = () => new RegistryError(`${what} is larger than ${Math.round(max / 1024)} KB`, 0, registry);
  if (Number(response.headers.get("content-length")) > max) {
    abort();
    throw tooLarge();
  }
  const reader = response.body?.getReader();
  if (!reader) return new Uint8Array();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      abort();
      throw tooLarge();
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

function mediaTypeOf(bytes: Uint8Array, header: string | null): string {
  try {
    const declared = JSON.parse(new TextDecoder().decode(bytes))?.mediaType;
    if (typeof declared === "string" && declared) return declared;
  } catch {
    // Not JSON: the type check below reports it.
  }
  return (header ?? "").split(";")[0].trim();
}

export class RegistryClient {
  readonly origin: string;
  private challenge: Challenge | null | undefined;
  private readonly tokens = new Map<string, { value: string; expiresAt: number }>();

  constructor(private readonly options: RegistryClientOptions) {
    this.origin = new URL(options.url).origin;
  }

  private scope(name: string): string {
    return `repository:${name}:${this.options.actions}`;
  }

  private url(name: string, kind: "manifests" | "blobs", reference: string): string {
    return `${this.origin}/v2/${name}/${kind}/${reference}`;
  }

  private basic(): string | undefined {
    const { username, password } = this.options;
    if (!password) return undefined;
    return `Basic ${Buffer.from(`${username || "gitea-mirror"}:${password}`).toString("base64")}`;
  }

  private raw(url: string, init: RequestInit, { timeout = true, redirects = true } = {}): Promise<Response> {
    return guardedFetch(
      url,
      { ...init, signal: init.signal ?? (timeout ? AbortSignal.timeout(REQUEST_TIMEOUT_MS) : undefined) },
      { fetchImpl: this.options.fetchImpl, ...(redirects ? {} : { maxRedirects: 0 }) }
    );
  }

  private async error(response: Response, what: string): Promise<RegistryError> {
    let code: string | undefined;
    let detail = response.statusText;
    try {
      const text = await response.text();
      const first = JSON.parse(text)?.errors?.[0];
      if (first?.code) code = String(first.code);
      detail = [code, first?.message].filter(Boolean).join(" ") || text.slice(0, 200) || detail;
    } catch {
      // No readable body; the status says enough.
    }
    return new RegistryError(`${what}: ${response.status} ${detail}`.trim(), response.status, this.origin, code);
  }

  /**
   * Checks that a registry answers at /v2/ and learns how it wants to be
   * asked. A 404 there means there is no registry at all: packages are off on
   * a Gitea server, or Gitea runs under a sub path and the domain root does
   * not lead to it.
   */
  async ping(): Promise<void> {
    if (this.challenge !== undefined) return;
    const response = await this.raw(`${this.origin}/v2/`, { method: "GET" });
    await response.body?.cancel().catch(() => {});
    if (response.status === 401) {
      this.challenge = parseChallenge(response.headers.get("www-authenticate")) ?? { scheme: "basic" };
    } else if (response.ok) {
      this.challenge = null;
    } else if (response.status === 404) {
      throw new RegistryError(`No container registry at ${this.origin}/v2/`, 404, this.origin, "NO_REGISTRY");
    } else {
      throw new RegistryError(`${this.origin}/v2/ answered ${response.status}`, response.status, this.origin);
    }
  }

  private async authorization(name: string, fresh = false): Promise<Record<string, string>> {
    await this.ping();
    const challenge = this.challenge;
    if (!challenge) return {};
    if (challenge.scheme === "basic") {
      const basic = this.basic();
      return basic ? { Authorization: basic } : {};
    }
    const scope = this.scope(name);
    const cached = this.tokens.get(scope);
    if (!fresh && cached && cached.expiresAt > Date.now()) return { Authorization: `Bearer ${cached.value}` };

    let realm: URL;
    try {
      realm = new URL(challenge.realm!);
    } catch {
      throw new RegistryError(
        `${this.origin} gave "${challenge.realm!.slice(0, 100)}" as the address to get a token from, which is not a URL`,
        0,
        this.origin
      );
    }
    const tokenUrl = this.options.pinToOrigin ? new URL(`${realm.pathname}${realm.search}`, this.origin) : realm;
    if (challenge.service) tokenUrl.searchParams.set("service", challenge.service);
    tokenUrl.searchParams.set("scope", scope);
    const basic = this.basic();
    const response = await this.raw(tokenUrl.toString(), { headers: basic ? { Authorization: basic } : {} });
    if (!response.ok) throw await this.error(response, `Token for ${name}`);
    const body = (await response.json().catch(() => ({}))) as { token?: string; access_token?: string; expires_in?: number };
    const value = body.token ?? body.access_token;
    if (!value) throw new RegistryError(`Token for ${name}: the answer held no token`, 0, this.origin);
    const lifetime = Number(body.expires_in) > 0 ? Number(body.expires_in) : 60;
    this.tokens.set(scope, { value, expiresAt: Date.now() + Math.max(10, lifetime - 15) * 1000 });
    return { Authorization: `Bearer ${value}` };
  }

  /** Sends a request whose body can be sent twice, asking for a new token once on a 401. */
  private async send(name: string, url: string, init: RequestInit): Promise<Response> {
    const headers = (init.headers ?? {}) as Record<string, string>;
    const response = await this.raw(url, { ...init, headers: { ...headers, ...(await this.authorization(name)) } });
    if (response.status !== 401 || !this.challenge || this.challenge.scheme !== "bearer") return response;
    await response.body?.cancel().catch(() => {});
    return this.raw(url, { ...init, headers: { ...headers, ...(await this.authorization(name, true)) } });
  }

  /** The manifest, byte for byte, or null when the registry does not have it. */
  async getManifest(name: string, reference: string): Promise<RegistryManifest | null> {
    const { signal, abort } = cappedSignal();
    const response = await this.send(name, this.url(name, "manifests", reference), {
      headers: { Accept: MANIFEST_ACCEPT },
      signal,
    });
    if (response.status === 404) {
      await response.body?.cancel().catch(() => {});
      return null;
    }
    if (!response.ok) throw await this.error(response, `Manifest ${name}:${reference}`);
    const bytes = await readCapped(response, MAX_MANIFEST_BYTES, abort, `Manifest ${name}:${reference}`, this.origin);
    const digest = sha256Digest(bytes);
    if (DIGEST.test(reference) && reference !== digest) {
      throw new RegistryError(`Manifest ${name}@${reference} came back as ${digest}`, 0, this.origin, "DIGEST_INVALID");
    }
    const mediaType = mediaTypeOf(bytes, response.headers.get("content-type"));
    if (!MANIFEST_TYPES.has(mediaType)) {
      throw new RegistryError(`Manifest ${name}:${reference} has an unsupported type (${mediaType || "none"})`, 0, this.origin);
    }
    return { bytes, mediaType, digest };
  }

  /**
   * Every tag of an image, in the order the registry lists them, reading at
   * most `maxPages` pages. ghcr.io lists tags in the order they were first
   * pushed, oldest first. Null when the registry has no such image.
   */
  async listTags(name: string, maxPages: number): Promise<{ tags: string[]; complete: boolean } | null> {
    const tags: string[] = [];
    let url: string | null = `${this.origin}/v2/${name}/tags/list?n=${TAG_PAGE_SIZE}`;
    for (let page = 0; url && page < maxPages; page++) {
      const { signal, abort } = cappedSignal();
      const response = await this.send(name, url, { headers: { Accept: "application/json" }, signal });
      if (response.status === 404) {
        await response.body?.cancel().catch(() => {});
        if (page === 0) return null;
        url = null;
        break;
      }
      if (!response.ok) throw await this.error(response, `Tags of ${name}`);
      const bytes = await readCapped(response, MAX_TAG_PAGE_BYTES, abort, `A page of tags of ${name}`, this.origin);
      let listed: unknown;
      try {
        listed = JSON.parse(new TextDecoder().decode(bytes))?.tags;
      } catch {
        throw new RegistryError(`Tags of ${name}: the answer is not JSON`, 0, this.origin);
      }
      const pageTags = Array.isArray(listed) ? listed.filter((tag): tag is string => typeof tag === "string") : [];
      tags.push(...pageTags);
      url = pageTags.length > 0 ? this.nextPage(response.headers.get("link")) : null;
    }
    return { tags, complete: url === null };
  }

  /** The next page from a Link header, kept on this registry's own address. */
  private nextPage(link: string | null): string | null {
    const target = link?.match(/<([^>]+)>\s*;\s*rel="?next"?/i)?.[1];
    if (!target) return null;
    const next = new URL(target, this.origin);
    return `${this.origin}${next.pathname}${next.search}`;
  }

  /** The digest a tag or digest points at, or null when it is not there. */
  async manifestDigest(name: string, reference: string): Promise<string | null> {
    const response = await this.send(name, this.url(name, "manifests", reference), {
      method: "HEAD",
      headers: { Accept: MANIFEST_ACCEPT },
    });
    if (response.status === 404) return null;
    if (!response.ok) throw await this.error(response, `Manifest ${name}:${reference}`);
    const digest = response.headers.get("docker-content-digest");
    if (digest && DIGEST.test(digest)) return digest;
    return (await this.getManifest(name, reference))?.digest ?? null;
  }

  async putManifest(name: string, reference: string, manifest: RegistryManifest): Promise<void> {
    const response = await this.send(name, this.url(name, "manifests", reference), {
      method: "PUT",
      headers: { "Content-Type": manifest.mediaType },
      body: manifest.bytes as unknown as BodyInit,
    });
    if (!response.ok) throw await this.error(response, `Storing manifest ${name}:${reference}`);
    await response.body?.cancel().catch(() => {});
  }

  async hasBlob(name: string, digest: string): Promise<boolean> {
    const response = await this.send(name, this.url(name, "blobs", digest), { method: "HEAD" });
    if (response.status === 404) return false;
    if (!response.ok) throw await this.error(response, `Blob ${name}@${digest}`);
    return true;
  }

  /**
   * Writes a blob to `filePath`. ghcr.io answers with a redirect to signed
   * storage on another host; guardedFetch leaves the token behind there.
   */
  async downloadBlob(name: string, blob: BlobDescriptor, filePath: string): Promise<void> {
    const url = this.url(name, "blobs", blob.digest);
    const limits = { ...LAYER_DOWNLOAD_LIMITS, maxBytes: blob.size };
    const attempt = async (fresh: boolean) => {
      const headers = await this.authorization(name, fresh);
      return downloadWithLimits((signal) => this.raw(url, { headers, signal }), limits, filePath);
    };
    let result = await attempt(false);
    if (!result.ok && result.status === 401 && this.challenge?.scheme === "bearer") result = await attempt(true);
    if (!result.ok) {
      throw new RegistryError(
        `Blob ${name}@${blob.digest}: ${result.status} ${result.statusText}`.trim(),
        result.status,
        this.origin
      );
    }
    if (result.size !== blob.size) {
      throw new RegistryError(
        `Blob ${name}@${blob.digest} has ${result.size} bytes, its manifest says ${blob.size}`,
        0,
        this.origin
      );
    }
  }

  /**
   * Mounts a blob another image on this registry has, so it is neither
   * downloaded nor sent again. Gitea and Forgejo keep blobs per image, and
   * the images of one project share most of their layers. False when the
   * registry starts an upload instead, which is cancelled.
   */
  async mountBlob(name: string, digest: string, from: string): Promise<boolean> {
    const query = new URLSearchParams({ mount: digest, from });
    const response = await this.send(name, `${this.origin}/v2/${name}/blobs/uploads/?${query}`, {
      method: "POST",
      headers: { "Content-Length": "0" },
    });
    await response.body?.cancel().catch(() => {});
    if (response.status === 201) return true;
    const location = response.status === 202 ? response.headers.get("location") : null;
    if (location) {
      const target = new URL(location, this.origin);
      const uploadUrl = this.options.pinToOrigin ? new URL(`${target.pathname}${target.search}`, this.origin) : target;
      await this.send(name, uploadUrl.toString(), { method: "DELETE" })
        .then((cancelled) => cancelled.body?.cancel())
        .catch(() => {});
    }
    return false;
  }

  /** Uploads a blob from a file in one request; the registry checks the digest. */
  async uploadBlob(name: string, digest: string, filePath: string): Promise<void> {
    const start = await this.send(name, `${this.origin}/v2/${name}/blobs/uploads/`, {
      method: "POST",
      headers: { "Content-Length": "0" },
    });
    if (start.status !== 202) throw await this.error(start, `Starting the upload of ${name}@${digest}`);
    await start.body?.cancel().catch(() => {});
    const location = start.headers.get("location");
    if (!location) throw new RegistryError(`Starting the upload of ${name}@${digest}: no upload address`, 0, this.origin);
    const target = new URL(location, this.origin);
    const uploadUrl = this.options.pinToOrigin ? new URL(`${target.pathname}${target.search}`, this.origin) : target;
    uploadUrl.searchParams.set("digest", digest);

    // The body is read from the file as it goes out, so it cannot be sent a
    // second time: the token was fetched for this name by the POST above.
    const upload = await fileStreamBody(filePath);
    try {
      const response = await this.raw(
        uploadUrl.toString(),
        {
          method: "PUT",
          headers: { "Content-Type": "application/octet-stream", ...(await this.authorization(name)) },
          body: upload.body,
          duplex: "half",
        } as RequestInit,
        // A layer may take longer than a minute to send; the server's own
        // timeouts end a dead upload.
        { timeout: false, redirects: false }
      );
      if (!response.ok) throw await this.error(response, `Uploading ${name}@${digest}`);
      await response.body?.cancel().catch(() => {});
    } finally {
      // A server that answers before reading the whole body leaves it unread,
      // and only this close lets go of the file (#539).
      await upload.close();
    }
  }
}

export interface CopyImageResult {
  /** Blobs sent, and their bytes. */
  blobs: number;
  bytes: number;
}

/**
 * Copies the image at `digest` and points `tags` at it on the destination.
 * Whatever the destination already holds, matched by digest, is not sent
 * again, so a tag that moved to a new build sends only the layers that
 * changed. `tempDir` is the caller's to create and remove.
 */
export async function copyImage({
  source,
  destination,
  sourceName,
  destinationName,
  digest,
  tags,
  tempDir,
  knownBlobs,
}: {
  source: RegistryClient;
  destination: RegistryClient;
  sourceName: string;
  destinationName: string;
  digest: string;
  tags: string[];
  tempDir: string;
  /** Blobs the destination has under other images, mounted instead of sent (#749). */
  knownBlobs?: KnownBlobs;
}): Promise<CopyImageResult> {
  const result: CopyImageResult = { blobs: 0, bytes: 0 };
  const refuse = (message: string, status = 0, code?: string) => new RegistryError(message, status, source.origin, code);

  /** The config and layers of a platform manifest, checked against the limits. */
  const blobsOf = (manifest: RegistryManifest): BlobDescriptor[] => {
    if (INDEX_TYPES.has(manifest.mediaType)) {
      throw refuse(`${sourceName}@${manifest.digest} nests one index inside another`);
    }
    const document = parseManifest(manifest, source.origin);
    const layers = Array.isArray(document.layers) ? document.layers : [];
    if (layers.length > MAX_IMAGE_LAYERS) {
      throw refuse(`${sourceName}@${manifest.digest} has ${layers.length} layers, more than the ${MAX_IMAGE_LAYERS} copied`);
    }
    const blobs = document.config ? [document.config, ...layers] : layers;
    for (const blob of blobs) {
      if (!blob || !DIGEST.test(String(blob.digest)) || !Number.isSafeInteger(blob.size) || blob.size < 0) {
        throw refuse(`${sourceName}@${manifest.digest} names a blob without a usable digest or size`);
      }
      if (blob.size > MAX_BLOB_BYTES) {
        throw refuse(`${sourceName}@${manifest.digest} has a layer of ${blob.size} bytes, over the 10 GiB limit`);
      }
    }
    return blobs;
  };

  const copyBlob = async (blob: BlobDescriptor) => {
    if (await destination.hasBlob(destinationName, blob.digest)) {
      knownBlobs?.add(blob.digest, destinationName);
      return;
    }
    const holder = await knownBlobs?.holder(blob.digest, destinationName);
    if (holder && (await destination.mountBlob(destinationName, blob.digest, holder))) {
      knownBlobs?.add(blob.digest, destinationName);
      return;
    }
    const filePath = path.join(tempDir, blob.digest.slice("sha256:".length));
    try {
      await source.downloadBlob(sourceName, blob, filePath);
      await destination.uploadBlob(destinationName, blob.digest, filePath);
      knownBlobs?.add(blob.digest, destinationName);
      result.blobs += 1;
      result.bytes += blob.size;
    } finally {
      await rm(filePath, { force: true }).catch(() => {});
    }
  };

  // Read and check the whole image before writing anything, so an image past
  // the limits leaves nothing behind on the destination.
  const manifest = await source.getManifest(sourceName, digest);
  if (!manifest) throw refuse(`${sourceName}@${digest} is not in the registry`, 404);
  const children: Array<{ digest: string; blobs: BlobDescriptor[] }> = [];
  let blobs: BlobDescriptor[] = [];
  if (INDEX_TYPES.has(manifest.mediaType)) {
    const listed = parseManifest(manifest, source.origin).manifests;
    const entries = Array.isArray(listed) ? listed : [];
    if (entries.length > MAX_INDEX_MANIFESTS) {
      throw refuse(`${sourceName}@${digest} lists ${entries.length} manifests, more than the ${MAX_INDEX_MANIFESTS} copied`);
    }
    for (const child of entries) {
      if (!DIGEST.test(String(child?.digest))) {
        throw refuse(`${sourceName}@${digest} lists a manifest without a usable digest`);
      }
      if ((await destination.manifestDigest(destinationName, child.digest)) === child.digest) continue;
      const childManifest = await source.getManifest(sourceName, child.digest);
      if (!childManifest) throw refuse(`${sourceName}@${child.digest} is listed in its index but missing`, 404, BROKEN_INDEX);
      // Only the blob list is kept: the manifest is read again when it is
      // stored, so a long index never holds all its manifests in memory.
      children.push({ digest: child.digest, blobs: blobsOf(childManifest) });
    }
  } else {
    blobs = blobsOf(manifest);
  }

  for (const child of children) {
    for (const blob of child.blobs) await copyBlob(blob);
    const childManifest = await source.getManifest(sourceName, child.digest);
    if (!childManifest) throw refuse(`${sourceName}@${child.digest} is listed in its index but missing`, 404, BROKEN_INDEX);
    await destination.putManifest(destinationName, child.digest, childManifest);
  }
  for (const blob of blobs) await copyBlob(blob);
  for (const tag of tags) await destination.putManifest(destinationName, tag, manifest);
  return result;
}

/**
 * The blobs a destination holds under the images of one pass, so a copy can
 * mount them instead of downloading and sending them again (#749). Gitea and
 * Forgejo keep blobs per image, and the images of one project share most of
 * their layers. Images already up to date are read only when a copy is about
 * to send a blob, and each only once.
 */
export class KnownBlobs {
  private readonly holders = new Map<string, string>();
  private readonly unread: Array<{ name: string; digest: string }> = [];
  private readonly queued = new Set<string>();

  constructor(private readonly registry: RegistryClient) {}

  /** A blob the image `name` has. */
  add(digest: string, name: string): void {
    if (!this.holders.has(digest)) this.holders.set(digest, name);
  }

  /** An image on the destination, by its manifest's digest, to read when a blob is needed. */
  addImage(name: string, digest: string): void {
    const key = `${name}@${digest}`;
    if (this.queued.has(key)) return;
    this.queued.add(key);
    this.unread.push({ name, digest });
  }

  /** An image other than `except` that has the blob, reading the images added until one does. */
  async holder(digest: string, except: string): Promise<string | undefined> {
    const known = () => {
      const name = this.holders.get(digest);
      return name && name !== except ? name : undefined;
    };
    let found = known();
    while (!found && this.unread.length > 0) {
      const image = this.unread.shift()!;
      // Only a shortcut: a manifest that cannot be read leaves the blob to be sent.
      await this.read(image.name, image.digest).catch(() => {});
      found = known();
    }
    return found;
  }

  private async read(name: string, digest: string): Promise<void> {
    const manifest = await this.registry.getManifest(name, digest);
    if (!manifest) return;
    const document = parseManifest(manifest, this.registry.origin);
    const manifests = INDEX_TYPES.has(manifest.mediaType) ? [] : [document];
    if (INDEX_TYPES.has(manifest.mediaType)) {
      for (const child of (Array.isArray(document.manifests) ? document.manifests : []).slice(0, MAX_INDEX_MANIFESTS)) {
        if (!DIGEST.test(String(child?.digest))) continue;
        const childManifest = await this.registry.getManifest(name, child.digest);
        if (childManifest) manifests.push(parseManifest(childManifest, this.registry.origin));
      }
    }
    for (const platform of manifests) {
      for (const blob of [platform.config, ...(Array.isArray(platform.layers) ? platform.layers : [])]) {
        if (blob && DIGEST.test(String(blob.digest))) this.add(blob.digest, name);
      }
    }
  }
}

interface ManifestDocument {
  manifests?: BlobDescriptor[];
  config?: BlobDescriptor;
  layers?: BlobDescriptor[];
}

function parseManifest(manifest: RegistryManifest, registry: string): ManifestDocument {
  try {
    const document = JSON.parse(new TextDecoder().decode(manifest.bytes));
    if (document && typeof document === "object") return document as ManifestDocument;
  } catch {
    // Reported below.
  }
  throw new RegistryError(`The manifest ${manifest.digest} is not valid JSON`, 0, registry);
}

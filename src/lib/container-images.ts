/**
 * Container images from GitHub Packages (#633) and GitLab's container
 * registry (#749), copied into the destination's own container registry.
 * Gitea and Forgejo both have one.
 *
 * Which images belong to a repository, and which of their tags are newest,
 * GitHub's packages API knows, and it needs a classic token with the
 * read:packages scope. Fine-grained tokens, GitHub Apps and a source without
 * a token cannot use it (#658): they get the public image named after the
 * repository, its newest tags read from the registry in the order they were
 * pushed. Either way the images in the repository's Image names option are
 * added (#680), for a repository that publishes under other names. With its
 * Only these images switch (#743), those names are the whole list: nothing
 * GitHub links is added, not even the image named after the repository.
 *
 * A GitLab project lists its images, and its tags newest first, through
 * GitLab's own API (source-providers/gitlab-images.ts), without a token for a
 * public project. Its images keep their names under the project: `send` for
 * the project's own image and `send/master` for `timvisee/send/master`.
 * Only these images picks from those names.
 *
 * Images grow like releases do, a build for every commit on busy projects, so
 * only some tags are copied:
 *
 * - the newest `containerImageLimit` images, by when they were pushed, with
 *   all of their tags except those matching `containerImageSkipTags`. An
 *   image whose tags are all skipped does not count toward the number.
 * - every tag in `containerImageKeepTags` (`latest` by default), wherever it
 *   is and even if a skip pattern matches it, because it was named outright.
 *
 * The copy is incremental by digest. A tag whose digest the destination
 * already has costs one request to the destination and nothing else, and a
 * tag that moved to a new build sends only the layers that changed.
 *
 * Nothing is deleted from the destination unless Remove old tags is on
 * (#745): then the tags that fall out of the selection go, and so do the
 * images Only these images leaves out, in images attached to the mirror and
 * as far as the source still has them with the same image
 * (container-image-prune.ts).
 *
 * After a copy that sent something, or when nothing is recorded yet, the
 * images are measured on the destination for the Storage page (#679).
 */
import { rm } from "node:fs/promises";
import type { Octokit } from "@octokit/rest";
import type { Config } from "@/types/config";
import type { Repository } from "./db/schema";
import { BROKEN_INDEX, KnownBlobs, RegistryClient, RegistryError, copyImage } from "./container-registry";
import { HttpError, httpDelete, httpGet, httpPost } from "./http-client";
import { pruneContainerImageTags, type PrunedImage } from "./container-image-prune";
import { isRateLimitError } from "./rate-limit-gate";
import { decryptConfigTokens } from "./utils/config-encryption";
import {
  DEFAULT_CONTAINER_IMAGE_KEEP_TAGS,
  DEFAULT_CONTAINER_IMAGE_LIMIT,
  normalizeContainerImageLimit,
  normalizeContainerImageTags,
} from "./utils/container-image-settings";
import {
  CONTAINER_IMAGE_NAME,
  CONTAINER_IMAGE_NAME_PART,
  compileReleaseTagPatterns,
  normalizeContainerImageNames,
  onlyNamedContainerImages,
  normalizeReleaseTagPatterns,
  parseMirrorOverrides,
  releaseTagMatchesAny,
} from "./utils/mirror-overrides";
import { createReleaseAssetDir } from "./utils/release-asset-files";
import { SourceApiError } from "./source-providers/http";
import { gitLabImageVersions, listGitLabProjectImages } from "./source-providers/gitlab-images";
import type { SourceConnection } from "./source-providers/types";
import { measureContainerImages } from "./destination-packages";
import { recordContainerImageStorage } from "./repository-storage-store";

const PAGE_SIZE = 100;
/**
 * Pages of versions read past the newest images to find the images of the
 * Always copy tags, whose other tags come with them (#732).
 */
export const KEEP_TAG_PAGES = 5;
/** How long one owner's package list is reused by the repositories after it. */
const PACKAGE_LIST_TTL_MS = 5 * 60_000;

export interface ContainerImageVersion {
  /** The manifest digest GitHub names the version by. */
  digest: string;
  tags: string[];
}

export interface ContainerImageRules {
  limit: number;
  skip: RegExp[];
  keep: string[];
}

export interface ContainerImageSelection {
  /** Tag to digest, for every tag to copy that the listing named. */
  tags: Map<string, string>;
  /** Images counted toward the limit. */
  images: number;
  /** Keep tags the listing did not reach, to be looked up in the registry. */
  missingKeepTags: string[];
}

export interface ContainerImageResult {
  packages: number;
  copied: number;
  upToDate: number;
  failed: number;
  /** Tags deleted by Remove old tags (#745); only there when it is on. */
  removed?: number;
}

/**
 * How many pages of 1000 tags are read for a public image. Lists run oldest
 * first, so the newest tags are on the last page; past this only the Always
 * copy tags are copied.
 */
export const MAX_PUBLIC_TAG_PAGES = 50;

/**
 * Tags that hold a signature or attestation for another image rather than an
 * image to run: cosign's `sha256-<digest>.sig` and the OCI referrers tags.
 */
const SIGNATURE_TAG = /^sha256-[a-f0-9]{64}(?:\.[a-z0-9]+)?$/i;

/**
 * Tokens GitHub's packages API never takes: fine-grained tokens and GitHub
 * App tokens. Classic and OAuth tokens with read:packages work.
 */
const NO_PACKAGES_API = /^(?:github_pat_|ghs_|ghu_)/;

export function isSignatureTag(tag: string): boolean {
  return SIGNATURE_TAG.test(tag);
}

const warned = new Set<string>();

/** Says something once per process; later repeats go to debug. */
function once(key: string, level: "warn" | "log", message: string): void {
  if (warned.has(key)) {
    console.debug(message);
    return;
  }
  warned.add(key);
  if (level === "warn") console.warn(message);
  else console.log(message);
}

function warnOnce(key: string, message: string): void {
  once(key, "warn", message);
}

/** Lets tests see the first warning again. */
export function resetContainerImageWarningsForTests(): void {
  warned.clear();
  packageLists = new WeakMap();
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function status(error: unknown): number | undefined {
  const value = (error as { status?: unknown })?.status;
  return typeof value === "number" ? value : undefined;
}

/**
 * The registry that serves a GitHub host's packages: ghcr.io for github.com,
 * containers.<host> for GitHub Enterprise. Anything else, such as a proxy in
 * front of api.github.com, is taken to be github.com.
 */
export function githubContainerRegistryUrl(apiBaseUrl: string): string {
  const url = new URL(apiBaseUrl);
  const host = url.hostname.toLowerCase();
  if (host === "api.github.com") return "https://ghcr.io";
  if (host.startsWith("api.") && host.endsWith(".ghe.com")) return `https://containers.${host.slice("api.".length)}`;
  if (/\/api\/v3\/?$/.test(url.pathname)) return `${url.protocol}//containers.${url.host}`;
  return "https://ghcr.io";
}

/**
 * The newest images first, as GitHub lists them. An image an Always copy
 * tag names comes with its other tags, such as `12.4` for a `latest` that is
 * the same image (#732), and counts toward the limit only when it is among
 * the newest.
 */
export function selectContainerImageTags(
  versions: ContainerImageVersion[],
  rules: ContainerImageRules
): ContainerImageSelection {
  const tags = new Map<string, string>();
  const keep = new Set(rules.keep);
  const seenKeep = new Set<string>();
  let images = 0;

  for (const version of versions) {
    const named = version.tags.filter((tag) => keep.has(tag));
    for (const tag of named) {
      seenKeep.add(tag);
      if (!tags.has(tag)) tags.set(tag, version.digest);
    }
    const wanted = version.tags.filter(
      (tag) => !keep.has(tag) && !isSignatureTag(tag) && !releaseTagMatchesAny(tag, rules.skip)
    );
    if (wanted.length === 0) continue;
    const newest = images < rules.limit;
    if (!newest && named.length === 0) continue;
    if (newest) images += 1;
    for (const tag of wanted) if (!tags.has(tag)) tags.set(tag, version.digest);
  }

  return { tags, images, missingKeepTags: rules.keep.filter((tag) => !seenKeep.has(tag)) };
}

/**
 * The newest images of a public image, from the registry's tag list alone.
 * ghcr.io lists tags in the order they were first pushed, so the walk starts
 * at the end and looks up each tag's image until `limit` images are found.
 * Tags of one build are pushed together, so they sit next to each other.
 */
export async function registryImageVersions(
  tags: readonly string[],
  rules: ContainerImageRules,
  digestOf: (tag: string) => Promise<string | null>
): Promise<ContainerImageVersion[]> {
  const keep = new Set(rules.keep);
  const versions: ContainerImageVersion[] = [];
  const byDigest = new Map<string, ContainerImageVersion>();
  for (let i = tags.length - 1; i >= 0 && rules.limit > 0; i--) {
    const tag = tags[i];
    if (keep.has(tag) || isSignatureTag(tag) || releaseTagMatchesAny(tag, rules.skip)) continue;
    const digest = await digestOf(tag);
    if (!digest) continue;
    const known = byDigest.get(digest);
    if (known) {
      known.tags.push(tag);
      continue;
    }
    if (versions.length >= rules.limit) break;
    const version = { digest, tags: [tag] };
    byDigest.set(digest, version);
    versions.push(version);
  }
  return versions;
}

/** Keep latest, Always copy and Skip tags, as the settings or a repository's resolved options hold them. */
export interface ContainerImageOptions {
  containerImageLimit?: unknown;
  containerImageSkipTags?: unknown;
  containerImageKeepTags?: unknown;
  /** Remove old tags (#745), from the global settings. */
  pruneOldContainerImageTags?: unknown;
}

/**
 * The container image rules from the global settings or, with per-repository
 * and per-organization overrides applied (#694), a repository's resolved
 * mirror options, falling back to the defaults.
 */
export function containerImageRules(options: ContainerImageOptions | null | undefined): ContainerImageRules {
  return {
    limit: normalizeContainerImageLimit(options?.containerImageLimit) ?? DEFAULT_CONTAINER_IMAGE_LIMIT,
    skip: compileReleaseTagPatterns(normalizeReleaseTagPatterns(options?.containerImageSkipTags) ?? []),
    keep: normalizeContainerImageTags(options?.containerImageKeepTags) ?? DEFAULT_CONTAINER_IMAGE_KEEP_TAGS,
  };
}

interface PackageOwner {
  login: string;
  /** The packages API has separate routes for organizations and users. */
  kind: "orgs" | "users";
}

function packageOwner(repository: Repository): PackageOwner {
  const login = repository.fullName.split("/")[0] || repository.owner;
  const isOrganization = !!repository.organization && repository.organization.toLowerCase() === login.toLowerCase();
  return { login, kind: isOrganization ? "orgs" : "users" };
}

type PackageListing = Array<{
  name: string;
  repository?: { full_name?: string } | null;
  updated_at?: string | null;
  version_count?: number | null;
}>;
let packageLists = new WeakMap<object, Map<string, { at: number; list: Promise<PackageListing> }>>();

async function fetchPackagePages(octokit: Octokit, owner: PackageOwner): Promise<PackageListing> {
  const listing: PackageListing = [];
  for (let page = 1; ; page++) {
    const route =
      owner.kind === "orgs" ? "GET /orgs/{owner}/packages" : "GET /users/{owner}/packages";
    const response = await octokit.request(route.replace("{owner}", encodeURIComponent(owner.login)), {
      package_type: "container",
      per_page: PAGE_SIZE,
      page,
    });
    const items = Array.isArray(response.data) ? (response.data as PackageListing) : [];
    listing.push(...items);
    if (items.length < PAGE_SIZE) return listing;
  }
}

/**
 * The container packages GitHub links to this repository. Several
 * repositories of one owner share one listing for a few minutes, since a sync
 * runs them one after another.
 */
export async function listLinkedContainerPackages(octokit: Octokit, repository: Repository): Promise<string[]> {
  return (await linkedPackageListing(octokit, repository)).map((item) => item.name);
}

/**
 * What changes when an image the sync copies gets a new version (#740): each
 * package's last update and version count. Those are the packages linked to
 * this repository and the ones in its Image names, or only the named ones
 * with Only these images, as in `mirrorContainerImagesToGitea` (#822). A name
 * the owner has no package for counts as absent, so its first image shows.
 * Undefined when the token cannot read the packages API, so the caller does
 * not know.
 */
export async function containerPackageSignal(
  octokit: Octokit,
  repository: Repository,
  token: string
): Promise<string | undefined> {
  if (!token || NO_PACKAGES_API.test(token)) return undefined;
  try {
    const listing = await ownerPackageListing(octokit, repository);
    const overrides = parseMirrorOverrides(repository.mirrorOverrides);
    const named = normalizeContainerImageNames(overrides?.containerImageNames) ?? [];
    const linked = onlyNamedContainerImages(overrides) ? [] : linkedTo(listing, repository);
    const describe = (item: PackageListing[number]) => `${item.name}@${item.updated_at ?? ""}#${item.version_count ?? ""}`;
    const lines = linked.map(describe);
    for (const name of named) {
      if (linked.some((item) => item.name.toLowerCase() === name)) continue;
      const item = listing.find((entry) => typeof entry.name === "string" && entry.name.toLowerCase() === name);
      lines.push(item ? describe(item) : `${name}@absent`);
    }
    return lines.sort().join("\n");
  } catch (error) {
    if (isRateLimitError(error)) throw error;
    return undefined;
  }
}

/** Every container package of the repository's owner, shared by its repositories for a few minutes. */
async function ownerPackageListing(octokit: Octokit, repository: Repository): Promise<PackageListing> {
  const owner = packageOwner(repository);
  const key = `${owner.kind}:${owner.login.toLowerCase()}`;
  let byOwner = packageLists.get(octokit);
  if (!byOwner) packageLists.set(octokit, (byOwner = new Map()));
  let entry = byOwner.get(key);
  if (!entry || Date.now() - entry.at > PACKAGE_LIST_TTL_MS) {
    const list = fetchPackagePages(octokit, owner).catch(async (error) => {
      // An organization recorded on a repository that GitHub no longer knows
      // as one: try the user route before giving up.
      if (owner.kind === "orgs" && status(error) === 404) {
        return fetchPackagePages(octokit, { ...owner, kind: "users" });
      }
      throw error;
    });
    entry = { at: Date.now(), list };
    byOwner.set(key, entry);
    list.catch(() => byOwner!.delete(key));
  }
  return entry.list;
}

function linkedTo(listing: PackageListing, repository: Repository): PackageListing {
  const fullName = repository.fullName.toLowerCase();
  return listing.filter((item) => item.repository?.full_name?.toLowerCase() === fullName && typeof item.name === "string");
}

async function linkedPackageListing(octokit: Octokit, repository: Repository): Promise<PackageListing> {
  return linkedTo(await ownerPackageListing(octokit, repository), repository);
}

/** Lists versions newest first until `enough` says to stop, given the versions and the pages read. */
export async function listContainerImageVersions(
  octokit: Octokit,
  repository: Repository,
  packageName: string,
  enough: (versions: ContainerImageVersion[], pages: number) => boolean
): Promise<ContainerImageVersion[]> {
  const owner = packageOwner(repository);
  const versions: ContainerImageVersion[] = [];
  for (let page = 1; ; page++) {
    const route = `GET /${owner.kind}/${encodeURIComponent(owner.login)}/packages/container/${encodeURIComponent(packageName)}/versions`;
    const response = await octokit.request(route, { per_page: PAGE_SIZE, page, state: "active" });
    const items = Array.isArray(response.data) ? response.data : [];
    for (const item of items as Array<{ name?: string; metadata?: { container?: { tags?: unknown } } }>) {
      const tags = item.metadata?.container?.tags;
      if (typeof item.name !== "string" || !Array.isArray(tags) || tags.length === 0) continue;
      versions.push({ digest: item.name, tags: tags.filter((tag): tag is string => typeof tag === "string") });
    }
    if (items.length < PAGE_SIZE || enough(versions, page)) return versions;
  }
}

/**
 * Attaches the package to the mirror, so it shows on the repository's
 * Packages tab. Only when it is attached to nothing yet: a package someone
 * attached elsewhere stays there. Older servers without the API are skipped.
 */
async function linkPackage({
  baseUrl,
  token,
  owner,
  name,
  tag,
  repositoryName,
}: {
  baseUrl: string;
  token: string;
  owner: string;
  name: string;
  tag: string;
  repositoryName: string;
}): Promise<void> {
  const auth = { Authorization: `token ${token}` };
  const packagePath = `${baseUrl}/api/v1/packages/${encodeURIComponent(owner)}/container/${encodeURIComponent(name)}`;
  try {
    const { data } = await httpGet<{ repository?: { name?: string } | null }>(
      `${packagePath}/${encodeURIComponent(tag)}`,
      auth
    );
    if (data?.repository) return;
    await httpPost(`${packagePath}/-/link/${encodeURIComponent(repositoryName)}`, undefined, auth);
    console.debug(`[Container images] Attached ${name} to ${owner}/${repositoryName}`);
  } catch (error) {
    if (error instanceof HttpError && error.status === 404) {
      console.debug(`[Container images] Could not attach ${name} to ${owner}/${repositoryName}: this server has no API for it`);
      return;
    }
    console.debug(`[Container images] Could not attach ${name} to ${owner}/${repositoryName}: ${message(error)}`);
  }
}

function formatSize(bytes: number): string {
  const mb = bytes / 1_000_000;
  return mb >= 1 ? `${Math.round(mb)} MB` : `${Math.max(1, Math.round(bytes / 1000))} KB`;
}

export async function mirrorContainerImagesToGitea({
  config,
  octokit,
  repository,
  giteaOwner,
  giteaRepoName,
  imageOptions,
  sourceRegistryUrl,
  fetchImpl,
}: {
  config: Partial<Config>;
  octokit: Octokit;
  repository: Repository;
  giteaOwner: string;
  giteaRepoName: string;
  /** The repository's resolved options, with its organization's and its own overrides (#694). */
  imageOptions: ContainerImageOptions;
  /** Injected in tests; otherwise derived from the GitHub API address. */
  sourceRegistryUrl?: string;
  fetchImpl?: typeof fetch;
}): Promise<ContainerImageResult> {
  const result: ContainerImageResult = { packages: 0, copied: 0, upToDate: 0, failed: 0 };
  if (!config.giteaConfig?.url || !config.giteaConfig?.token) {
    throw new Error("Gitea URL and token are required to copy container images");
  }

  const auth = (await octokit.auth()) as { type?: string; token?: string };
  const token = auth?.type !== "unauthenticated" && auth?.token ? auth.token : undefined;
  const owner = packageOwner(repository).login.toLowerCase();
  const apiBaseUrl = String((octokit.request as { endpoint?: { DEFAULTS?: { baseUrl?: string } } }).endpoint?.DEFAULTS?.baseUrl ?? "https://api.github.com");
  const registryUrl = sourceRegistryUrl ?? githubContainerRegistryUrl(apiBaseUrl);

  // GitHub's packages API names every package linked to the repository,
  // private ones and other names included, newest first by date. It only
  // takes a classic token with read:packages. Public images pull without any
  // token, so otherwise look for the one named after the repository, which is
  // what GitHub's own publishing workflow calls it. The repository's Image
  // names (#680) are added either way, for images named otherwise.
  const repositoryOverrides = parseMirrorOverrides(repository.mirrorOverrides);
  const namedImages = normalizeContainerImageNames(repositoryOverrides?.containerImageNames) ?? [];
  // Only these images (#743): the names are the whole list. GitHub's list
  // is still read, since it shows whether the token may read packages.
  const onlyNamed = onlyNamedContainerImages(repositoryOverrides);
  let packages: string[] | null = null;
  let linked: string[] | null = null;
  if (token && !NO_PACKAGES_API.test(token)) {
    try {
      linked = await listLinkedContainerPackages(octokit, repository);
      packages = onlyNamed ? [...namedImages] : linked;
    } catch (error) {
      if (isRateLimitError(error)) throw error;
      if (status(error) !== 403 && status(error) !== 401) throw error;
    }
  }
  if (!packages) {
    once(
      `public-only:${config.userId ?? ""}`,
      "log",
      token
        ? "[Container images] GitHub lists packages only for a classic token with the read:packages scope, so only public images named after their repository or listed in its Image names are copied"
        : "[Container images] This GitHub source has no token, so only public images named after their repository or listed in its Image names are copied"
    );
  }

  const source = new RegistryClient(
    packages
      ? // ghcr.io ignores the name and checks the token.
        { url: registryUrl, username: config.githubConfig?.owner, password: token, actions: "pull", fetchImpl }
      : { url: registryUrl, actions: "pull", fetchImpl }
  );

  // Without the packages API, the tags of each public image, from the registry.
  let publicTags: Map<string, { tags: string[]; complete: boolean }> | null = null;
  const ownName = (repository.fullName.split("/")[1] || repository.name).toLowerCase();
  // The images Only these images leaves out: what would be copied without it.
  const leftOut = onlyNamed
    ? (linked ?? (packages ? [] : [ownName])).map((name) => name.toLowerCase()).filter(
        (name) => !namedImages.includes(name) && CONTAINER_IMAGE_NAME.test(name)
      )
    : [];
  if (!packages) {
    publicTags = new Map();
    for (const imageName of new Set(onlyNamed ? namedImages : [ownName, ...namedImages])) {
      if (!CONTAINER_IMAGE_NAME_PART.test(owner) || !CONTAINER_IMAGE_NAME.test(imageName)) {
        console.debug(`[Container images] ${owner}/${imageName} cannot be an image name`);
        continue;
      }
      let listed: { tags: string[]; complete: boolean } | null = null;
      try {
        listed = await source.listTags(`${owner}/${imageName}`, MAX_PUBLIC_TAG_PAGES);
      } catch (error) {
        // The registry refuses a token for an image that is private or missing.
        if (!(error instanceof RegistryError && error.refused)) throw error;
      }
      if (listed) publicTags.set(imageName, listed);
      else console.debug(`[Container images] No public image at ${source.origin}/${owner}/${imageName}`);
    }
    packages = [...publicTags.keys()];
  } else {
    packages = [...new Set([...packages, ...namedImages])];
  }
  const prune = imageOptions?.pruneOldContainerImageTags === true;
  if (packages.length === 0 && !(prune && leftOut.length > 0)) {
    console.debug(`[Container images] No container images on GitHub for ${repository.fullName}`);
    return result;
  }

  const images: SourceImage[] = packages.map((packageName) => {
    const sourceName = `${owner}/${packageName.toLowerCase()}`;
    return {
      label: packageName,
      name: packageName.toLowerCase(),
      sourceName,
      versions: async (rules) => {
        const listed = publicTags?.get(packageName);
        if (listed) {
          // Without the packages API there is no list of an image's tags, so
          // an Always copy tag comes alone.
          if (rules.limit > 0 && listed.complete) {
            return {
              versions: await registryImageVersions(listed.tags, rules, (tag) => source.manifestDigest(sourceName, tag)),
              complete: true,
            };
          }
          if (rules.limit > 0) {
            once(
              `tag-pages:${sourceName}`,
              "log",
              `[Container images] ${packageName} has more than ${MAX_PUBLIC_TAG_PAGES * 1000} tags, so only the Always copy tags are copied`
            );
          }
          return { versions: [], complete: listed.complete };
        }
        if (rules.limit === 0 && rules.keep.length === 0) return { versions: [], complete: true };
        // Past the newest images, a few more pages are read for the images
        // of the Always copy tags, so their other tags come too (#732).
        const versions = await listContainerImageVersions(octokit, repository, packageName, (found, pages) => {
          const picked = selectContainerImageTags(found, rules);
          return picked.images >= rules.limit && (picked.missingKeepTags.length === 0 || pages >= KEEP_TAG_PAGES);
        });
        return { versions, complete: true };
      },
    };
  });

  return copyContainerImages({
    config,
    repository,
    giteaOwner,
    giteaRepoName,
    imageOptions,
    fetchImpl,
    source,
    sourceLabel: "GitHub",
    images,
    leftOut: leftOut.map((name) => ({ label: name, name, sourceName: `${owner}/${name}` })),
    result,
  });
}

/**
 * The images of a GitLab project (#749): every image in its registry, or
 * with Only these images the ones named, each under the project's name.
 */
export async function mirrorGitLabContainerImagesToGitea({
  config,
  connection,
  project,
  repository,
  giteaOwner,
  giteaRepoName,
  imageOptions,
  fetchImpl,
}: {
  config: Partial<Config>;
  /** The GitLab source, with its decrypted token; empty for a public only source. */
  connection: SourceConnection;
  /** The project's id, or its full path. */
  project: string;
  repository: Repository;
  giteaOwner: string;
  giteaRepoName: string;
  imageOptions: ContainerImageOptions;
  fetchImpl?: typeof fetch;
}): Promise<ContainerImageResult> {
  const result: ContainerImageResult = { packages: 0, copied: 0, upToDate: 0, failed: 0 };
  if (!config.giteaConfig?.url || !config.giteaConfig?.token) {
    throw new Error("Gitea URL and token are required to copy container images");
  }
  const host = new URL(connection.url).host;
  const token = connection.token.trim();

  let listed: Awaited<ReturnType<typeof listGitLabProjectImages>>;
  try {
    listed = await listGitLabProjectImages(connection, project);
  } catch (error) {
    if (error instanceof SourceApiError && (error.status === 401 || error.status === 403)) {
      once(
        `gitlab-images-refused:${config.userId ?? ""}:${host}`,
        "warn",
        token
          ? `[Container images] ${host} refused to list the container images of ${repository.fullName}. The token saved on the source needs the read_api scope`
          : `[Container images] ${host} shows the container images of ${repository.fullName} only to a token. Save a token with read_api on the source to copy them`
      );
      return result;
    }
    throw error;
  }

  const repositoryOverrides = parseMirrorOverrides(repository.mirrorOverrides);
  const namedImages = normalizeContainerImageNames(repositoryOverrides?.containerImageNames) ?? [];
  const onlyNamed = onlyNamedContainerImages(repositoryOverrides);
  // The project's own name, which every image of it is named under.
  const projectPath = listed[0]?.path.slice(0, listed[0].path.length - (listed[0].name ? listed[0].name.length + 1 : 0));
  const projectName = (projectPath?.split("/").pop() || repository.fullName.split("/").pop() || repository.name).toLowerCase();
  const registryUrl = listed[0]?.registryUrl;

  const images: SourceImage[] = [];
  const leftOut: SourceImage[] = [];
  for (const image of listed) {
    const name = image.name ? `${projectName}/${image.name}` : projectName;
    if (!CONTAINER_IMAGE_NAME.test(name) || image.registryUrl !== registryUrl) {
      console.debug(`[Container images] ${image.path} cannot be copied under the name ${name}`);
      continue;
    }
    const entry: SourceImage = {
      label: name,
      name,
      sourceName: image.path,
      versions: async (rules) => {
        if (rules.limit === 0 && rules.keep.length === 0) return { versions: [], complete: true };
        const read = await gitLabImageVersions(connection, image, (found, pages) => {
          const picked = selectContainerImageTags(found, rules);
          return picked.images >= rules.limit && (picked.missingKeepTags.length === 0 || pages >= KEEP_TAG_PAGES);
        });
        if (read.complete || rules.limit === 0) return read;
        once(
          `gitlab-tag-pages:${host}/${image.path}`,
          "log",
          `[Container images] ${host} cannot list the tags of ${name} by when they were pushed, and it has too many to sort here, so only the Always copy tags are copied`
        );
        return { versions: [], complete: false };
      },
    };
    if (onlyNamed && !namedImages.includes(name)) leftOut.push(entry);
    else images.push(entry);
  }
  for (const name of onlyNamed ? namedImages : []) {
    if (!images.some((image) => image.name === name)) {
      console.debug(`[Container images] ${repository.fullName} has no image ${name} on ${host}`);
    }
  }

  const prune = imageOptions?.pruneOldContainerImageTags === true;
  if (!registryUrl || (images.length === 0 && !(prune && leftOut.length > 0))) {
    console.debug(`[Container images] No container images on ${host} for ${repository.fullName}`);
    return result;
  }

  const source = new RegistryClient(
    token
      ? { url: registryUrl, username: connection.username || "oauth2", password: token, actions: "pull", fetchImpl }
      : { url: registryUrl, actions: "pull", fetchImpl }
  );
  return copyContainerImages({
    config,
    repository,
    giteaOwner,
    giteaRepoName,
    imageOptions,
    fetchImpl,
    source,
    sourceLabel: host,
    sourceRefusedHint: token
      ? `Pulling needs a personal access token with read_api, or a token with read_registry, saved on the ${host} source`
      : `Pulling a private project's images needs a token with read_api saved on the ${host} source`,
    images,
    leftOut: leftOut.map(({ versions: _versions, ...image }) => image),
    result,
  });
}

/** One image on the source, under the name it gets on the destination. */
export interface SourceImage {
  /** For log lines: the name as the source spells it. */
  label: string;
  /** The package name on the destination, lowercase; may hold slashes. */
  name: string;
  /** The repository path in the source registry. */
  sourceName: string;
  /**
   * The image's versions newest first. Not complete when the listing stopped
   * short, so only the Always copy tags are known and nothing is pruned.
   */
  versions?: (rules: ContainerImageRules) => Promise<{ versions: ContainerImageVersion[]; complete: boolean }>;
}

/**
 * The destination's half, shared by every source: copy the selected tags of
 * each image, attach new packages to the mirror, remove old tags with Remove
 * old tags, and measure what the images take.
 */
async function copyContainerImages({
  config,
  repository,
  giteaOwner,
  giteaRepoName,
  imageOptions,
  fetchImpl,
  source,
  sourceLabel,
  sourceRefusedHint,
  images,
  leftOut,
  result,
}: {
  config: Partial<Config>;
  repository: Repository;
  giteaOwner: string;
  giteaRepoName: string;
  imageOptions: ContainerImageOptions;
  fetchImpl?: typeof fetch;
  source: RegistryClient;
  /** Who has to still hold a tag for Remove old tags to delete it: "GitHub", "gitlab.com". */
  sourceLabel: string;
  /** Said when the source registry refuses a pull, such as a missing token scope. */
  sourceRefusedHint?: string;
  images: SourceImage[];
  /** Images Only these images leaves out, for Remove old tags. */
  leftOut: SourceImage[];
  result: ContainerImageResult;
}): Promise<ContainerImageResult> {
  const prune = imageOptions?.pruneOldContainerImageTags === true;
  const giteaUrl = config.giteaConfig!.url!.replace(/\/+$/, "");
  const giteaToken = decryptConfigTokens(config as Config).giteaConfig.token;
  const destination = new RegistryClient({
    url: giteaUrl,
    username: config.giteaConfig!.defaultOwner,
    password: giteaToken,
    actions: "pull,push",
    pinToOrigin: true,
    fetchImpl,
  });

  try {
    await destination.ping();
  } catch (error) {
    if (error instanceof RegistryError && error.code === "NO_REGISTRY") {
      warnOnce(
        `registry:${destination.origin}`,
        `[Container images] ${error.message}. Packages may be turned off on the server ([packages] ENABLED), or it runs under a sub path, where the registry still has to be served at the domain root`
      );
      return result;
    }
    throw error;
  }

  const rules = containerImageRules(imageOptions);
  // Images the destination has a selected tag of, to measure afterwards.
  const onDestination: string[] = [];
  if (prune) result.removed = 0;
  const giteaAuth = { Authorization: `token ${giteaToken}` };
  const packagePath = (name: string) =>
    `${giteaUrl}/api/v1/packages/${encodeURIComponent(giteaOwner)}/container/${encodeURIComponent(name)}`;
  /** Remove old tags (#745) for one image; a problem is logged and leaves the image as it is. */
  const pruneImage = async (image: SourceImage, picked: ReadonlySet<string>): Promise<PrunedImage | null> => {
    const name = image.name;
    try {
      const pruned = await pruneContainerImageTags({
        source,
        destination,
        sourceName: image.sourceName,
        destinationName: `${giteaOwner.toLowerCase()}/${name}`,
        picked,
        attachedToMirror: async (tag) => {
          const { data } = await httpGet<{ repository?: { name?: string } | null }>(
            `${packagePath(name)}/${encodeURIComponent(tag)}`,
            giteaAuth
          );
          const attached = data?.repository?.name;
          if (attached?.toLowerCase() === giteaRepoName.toLowerCase()) return true;
          console.debug(
            `[Container images] ${name} is ${attached ? `attached to ${giteaOwner}/${attached}` : "not attached to any repository"} on the destination, so its tags are left alone`
          );
          return false;
        },
        deleteVersion: async (version) => {
          try {
            await httpDelete(`${packagePath(name)}/${encodeURIComponent(version)}`, giteaAuth);
            return true;
          } catch (error) {
            if (error instanceof HttpError && error.status === 404) return false;
            throw error;
          }
        },
      });
      result.removed = (result.removed ?? 0) + pruned.removed.length;
      if (pruned.stayed > 0) {
        console.debug(
          `[Container images] ${name}: ${pruned.stayed} tag${pruned.stayed === 1 ? "" : "s"} the settings leave out stay, since ${sourceLabel} does not have ${pruned.stayed === 1 ? "it" : "them"} with the same image`
        );
      }
      return pruned;
    } catch (error) {
      if (isRateLimitError(error)) throw error;
      once(
        `prune:${config.userId ?? ""}:${giteaOwner.toLowerCase()}/${name}`,
        "warn",
        `[Container images] Could not remove the old tags of ${name}: ${message(error)}`
      );
      return null;
    }
  };
  const removedList = (tags: string[]) =>
    tags.length > 10 ? `${tags.slice(0, 10).join(", ")} and ${tags.length - 10} more` : tags.join(", ");

  let tempDir: string | undefined;
  // The images of one repository share most of their layers, and the
  // destination keeps them per image: a layer another image has is mounted.
  const knownBlobs = new KnownBlobs(destination);
  try {
    for (const image of images) {
      result.packages += 1;
      const packageName = image.label;
      const sourceName = image.sourceName;
      const destinationName = `${giteaOwner.toLowerCase()}/${image.name}`;
      const copied: string[] = [];
      let upToDate = 0;
      let layers = 0;
      let bytes = 0;

      try {
        const listing = image.versions ? await image.versions(rules) : { versions: [], complete: true };
        const selection = selectContainerImageTags(listing.versions, rules);
        for (const tag of selection.missingKeepTags) {
          const digest = await source.manifestDigest(sourceName, tag);
          if (digest) selection.tags.set(tag, digest);
          else console.debug(`[Container images] ${packageName} has no tag ${tag}`);
        }

        // One copy per image, for all of its tags the destination lacks.
        const byDigest = new Map<string, string[]>();
        for (const [tag, digest] of selection.tags) {
          if ((await destination.manifestDigest(destinationName, tag)) === digest) {
            upToDate += 1;
            knownBlobs.addImage(destinationName, digest);
            continue;
          }
          byDigest.set(digest, [...(byDigest.get(digest) ?? []), tag]);
        }

        for (const [digest, tags] of byDigest) {
          try {
            tempDir ??= await createReleaseAssetDir("image-");
            const sent = await copyImage({ source, destination, sourceName, destinationName, digest, tags, tempDir, knownBlobs });
            copied.push(...tags);
            layers += sent.blobs;
            bytes += sent.bytes;
          } catch (error) {
            if (error instanceof RegistryError && error.refused && error.registry === destination.origin) throw error;
            result.failed += tags.length;
            if (error instanceof RegistryError && error.code === BROKEN_INDEX) {
              // Nothing anyone but the publisher can fix, so it is said once
              // per image; a new push of the tag is a new image (#707).
              once(
                `broken-index:${config.userId ?? ""}:${sourceName}@${digest}`,
                "warn",
                `[Container images] Could not copy ${packageName}:${tags.join(", ")}: ${new URL(source.origin).host}/${sourceName}:${tags[0]} lists images the registry no longer has, so docker pull fails for it too. Its publisher has to push it again; it is copied once the tag points at a new image`
              );
              continue;
            }
            const hint =
              sourceRefusedHint && error instanceof RegistryError && error.refused && error.registry === source.origin
                ? `. ${sourceRefusedHint}`
                : "";
            console.warn(`[Container images] Could not copy ${packageName}:${tags.join(", ")}: ${message(error)}${hint}`);
          }
        }

        if (copied.length > 0) {
          await linkPackage({
            baseUrl: giteaUrl,
            token: giteaToken,
            owner: giteaOwner,
            name: image.name,
            tag: copied[0],
            repositoryName: giteaRepoName,
          });
          const already = upToDate > 0 ? `, ${upToDate} tag${upToDate === 1 ? "" : "s"} already there` : "";
          console.log(
            `[Container images] ${packageName}: copied ${copied.join(", ")} (${layers} new layer${layers === 1 ? "" : "s"}, ${formatSize(bytes)})${already}`
          );
        } else if (selection.tags.size === 0) {
          console.debug(`[Container images] ${packageName}: no tag to copy with these settings`);
        } else if (upToDate > 0) {
          console.debug(`[Container images] ${packageName}: ${upToDate} tag${upToDate === 1 ? "" : "s"} already there`);
        }
        result.copied += copied.length;
        result.upToDate += upToDate;
        if (copied.length + upToDate > 0) onDestination.push(image.name);

        // Only from a full selection: past the listing's pages it holds just
        // the Always copy tags, and the rest would look left out.
        if (prune && (listing.complete || rules.limit === 0)) {
          const pruned = await pruneImage(image, new Set(selection.tags.keys()));
          if (pruned && pruned.removed.length > 0) {
            console.log(`[Container images] ${packageName}: removed old tags ${removedList(pruned.removed)}`);
          }
        }
      } catch (error) {
        if (isRateLimitError(error)) throw error;
        if (error instanceof RegistryError && error.refused && error.registry === destination.origin) {
          // Every other image would be refused the same way.
          console.warn(
            `[Container images] ${destination.origin} refused to store ${packageName} (${error.message}). The destination token needs the write:package scope`
          );
          result.failed += 1;
          return result;
        }
        result.failed += 1;
        console.warn(`[Container images] Could not copy ${packageName}: ${message(error)}`);
      }
    }

    // Images Only these images leaves out lose every tag copied from the source.
    for (const image of prune ? leftOut : []) {
      const pruned = await pruneImage(image, new Set());
      if (pruned && pruned.removed.length > 0) {
        console.log(
          `[Container images] ${image.name}: removed ${removedList(pruned.removed)}, since Only these images leaves this image out`
        );
      }
    }
  } finally {
    if (tempDir) await rm(tempDir, { recursive: true, force: true }).catch(() => {});
  }

  // Measured again only when this copy sent or removed something, or nothing
  // is recorded; Refresh sizes covers changes made on the destination itself.
  const unmeasured = repository.containerImagesSize === null || repository.containerImagesSize === undefined;
  const removedAny = (result.removed ?? 0) > 0;
  if (onDestination.length === 0 && removedAny) {
    await recordContainerImageStorage(repository.id, { bytes: 0, images: 0 });
  } else if (onDestination.length > 0 && (result.copied > 0 || unmeasured || removedAny)) {
    const storage = await measureContainerImages({
      baseUrl: giteaUrl,
      token: giteaToken,
      owner: giteaOwner,
      names: onDestination,
    });
    if (storage) {
      await recordContainerImageStorage(repository.id, storage);
      console.debug(
        `[Container images] ${repository.fullName}: ${storage.images === 1 ? "1 image takes" : `${storage.images} images take`} ${formatSize(storage.bytes)} on the destination`
      );
    } else {
      console.debug(`[Container images] ${repository.fullName}: could not measure the images on the destination; keeping the stored size`);
    }
  }
  return result;
}

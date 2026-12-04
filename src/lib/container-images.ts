/**
 * Container images from GitHub Packages, copied into the destination's own
 * container registry (#633). Gitea and Forgejo both have one.
 *
 * Which images belong to a repository, and which of their tags are newest,
 * only GitHub's packages API knows, and it needs a classic token with the
 * read:packages scope. Fine-grained tokens and GitHub Apps cannot use it, and
 * a source without a token cannot either. Each of those gets one warning.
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
 * Nothing is ever deleted from the destination: tags that fall out of the
 * selection stay. Gitea and Forgejo have cleanup rules for packages (owner
 * settings, Packages) for whoever wants old ones gone.
 */
import { rm } from "node:fs/promises";
import type { Octokit } from "@octokit/rest";
import type { Config } from "@/types/config";
import type { Repository } from "./db/schema";
import { RegistryClient, RegistryError, copyImage } from "./container-registry";
import { HttpError, httpGet, httpPost } from "./http-client";
import { isRateLimitError } from "./rate-limit-gate";
import { decryptConfigTokens } from "./utils/config-encryption";
import {
  DEFAULT_CONTAINER_IMAGE_KEEP_TAGS,
  DEFAULT_CONTAINER_IMAGE_LIMIT,
  normalizeContainerImageLimit,
  normalizeContainerImageTags,
} from "./utils/container-image-settings";
import { compileReleaseTagPatterns, normalizeReleaseTagPatterns, releaseTagMatchesAny } from "./utils/mirror-overrides";
import { createReleaseAssetDir } from "./utils/release-asset-files";

const PAGE_SIZE = 100;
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
}

const warned = new Set<string>();

function warnOnce(key: string, message: string): void {
  if (warned.has(key)) {
    console.debug(message);
    return;
  }
  warned.add(key);
  console.warn(message);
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

/** The newest images first, as GitHub lists them. */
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
    if (images >= rules.limit) continue;
    const wanted = version.tags.filter((tag) => !keep.has(tag) && !releaseTagMatchesAny(tag, rules.skip));
    if (wanted.length === 0) continue;
    images += 1;
    for (const tag of wanted) if (!tags.has(tag)) tags.set(tag, version.digest);
  }

  return { tags, images, missingKeepTags: rules.keep.filter((tag) => !seenKeep.has(tag)) };
}

/** Reads the container image settings, falling back to the defaults. */
export function containerImageRules(config: Partial<Config>): ContainerImageRules {
  const gitea = config.giteaConfig as
    | { containerImageLimit?: unknown; containerImageSkipTags?: unknown; containerImageKeepTags?: unknown }
    | undefined;
  return {
    limit: normalizeContainerImageLimit(gitea?.containerImageLimit) ?? DEFAULT_CONTAINER_IMAGE_LIMIT,
    skip: compileReleaseTagPatterns(normalizeReleaseTagPatterns(gitea?.containerImageSkipTags) ?? []),
    keep: normalizeContainerImageTags(gitea?.containerImageKeepTags) ?? DEFAULT_CONTAINER_IMAGE_KEEP_TAGS,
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

type PackageListing = Array<{ name: string; repository?: { full_name?: string } | null }>;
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
  const fullName = repository.fullName.toLowerCase();
  return (await entry.list)
    .filter((item) => item.repository?.full_name?.toLowerCase() === fullName && typeof item.name === "string")
    .map((item) => item.name);
}

/** Lists versions newest first until `enough` says to stop. */
export async function listContainerImageVersions(
  octokit: Octokit,
  repository: Repository,
  packageName: string,
  enough: (versions: ContainerImageVersion[]) => boolean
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
    if (items.length < PAGE_SIZE || enough(versions)) return versions;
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
  const mb = bytes / (1024 * 1024);
  return mb >= 1 ? `${Math.round(mb)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

export async function mirrorContainerImagesToGitea({
  config,
  octokit,
  repository,
  giteaOwner,
  giteaRepoName,
  sourceRegistryUrl,
  fetchImpl,
}: {
  config: Partial<Config>;
  octokit: Octokit;
  repository: Repository;
  giteaOwner: string;
  giteaRepoName: string;
  /** Injected in tests; otherwise derived from the GitHub API address. */
  sourceRegistryUrl?: string;
  fetchImpl?: typeof fetch;
}): Promise<ContainerImageResult> {
  const result: ContainerImageResult = { packages: 0, copied: 0, upToDate: 0, failed: 0 };
  if (!config.giteaConfig?.url || !config.giteaConfig?.token) {
    throw new Error("Gitea URL and token are required to copy container images");
  }

  const auth = (await octokit.auth()) as { type?: string; token?: string };
  if (auth?.type === "unauthenticated" || !auth?.token) {
    warnOnce(
      "tokenless",
      `[Container images] Skipped for ${repository.fullName}: GitHub lists packages only for a token with the read:packages scope, and this source has no token`
    );
    return result;
  }

  let packages: string[];
  try {
    packages = await listLinkedContainerPackages(octokit, repository);
  } catch (error) {
    if (isRateLimitError(error)) throw error;
    if (status(error) === 403 || status(error) === 401) {
      warnOnce(
        `refused:${config.userId ?? ""}`,
        `[Container images] GitHub refused to list the packages of ${packageOwner(repository).login} (${message(error).replace(/\.$/, "")}). Copying container images needs a classic personal access token with the read:packages scope; fine-grained tokens and GitHub Apps cannot list packages`
      );
      return result;
    }
    throw error;
  }
  if (packages.length === 0) {
    console.debug(`[Container images] No container images on GitHub for ${repository.fullName}`);
    return result;
  }

  const giteaUrl = config.giteaConfig.url.replace(/\/+$/, "");
  const giteaToken = decryptConfigTokens(config as Config).giteaConfig.token;
  const apiBaseUrl = String((octokit.request as { endpoint?: { DEFAULTS?: { baseUrl?: string } } }).endpoint?.DEFAULTS?.baseUrl ?? "https://api.github.com");
  const source = new RegistryClient({
    url: sourceRegistryUrl ?? githubContainerRegistryUrl(apiBaseUrl),
    // ghcr.io ignores the name and checks the token.
    username: config.githubConfig?.owner,
    password: auth.token,
    actions: "pull",
    fetchImpl,
  });
  const destination = new RegistryClient({
    url: giteaUrl,
    username: config.giteaConfig.defaultOwner,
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

  const rules = containerImageRules(config);
  const owner = packageOwner(repository).login.toLowerCase();
  let tempDir: string | undefined;
  try {
    for (const packageName of packages) {
      result.packages += 1;
      const sourceName = `${owner}/${packageName.toLowerCase()}`;
      const destinationName = `${giteaOwner.toLowerCase()}/${packageName.toLowerCase()}`;
      const copied: string[] = [];
      let upToDate = 0;
      let layers = 0;
      let bytes = 0;

      try {
        const versions =
          rules.limit > 0
            ? await listContainerImageVersions(
                octokit,
                repository,
                packageName,
                (listed) => selectContainerImageTags(listed, rules).images >= rules.limit
              )
            : [];
        const selection = selectContainerImageTags(versions, rules);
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
            continue;
          }
          byDigest.set(digest, [...(byDigest.get(digest) ?? []), tag]);
        }

        for (const [digest, tags] of byDigest) {
          try {
            tempDir ??= await createReleaseAssetDir("image-");
            const sent = await copyImage({ source, destination, sourceName, destinationName, digest, tags, tempDir });
            copied.push(...tags);
            layers += sent.blobs;
            bytes += sent.bytes;
          } catch (error) {
            if (error instanceof RegistryError && error.refused && error.registry === destination.origin) throw error;
            result.failed += tags.length;
            console.warn(`[Container images] Could not copy ${packageName}:${tags.join(", ")}: ${message(error)}`);
          }
        }

        if (copied.length > 0) {
          await linkPackage({
            baseUrl: giteaUrl,
            token: giteaToken,
            owner: giteaOwner,
            name: packageName.toLowerCase(),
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
  } finally {
    if (tempDir) await rm(tempDir, { recursive: true, force: true }).catch(() => {});
  }
  return result;
}

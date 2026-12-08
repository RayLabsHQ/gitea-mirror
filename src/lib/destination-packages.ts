/**
 * Container images on a Gitea or Forgejo destination, measured for the
 * Storage page (#679). The packages API gives no size for a package or one of
 * its versions, only for each file of a version: the manifests and layers of
 * an image. A layer that several tags share is stored once, so an image takes
 * up the sum of its distinct files, told apart by their sha256. Only the
 * destination is read.
 */

import { httpGet } from "./http-client";
import { listDestinationPages } from "./destination-listing";
import { processInParallel } from "./utils/concurrency";

// File lists read from the destination at once.
const CONCURRENCY = 4;

export interface ContainerImageStorage {
  bytes: number;
  /** Images (packages) with at least one version. */
  images: number;
}

/** One version of a package, as the destination's package listing gives it. */
export interface DestinationPackageVersion {
  name?: string;
  version?: string;
  type?: string;
  repository?: { name?: string | null } | null;
}

interface DestinationPackageFile {
  name?: string;
  size?: unknown;
  /** Forgejo (17 and earlier at least) spells it with a capital S. */
  Size?: unknown;
  sha256?: string | null;
}

function fileSize(file: DestinationPackageFile | null | undefined): number {
  const size = file?.size ?? file?.Size;
  return typeof size === "number" && Number.isFinite(size) && size > 0 ? size : 0;
}

function packagesUrl(baseUrl: string, owner: string): string {
  return `${baseUrl.replace(/\/+$/, "")}/api/v1/packages/${encodeURIComponent(owner)}`;
}

/**
 * Every container package version of an owner. With `query`, only packages
 * whose name contains it; the destination matches parts of names, so callers
 * compare the name themselves.
 */
export function listContainerPackageVersions({
  baseUrl,
  token,
  owner,
  query,
}: {
  baseUrl: string;
  token: string;
  owner: string;
  query?: string;
}) {
  return listDestinationPages<DestinationPackageVersion>({
    url: packagesUrl(baseUrl, owner),
    token,
    query: { type: "container", ...(query ? { q: query } : {}) },
  });
}

/**
 * What the given versions take up together. Null when a file list could not
 * be read, so a stored number is kept rather than replaced by a part.
 */
export async function measureContainerPackageVersions({
  baseUrl,
  token,
  owner,
  versions,
}: {
  baseUrl: string;
  token: string;
  owner: string;
  versions: ReadonlyArray<DestinationPackageVersion>;
}): Promise<ContainerImageStorage | null> {
  const sizes = new Map<string, number>();
  const images = new Set<string>();
  let failed = false;

  await processInParallel(
    versions.filter((v) => v.name && v.version),
    async (version) => {
      const name = version.name!;
      images.add(name.toLowerCase());
      const url = `${packagesUrl(baseUrl, owner)}/container/${encodeURIComponent(name)}/${encodeURIComponent(version.version!)}/files`;
      const response = await httpGet<DestinationPackageFile[]>(url, { Authorization: `token ${token}` }).catch(() => null);
      if (!Array.isArray(response?.data)) {
        failed = true;
        return;
      }
      for (const file of response.data) {
        sizes.set(file?.sha256 || `${name}\n${version.version}\n${file?.name ?? ""}`, fileSize(file));
      }
    },
    CONCURRENCY
  );

  if (failed) return null;
  let bytes = 0;
  for (const size of sizes.values()) bytes += size;
  return { bytes, images: images.size };
}

/** The named images of one owner, measured. Null when something could not be read. */
export async function measureContainerImages({
  baseUrl,
  token,
  owner,
  names,
}: {
  baseUrl: string;
  token: string;
  owner: string;
  names: ReadonlyArray<string>;
}): Promise<ContainerImageStorage | null> {
  const versions: DestinationPackageVersion[] = [];
  for (const name of new Set(names.map((n) => n.toLowerCase()))) {
    const listing = await listContainerPackageVersions({ baseUrl, token, owner, query: name });
    if (!listing.complete) return null;
    versions.push(...listing.items.filter((v) => v?.name?.toLowerCase() === name));
  }
  return measureContainerPackageVersions({ baseUrl, token, owner, versions });
}

/**
 * The versions in an owner's listing that belong to a mirror: those attached
 * to it, and those attached to nothing that carry its name, which is what the
 * copy names an image when the server cannot attach packages.
 */
export function containerVersionsForMirror(
  versions: ReadonlyArray<DestinationPackageVersion>,
  mirrorName: string
): DestinationPackageVersion[] {
  const name = mirrorName.toLowerCase();
  return versions.filter((v) => {
    const attached = v?.repository?.name;
    return attached ? attached.toLowerCase() === name : v?.name?.toLowerCase() === name;
  });
}

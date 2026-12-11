/**
 * Remove old tags (#745): deleting the container image tags on the
 * destination that the image settings no longer pick. Off by default, since
 * a sync otherwise only adds.
 *
 * Only images attached to the mirror are touched: the copy attaches every
 * package it creates, so one attached to nothing or to another repository
 * was put there some other way. In those, a tag is deleted only when the
 * source still has the same tag pointing at the same image, which is what
 * shows it was copied from there. Tags the source does not have, such as ones
 * pushed straight to the destination or ones the publisher already deleted,
 * stay. So do tags whose image moved on the source since: they are not the
 * same image anymore.
 *
 * Gitea and Forgejo keep the platform manifests of a multi-platform tag as
 * versions of their own, named by digest, and keep them, with their layers,
 * after the tag is deleted. Those no remaining tag uses are deleted too, or
 * nothing would be freed.
 */
import { RegistryError, type RegistryClient, type RegistryManifest } from "./container-registry";

/** Pages of 1000 tags read of a destination image; past that nothing is deleted from it. */
export const MAX_DESTINATION_TAG_PAGES = 50;

export interface PrunedImage {
  /** Tags deleted. */
  removed: string[];
  /** Platform manifests deleted with them. */
  platforms: number;
  /** Tags the settings leave out that stay, since the source does not have them with the same image. */
  stayed: number;
}

/** The manifests an index lists, by digest; none for a single image. */
function childDigests(manifest: RegistryManifest | null): string[] {
  if (!manifest) return [];
  try {
    const parsed = JSON.parse(new TextDecoder().decode(manifest.bytes)) as { manifests?: Array<{ digest?: unknown }> };
    return (parsed.manifests ?? []).map((m) => m?.digest).filter((d): d is string => typeof d === "string");
  } catch {
    return [];
  }
}

/** A manifest of the destination, or null when it is gone or of a kind the client does not read. */
async function readManifest(registry: RegistryClient, name: string, digest: string): Promise<RegistryManifest | null> {
  try {
    return await registry.getManifest(name, digest);
  } catch (error) {
    if (error instanceof RegistryError && error.status === 0) return null;
    throw error;
  }
}

/** The digest of a tag on the source, or null when it has none the client may read. */
async function sourceDigest(source: RegistryClient, name: string, tag: string): Promise<string | null> {
  try {
    return await source.manifestDigest(name, tag);
  } catch (error) {
    if (error instanceof RegistryError && error.refused) return null;
    throw error;
  }
}

export async function pruneContainerImageTags({
  source,
  destination,
  sourceName,
  destinationName,
  picked,
  attachedToMirror,
  deleteVersion,
}: {
  source: RegistryClient;
  destination: RegistryClient;
  sourceName: string;
  destinationName: string;
  /** The tags the settings pick, never deleted. Empty for an image left out altogether. */
  picked: ReadonlySet<string>;
  /**
   * Whether the destination package is attached to this mirror, asked with
   * one of its tags before anything is deleted. Any other image is left alone.
   */
  attachedToMirror: (tag: string) => Promise<boolean>;
  /** Deletes one version, a tag or a digest. False when the destination did not have it. */
  deleteVersion: (version: string) => Promise<boolean>;
}): Promise<PrunedImage> {
  const result: PrunedImage = { removed: [], platforms: 0, stayed: 0 };
  const listed = await destination.listTags(destinationName, MAX_DESTINATION_TAG_PAGES);
  if (!listed || !listed.complete) return result;
  const candidates = listed.tags.filter((tag) => !picked.has(tag));
  if (candidates.length === 0) return result;
  if (!(await attachedToMirror(listed.tags[0]))) return result;

  const platforms = new Set<string>();
  for (const tag of candidates) {
    const digest = await destination.manifestDigest(destinationName, tag);
    if (!digest) continue;
    if ((await sourceDigest(source, sourceName, tag)) !== digest) {
      result.stayed += 1;
      continue;
    }
    const manifest = await readManifest(destination, destinationName, digest);
    if (await deleteVersion(tag)) result.removed.push(tag);
    for (const child of childDigests(manifest)) platforms.add(child);
  }
  if (platforms.size === 0) return result;

  // Platform manifests a remaining tag still uses, or points at, stay.
  const removed = new Set(result.removed);
  const seen = new Set<string>();
  for (const tag of listed.tags) {
    if (platforms.size === 0) break;
    if (removed.has(tag)) continue;
    const digest = await destination.manifestDigest(destinationName, tag);
    if (!digest || seen.has(digest)) continue;
    seen.add(digest);
    platforms.delete(digest);
    for (const child of childDigests(await readManifest(destination, destinationName, digest))) platforms.delete(child);
  }
  for (const digest of platforms) {
    if (await deleteVersion(digest)) result.platforms += 1;
  }
  return result;
}

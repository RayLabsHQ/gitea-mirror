/**
 * Container images in a GitLab project's registry (#749), for
 * container-images.ts to copy into the destination the way it copies
 * GitHub's.
 *
 * - The project's images come from the REST API, with where the registry is:
 *   gitlab.com serves it at registry.gitlab.com, and a self-managed instance
 *   may put it on a host of its own. A public project lists them without a
 *   token.
 * - An image is named under the project: `""` for the project's own image,
 *   `master` for `group/project/master`.
 * - Tags come from the GraphQL API, newest first by when they were pushed.
 *   That order needs GitLab's registry metadata database, which gitlab.com
 *   has and self-managed instances may not. Without it, tags are read in
 *   name order, up to a limit, and put in the order their images were built.
 */
import type { ContainerImageVersion } from "@/lib/container-images";
import { SourceApiError, sourceFetch, withQuery } from "./http";
import type { SourceConnection } from "./types";

const PAGE_SIZE = 100;
/** Pages of images one project lists; 10,000 is far past any real project. */
const MAX_IMAGE_PAGES = 100;
/**
 * Pages of tags read in name order when the instance cannot sort them by
 * when they were pushed. An image with more is copied with its Always copy
 * tags only, like a public GitHub image past its tag pages.
 */
export const MAX_UNSORTED_TAG_PAGES = 20;
/** Images whose newest tag one change detection query asks for. */
const SIGNAL_IMAGES_PER_QUERY = 25;

export interface GitLabImage {
  /** The registry repository's id. */
  id: number;
  /** The name under the project: empty for the project's own image. */
  name: string;
  /** The path in the registry, such as `group/project/master`. */
  path: string;
  /** Where the registry is, such as `https://registry.gitlab.com`. */
  registryUrl: string;
  tagsCount?: number;
}

interface RestImage {
  id?: unknown;
  name?: unknown;
  path?: unknown;
  location?: unknown;
  tags_count?: unknown;
}

interface GraphQLTag {
  name?: string | null;
  digest?: string | null;
  publishedAt?: string | null;
  createdAt?: string | null;
}

interface TagsPage {
  nodes?: GraphQLTag[] | null;
  pageInfo?: { hasNextPage?: boolean; endCursor?: string | null } | null;
}

function apiBase(connection: SourceConnection): string {
  return `${connection.url.replace(/\/+$/, "")}/api`;
}

function restHeaders(connection: SourceConnection): Record<string, string> {
  const token = connection.token.trim();
  return token ? { "PRIVATE-TOKEN": token } : {};
}

/**
 * Whether GitLab's answer means the project has no registry this source can
 * see. A project with the registry turned off, or open to its members only
 * when the source is not one, gets 403 `{"message":"403 Forbidden"}` (#755),
 * the same with a token as without. A token without read_api gets 403 too,
 * but with `insufficient_scope`, which is the caller's to report.
 */
function isRegistryOff(error: unknown): boolean {
  if (!(error instanceof SourceApiError)) return false;
  if (error.status === 404) return true;
  return error.status === 403 && !/insufficient_scope/.test(error.body ?? "");
}

/**
 * The project's images. Empty when the project has none or its registry is
 * turned off; throws when GitLab refuses to show them, for the caller to say.
 */
export async function listGitLabProjectImages(connection: SourceConnection, project: string): Promise<GitLabImage[]> {
  const protocol = new URL(connection.url).protocol;
  const images: GitLabImage[] = [];
  for (let page = 1; page <= MAX_IMAGE_PAGES; page += 1) {
    let data: RestImage[];
    let response: Response;
    try {
      ({ data, response } = await sourceFetch<RestImage[]>(
        withQuery(`${apiBase(connection)}/v4/projects/${encodeURIComponent(project)}/registry/repositories`, {
          per_page: PAGE_SIZE,
          page,
          tags_count: true,
        }),
        // The caller says what a refusal means, once per source.
        { headers: restHeaders(connection), quietStatuses: [401, 403, 404] }
      ));
    } catch (error) {
      if (page === 1 && isRegistryOff(error)) return [];
      throw error;
    }
    if (!Array.isArray(data) || data.length === 0) break;
    for (const item of data) {
      const id = Number(item.id);
      const path = typeof item.path === "string" ? item.path : "";
      const location = typeof item.location === "string" ? item.location : "";
      if (!Number.isInteger(id) || !path || !location.endsWith(`/${path}`)) continue;
      const host = location.slice(0, location.length - path.length - 1);
      images.push({
        id,
        name: typeof item.name === "string" ? item.name : "",
        path,
        registryUrl: `${protocol}//${host}`,
        ...(typeof item.tags_count === "number" ? { tagsCount: item.tags_count } : {}),
      });
    }
    if (!response.headers.get("x-next-page")) break;
  }
  return images;
}

async function graphql<T>(connection: SourceConnection, query: string, variables: Record<string, unknown>): Promise<T> {
  const token = connection.token.trim();
  const { data } = await sourceFetch<{ data?: T; errors?: Array<{ message?: string }> }>(`${apiBase(connection)}/graphql`, {
    method: "POST",
    headers: token ? { Authorization: `Bearer ${token}` } : {},
    json: { query, variables },
  });
  if (data?.errors?.length || !data?.data) {
    throw new GitLabGraphQLError(data?.errors?.map((error) => error.message).filter(Boolean).join("; ") || "no data");
  }
  return data.data;
}

export class GitLabGraphQLError extends Error {
  constructor(message: string) {
    super(`GitLab GraphQL: ${message}`);
    this.name = "GitLabGraphQLError";
  }
}

const SORTED_TAGS = `query($id: ContainerRepositoryID!, $after: String) {
  containerRepository(id: $id) {
    tags(first: ${PAGE_SIZE}, after: $after, sort: PUBLISHED_AT_DESC) {
      nodes { name digest publishedAt }
      pageInfo { hasNextPage endCursor }
    }
  }
}`;

const NAMED_TAGS = `query($id: ContainerRepositoryID!, $after: String) {
  containerRepository(id: $id) {
    tags(first: ${PAGE_SIZE}, after: $after) {
      nodes { name digest createdAt }
      pageInfo { hasNextPage endCursor }
    }
  }
}`;

const gid = (id: number) => `gid://gitlab/ContainerRepository/${id}`;

/** Tags newest first into versions: one per image, with all of its tags. */
export function versionsFromTags(tags: Array<{ name: string; digest: string }>): ContainerImageVersion[] {
  const versions: ContainerImageVersion[] = [];
  const byDigest = new Map<string, ContainerImageVersion>();
  for (const tag of tags) {
    const known = byDigest.get(tag.digest);
    if (known) {
      known.tags.push(tag.name);
      continue;
    }
    const version = { digest: tag.digest, tags: [tag.name] };
    byDigest.set(tag.digest, version);
    versions.push(version);
  }
  return versions;
}

const usable = (tag: GraphQLTag): tag is GraphQLTag & { name: string; digest: string } =>
  typeof tag.name === "string" && !!tag.name && typeof tag.digest === "string" && tag.digest.startsWith("sha256:");

/** Instances known to sort tags by name only, so the sorted query is not sent again. */
const unsortedHosts = new Set<string>();

/** Forget what was learned about instances; for tests. */
export function resetGitLabImageState(): void {
  unsortedHosts.clear();
}

/**
 * An image's versions, newest first, read until `enough` says so. Not
 * complete when the instance cannot sort by push time and the image has more
 * tags than are read in name order.
 */
export async function gitLabImageVersions(
  connection: SourceConnection,
  image: Pick<GitLabImage, "id">,
  enough: (versions: ContainerImageVersion[], pages: number) => boolean
): Promise<{ versions: ContainerImageVersion[]; complete: boolean; sorted: boolean }> {
  const host = new URL(connection.url).host;
  if (!unsortedHosts.has(host)) {
    const tags: Array<{ name: string; digest: string }> = [];
    let after: string | null = null;
    let sorted = true;
    for (let page = 1; ; page += 1) {
      let result: { containerRepository?: { tags?: TagsPage | null } | null };
      try {
        result = await graphql(connection, SORTED_TAGS, { id: gid(image.id), after });
      } catch (error) {
        if (!(error instanceof GitLabGraphQLError) || page > 1) throw error;
        sorted = false;
        break;
      }
      const nodes = result.containerRepository?.tags?.nodes ?? [];
      // A sort the instance accepts but cannot do leaves the times empty.
      if (nodes.some((tag) => !tag.publishedAt)) {
        sorted = false;
        break;
      }
      tags.push(...nodes.filter(usable));
      const info = result.containerRepository?.tags?.pageInfo;
      const versions = versionsFromTags(tags);
      if (!info?.hasNextPage || !info.endCursor || enough(versions, page)) {
        return { versions, complete: true, sorted: true };
      }
      after = info.endCursor;
    }
    if (!sorted) {
      unsortedHosts.add(host);
      console.debug(`[Container images] ${host} cannot list tags by when they were pushed, so they are put in the order their images were built`);
    }
  }

  const tags: Array<{ name: string; digest: string; at: number }> = [];
  let after: string | null = null;
  let complete = false;
  for (let page = 1; page <= MAX_UNSORTED_TAG_PAGES; page += 1) {
    const result: { containerRepository?: { tags?: TagsPage | null } | null } = await graphql(connection, NAMED_TAGS, {
      id: gid(image.id),
      after,
    });
    for (const tag of result.containerRepository?.tags?.nodes ?? []) {
      if (!usable(tag)) continue;
      const at = tag.createdAt ? Date.parse(tag.createdAt) : Number.NaN;
      tags.push({ name: tag.name, digest: tag.digest, at: Number.isFinite(at) ? at : 0 });
    }
    const info = result.containerRepository?.tags?.pageInfo;
    if (!info?.hasNextPage || !info.endCursor) {
      complete = true;
      break;
    }
    after = info.endCursor;
  }
  tags.sort((a, b) => b.at - a.at || a.name.localeCompare(b.name));
  return { versions: versionsFromTags(tags), complete, sorted: false };
}

/**
 * What changes when one of the project's images gets a new tag, a tag moves
 * or one is deleted (#740): each image's tag count and newest tag. Undefined
 * when that cannot be read, such as on an instance that cannot sort tags by
 * when they were pushed, so the images step runs.
 */
export async function gitLabImagesSignal(connection: SourceConnection, project: string): Promise<string | undefined> {
  if (unsortedHosts.has(new URL(connection.url).host)) return undefined;
  try {
    const images = await listGitLabProjectImages(connection, project);
    const lines: string[] = [];
    for (let i = 0; i < images.length; i += SIGNAL_IMAGES_PER_QUERY) {
      const chunk = images.slice(i, i + SIGNAL_IMAGES_PER_QUERY);
      const fields = chunk
        .map(
          (image, index) =>
            `i${index}: containerRepository(id: "${gid(image.id)}") { tags(first: 1, sort: PUBLISHED_AT_DESC) { nodes { name digest publishedAt } } }`
        )
        .join("\n");
      const result = await graphql<Record<string, { tags?: TagsPage | null } | null>>(connection, `query { ${fields} }`, {});
      chunk.forEach((image, index) => {
        const newest = result[`i${index}`]?.tags?.nodes?.[0];
        if (newest && !newest.publishedAt) throw new GitLabGraphQLError("tags have no push time");
        lines.push(
          `${image.path}#${image.tagsCount ?? ""}@${newest?.name ?? ""}:${newest?.digest ?? ""}:${newest?.publishedAt ?? ""}`
        );
      });
    }
    return lines.sort().join("\n");
  } catch {
    return undefined;
  }
}

/**
 * Paged listings from a Gitea or Forgejo destination.
 *
 * Both servers size pages by `limit`, capped at MAX_RESPONSE_ITEMS (50 unless
 * an admin changed it), and ignore `per_page` on most endpoints. Asking for 100
 * releases with `per_page` got 30 back, so a loop that stopped on a short page
 * only ever saw the newest 30. Pages are asked for with `limit` and a listing
 * ends once `X-Total-Count` is reached; without that header, on a short page.
 *
 * Pages are as large as the server allows (#784, gitea-page-size.ts).
 */

import { httpGet } from "./http-client";
import { GITEA_DEFAULT_PAGE_SIZE, giteaPageSize, readPage } from "./gitea-page-size";

export const DESTINATION_PAGE_SIZE = GITEA_DEFAULT_PAGE_SIZE;

/** The destination's page size (gitea-page-size.ts). */
export function destinationPageSize(url: string, token: string): Promise<number> {
  return giteaPageSize(url, (settings) =>
    httpGet(settings, { Authorization: `token ${token}` }).then(({ data }) => data)
  );
}

// A server that ignores `page` would otherwise be listed forever.
const MAX_PAGES = 1000;

export interface DestinationListing<T> {
  items: T[];
  /** False when a page failed; `items` then holds the pages before it. */
  complete: boolean;
  /** True when `max` stopped the listing while more items remained. */
  truncated: boolean;
}

/**
 * Every item of a paged destination endpoint. `url` must not carry a query;
 * filters go in `query`.
 */
export async function listDestinationPages<T = unknown>({
  url,
  token,
  max,
  query,
  pageSize,
  maxPages = MAX_PAGES,
}: {
  url: string;
  token: string;
  /** Stop once this many items are listed. */
  max?: number;
  /** Extra query parameters sent with every page, such as filters. */
  query?: Record<string, string>;
  /**
   * Items to ask for per page, by default as many as the server gives. The
   * server still caps it at its own limit, so without `X-Total-Count` a page
   * counts as the last one only when it is shorter than that limit.
   */
  pageSize?: number;
  /** Stop, incomplete, after this many pages. */
  maxPages?: number;
}): Promise<DestinationListing<T>> {
  const items: T[] = [];
  const params = new URLSearchParams(query ?? {}).toString();
  const filters = params ? `&${params}` : "";

  const serverPage = await destinationPageSize(url, token);
  const limit = pageSize ?? serverPage;
  const shortPage = Math.min(limit, serverPage);
  for (let page = 1; page <= maxPages; page++) {
    const response = await readPage(
      () => httpGet<T[]>(`${url}?limit=${limit}&page=${page}${filters}`, { Authorization: `token ${token}` }),
      `page ${page} of ${url}`
    ).catch(() => null);
    const batch = response?.data;
    if (!Array.isArray(batch)) return { items, complete: false, truncated: false };
    if (batch.length === 0) return { items, complete: true, truncated: false };

    items.push(...batch);

    const totalHeader = response?.headers?.get?.("x-total-count");
    const total = totalHeader ? Number(totalHeader) : NaN;
    const done = Number.isFinite(total) ? items.length >= total : batch.length < shortPage;

    if (max !== undefined && items.length >= max) {
      return {
        items: items.slice(0, max),
        complete: true,
        truncated: done ? items.length > max : true,
      };
    }
    if (done) return { items, complete: true, truncated: false };
  }

  return { items, complete: false, truncated: false };
}

function apiBase(baseUrl: string): string {
  return `${baseUrl.replace(/\/+$/, "")}/api/v1`;
}

/** Every release the destination holds for one repository. */
export async function listDestinationReleases<T = unknown>({
  baseUrl,
  token,
  owner,
  repo,
  max,
}: {
  baseUrl: string;
  token: string;
  owner: string;
  repo: string;
  max?: number;
}): Promise<DestinationListing<T>> {
  return listDestinationPages<T>({
    url: `${apiBase(baseUrl)}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/releases`,
    token,
    max,
  });
}

/**
 * Every repository of one destination owner the token can see, private ones
 * included. Works for users and organizations alike.
 */
export async function listDestinationOwnerRepositories<T = unknown>({
  baseUrl,
  token,
  owner,
}: {
  baseUrl: string;
  token: string;
  owner: string;
}): Promise<DestinationListing<T>> {
  return listDestinationPages<T>({
    url: `${apiBase(baseUrl)}/users/${encodeURIComponent(owner)}/repos`,
    token,
  });
}

/**
 * How many items a Gitea or Forgejo server gives on a page: its
 * MAX_RESPONSE_ITEMS, 50 unless an admin raised it, which it reports at
 * /api/v1/settings/api (#784). Gitea pages by offset, so a late page of a
 * long listing costs it more than an early one; fewer, larger pages are less
 * work for the server as well as fewer requests.
 */

/** What Gitea gives without the setting, and what is used when it cannot be read. */
export const GITEA_DEFAULT_PAGE_SIZE = 50;
/** Pages larger than this are not asked for, whatever the server allows. */
const MAX_PAGE_SIZE = 1000;
/** How long a server's answer is used before it is read again. */
const TTL_MS = 10 * 60_000;
const sizes = new Map<string, { at: number; size: Promise<number> }>();

/**
 * The page size of the server `url` is on, read once in a while with `read`,
 * which gets the settings URL and returns the parsed answer.
 */
export function giteaPageSize(url: string, read: (settingsUrl: string) => Promise<unknown>): Promise<number> {
  const at = url.indexOf("/api/v1/");
  if (at === -1) return Promise.resolve(GITEA_DEFAULT_PAGE_SIZE);
  const root = url.slice(0, at + "/api/v1".length);
  const cached = sizes.get(root);
  if (cached && Date.now() - cached.at < TTL_MS) return cached.size;
  const size = read(`${root}/settings/api`).then(
    (data) => {
      const items = Number((data as { max_response_items?: unknown } | null)?.max_response_items);
      return Number.isInteger(items) && items > 0 ? Math.min(items, MAX_PAGE_SIZE) : GITEA_DEFAULT_PAGE_SIZE;
    },
    () => GITEA_DEFAULT_PAGE_SIZE
  );
  sizes.set(root, { at: Date.now(), size });
  return size;
}

/**
 * How long a Gitea or Forgejo source gets to answer a page, longer than the
 * 30 seconds other source requests get: a page can be large (#784).
 */
export const SOURCE_PAGE_TIMEOUT_MS = 60_000;

/** How long a page that failed waits before its one more try. */
const PAGE_RETRY_DELAY_MS = 10_000;

/**
 * Whether a failed page is worth one more try: no answer in time, a dropped
 * connection, or a server error. A refusal (4xx) would only be refused again.
 */
function mayPass(error: unknown, expected: number[]): boolean {
  const status = (error as { status?: unknown } | null)?.status;
  if (typeof status === "number" && status > 0) return status >= 500 && !expected.includes(status);
  return (error as { name?: unknown } | null)?.name !== "SourceTooLargeError";
}

/**
 * Reads one page of a Gitea or Forgejo listing, and once more after a short
 * wait when it failed for a reason that may pass. A large page can take a
 * busy server close to a proxy's timeout (#784); one slow answer should not
 * cost a repository its sync. Statuses in `expected` are answers the caller
 * handles, like Forgejo's 500 for a pull request whose fork is gone (#727),
 * and are not tried again.
 */
export async function readPage<T>(read: () => Promise<T>, what: string, expected: number[] = []): Promise<T> {
  try {
    return await read();
  } catch (error) {
    if (!mayPass(error, expected)) throw error;
    console.debug(
      `Reading ${what} failed (${error instanceof Error ? error.message : String(error)}); trying once more in ${PAGE_RETRY_DELAY_MS / 1000}s`
    );
    await new Promise((resolve) => setTimeout(resolve, PAGE_RETRY_DELAY_MS));
    return read();
  }
}

/**
 * Files attached to a mirror's issues and comments on the destination: the
 * copies of uploads (#682) among them. Refresh sizes measures them for the
 * Storage page (#776), and can remove the copies larger than the size limit
 * for copies, putting each one's original link back (#777).
 *
 * The listing is the one the upload sweep reads: the repository's issues
 * (mirrored pull requests, discussions and advisories are issues too) and its
 * comments, 50 to a page, each with its attachments and their sizes.
 *
 * Removing a copy needs its original link, which the text no longer has. A
 * copy is named after its upload (see issue-uploads.ts), and for the names
 * that keep enough of the link it is rebuilt from the name:
 *
 *   - `<uuid>.<ext>`: github.com/user-attachments/assets/<uuid>, or for a
 *     Gitea or Forgejo source, <source>/attachments/<uuid>;
 *   - `<id>-<name>`: github.com/user-attachments/files/<id>/<name>.
 *
 * The rebuilt link must serve a file of the copy's size before anything
 * changes, so a copy whose original is gone, or whose name does not keep its
 * link (the older user-images links, GitLab uploads), stays. Comparing sizes
 * also keeps a login page, which a source that requires signing in redirects
 * to, from passing for the file. Only issues and comments the
 * mirror's account wrote are touched, as with the sweep.
 */
import { listDestinationPages } from "@/lib/destination-listing";
import { httpDelete, httpPatch } from "@/lib/http-client";
import { guardedFetch } from "@/lib/utils/outbound-url";
import {
  attachmentLink,
  MIRRORED_COMMENT,
  MIRRORED_ISSUE_TITLE,
  type DestinationAttachment,
  type SweptComment,
  type SweptIssue,
} from "@/lib/issue-uploads";

export interface IssueAttachmentListing {
  issues: SweptIssue[];
  comments: SweptComment[];
  /** False when a listing stopped early; the totals then undercount. */
  complete: boolean;
}

export interface IssueAttachmentSummary {
  count: number;
  bytes: number;
}

/** Every issue and comment of a destination repository, with their attachments. */
export async function listIssueAttachments({
  baseUrl,
  token,
  owner,
  repo,
}: {
  baseUrl: string;
  token: string;
  owner: string;
  repo: string;
}): Promise<IssueAttachmentListing> {
  const base = `${baseUrl}/api/v1/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
  const issues = await listDestinationPages<SweptIssue>({
    url: `${base}/issues`,
    token,
    query: { state: "all", type: "issues" },
  });
  const comments = await listDestinationPages<SweptComment>({ url: `${base}/issues/comments`, token });
  return { issues: issues.items, comments: comments.items, complete: issues.complete && comments.complete };
}

function sizeOf(asset: DestinationAttachment): number {
  return typeof asset.size === "number" && Number.isFinite(asset.size) && asset.size > 0 ? asset.size : 0;
}

/** Count and total size of the files attached to the listed issues and comments. */
export function summarizeIssueAttachments(listing: Pick<IssueAttachmentListing, "issues" | "comments">): IssueAttachmentSummary {
  let count = 0;
  let bytes = 0;
  for (const item of [...listing.issues, ...listing.comments]) {
    for (const asset of item.assets ?? []) {
      count += 1;
      bytes += sizeOf(asset);
    }
  }
  return { count, bytes };
}

const UUID_NAME = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:\.[a-z0-9]{1,8})?$/i;
const FILE_NAME = /^(\d+)-(.+)$/;

/**
 * Where the upload a copy was made from may still be, rebuilt from the copy's
 * name, most likely first. Empty when the name does not keep the link.
 */
export function originalLinksForCopy(name: string | undefined, giteaSource?: string): string[] {
  if (!name) return [];
  const uuid = name.match(UUID_NAME);
  if (uuid) {
    const id = uuid[1].toLowerCase();
    const github = `https://github.com/user-attachments/assets/${id}`;
    return giteaSource ? [`${giteaSource.replace(/\/+$/, "")}/attachments/${id}`, github] : [github];
  }
  const file = name.match(FILE_NAME);
  if (file) return [`https://github.com/user-attachments/files/${file[1]}/${file[2]}`];
  return [];
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** The text with every link to the copy, by path or by full address, pointing at `original` instead. */
export function replaceCopyLink(text: string, link: string, original: string, destinationUrl: string): string {
  let origin = "";
  try {
    origin = new URL(destinationUrl).origin;
  } catch {
    // Only the path form is replaced.
  }
  const pattern = new RegExp(`(?:${origin ? escapeRegExp(origin) : ""})?${escapeRegExp(link)}(?![\\w-])`, "g");
  return text.replace(pattern, () => original);
}

/** Answers whether a link still serves the file of this size: a one-byte read, closed right after. */
export type LinkCheck = (url: string, size: number) => Promise<boolean>;

/** The whole file's size a response reports: Content-Range's total for a 206, Content-Length for a 200. */
function reportedSize(response: Response): number | null {
  if (response.status === 206) {
    const total = response.headers.get("content-range")?.match(/\/(\d+)\s*$/)?.[1];
    return total ? Number(total) : null;
  }
  if (response.status === 200) {
    const length = response.headers.get("content-length");
    return length && /^\d+$/.test(length) ? Number(length) : null;
  }
  return null;
}

const CHECK_TIMEOUT_MS = 30_000;

/** A LinkCheck through guardedFetch; `authorization` gives the header for links that need one. */
export function createLinkCheck({
  authorization,
  fetchImpl,
}: {
  authorization?: (url: string) => string | undefined;
  fetchImpl?: typeof fetch;
} = {}): LinkCheck {
  const answers = new Map<string, Promise<number | null>>();
  return async (url, size) => {
    let answer = answers.get(url);
    if (!answer) {
      answer = (async () => {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), CHECK_TIMEOUT_MS);
        try {
          const header = authorization?.(url);
          const response = await guardedFetch(
            url,
            {
              headers: { Accept: "*/*", Range: "bytes=0-0", ...(header ? { Authorization: header } : {}) },
              signal: controller.signal,
            },
            { fetchImpl }
          );
          return reportedSize(response);
        } catch {
          return null;
        } finally {
          clearTimeout(timer);
          // Closes the connection: cancelling the body does not in Bun.
          controller.abort();
        }
      })();
      answers.set(url, answer);
    }
    return size > 0 && (await answer) === size;
  };
}

export interface CopyRemoval {
  /** Copies deleted, with their original links back in the text. */
  removed: number;
  removedBytes: number;
  /** Copies over the limit left in place: their original link could not be rebuilt or did not answer. */
  kept: number;
  /** Copies a request failed for; they stay and the next run tries again. */
  failed: number;
}

/**
 * Deletes the copies larger than `limitBytes` from the listed issues and
 * comments the mirror wrote, after pointing their text back at the original.
 */
export async function removeCopiesOverLimit({
  baseUrl,
  token,
  owner,
  repo,
  account,
  limitBytes,
  listing,
  giteaSource,
  checkLink,
}: {
  baseUrl: string;
  token: string;
  owner: string;
  repo: string;
  /** Login of the destination account the mirror writes with, in lower case. */
  account: string;
  limitBytes: number;
  listing: Pick<IssueAttachmentListing, "issues" | "comments">;
  /** A Gitea or Forgejo source's address, whose attachments copies may be named after. */
  giteaSource?: string;
  checkLink: LinkCheck;
}): Promise<CopyRemoval> {
  const result: CopyRemoval = { removed: 0, removedBytes: 0, kept: 0, failed: 0 };
  const base = `${baseUrl}/api/v1/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
  const auth = { Authorization: `token ${token}` };
  const byMirror = (item: { user?: { login?: string } | null }) => item.user?.login?.toLowerCase() === account;

  const items = [
    ...listing.issues
      .filter((issue) => byMirror(issue) && MIRRORED_ISSUE_TITLE.test(issue.title ?? ""))
      .map((issue) => ({
        path: `${base}/issues/${issue.number}`,
        label: `${owner}/${repo}#${issue.number}`,
        body: issue.body,
        assets: issue.assets,
      })),
    ...listing.comments
      .filter((comment) => byMirror(comment) && MIRRORED_COMMENT.test(String(comment.body ?? "")))
      .map((comment) => ({
        path: `${base}/issues/comments/${comment.id}`,
        label: `comment ${comment.id} in ${owner}/${repo}`,
        body: comment.body,
        assets: comment.assets,
      })),
  ];

  for (const item of items) {
    const over = (item.assets ?? []).filter((asset) => sizeOf(asset) > limitBytes && typeof asset.id === "number");
    if (over.length === 0) continue;

    const removable: Array<{ asset: DestinationAttachment; original: string }> = [];
    for (const asset of over) {
      let original: string | undefined;
      for (const candidate of originalLinksForCopy(asset.name, giteaSource)) {
        if (await checkLink(candidate, sizeOf(asset))) {
          original = candidate;
          break;
        }
      }
      if (original) removable.push({ asset, original });
      else {
        result.kept += 1;
        console.debug(`[Uploads] Kept ${asset.name} on ${item.label}: its original link could not be found`);
      }
    }
    if (removable.length === 0) continue;

    const body = String(item.body ?? "");
    let text = body;
    for (const { asset, original } of removable) {
      const link = attachmentLink(asset);
      if (link) text = replaceCopyLink(text, link, original, baseUrl);
    }
    if (text !== body) {
      try {
        await httpPatch(item.path, { body: text }, auth);
      } catch (error) {
        result.failed += removable.length;
        console.warn(
          `[Uploads] Could not put the original links back in ${item.label}, so its copies stay: ${
            error instanceof Error ? error.message : String(error)
          }`
        );
        continue;
      }
    }
    for (const { asset, original } of removable) {
      try {
        await httpDelete(`${item.path}/assets/${asset.id}`, auth);
        result.removed += 1;
        result.removedBytes += sizeOf(asset);
        console.debug(`[Uploads] Removed ${asset.name} from ${item.label}; it links ${original} again`);
      } catch (error) {
        result.failed += 1;
        console.warn(
          `[Uploads] Could not delete ${asset.name} from ${item.label}: ${error instanceof Error ? error.message : String(error)}`
        );
      }
    }
  }
  return result;
}

/**
 * Copies of what people uploaded to GitHub issues, pull requests, discussions
 * and advisories (#682): images, videos and files dragged into a text box,
 * which GitHub keeps on its own hosts. Each one is attached to the mirrored
 * issue or comment it appears in, and the link in the text points at that
 * copy, so the mirror keeps them when the repository is gone.
 *
 * Every pass writes its text with GitHub's links, as it always has. Two things
 * turn them into copies:
 *
 *   - Before a pass compares a body with the one on the destination, it runs
 *     it through `rewrite`, with the attachments the destination issue already
 *     has. Copies already made map without a download, so a body that changed
 *     on neither side still compares equal and is not written again.
 *   - After the passes, `sweep` reads the issues and comments written or
 *     changed since the last sweep, copies their uploads and edits their
 *     text. That covers new issues, comments (which no pass edits once they
 *     are posted), and everything written before the option was turned on.
 *     Items where a copy failed are remembered and looked at again.
 *
 * An attachment is named after the upload's id on GitHub, which is how a copy
 * is found again. Uploads larger than the configured size, of a type the
 * destination refuses, or gone from GitHub keep their link.
 *
 * Private repositories: github.com hands their uploads to the source's token,
 * redirecting to a signed storage link that needs none. The token goes along
 * only for a private repository, only to github.com (guardedFetch drops it when
 * a redirect moves to another host), and for the older links that name a
 * repository, only when they name this one. A public repository's uploads are
 * public, and anyone can comment there: a link to some private upload the
 * token can read must not be copied where the commenter can see it. For the
 * same reason the sweep only edits what the mirror's own account wrote, not
 * anything that carries the markers.
 */
import path from "node:path";
import { rm } from "node:fs/promises";
import type { Octokit } from "@octokit/rest";
import type { Config } from "@/types/config";
import { decryptConfigTokens } from "@/lib/utils/config-encryption";
import { listDestinationPages } from "@/lib/destination-listing";
import { httpGet, httpPatch } from "@/lib/http-client";
import { downloadWithLimits, DownloadLimitError } from "@/lib/utils/bounded-download";
import { guardedFetch, OutboundUrlError } from "@/lib/utils/outbound-url";
import { multipartFileBody, type MultipartFileBody } from "@/lib/utils/multipart-file-body";
import { createReleaseAssetDir } from "@/lib/utils/release-asset-files";
import type { RepositoryMetadataState } from "@/lib/metadata-state";
import { INCREMENTAL_SYNC_SAFETY_MARGIN_MS } from "@/lib/metadata-state";
import { DEFAULT_UPLOAD_MAX_SIZE_MB, normalizeUploadMaxSizeMb } from "@/lib/utils/upload-settings";


const DOWNLOAD_LIMITS = { stallTimeoutMs: 60_000, totalTimeoutMs: 10 * 60_000 };

export interface DestinationAttachment {
  id?: number;
  name?: string;
  uuid?: string;
  browser_download_url?: string;
  size?: number;
}

export type UploadTarget =
  | { kind: "issue"; number: number; assets?: DestinationAttachment[] | null }
  | { kind: "comment"; id: number; assets?: DestinationAttachment[] | null };

export interface GitHubUpload {
  /** The URL as it appears in the text. */
  url: string;
  /** What the attachment name starts with: GitHub's id for the upload. */
  key: string;
  /** Whether `key` already ends in a file extension. */
  hasExtension: boolean;
  /** For the older links that name one, the repository, as `owner/repo` in lower case. */
  repository?: string;
}

const UUID = String.raw`[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}`;

/**
 * GitHub's upload links: the current github.com/user-attachments ones, the
 * older per-repository paths, and user-images.githubusercontent.com. The
 * private-user-images host is left out: its links carry a token that expires
 * minutes after GitHub rendered them.
 */
const UPLOAD_URL = new RegExp(
  String.raw`https:\/\/(?:github\.com\/(?:user-attachments|[\w.-]+\/[\w.-]+)\/(?:assets\/(?:\d+\/)?${UUID}|files\/\d+\/[^\s"'<>()\[\]]+)|user-images\.githubusercontent\.com\/\d+\/[^\s"'<>()\[\]?#]+)`,
  "gi"
);

/** Code spans and blocks, where a link is text someone wrote, not an upload. */
const CODE = /(```|~~~)[\s\S]*?\1|`[^`\n]*`/g;

const EXTENSION = /\.([a-z0-9]{1,8})$/i;

/** For links whose path has no extension: what GitHub serves them as. */
const EXTENSION_BY_TYPE: Record<string, string> = {
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/gif": ".gif",
  "image/webp": ".webp",
  "image/avif": ".avif",
  "image/svg+xml": ".svg",
  "video/mp4": ".mp4",
  "video/quicktime": ".mov",
  "video/webm": ".webm",
  "application/pdf": ".pdf",
  "application/zip": ".zip",
  "application/gzip": ".gz",
  "application/json": ".json",
  "text/plain": ".txt",
  "text/csv": ".csv",
  "text/markdown": ".md",
};

function safeName(value: string): string {
  let decoded = value;
  try {
    decoded = decodeURIComponent(value);
  } catch {
    // Keep it as written.
  }
  return decoded.replace(/[^A-Za-z0-9._-]+/g, "-").slice(0, 200);
}

function namedRepository(path: string): { repository?: string } {
  return path.toLowerCase() === "user-attachments" ? {} : { repository: path.toLowerCase() };
}

/** The upload a link points at, or null for any other link. */
export function parseGitHubUpload(rawUrl: string): GitHubUpload | null {
  // A link at the end of a sentence takes the full stop along.
  const url = rawUrl.replace(/[.,;:!]+$/, "");
  const asset = url.match(new RegExp(String.raw`^https:\/\/github\.com\/(user-attachments|[\w.-]+\/[\w.-]+)\/assets\/(?:\d+\/)?(${UUID})$`, "i"));
  if (asset) {
    return { url, key: asset[2].toLowerCase(), hasExtension: false, ...namedRepository(asset[1]) };
  }
  const file = url.match(/^https:\/\/github\.com\/(user-attachments|[\w.-]+\/[\w.-]+)\/files\/(\d+)\/([^/]+)$/i);
  if (file) {
    const key = `${file[2]}-${safeName(file[3])}`;
    return { url, key, hasExtension: EXTENSION.test(key), ...namedRepository(file[1]) };
  }
  const image = url.match(/^https:\/\/user-images\.githubusercontent\.com\/\d+\/([^/]+)$/i);
  if (image) {
    const key = safeName(image[1]);
    return { url, key, hasExtension: EXTENSION.test(key) };
  }
  return null;
}

/** Runs `replace` on the text outside code spans and blocks. */
function outsideCode(text: string, replace: (part: string) => string): string {
  const blocks: string[] = [];
  const masked = text.replace(CODE, (block) => `\u0000${blocks.push(block) - 1}\u0000`);
  return replace(masked).replace(/\u0000(\d+)\u0000/g, (_m, i: string) => blocks[Number(i)] ?? "");
}

/** The distinct uploads linked from a text, in the order they appear. */
export function findGitHubUploads(text: string | null | undefined): GitHubUpload[] {
  if (!text) return [];
  const found = new Map<string, GitHubUpload>();
  outsideCode(text, (part) => {
    for (const match of part.matchAll(UPLOAD_URL)) {
      const upload = parseGitHubUpload(match[0]);
      if (upload && !found.has(upload.url)) found.set(upload.url, upload);
    }
    return part;
  });
  return [...found.values()];
}

/** The attachment holding a copy of `upload`, if the target has one. */
export function findCopy(
  upload: GitHubUpload,
  assets: DestinationAttachment[] | null | undefined
): DestinationAttachment | undefined {
  return (assets ?? []).find(
    (asset) =>
      typeof asset?.name === "string" &&
      (asset.name === upload.key || (!upload.hasExtension && asset.name.startsWith(`${upload.key}.`)))
  );
}

/**
 * Where a text links an attachment: its path on the destination, as Gitea
 * writes a pasted image, so the link keeps working when the instance's address
 * changes.
 */
export function attachmentLink(asset: DestinationAttachment): string | null {
  if (asset.browser_download_url) {
    try {
      return new URL(asset.browser_download_url).pathname;
    } catch {
      // Fall through to the uuid.
    }
  }
  return asset.uuid ? `/attachments/${asset.uuid}` : null;
}

/** The text with each upload that has a copy linked to the copy instead. */
export function linkCopies(text: string, copies: Map<string, string>): string {
  if (copies.size === 0) return text;
  return outsideCode(text, (part) =>
    part.replace(UPLOAD_URL, (match) => {
      const upload = parseGitHubUpload(match);
      const link = upload ? copies.get(upload.url) : undefined;
      // Put back what parseGitHubUpload trimmed off the end.
      return upload && link ? `${link}${match.slice(upload.url.length)}` : match;
    })
  );
}

/** Gitea's and Forgejo's attachment settings, from /settings/attachment. */
interface AttachmentSettings {
  enabled: boolean;
  allowedTypes: string[];
  maxBytes?: number;
}

/** Whether the destination takes a file with this extension and type, by Gitea's rules. */
export function attachmentTypeAllowed(allowedTypes: string[], extension: string, contentType: string): boolean {
  if (allowedTypes.length === 0) return true;
  const type = contentType.split(";")[0].trim().toLowerCase();
  return allowedTypes.some((entry) => {
    if (entry === "*/*") return true;
    if (entry.startsWith(".")) return entry === extension.toLowerCase();
    if (entry.endsWith("/*")) return type.startsWith(entry.slice(0, -1));
    return entry === type;
  });
}

type SkipReason = "tooLarge" | "notAllowed" | "gone";

class UploadSkipped extends Error {
  constructor(readonly reason: SkipReason, message: string) {
    super(message);
  }
}

export interface UploadCopyCounts {
  copied: number;
  bytes: number;
  tooLarge: number;
  notAllowed: number;
  gone: number;
  failed: number;
}

export interface UploadCopier {
  /**
   * The text with each GitHub upload pointed at a copy attached to `target`,
   * copying the ones it does not have yet. An upload that cannot be copied
   * keeps its link.
   */
  rewrite(text: string, target: UploadTarget): Promise<string>;
  /**
   * Copies the uploads of the mirrored issues and comments changed since the
   * last sweep (all of them the first time), and of the ones a copy failed
   * for before, then records in the metadata state when this sweep started
   * and what to try again, and logs what the copier did. A sweep that could
   * not list everything leaves the time where it was.
   */
  sweep(state: RepositoryMetadataState): Promise<void>;
  /** What this copier has done so far. */
  readonly counts: UploadCopyCounts;
}

export interface UploadCopierOptions {
  config: Partial<Config>;
  octokit: Octokit | null;
  /** The source repository: whether it is private decides if the token goes along. */
  repository: { fullName: string; isPrivate?: boolean | null };
  giteaOwner: string;
  giteaRepoName: string;
  fetchImpl?: typeof fetch;
}

function formatSize(bytes: number): string {
  const mb = bytes / (1024 * 1024);
  return mb >= 1 ? `${mb.toFixed(mb >= 10 ? 0 : 1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

/** How many issues, and how many comments, a sweep remembers to try again. */
const MAX_UPLOAD_RETRIES = 500;

/** Titles of the issues the mirror writes; with the author check, the sweep leaves others alone. */
const MIRRORED_ISSUE_TITLE = /^\[(?:GH-ISSUE #\d+|PR #\d+|GH-DISCUSSION #\d+|GHSA(?:-[23456789cfghjmpqrvwx]{4}){3})\]/i;

/** The hidden marker every mirrored comment starts with. */
const MIRRORED_COMMENT = /^\s*<!--\s*gh-[a-z-]+-id:/i;

interface SweptIssue {
  number: number;
  title?: string;
  user?: { login?: string } | null;
  body?: string | null;
  assets?: DestinationAttachment[] | null;
}

interface SweptComment {
  id: number;
  user?: { login?: string } | null;
  body?: string | null;
  assets?: DestinationAttachment[] | null;
}

export async function createUploadCopier({
  config,
  octokit,
  repository: source,
  giteaOwner,
  giteaRepoName,
  fetchImpl,
}: UploadCopierOptions): Promise<UploadCopier> {
  if (!config.giteaConfig?.url) throw new Error("Gitea URL is required to copy uploads");
  const doFetch = fetchImpl ?? (((input, init) => fetch(input, init)) as typeof fetch);
  const token = decryptConfigTokens(config as Config).giteaConfig.token;
  const instance = config.giteaConfig.url.replace(/\/+$/, "");
  const base = `${instance}/api/v1/repos/${encodeURIComponent(giteaOwner)}/${encodeURIComponent(giteaRepoName)}`;
  const auth = { Authorization: `token ${token}` };
  const repository = `${giteaOwner}/${giteaRepoName}`;

  const ownLimit =
    (normalizeUploadMaxSizeMb(config.giteaConfig.uploadMaxSizeMb) ?? DEFAULT_UPLOAD_MAX_SIZE_MB) * 1024 * 1024;

  // Only a private repository's uploads need the token; see the top of the file.
  let githubAuthorization: string | undefined;
  if (octokit && source.isPrivate === true) {
    const sourceAuth = (await octokit.auth().catch(() => null)) as { type?: string; token?: string } | null;
    if (sourceAuth?.type !== "unauthenticated" && sourceAuth?.token) {
      githubAuthorization = `token ${sourceAuth.token}`;
    }
  }

  let settings: Promise<AttachmentSettings> | undefined;
  const loadSettings = () =>
    (settings ??= httpGet<{ enabled?: boolean; allowed_types?: string; max_size?: number }>(
      `${instance}/api/v1/settings/attachment`,
      auth
    ).then(
      ({ data }): AttachmentSettings => ({
        enabled: data?.enabled !== false,
        allowedTypes: String(data?.allowed_types ?? "")
          .split(",")
          .map((entry) => entry.trim().toLowerCase())
          .filter(Boolean),
        maxBytes: typeof data?.max_size === "number" && data.max_size > 0 ? data.max_size * 1024 * 1024 : undefined,
      }),
      // An older server without the endpoint: try, and let it refuse.
      (): AttachmentSettings => ({ enabled: true, allowedTypes: [] })
    ));
  let warnedDisabled = false;

  const counts: UploadCopyCounts = { copied: 0, bytes: 0, tooLarge: 0, notAllowed: 0, gone: 0, failed: 0 };
  /** Issues and comments where a copy failed for a reason that may pass, looked at again by the next sweep. */
  const retry = { issues: new Set<number>(), comments: new Set<number>() };
  const failed = (target: UploadTarget) => {
    counts.failed++;
    if (target.kind === "issue") retry.issues.add(target.number);
    else retry.comments.add(target.id);
  };
  /** Uploads already found impossible this run, so a second link to one costs nothing. */
  const skipped = new Map<string, SkipReason>();

  const skip = (upload: GitHubUpload, reason: SkipReason, message: string) => {
    skipped.set(upload.url, reason);
    counts[reason]++;
    console.debug(`[Uploads] Keeping the GitHub link to ${upload.url}: ${message}`);
  };

  /** Downloads one upload, attaches it to the target, and returns the attachment. */
  const copy = async (upload: GitHubUpload, target: UploadTarget): Promise<DestinationAttachment | null> => {
    if (skipped.has(upload.url)) return null;
    const destination = await loadSettings();
    if (!destination.enabled) {
      if (!warnedDisabled) {
        console.warn("[Uploads] The destination has attachments turned off, so uploads keep their GitHub link");
        warnedDisabled = true;
      }
      skip(upload, "notAllowed", "attachments are turned off on the destination");
      return null;
    }
    const maxBytes = Math.min(ownLimit, destination.maxBytes ?? Infinity);

    let tempDir: string | undefined;
    let body: MultipartFileBody | undefined;
    try {
      tempDir = await createReleaseAssetDir("upload-");
      const filePath = path.join(tempDir, "upload");
      let name = upload.key;
      const download = await downloadWithLimits(
        async (signal) => {
          const response = await guardedFetch(
            upload.url,
            {
              headers: {
                Accept: "*/*",
                ...(githubAuthorization &&
                upload.url.startsWith("https://github.com/") &&
                (!upload.repository || upload.repository === source.fullName.toLowerCase())
                  ? { Authorization: githubAuthorization }
                  : {}),
              },
              signal,
            },
            { fetchImpl: doFetch }
          );
          if (!response.ok) return response;
          const contentType = response.headers.get("content-type") ?? "";
          if (!upload.hasExtension) {
            let finalPath = "";
            try {
              finalPath = new URL(response.url || upload.url).pathname;
            } catch {
              // No usable URL: the type decides.
            }
            const extension =
              finalPath.match(EXTENSION)?.[0].toLowerCase() ??
              EXTENSION_BY_TYPE[contentType.split(";")[0].trim().toLowerCase()];
            if (!extension) {
              throw new UploadSkipped("notAllowed", `GitHub did not say what type of file it is (${contentType || "no type"})`);
            }
            name = `${upload.key}${extension}`;
          }
          const extension = name.match(EXTENSION)?.[0] ?? "";
          if (!attachmentTypeAllowed(destination.allowedTypes, extension, contentType)) {
            throw new UploadSkipped("notAllowed", `the destination does not take ${extension || "these"} files`);
          }
          return response;
        },
        { ...DOWNLOAD_LIMITS, maxBytes },
        filePath
      );
      if (!download.ok) {
        if (download.status === 404 || download.status === 410) {
          skip(upload, "gone", `GitHub answered ${download.status}`);
        } else {
          failed(target);
          console.warn(`[Uploads] Could not download ${upload.url}: ${download.status} ${download.statusText}`);
        }
        return null;
      }

      const assetsUrl =
        target.kind === "issue" ? `${base}/issues/${target.number}/assets` : `${base}/issues/comments/${target.id}/assets`;
      body = await multipartFileBody(filePath, { field: "attachment", fileName: name });
      const response = await doFetch(`${assetsUrl}?name=${encodeURIComponent(name)}`, {
        method: "POST",
        headers: { ...auth, "Content-Type": body.contentType },
        body: body.body,
        duplex: "half",
      } as RequestInit);
      if (!response.ok) {
        const detail = (await response.text().catch(() => "")).slice(0, 200);
        if (response.status === 422 || response.status === 413) {
          skip(upload, response.status === 413 ? "tooLarge" : "notAllowed", `the destination refused it (${response.status} ${detail})`);
        } else {
          failed(target);
          console.warn(`[Uploads] Could not attach ${name} on ${repository}: ${response.status} ${detail}`);
        }
        return null;
      }
      const attachment = (await response.json()) as DestinationAttachment;
      counts.copied++;
      counts.bytes += download.size;
      console.debug(
        `[Uploads] Copied ${upload.url} (${formatSize(download.size)}) to ${
          target.kind === "issue" ? `issue #${target.number}` : `comment ${target.id}`
        }`
      );
      return attachment;
    } catch (error) {
      if (error instanceof UploadSkipped) {
        skip(upload, error.reason, error.message);
      } else if (error instanceof DownloadLimitError && /^Larger than/.test(error.message)) {
        skip(upload, "tooLarge", error.message.replace(/^Larger/, "larger"));
      } else if (error instanceof OutboundUrlError) {
        skip(upload, "gone", error.message);
      } else {
        failed(target);
        console.warn(
          `[Uploads] Could not copy ${upload.url} on ${repository}: ${error instanceof Error ? error.message : String(error)}`
        );
      }
      return null;
    } finally {
      await body?.close();
      if (tempDir) await rm(tempDir, { recursive: true, force: true }).catch(() => {});
    }
  };

  const rewrite = async (text: string, target: UploadTarget): Promise<string> => {
    const uploads = findGitHubUploads(text);
    if (uploads.length === 0) return text;
    let assets = target.assets;
    if (!Array.isArray(assets)) {
      const url =
        target.kind === "issue" ? `${base}/issues/${target.number}/assets` : `${base}/issues/comments/${target.id}/assets`;
      assets = await httpGet<DestinationAttachment[]>(url, auth).then(
        ({ data }) => (Array.isArray(data) ? data : []),
        () => null
      );
      // Without the list a copy already there would be made again.
      if (!assets) {
        failed(target);
        return text;
      }
      target.assets = assets;
    }
    const copies = new Map<string, string>();
    for (const upload of uploads) {
      const attachment = findCopy(upload, assets) ?? (await copy(upload, target));
      if (!attachment) continue;
      if (!assets.includes(attachment)) assets.push(attachment);
      const link = attachmentLink(attachment);
      if (link) copies.set(upload.url, link);
    }
    return linkCopies(text, copies);
  };

  const sweep = async (state: RepositoryMetadataState): Promise<void> => {
    const startedAt = new Date();
    const lastSweep = state.uploadsCheckedAt ? Date.parse(state.uploadsCheckedAt) : NaN;
    const since = Number.isFinite(lastSweep)
      ? { since: new Date(lastSweep - INCREMENTAL_SYNC_SAFETY_MARGIN_MS).toISOString() }
      : undefined;
    const pending = state.uploadsRetry;
    const seen = { issues: new Set<number>(), comments: new Set<number>() };
    let edited = 0;

    // Only what the mirror wrote is edited: the account of the token it writes with.
    const account = await httpGet<{ login?: string }>(`${instance}/api/v1/user`, auth).then(
      ({ data }) => data?.login?.toLowerCase(),
      () => undefined
    );
    if (!account) {
      console.warn(`[Uploads] Could not tell which account writes to ${repository}; uploads are copied on a later sync`);
      return;
    }
    const byMirror = (item: { user?: { login?: string } | null }) => item.user?.login?.toLowerCase() === account;

    const relink = async (target: UploadTarget, body: string, editUrl: string) => {
      try {
        const rewritten = await rewrite(body, target);
        if (rewritten !== body) {
          await httpPatch(editUrl, { body: rewritten }, auth);
          edited++;
        }
      } catch (error) {
        failed(target);
        console.warn(
          `[Uploads] Could not update ${target.kind === "issue" ? `issue #${target.number}` : `comment ${target.id}`} on ${repository}: ${
            error instanceof Error ? error.message : String(error)
          }`
        );
      }
    };
    const relinkIssue = async (issue: SweptIssue) => {
      seen.issues.add(issue.number);
      if (!byMirror(issue) || !MIRRORED_ISSUE_TITLE.test(issue.title ?? "") || findGitHubUploads(issue.body).length === 0) {
        return;
      }
      await relink({ kind: "issue", number: issue.number, assets: issue.assets }, String(issue.body), `${base}/issues/${issue.number}`);
    };
    const relinkComment = async (comment: SweptComment) => {
      seen.comments.add(comment.id);
      const body = String(comment.body ?? "");
      if (!byMirror(comment) || !MIRRORED_COMMENT.test(body) || findGitHubUploads(body).length === 0) return;
      await relink({ kind: "comment", id: comment.id, assets: comment.assets }, body, `${base}/issues/comments/${comment.id}`);
    };
    /** One item by itself: its data, null when it is gone, undefined when it could not be read. */
    const fetchOne = <T,>(url: string) =>
      httpGet<T>(url, auth).then(
        ({ data }) => data,
        (error: { status?: number }) => (error?.status === 404 ? null : undefined)
      );

    const issues = await listDestinationPages<SweptIssue>({
      url: `${base}/issues`,
      token,
      query: { state: "all", type: "issues", ...since },
    });
    for (const issue of issues.items) await relinkIssue(issue);
    const comments = await listDestinationPages<SweptComment>({
      url: `${base}/issues/comments`,
      token,
      query: { ...since },
    });
    for (const comment of comments.items) await relinkComment(comment);

    // What failed before and has not changed since, so the listings left it out.
    for (const number of pending?.issues ?? []) {
      if (seen.issues.has(number)) continue;
      const issue = await fetchOne<SweptIssue>(`${base}/issues/${number}`);
      if (issue === undefined) retry.issues.add(number);
      else if (issue) await relinkIssue(issue);
    }
    for (const id of pending?.comments ?? []) {
      if (seen.comments.has(id)) continue;
      const comment = await fetchOne<SweptComment>(`${base}/issues/comments/${id}`);
      if (comment === undefined) retry.comments.add(id);
      else if (comment) await relinkComment(comment);
    }

    if (issues.complete && comments.complete) {
      state.uploadsCheckedAt = startedAt.toISOString();
    } else {
      console.warn(`[Uploads] Could not list everything on ${repository} to copy uploads into; the next sync looks again`);
    }
    if (retry.issues.size > 0 || retry.comments.size > 0) {
      state.uploadsRetry = {
        issues: [...retry.issues].slice(0, MAX_UPLOAD_RETRIES),
        comments: [...retry.comments].slice(0, MAX_UPLOAD_RETRIES),
      };
    } else {
      delete state.uploadsRetry;
    }

    const kept = [
      counts.tooLarge && `${counts.tooLarge} too large`,
      counts.notAllowed && `${counts.notAllowed} of a type the destination refuses`,
      counts.gone && `${counts.gone} gone from GitHub`,
      counts.failed && `${counts.failed} that failed (tried again next sync)`,
    ].filter(Boolean);
    (counts.copied > 0 || counts.failed > 0 ? console.log : console.debug)(
      `[Uploads] ${counts.copied === 1 ? "1 upload" : `${counts.copied} uploads`} copied` +
        (counts.copied > 0 ? ` (${formatSize(counts.bytes)})` : "") +
        (edited > 0 ? `, ${edited === 1 ? "1 issue or comment" : `${edited} issues and comments`} relinked` : "") +
        (kept.length > 0 ? `; kept the GitHub link for ${kept.join(", ")}` : "")
    );
  };

  return {
    rewrite,
    sweep,
    get counts() {
      return counts;
    },
  };
}

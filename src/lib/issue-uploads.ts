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
 * destination refuses, or that GitHub cannot hand over for good (deleted,
 * taken down, broken on GitHub) keep their link, and are not looked at again
 * until their text changes or a full pass revisits it. Only failures that may
 * pass (GitHub or the destination erroring, a stalled download) put the item
 * on the retry list.
 *
 * Log lines say what happened in plain words, and a busy repository does not
 * fill the log (#695, #696): each file gets a debug line with its link and the
 * reason, and each sync that did anything gets one summary line that counts
 * the files by reason, at info, or as a warning when something failed. A
 * problem with the destination itself (attachments off, the token unable to
 * read its account) is warned about once while the app runs, not for every
 * repository and sync.
 *
 * Gitea and Forgejo sources (#720) keep uploads at `/attachments/<uuid>` on
 * their own host; the reader makes those links full links, and
 * `giteaUploadSource` finds them, along with any GitHub uploads their texts
 * link. GitLab sources (#726) keep them at `<project>/uploads/<secret>/<name>`,
 * which `gitLabUploadSource` finds; gitlab.com only hands them out through its
 * API, so they are downloaded from there. A link gives only the secret and
 * the file name: both addresses are built from the mirrored project, so a
 * link into another project, or a name that climbs out of the uploads path,
 * cannot point the token anywhere else. Log lines name the host the file is
 * kept on.
 *
 * Private repositories: github.com hands their uploads to the source's token,
 * redirecting to a signed storage link that needs none. The token goes along
 * only for a private repository, only to github.com (guardedFetch drops it when
 * a redirect moves to another host), and for the older links that name a
 * repository, only when they name this one. A public repository's uploads are
 * public, and anyone can comment there: a link to some private upload the
 * token can read must not be copied where the commenter can see it. For the
 * same reason the sweep only edits what the mirror's own account wrote, not
 * anything that carries the markers. A Gitea or Forgejo source's token goes
 * along the same way: for a private repository, to its own host only, and so
 * does a GitLab source's.
 */
import { createHash } from "node:crypto";
import path from "node:path";
import { STATUS_CODES } from "node:http";
import { rm } from "node:fs/promises";
import type { Octokit } from "@octokit/rest";
import type { Config } from "@/types/config";
import { decryptConfigTokens } from "@/lib/utils/config-encryption";
import { listDestinationPages } from "@/lib/destination-listing";
import { httpGet, httpPatch } from "@/lib/http-client";
import { downloadWithLimits, DownloadLimitError } from "@/lib/utils/bounded-download";
import { guardedFetch, OutboundUrlError } from "@/lib/utils/outbound-url";
import { withRequestLog } from "@/lib/utils/request-log";
import { multipartFileBody, type MultipartFileBody } from "@/lib/utils/multipart-file-body";
import { createReleaseAssetDir } from "@/lib/utils/release-asset-files";
import type { RepositoryMetadataState } from "@/lib/metadata-state";
import { INCREMENTAL_SYNC_SAFETY_MARGIN_MS } from "@/lib/metadata-state";
import { DEFAULT_UPLOAD_MAX_SIZE_MB, normalizeUploadMaxSizeMb } from "@/lib/utils/upload-settings";
import { rateLimitPauseOver, waitAfterRefusal } from "@/lib/source-providers/http";
import { capRetryWaits, isRetryDue, noteRetryFailure, type RetryWaits } from "@/lib/retry-wait";
import { addAttachmentCopy, countAttachments, setAttachmentTotals } from "@/lib/attachment-totals";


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
  /** Where the file is kept, for log lines: GitHub when absent, or a Gitea or Forgejo host. */
  from?: string;
  /** What the attachment name starts with: GitHub's id for the upload. */
  key: string;
  /** Whether `key` already ends in a file extension. */
  hasExtension: boolean;
  /** For the older links that name one, the repository, as `owner/repo` in lower case. */
  repository?: string;
  /** Where to download it from, tried in order, when not from `url`: a GitLab upload goes through the API (#726). */
  downloadUrls?: string[];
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

/**
 * The extension of the file name a download gives, as Gitea and Forgejo name
 * an attachment (`inline; filename="log.txt"`), for types the table above
 * does not know.
 */
function dispositionExtension(header: string | null): string | undefined {
  if (!header) return undefined;
  const encoded = header.match(/filename\*\s*=\s*[^']*'[^']*'([^;]+)/i)?.[1];
  let name = header.match(/filename\s*=\s*"?([^";]+)"?/i)?.[1];
  if (encoded) {
    try {
      name = decodeURIComponent(encoded.trim());
    } catch {
      // Keep the plain name.
    }
  }
  return name?.trim().match(EXTENSION)?.[0].toLowerCase();
}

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

/** Where a pass's uploads are kept, and how to find and fetch them. */
export interface UploadSource {
  /** "GitHub", or the host of a Gitea or Forgejo source, for log lines. */
  name: string;
  /** The distinct uploads a text links, in the order they appear. */
  find(text: string | null | undefined): GitHubUpload[];
  /** The Authorization header to download an upload with, when it needs one. */
  authorization(upload: GitHubUpload): string | undefined;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * The uploads of a Gitea or Forgejo source (#720): attachments on its own
 * host, which the reader turned into full links, and GitHub uploads its texts
 * link, which are public. The token goes along only for a private
 * repository, only to the source's host, as for GitHub.
 */
export function giteaUploadSource({
  instanceUrl,
  token,
  isPrivate,
}: {
  instanceUrl: string;
  token: string;
  isPrivate?: boolean | null;
}): UploadSource {
  const host = new URL(instanceUrl).host;
  const attachment = new RegExp(
    String.raw`https?:\/\/${escapeRegExp(host)}(?:\/[\w.~-]+)*\/attachments\/(${UUID})`,
    "gi"
  );
  const authorization = isPrivate === true && token.trim() ? `token ${token.trim()}` : undefined;
  return {
    name: host,
    find(text) {
      if (!text) return [];
      const found = new Map<string, { at: number; upload: GitHubUpload }>();
      outsideCode(text, (part) => {
        for (const match of part.matchAll(attachment)) {
          if (!found.has(match[0])) {
            found.set(match[0], {
              at: match.index ?? 0,
              upload: { url: match[0], key: match[1].toLowerCase(), hasExtension: false, from: host },
            });
          }
        }
        for (const match of part.matchAll(UPLOAD_URL)) {
          const upload = parseGitHubUpload(match[0]);
          if (upload && !found.has(upload.url)) found.set(upload.url, { at: match.index ?? 0, upload });
        }
        return part;
      });
      return [...found.values()].sort((a, b) => a.at - b.at).map(({ upload }) => upload);
    },
    authorization: (upload) => (upload.from === host ? authorization : undefined),
  };
}

/**
 * The uploads of a GitLab source (#726): `<project>/uploads/<secret>/<name>`
 * on its own host, which the reader turned into full links, and GitHub uploads
 * its texts link. The link stays what the text says; the download goes
 * through the API's /projects/:id/uploads/:secret/:name (GitLab 17.4 and
 * later; gitlab.com refuses the web link without a session) and then the web
 * link, for older GitLab. The token goes along only for a private
 * repository, only to the source's host.
 */
export function gitLabUploadSource({
  instanceUrl,
  token,
  isPrivate,
  project,
  projectUrl,
}: {
  instanceUrl: string;
  token: string;
  isPrivate?: boolean | null;
  /** The mirrored project, by its id or its full path. */
  project: string;
  /** The mirrored project's web address. */
  projectUrl: string;
}): UploadSource {
  const base = new URL(instanceUrl.replace(/\/+$/, ""));
  const host = base.host;
  const basePath = base.pathname.replace(/\/+$/, "");
  const upload = new RegExp(
    String.raw`https?:\/\/${escapeRegExp(host)}((?:\/[\w.~%-]+)+?)\/uploads\/([0-9a-f]{16,64})\/([^\s)"'<>\]]+)`,
    "gi"
  );
  const authorization = isPrivate === true && token.trim() ? `Bearer ${token.trim()}` : undefined;
  const apiBase = `${base.origin}${basePath}/api/v4/projects/${encodeURIComponent(project)}/uploads`;
  const webBase = `${projectUrl.replace(/\/+$/, "")}/uploads`;
  return {
    name: host,
    find(text) {
      if (!text) return [];
      const found = new Map<string, { at: number; upload: GitHubUpload }>();
      outsideCode(text, (part) => {
        for (const match of part.matchAll(upload)) {
          const name = uploadFileName(match[3]);
          if (!name || found.has(match[0])) continue;
          // The link's own project is not used: the secret is looked up in
          // this project, so a link into another one is simply not found.
          const file = `${match[2].toLowerCase()}/${encodeURIComponent(name)}`;
          found.set(match[0], {
            at: match.index ?? 0,
            upload: {
              url: match[0],
              key: match[2].toLowerCase(),
              hasExtension: false,
              from: host,
              downloadUrls: [`${apiBase}/${file}`, `${webBase}/${file}`],
            },
          });
        }
        for (const match of part.matchAll(UPLOAD_URL)) {
          const parsed = parseGitHubUpload(match[0]);
          if (parsed && !found.has(parsed.url)) found.set(parsed.url, { at: match.index ?? 0, upload: parsed });
        }
        return part;
      });
      return [...found.values()].sort((a, b) => a.at - b.at).map(({ upload }) => upload);
    },
    authorization: (upload) => (upload.from === host ? authorization : undefined),
  };
}

/**
 * A GitLab upload's file name, decoded, when it is one plain path segment.
 * Anything else (`..`, a slash, a query, encoded or not) is not an upload
 * and stays as written.
 */
function uploadFileName(raw: string): string | null {
  let name: string;
  try {
    name = decodeURIComponent(raw);
  } catch {
    return null;
  }
  if (!name || name === "." || name === ".." || /[/\\?#\u0000-\u001f]/.test(name)) return null;
  return name;
}

/** GitHub's uploads, with the source's token for a private repository's own; see the top of the file. */
async function githubUploadSource(
  octokit: Octokit | null,
  repository: { fullName: string; isPrivate?: boolean | null }
): Promise<UploadSource> {
  let githubAuthorization: string | undefined;
  if (octokit && repository.isPrivate === true) {
    const sourceAuth = (await octokit.auth().catch(() => null)) as { type?: string; token?: string } | null;
    if (sourceAuth?.type !== "unauthenticated" && sourceAuth?.token) {
      githubAuthorization = `token ${sourceAuth.token}`;
    }
  }
  return {
    name: "GitHub",
    find: findGitHubUploads,
    authorization: (upload) =>
      githubAuthorization &&
      upload.url.startsWith("https://github.com/") &&
      (!upload.repository || upload.repository === repository.fullName.toLowerCase())
        ? githubAuthorization
        : undefined,
  };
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
  // Links on a Gitea or Forgejo source (#720) end in the attachment's uuid,
  // so they are matched as written, up to the end of the uuid.
  const others = [...copies.keys()].filter((url) => !parseGitHubUpload(url));
  const other = others.length
    ? new RegExp(
        `(?:${others
          .sort((a, b) => b.length - a.length)
          .map(escapeRegExp)
          .join("|")})(?![\\w-])`,
        "g"
      )
    : null;
  return outsideCode(text, (part) => {
    const linked = part.replace(UPLOAD_URL, (match) => {
      const upload = parseGitHubUpload(match);
      const link = upload ? copies.get(upload.url) : undefined;
      // Put back what parseGitHubUpload trimmed off the end.
      return upload && link ? `${link}${match.slice(upload.url.length)}` : match;
    });
    return other ? linked.replace(other, (match) => copies.get(match) ?? match) : linked;
  });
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

type SkipReason = "tooLarge" | "notAllowed" | "attachmentsOff" | "gone" | "takenDown" | "broken";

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
  /** The destination has attachments turned off. */
  attachmentsOff: number;
  /** Deleted on GitHub, or private where the copier has no access (404, 410). */
  gone: number;
  /** Taken down by GitHub for legal reasons (451). */
  takenDown: number;
  /** GitHub cannot serve the file, in a browser either (416, seen for files it stores as empty). */
  broken: number;
  failed: number;
}

/**
 * Statuses GitHub keeps giving for a file however often it is asked, with
 * what the log says about it. 416 is what GitHub's storage answers, to any
 * client, for a file it holds as empty (#695); the copier never asks for a
 * range. The debug line names the link, so whoever reads it can open it and
 * see the problem is on GitHub's side.
 */
function unavailableAt(status: number, from: string): { reason: SkipReason; words: string } | undefined {
  switch (status) {
    case 404:
      return { reason: "gone", words: `${from} has no file at this link; it was deleted, or it is private (404)` };
    case 410:
      return { reason: "gone", words: `${from} deleted the file (410)` };
    case 416:
      return {
        reason: "broken",
        words: `the file is broken on ${from} itself; ${from} answers 416 for it to everyone, browsers included`,
      };
    case 451:
      return { reason: "takenDown", words: `${from} took the file down for legal reasons, such as a DMCA notice (451)` };
    default:
      return undefined;
  }
}

/**
 * Problems with the destination itself already warned about since the app
 * started. They are the same for every repository, so each is warned about
 * once and logged at debug after that.
 */
const destinationWarnings = new Set<string>();

function warnOnce(key: string, message: string): void {
  if (destinationWarnings.has(key)) {
    console.debug(message);
  } else {
    destinationWarnings.add(key);
    console.warn(message);
  }
}

/**
 * A download failure that may pass by the next sync, in words. The status
 * gets its standard name: servers send their own reason text or, over
 * HTTP/2, none (#695 showed Azure's "The range specified is invalid...").
 */
function downloadFailure(status: number, from = "GitHub"): string {
  const name = STATUS_CODES[status];
  const code = name ? `${status} ${name}` : String(status);
  if (status === 401 || status === 403) return `${from} refused the download (${code})`;
  if (status === 429) return `${from} is limiting requests right now (${code})`;
  if (status >= 500) return `${from} had a problem on its side (${code})`;
  return `${from} answered ${code}`;
}

/** The message in a Gitea or Forgejo error body, or the start of the body. */
function apiMessage(body: string): string {
  try {
    const message = (JSON.parse(body) as { message?: unknown })?.message;
    if (typeof message === "string" && message.trim()) return message.trim();
  } catch {
    // Not JSON.
  }
  return body.trim().slice(0, 200);
}

function countOf(n: number): string {
  return n === 1 ? "1 file" : `${n} files`;
}

export interface UploadSummaryDetails {
  /** Gitea or Forgejo. */
  destination: string;
  /** Where the uploads are kept: GitHub when absent, or a Gitea or Forgejo host (#720). */
  source?: string;
  /** How many issues and comments the sweep pointed at copies. */
  edited?: number;
  /** Why copies failed, in words, with how many failed for each reason. */
  failures?: Map<string, number>;
  /** The failures no earlier sweep reported, each with its reason (#852). */
  newFailures?: Array<{ what: string; why: string }>;
  /** Files left for the next sync because a host is limiting requests, by host (#830). */
  limited?: Map<string, number>;
  /** The sweep could not list everything, so it looks again next sync. */
  incomplete?: boolean;
  /** The size limit copies ran under, as text. */
  sizeLimit?: string;
}

/**
 * One line on what a sync did with uploads, counted by reason, or null when
 * it did nothing. Each file's own line, with its link, is at debug.
 */
export function describeUploadCounts(
  counts: UploadCopyCounts,
  {
    destination,
    source = "GitHub",
    edited = 0,
    failures = new Map(),
    newFailures = [],
    limited = new Map(),
    incomplete = false,
    sizeLimit,
  }: UploadSummaryDetails
): string | null {
  const parts: string[] = [];
  const items = edited === 1 ? "1 issue or comment" : `${edited} issues and comments`;
  if (counts.copied > 0) {
    parts.push(
      `Copied ${countOf(counts.copied)} uploaded on ${source} to ${destination} (${formatSize(counts.bytes)})` +
        (edited > 0 ? ` and pointed ${items} at the copies` : "")
    );
  } else if (edited > 0) {
    parts.push(`Pointed ${items} at copies made earlier`);
  }
  const kept = [
    counts.takenDown && `${counts.takenDown} taken down by ${source} for legal reasons`,
    counts.gone && `${counts.gone} no longer on ${source}`,
    counts.broken && `${counts.broken} broken on ${source} itself`,
    counts.tooLarge && `${counts.tooLarge} too large${sizeLimit ? ` (over ${sizeLimit})` : ""}`,
    counts.notAllowed && `${counts.notAllowed} of a type ${destination} does not accept`,
    counts.attachmentsOff && `${counts.attachmentsOff} because attachments are turned off on ${destination}`,
  ].filter((part): part is string => Boolean(part));
  const keptTotal =
    counts.takenDown + counts.gone + counts.broken + counts.tooLarge + counts.notAllowed + counts.attachmentsOff;
  if (keptTotal > 0) {
    parts.push(`${countOf(keptTotal)} ${keptTotal === 1 ? "stays" : "stay"} linked to ${source}: ${kept.join(", ")}`);
  }
  if (counts.failed > 0) {
    const reasons = [...failures];
    const why =
      reasons.length === 1
        ? ` because ${reasons[0][0]}`
        : reasons.length > 1
          ? ` (${reasons.map(([reason, n]) => `${n} because ${reason}`).join(", ")})`
          : "";
    parts.push(`${countOf(counts.failed)} could not be copied this time${why}; trying again later`);
    if (newFailures.length > 0) {
      const examples = exampleFailures(newFailures);
      const more = newFailures.length - examples.length;
      parts.push(
        `Not reported before: ${examples.map(({ what }) => what).join(", ")}${more > 0 ? ` and ${more} more` : ""}`
      );
    }
  }
  for (const [host, n] of limited) {
    parts.push(`${countOf(n)} ${n === 1 ? "waits" : "wait"} for the next sync because ${host} is limiting requests`);
  }
  if (incomplete) {
    parts.push(`Could not read every issue and comment on ${destination}; looking again next sync`);
  }
  if (parts.length === 0) return null;
  if (keptTotal > 0 || counts.failed > 0) parts.push("LOG_LEVEL=debug lists each file");
  return parts.join(". ");
}

/** A few of the failures, with one for each reason before a second for any. */
function exampleFailures(failures: Array<{ what: string; why: string }>) {
  const firsts = failures.filter(({ why }, i) => failures.findIndex((other) => other.why === why) === i);
  return [...firsts, ...failures.filter((failure) => !firsts.includes(failure))].slice(0, 3);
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
  /** Where the uploads are kept; GitHub, through `octokit`, when absent. */
  uploadsFrom?: UploadSource;
  /**
   * The source repository: whether it is private decides if the token goes
   * along. Its id gets the copies counted on the Storage page.
   */
  repository: { id?: string | null; fullName: string; isPrivate?: boolean | null };
  giteaOwner: string;
  giteaRepoName: string;
  fetchImpl?: typeof fetch;
}

function formatSize(bytes: number): string {
  const mb = bytes / 1_000_000;
  return mb >= 1 ? `${mb.toFixed(mb >= 10 ? 0 : 1)} MB` : `${Math.max(1, Math.round(bytes / 1000))} KB`;
}

/** How many issues, and how many comments, a sweep remembers to try again. */
const MAX_UPLOAD_RETRIES = 500;

/** Titles of the issues the mirror writes; with the author check, the sweep leaves others alone. */
export const MIRRORED_ISSUE_TITLE = /^\[(?:GH-ISSUE #\d+|PR #\d+|GH-DISCUSSION #\d+|GHSA(?:-[23456789cfghjmpqrvwx]{4}){3})\]/i;

/** The hidden marker every mirrored comment starts with. */
export const MIRRORED_COMMENT = /^\s*<!--\s*gh-[a-z-]+-id:/i;

export interface SweptIssue {
  number: number;
  title?: string;
  user?: { login?: string } | null;
  body?: string | null;
  assets?: DestinationAttachment[] | null;
}

export interface SweptComment {
  id: number;
  user?: { login?: string } | null;
  body?: string | null;
  assets?: DestinationAttachment[] | null;
}

export async function createUploadCopier({
  config,
  octokit,
  uploadsFrom,
  repository: source,
  giteaOwner,
  giteaRepoName,
  fetchImpl,
}: UploadCopierOptions): Promise<UploadCopier> {
  if (!config.giteaConfig?.url) throw new Error("Gitea URL is required to copy uploads");
  const doFetch = fetchImpl ?? (((input, init) => fetch(input, init)) as typeof fetch);
  // Uploads to the destination show in the debug log (#780); downloads go
  // through guardedFetch, which logs its own.
  const giteaFetch = withRequestLog(doFetch);
  const token = decryptConfigTokens(config as Config).giteaConfig.token;
  const instance = config.giteaConfig.url.replace(/\/+$/, "");
  const base = `${instance}/api/v1/repos/${encodeURIComponent(giteaOwner)}/${encodeURIComponent(giteaRepoName)}`;
  const auth = { Authorization: `token ${token}` };
  const destinationName = config.giteaConfig.provider === "forgejo" ? "Forgejo" : "Gitea";
  const describeTarget = (target: UploadTarget) =>
    target.kind === "issue" ? `issue #${target.number}` : `comment ${target.id}`;

  // Largest file is in decimal MB (#791).
  const ownLimit =
    (normalizeUploadMaxSizeMb(config.giteaConfig.uploadMaxSizeMb) ?? DEFAULT_UPLOAD_MAX_SIZE_MB) * 1_000_000;

  // Only a private repository's uploads need the token; see the top of the file.
  const uploadSource = uploadsFrom ?? (await githubUploadSource(octokit, source));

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
        // Gitea's MAX_SIZE is in its own MB, which it counts as 1024 * 1024 bytes.
        maxBytes: typeof data?.max_size === "number" && data.max_size > 0 ? data.max_size * 1024 * 1024 : undefined,
      }),
      // An older server without the endpoint: try, and let it refuse.
      (): AttachmentSettings => ({ enabled: true, allowedTypes: [] })
    ));

  const counts: UploadCopyCounts = {
    copied: 0,
    bytes: 0,
    tooLarge: 0,
    notAllowed: 0,
    attachmentsOff: 0,
    gone: 0,
    takenDown: 0,
    broken: 0,
    failed: 0,
  };
  /** The size limit a copy last ran under, for the summary. */
  let sizeLimit: number | undefined;
  /** Issues and comments where a copy failed for a reason that may pass, looked at again by the next sweep. */
  const retry = { issues: new Set<number>(), comments: new Set<number>() };
  /** Why copies failed, for the summary. */
  const failures = new Map<string, number>();
  /** What failed for each issue and comment, by fingerprint, to tell a new failure from a known one (#852). */
  const failedItems = new Map<string, Map<string, { what: string; why: string }>>();
  const targetKey = (target: UploadTarget) => (target.kind === "issue" ? `i${target.number}` : `c${target.id}`);
  const tryAgain = (target: UploadTarget) => {
    if (target.kind === "issue") retry.issues.add(target.number);
    else retry.comments.add(target.id);
  };
  /**
   * Records a failure that may pass: `why` groups it in the summary, `detail`
   * is its debug line, `code` is the kind of failure without wording that
   * changes from try to try, and `url` the file, when it is about one.
   */
  const failed = (target: UploadTarget, code: string, why: string, detail: string, url?: string) => {
    counts.failed++;
    failures.set(why, (failures.get(why) ?? 0) + 1);
    tryAgain(target);
    const key = targetKey(target);
    const items = failedItems.get(key) ?? new Map<string, { what: string; why: string }>();
    failedItems.set(key, items);
    items.set(createHash("sha256").update(`${code} ${url ?? ""}`).digest("hex").slice(0, 12), {
      what: url ?? describeTarget(target),
      why,
    });
    console.debug(`[Uploads] ${detail}. Trying again later`);
  };
  /** Hosts that kept refusing after waiting: not asked again by this copier, with the files left for the next sync (#830). */
  const limitedHosts = new Map<string, Set<string>>();
  /** Issues and comments with such a file. */
  const limitedTargets = new Set<string>();
  const leaveForNextSync = (target: UploadTarget, host: string, url: string) => {
    limitedHosts.set(host, (limitedHosts.get(host) ?? new Set()).add(`${targetKey(target)} ${url}`));
    limitedTargets.add(targetKey(target));
    tryAgain(target);
    console.debug(`[Uploads] Left ${url} for the next sync: ${host} is limiting requests`);
  };
  /** Uploads already found impossible this run, so a second link to one costs nothing. */
  const skipped = new Map<string, SkipReason>();

  const skip = (upload: GitHubUpload, reason: SkipReason, message: string) => {
    skipped.set(upload.url, reason);
    counts[reason]++;
    console.debug(`[Uploads] Kept the ${upload.from ?? "GitHub"} link for ${upload.url}: ${message}`);
  };

  /** Downloads one upload, attaches it to the target, and returns the attachment. */
  const copy = async (upload: GitHubUpload, target: UploadTarget): Promise<DestinationAttachment | null> => {
    if (skipped.has(upload.url)) return null;
    const destination = await loadSettings();
    if (!destination.enabled) {
      warnOnce(
        `attachments-off ${instance}`,
        `[Uploads] Attachments are turned off on ${destinationName}, so uploaded files stay linked to ${uploadSource.name}. ` +
          `They are turned on with ENABLED = true under [attachment] in ${destinationName}'s app.ini`
      );
      skip(upload, "attachmentsOff", `attachments are turned off on ${destinationName}`);
      return null;
    }
    const maxBytes = Math.min(ownLimit, destination.maxBytes ?? Infinity);
    sizeLimit = maxBytes;
    const from = upload.from ?? "GitHub";
    const authorization = uploadSource.authorization(upload);
    // A GitLab upload has two addresses to try, on one host.
    const urls = upload.downloadUrls?.length ? upload.downloadUrls : [upload.url];
    const { host } = new URL(urls[0]);

    let tempDir: string | undefined;
    let body: MultipartFileBody | undefined;
    try {
      tempDir = await createReleaseAssetDir("upload-");
      const filePath = path.join(tempDir, "upload");
      let name = upload.key;
      const start = async (signal: AbortSignal) => {
        // The first address that is not a 404 answers.
        let response!: Response;
        for (const [index, url] of urls.entries()) {
          response = await guardedFetch(
            url,
            {
              headers: { Accept: "*/*", ...(authorization ? { Authorization: authorization } : {}) },
              signal,
            },
            { fetchImpl: doFetch }
          );
          if (response.status !== 404 || index === urls.length - 1) break;
          await response.body?.cancel().catch(() => {});
        }
        if (response.status === 429) refusal = response.headers;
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
            EXTENSION_BY_TYPE[contentType.split(";")[0].trim().toLowerCase()] ??
            dispositionExtension(response.headers.get("content-disposition"));
          if (!extension) {
            throw new UploadSkipped(
              "notAllowed",
              `${from} did not say what kind of file it is (${contentType || "no type given"}), so it would have no file extension on ${destinationName}`
            );
          }
          name = `${upload.key}${extension}`;
        }
        const extension = name.match(EXTENSION)?.[0] ?? "";
        if (!attachmentTypeAllowed(destination.allowedTypes, extension, contentType)) {
          throw new UploadSkipped(
            "notAllowed",
            `${destinationName} does not accept ${extension || "these"} files (ALLOWED_TYPES under [attachment] in its app.ini)`
          );
        }
        return response;
      };
      // A limit on requests is waited out between tries, outside the
      // download's own time limits, along with everything else that asks
      // this host (#830).
      let refusal: Headers | undefined;
      let download!: Awaited<ReturnType<typeof downloadWithLimits>>;
      for (let waits = 0; ; waits += 1) {
        await rateLimitPauseOver(host);
        if (limitedHosts.has(host)) {
          leaveForNextSync(target, host, upload.url);
          return null;
        }
        refusal = undefined;
        download = await downloadWithLimits(start, { ...DOWNLOAD_LIMITS, maxBytes }, filePath);
        if (!refusal) break;
        const wait = waitAfterRefusal(host, refusal, waits);
        if ("gaveUp" in wait) {
          console.debug(`[Uploads] Not asking ${host} for more files in this run: ${wait.gaveUp}`);
          leaveForNextSync(target, host, upload.url);
          return null;
        }
        await wait.done;
      }
      if (!download.ok) {
        const unavailable = unavailableAt(download.status, from);
        if (unavailable) {
          skip(upload, unavailable.reason, unavailable.words);
        } else {
          const why = downloadFailure(download.status, from);
          const code = download.status >= 500 ? "source-5xx" : `source-${download.status}`;
          failed(target, code, why, `Could not download ${upload.url}: ${why}`, upload.url);
        }
        return null;
      }

      const assetsUrl =
        target.kind === "issue" ? `${base}/issues/${target.number}/assets` : `${base}/issues/comments/${target.id}/assets`;
      body = await multipartFileBody(filePath, { field: "attachment", fileName: name });
      const response = await giteaFetch(`${assetsUrl}?name=${encodeURIComponent(name)}`, {
        method: "POST",
        headers: { ...auth, "Content-Type": body.contentType },
        body: body.body,
        duplex: "half",
      } as RequestInit);
      if (!response.ok) {
        const detail = apiMessage(await response.text().catch(() => ""));
        const why = `${response.status}${detail ? `: ${detail}` : ""}`;
        if (response.status === 413) {
          skip(upload, "tooLarge", `${destinationName} refused it as too large (${why})`);
        } else if (response.status === 422) {
          skip(upload, "notAllowed", `${destinationName} refused this file (${why})`);
        } else {
          failed(
            target,
            response.status >= 500 ? "destination-5xx" : `destination-${response.status}`,
            `${destinationName} did not take the file (${response.status})`,
            `${destinationName} did not take ${name} for ${describeTarget(target)} (${why})`,
            upload.url
          );
        }
        return null;
      }
      const attachment = (await response.json()) as DestinationAttachment;
      counts.copied++;
      counts.bytes += download.size;
      await addAttachmentCopy(source.id, typeof attachment.size === "number" ? attachment.size : download.size);
      console.debug(`[Uploads] Copied ${upload.url} (${formatSize(download.size)}) to ${describeTarget(target)}`);
      return attachment;
    } catch (error) {
      if (error instanceof UploadSkipped) {
        skip(upload, error.reason, error.message);
      } else if (error instanceof DownloadLimitError && error.message.startsWith('Larger than')) {
        skip(upload, "tooLarge", `the file is ${error.message.replace(/^Larger/, "larger")}, the size limit for copies`);
      } else if (error instanceof OutboundUrlError) {
        skip(upload, "gone", `${from} sent the download to an address the app does not fetch from (${error.message})`);
      } else {
        const message = error instanceof Error ? error.message : String(error);
        const why =
          error instanceof DownloadLimitError
            ? `the download from ${from} stalled or took too long`
            : `of an error (${message})`;
        const code = error instanceof DownloadLimitError ? "stalled" : "error";
        failed(target, code, why, `Could not copy ${upload.url}: ${message}`, upload.url);
      }
      return null;
    } finally {
      await body?.close();
      if (tempDir) await rm(tempDir, { recursive: true, force: true }).catch(() => {});
    }
  };

  const rewrite = async (text: string, target: UploadTarget): Promise<string> => {
    const uploads = uploadSource.find(text);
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
        failed(
          target,
          "list",
          `${destinationName} did not list the attachments already there`,
          `Could not list the attachments of ${describeTarget(target)} on ${destinationName}`
        );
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
    // Each failure in a row waits longer before the next try (#701).
    const waits: RetryWaits = { ...pending?.waits };
    const waiting = new Set<string>();
    const seen = { issues: new Set<number>(), comments: new Set<number>() };
    let edited = 0;

    /** The failures of this run that the last try of the same item did not have. */
    const newFailures = () =>
      [...failedItems].flatMap(([key, items]) => {
        const known = new Set(pending?.waits?.[key]?.failures);
        return [...items].filter(([fingerprint]) => !known.has(fingerprint)).map(([, failure]) => failure);
      });

    /** The one line per sync: a warning when something failed that did not before, else info, else debug. */
    const summarize = (pointed = 0, incomplete = false) => {
      const fresh = newFailures();
      const summary = describeUploadCounts(counts, {
        destination: destinationName,
        source: uploadSource.name,
        edited: pointed,
        failures,
        newFailures: fresh,
        limited: new Map([...limitedHosts].map(([host, files]) => [host, files.size])),
        incomplete,
        sizeLimit: sizeLimit === undefined ? undefined : formatSize(sizeLimit),
      });
      if (!summary) console.debug("[Uploads] Nothing new to copy");
      else if (fresh.length > 0 || incomplete) console.warn(`[Uploads] ${summary}`);
      else console.log(`[Uploads] ${summary}`);
    };

    // Only what the mirror wrote is edited: the account of the token it writes with.
    let accountError: { status?: number; message?: string } | undefined;
    const account = await httpGet<{ login?: string }>(`${instance}/api/v1/user`, auth).then(
      ({ data }) => data?.login?.toLowerCase(),
      (error: { status?: number; message?: string }) => {
        accountError = error;
        return undefined;
      }
    );
    if (!account) {
      const scope =
        accountError?.status === 401 || accountError?.status === 403 ? ` The ${destinationName} token needs the read:user scope.` : "";
      const status = accountError?.status;
      const reason = status ? `${status} ${STATUS_CODES[status] ?? ""}`.trim() : accountError?.message;
      warnOnce(
        `account ${instance}`,
        `[Uploads] Could not read which ${destinationName} account the mirror writes with${
          reason ? ` (${reason})` : ""
        }, so uploaded files in new issues and comments are not copied.${scope} Trying again every sync`
      );
      summarize();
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
        failed(
          target,
          "save",
          `${destinationName} did not save the new links`,
          `Could not point ${describeTarget(target)} on ${destinationName} at the copies (${
            error instanceof Error ? error.message : String(error)
          })`
        );
      }
    };
    const relinkIssue = async (issue: SweptIssue) => {
      seen.issues.add(issue.number);
      if (!byMirror(issue) || !MIRRORED_ISSUE_TITLE.test(issue.title ?? "") || uploadSource.find(issue.body).length === 0) {
        return;
      }
      const target: UploadTarget = { kind: "issue", number: issue.number, assets: issue.assets };
      await relink(target, String(issue.body), `${base}/issues/${issue.number}`);
      issue.assets = target.assets;
    };
    const relinkComment = async (comment: SweptComment) => {
      seen.comments.add(comment.id);
      const body = String(comment.body ?? "");
      if (!byMirror(comment) || !MIRRORED_COMMENT.test(body) || uploadSource.find(body).length === 0) return;
      const target: UploadTarget = { kind: "comment", id: comment.id, assets: comment.assets };
      await relink(target, body, `${base}/issues/comments/${comment.id}`);
      comment.assets = target.assets;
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

    // What failed before and has not changed since, so the listings left it
    // out. Left for later while its wait lasts.
    for (const number of pending?.issues ?? []) {
      if (seen.issues.has(number)) continue;
      if (!isRetryDue(waits[`i${number}`], startedAt)) {
        waiting.add(`i${number}`);
        retry.issues.add(number);
        continue;
      }
      const issue = await fetchOne<SweptIssue>(`${base}/issues/${number}`);
      if (issue === undefined) retry.issues.add(number);
      else if (issue) await relinkIssue(issue);
    }
    for (const id of pending?.comments ?? []) {
      if (seen.comments.has(id)) continue;
      if (!isRetryDue(waits[`c${id}`], startedAt)) {
        waiting.add(`c${id}`);
        retry.comments.add(id);
        continue;
      }
      const comment = await fetchOne<SweptComment>(`${base}/issues/comments/${id}`);
      if (comment === undefined) retry.comments.add(id);
      else if (comment) await relinkComment(comment);
    }

    const complete = issues.complete && comments.complete;
    // More left for the next sync than the lists below hold: the time stays
    // where it was, so the next sweep finds the rest in the listings (#830).
    const overflow =
      limitedTargets.size > 0 && Math.max(retry.issues.size, retry.comments.size) > MAX_UPLOAD_RETRIES;
    if (complete && !overflow) state.uploadsCheckedAt = startedAt.toISOString();
    // A sweep that listed everything, the first one, counts the attachments
    // over, the copies it just made included (#785).
    if (complete && !since) await setAttachmentTotals(source.id, countAttachments([...issues.items, ...comments.items]));
    if (retry.issues.size > 0 || retry.comments.size > 0) {
      // Those already on the lists go first: the listings may not bring them back.
      const oldestFirst = (ids: Set<number>, listed: number[] = []) =>
        [...new Set([...listed.filter((id) => ids.has(id)), ...ids])].slice(0, MAX_UPLOAD_RETRIES);
      const issueIds = oldestFirst(retry.issues, pending?.issues);
      const commentIds = oldestFirst(retry.comments, pending?.comments);
      const nextWaits: RetryWaits = {};
      for (const key of [...issueIds.map((n) => `i${n}`), ...commentIds.map((id) => `c${id}`)]) {
        const before = waits[key];
        const found = [...(failedItems.get(key)?.keys() ?? [])];
        if (waiting.has(key) && before) {
          nextWaits[key] = before;
        } else if (limitedTargets.has(key) && found.length === 0) {
          // Not tried, so due again next sync, still knowing what failed before.
          if (before) nextWaits[key] = before;
        } else {
          // An item that was not read, or only in part, keeps what it knew.
          const partly = found.length === 0 || limitedTargets.has(key);
          nextWaits[key] = noteRetryFailure(waits, key, startedAt, [
            ...new Set([...found, ...(partly ? (before?.failures ?? []) : [])]),
          ]);
        }
      }
      const kept = capRetryWaits(nextWaits);
      state.uploadsRetry = { issues: issueIds, comments: commentIds, ...(kept ? { waits: kept } : {}) };
    } else {
      delete state.uploadsRetry;
    }

    summarize(edited, !complete);
  };

  return {
    rewrite,
    sweep,
    get counts() {
      return counts;
    },
  };
}

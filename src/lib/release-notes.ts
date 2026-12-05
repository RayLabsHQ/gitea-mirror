/**
 * Release notes for the What's new dialog. Each release commits its notes
 * to release-notes/vX.Y.Z.md, the same text as its GitHub release, and the
 * build bundles them (release-notes-files.ts), so nothing is fetched.
 *
 * The notes are a small slice of Markdown: `## ` headings over `- ` items,
 * with **bold**, `code`, [links](https://...), #123 and @login inline.
 * Lines outside a list (the backup reminder, the Full changelog link) are
 * left out: the dialog links each release to GitHub instead.
 */
import { compareVersions } from "@/lib/app-version";

const REPOSITORY_URL = "https://github.com/RayLabsHQ/gitea-mirror";

export type Inline =
  | { type: "text"; text: string }
  | { type: "strong"; children: Inline[] }
  | { type: "code"; text: string }
  | { type: "link"; href: string; children: Inline[] };

export interface ReleaseSection {
  title: string;
  items: Inline[][];
}

export interface Release {
  /** Without the leading v, like the app's version. */
  version: string;
  url: string;
  sections: ReleaseSection[];
}

// One pattern per inline form, tried in this order at each position.
const INLINE = /\*\*(.+?)\*\*|`([^`]+)`|\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)|(?<![\w/&])#(\d+)\b|(?<![\w/@.])@([A-Za-z0-9](?:[A-Za-z0-9-]{0,38}))\b/g;

export function parseInline(text: string): Inline[] {
  const out: Inline[] = [];
  let last = 0;
  for (const match of text.matchAll(INLINE)) {
    const index = match.index ?? 0;
    if (index > last) out.push({ type: "text", text: text.slice(last, index) });
    const [, strong, code, linkText, linkHref, ref, login] = match;
    if (strong !== undefined) out.push({ type: "strong", children: parseInline(strong) });
    else if (code !== undefined) out.push({ type: "code", text: code });
    else if (linkText !== undefined) out.push({ type: "link", href: linkHref, children: parseInline(linkText) });
    else if (ref !== undefined) out.push({ type: "link", href: `${REPOSITORY_URL}/issues/${ref}`, children: [{ type: "text", text: `#${ref}` }] });
    else out.push({ type: "link", href: `https://github.com/${login}`, children: [{ type: "text", text: `@${login}` }] });
    last = index + match[0].length;
  }
  if (last < text.length) out.push({ type: "text", text: text.slice(last) });
  return out;
}

export function parseReleaseNotes(version: string, markdown: string): Release {
  const sections: ReleaseSection[] = [];
  let current: ReleaseSection | null = null;
  for (const raw of markdown.split(/\r?\n/)) {
    const line = raw.trim();
    const heading = /^#{2,3}\s+(.+)$/.exec(line);
    if (heading) {
      current = { title: heading[1].trim(), items: [] };
      sections.push(current);
      continue;
    }
    const item = /^[-*]\s+(.+)$/.exec(line);
    if (item && current) current.items.push(parseInline(item[1]));
  }
  return {
    version,
    url: `${REPOSITORY_URL}/releases/tag/v${version}`,
    sections: sections.filter((section) => section.items.length > 0),
  };
}

/**
 * The bundled notes files, newest first. Keys are the file paths, like
 * "/release-notes/v3.66.1.md"; other names are ignored.
 */
export function loadReleases(files: Record<string, string>): Release[] {
  const releases: Release[] = [];
  for (const [path, markdown] of Object.entries(files)) {
    const version = /\/v?(\d+\.\d+\.\d+)\.md$/.exec(path)?.[1];
    if (version) releases.push(parseReleaseNotes(version, markdown));
  }
  return releases.sort((a, b) => compareVersions(b.version, a.version));
}

/** How many releases the What's new menu entry shows. */
export const RECENT_RELEASES = 10;

export interface WhatsNew {
  version: string;
  /** Releases this account has not been shown yet, newest first. */
  unseen: Release[];
  /** The latest releases up to the running one, for the menu entry. */
  recent: Release[];
}

/**
 * What to show an account. `lastSeen` is the version it last saw, null for
 * an account from before the dialog existed, which is shown the running
 * version's notes. New accounts start at the version they were made on, so
 * a fresh install shows nothing.
 */
export function whatsNewFor({
  releases,
  current,
  lastSeen,
}: {
  releases: Release[];
  current: string;
  lastSeen: string | null;
}): WhatsNew {
  if (!/^\d+\.\d+\.\d+/.test(current)) return { version: current, unseen: [], recent: [] };
  const upToCurrent = releases.filter((release) => compareVersions(release.version, current) <= 0);
  const unseen =
    lastSeen === null
      ? upToCurrent.filter((release) => compareVersions(release.version, current) === 0)
      : upToCurrent.filter((release) => compareVersions(release.version, lastSeen) > 0);
  return { version: current, unseen, recent: upToCurrent.slice(0, RECENT_RELEASES) };
}

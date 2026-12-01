/**
 * The docs and the use case guides as plain Markdown, for the copy button on
 * each page, the /docs/<page>.md and /use-cases/<page>.md files, and llms.txt.
 *
 * The pages are MDX that is almost plain Markdown already. What changes:
 * - the frontmatter goes, and a Source line with the page's address follows
 *   the title
 * - a light and dark screenshot pair becomes one Markdown image, a figure
 *   becomes its image and an italic caption
 * - site links and image paths become full URLs, so they still work once the
 *   text is pasted somewhere else
 * Code blocks and inline code are left alone.
 */

export const SITE = 'https://gitea-mirror.raylabs.io';

export type MarkdownSection = 'docs' | 'use-cases';

export interface MarkdownPage {
  section: MarkdownSection;
  slug: string;
  title: string;
  description: string;
  /** The page on the site, such as https://gitea-mirror.raylabs.io/docs/sources/ */
  url: string;
  /** The Markdown file's site path, such as /docs/sources.md */
  mdPath: string;
  markdown: string;
}

const sources: Record<MarkdownSection, Record<string, string>> = {
  docs: import.meta.glob('../pages/docs/*.mdx', { query: '?raw', import: 'default', eager: true }),
  'use-cases': import.meta.glob('../pages/use-cases/*.mdx', { query: '?raw', import: 'default', eager: true }),
};

function parseFrontmatter(source: string): { data: Record<string, string>; body: string } {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(source);
  if (!match) return { data: {}, body: source };
  const data: Record<string, string> = {};
  for (const line of match[1].split(/\r?\n/)) {
    const field = /^([A-Za-z][\w-]*):\s*(.*)$/.exec(line);
    if (!field) continue;
    let value = field[2].trim();
    if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
      value = value.slice(1, -1).replace(/\\"/g, '"');
    } else if (value.length >= 2 && value.startsWith("'") && value.endsWith("'")) {
      value = value.slice(1, -1).replace(/''/g, "'");
    }
    data[field[1]] = value;
  }
  return { data, body: source.slice(match[0].length) };
}

function attr(tag: string, name: string): string | undefined {
  const match = new RegExp(`\\s${name}="([^"]*)"`).exec(tag);
  return match?.[1];
}

function absolute(target: string, pageUrl: string): string {
  if (/^[a-z][a-z0-9+.-]*:/i.test(target) || target.startsWith('#')) return target;
  return new URL(target, pageUrl).href;
}

/** The image a tag shows, or nothing for the dark twin of a light screenshot. */
function imageOf(tag: string, pageUrl: string): string | undefined {
  const className = attr(tag, 'class') ?? '';
  if (/(^|\s)dark:block(\s|$)/.test(className)) return undefined;
  const src = attr(tag, 'src');
  if (!src) return undefined;
  const alt = (attr(tag, 'alt') ?? '').replace(/\s+/g, ' ').trim();
  return `![${alt}](${absolute(src, pageUrl)})`;
}

function convertProse(text: string, pageUrl: string): string {
  let out = text.replace(/<figure\b[^>]*>([\s\S]*?)<\/figure>/g, (_whole, inner: string) => {
    const images = [...inner.matchAll(/<img\b[\s\S]*?\/?>/g)]
      .map((m) => imageOf(m[0], pageUrl))
      .filter((image): image is string => Boolean(image));
    const caption = /<figcaption\b[^>]*>([\s\S]*?)<\/figcaption>/.exec(inner)?.[1].replace(/\s+/g, ' ').trim();
    return [...images, caption ? `*${caption}*` : ''].filter(Boolean).join('\n\n');
  });
  // a dark twin on its own line goes with its line
  out = out.replace(/^[ \t]*(<img\b[\s\S]*?\/?>)[ \t]*(\r?\n|$)/gm, (whole, tag: string, newline: string) => {
    const image = imageOf(tag, pageUrl);
    return image ? `${image}${newline}` : '';
  });
  out = out.replace(/<img\b[\s\S]*?\/?>/g, (tag) => imageOf(tag, pageUrl) ?? '');

  // links and images, outside inline code spans
  return out
    .split(/(`+[^`]*?`+)/)
    .map((part, i) =>
      i % 2 === 1
        ? part
        : part.replace(/(\]\()([^)\s]+)((?:\s+"[^"]*")?\))/g, (_whole, open: string, target: string, close: string) => {
            return `${open}${absolute(target, pageUrl)}${close}`;
          }),
    )
    .join('');
}

export function toMarkdown(body: string, pageUrl: string): string {
  const lines = body.split(/\r?\n/);
  const out: string[] = [];
  let prose: string[] = [];
  let fence: string | undefined;

  const flush = () => {
    if (prose.length) out.push(convertProse(prose.join('\n'), pageUrl));
    prose = [];
  };

  for (const line of lines) {
    const marker = /^\s*(`{3,}|~{3,})/.exec(line)?.[1];
    if (fence) {
      out.push(line);
      if (marker && marker[0] === fence[0] && marker.length >= fence.length && line.trim() === marker) fence = undefined;
      continue;
    }
    if (marker) {
      flush();
      fence = marker;
      out.push(line);
      continue;
    }
    prose.push(line);
  }
  flush();

  let markdown = out.join('\n');
  // say where it came from, under the title
  let titled = false;
  markdown = markdown.replace(/^# .+$/m, (heading) => {
    titled = true;
    return `${heading}\n\nSource: ${pageUrl}`;
  });
  if (!titled) markdown = `Source: ${pageUrl}\n\n${markdown}`;
  return `${markdown.replace(/\n{3,}/g, '\n\n').trim()}\n`;
}

function load(section: MarkdownSection): MarkdownPage[] {
  return Object.entries(sources[section])
    .map(([file, source]) => {
      const slug = file.split('/').pop()!.replace(/\.mdx$/, '');
      return { file, slug, source };
    })
    .filter(({ slug }) => slug !== 'index')
    .map(({ slug, source }) => {
      const { data, body } = parseFrontmatter(source);
      const url = `${SITE}/${section}/${slug}/`;
      return {
        section,
        slug,
        title: data.title ?? slug,
        description: data.description ?? '',
        url,
        mdPath: `/${section}/${slug}.md`,
        markdown: toMarkdown(body, url),
      };
    })
    .sort((a, b) => a.slug.localeCompare(b.slug));
}

export const markdownPages: MarkdownPage[] = [...load('docs'), ...load('use-cases')];

/** The Markdown file for a page's path (/docs/sources/ gives /docs/sources.md). */
export function markdownPathFor(pathname: string): string | undefined {
  const clean = pathname.replace(/\/+$/, '');
  return markdownPages.find((page) => `/${page.section}/${page.slug}` === clean)?.mdPath;
}

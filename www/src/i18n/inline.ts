/**
 * The few inline marks the site's texts use, so a translated sentence keeps
 * its link or code where its own word order puts it:
 * [label](href), `code`, **strong**, and <a href="...">label</a>.
 * Plain module: the React islands use it too.
 */
export type InlineToken =
  | { kind: 'text'; text: string }
  | { kind: 'code'; text: string }
  | { kind: 'strong'; text: string }
  | { kind: 'link'; text: string; href: string };

const MARKS = /\[([^\]]+)\]\(([^)\s]+)\)|<a\s[^>]*?href="([^"]+)"[^>]*>([\s\S]*?)<\/a>|`([^`]+)`|\*\*([^*]+)\*\*/g;

export function parseInline(text: string): InlineToken[] {
  const tokens: InlineToken[] = [];
  let last = 0;
  for (const match of text.matchAll(MARKS)) {
    if (match.index > last) tokens.push({ kind: 'text', text: text.slice(last, match.index) });
    if (match[1] !== undefined) tokens.push({ kind: 'link', text: match[1], href: match[2] });
    else if (match[3] !== undefined) tokens.push({ kind: 'link', text: match[4].replace(/<[^>]*>/g, ''), href: match[3] });
    else if (match[5] !== undefined) tokens.push({ kind: 'code', text: match[5] });
    else tokens.push({ kind: 'strong', text: match[6] });
    last = match.index + match[0].length;
  }
  if (last < text.length) tokens.push({ kind: 'text', text: text.slice(last) });
  return tokens;
}

/** The text without its marks: what a reader sees. */
export function plainText(text: string): string {
  return parseInline(text)
    .map((token) => token.text)
    .join('');
}

export function escapeHtml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

export const isExternal = (href: string) => /^[a-z][a-z0-9+.-]*:/i.test(href);

interface HtmlOptions {
  /** Classes for each mark. */
  link?: string;
  code?: string;
  strong?: string;
  /** Rewrites site links, to point them at the page's language. */
  href?: (href: string) => string;
  /** Whether links to other sites open in a new tab; they do unless this is false. */
  newTab?: boolean;
}

/** The text as HTML, for set:html. */
export function inlineHtml(text: string, options: HtmlOptions = {}): string {
  const cls = (name?: string) => (name ? ` class="${escapeHtml(name)}"` : '');
  return parseInline(text)
    .map((token) => {
      const inner = escapeHtml(token.text);
      switch (token.kind) {
        case 'text':
          return inner;
        case 'code':
          return `<code${cls(options.code)}>${inner}</code>`;
        case 'strong':
          return `<strong${cls(options.strong)}>${inner}</strong>`;
        case 'link': {
          if (!/^(\/|#|https?:\/\/)/.test(token.href)) return inner; // only site paths and web links
          const external = isExternal(token.href);
          const href = external ? token.href : (options.href?.(token.href) ?? token.href);
          const target = external && options.newTab !== false ? ' target="_blank" rel="noopener noreferrer"' : '';
          return `<a href="${escapeHtml(href)}"${cls(options.link)}${target}>${inner}</a>`;
        }
      }
    })
    .join('');
}

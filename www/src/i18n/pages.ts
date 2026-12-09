/**
 * Which pages exist in which language, for the language picker, the hreflang
 * links and the links inside translated pages. Build time only: the islands
 * get the results as props.
 */
import { DEFAULT_LANG, LANGS, LANG_INFO, SITE_URL, normalizePath, pathIn, splitPath, type Lang } from './locales';

// Only the file names are used; the raw text is never loaded.
const files = Object.keys(import.meta.glob('/src/pages/**/*.{astro,mdx,md}', { query: '?raw', import: 'default' }));

const pages = new Set(
  files.flatMap((file) => {
    const path = file.replace(/^\/src\/pages/, '').replace(/\.(astro|mdx|md)$/, '').replace(/(^|\/)index$/, '/');
    return path.includes('[') || path === '/404' ? [] : [normalizePath(path)];
  }),
);

export function pageExists(path: string): boolean {
  return pages.has(normalizePath(path));
}

/** The same page in another language, when that translation exists. */
export function counterpart(pathname: string, lang: Lang): string | undefined {
  const target = pathIn(lang, splitPath(pathname).path);
  return pageExists(target) ? target : undefined;
}

export interface LanguageLink {
  lang: Lang;
  name: string;
  href: string;
  current: boolean;
}

/** Where the picker sends a reader: the same page in that language, or else that language's home page. */
export function languageLinks(pathname: string, current: Lang): LanguageLink[] {
  return LANGS.map((lang) => ({
    lang,
    name: LANG_INFO[lang].name,
    href: counterpart(pathname, lang) ?? pathIn(lang, '/'),
    current: lang === current,
  }));
}

/** Every language a page exists in, as full URLs, when it exists in more than one. */
export function alternates(pathname: string): { lang: Lang; href: string }[] {
  const found = LANGS.flatMap((lang) => {
    const path = counterpart(pathname, lang);
    return path ? [{ lang, href: `${SITE_URL}${path}` }] : [];
  });
  return found.length > 1 ? found : [];
}

/**
 * A site link on a page in `lang`. The links are written in English
 * (/use-cases/x/, /#install); those with a translation point at it, the rest
 * (the docs, a guide not translated yet) stay English.
 */
export function localizeHref(lang: Lang, href: string): string {
  if (lang === DEFAULT_LANG || !href.startsWith('/') || href.startsWith('//')) return href;
  const [path, hash] = href.split('#', 2);
  const target = pathIn(lang, normalizePath(path));
  if (!pageExists(target)) return href;
  return hash === undefined ? target : `${target}#${hash}`;
}

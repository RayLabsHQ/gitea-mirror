/**
 * The site's languages. English lives at the root; every other language under
 * its own prefix (/de/, /zh-cn/). Only the home page and the use case guides
 * are translated; the docs and the comparison pages stay English.
 *
 * The values are the app's (src/i18n/config.ts in the parent directory), so a
 * page's `lang` frontmatter reads the same as the app's locale names.
 */
export const LANGS = ['en', 'zh-CN', 'de', 'fr', 'es', 'ru', 'pt-BR'] as const;

export type Lang = (typeof LANGS)[number];

export const DEFAULT_LANG: Lang = 'en';

export const SITE_URL = 'https://gitea-mirror.raylabs.io';

interface LangInfo {
  /** The path prefix, empty for English. */
  prefix: string;
  /** The language's name in itself, for the picker. */
  name: string;
  /** Open Graph's locale form. */
  ogLocale: string;
  /** What goes between two sentences: a space, or nothing in Chinese. */
  sentenceGap: string;
}

export const LANG_INFO: Record<Lang, LangInfo> = {
  en: { prefix: '', name: 'English', ogLocale: 'en_US', sentenceGap: ' ' },
  'zh-CN': { prefix: 'zh-cn', name: '简体中文', ogLocale: 'zh_CN', sentenceGap: '' },
  de: { prefix: 'de', name: 'Deutsch', ogLocale: 'de_DE', sentenceGap: ' ' },
  fr: { prefix: 'fr', name: 'Français', ogLocale: 'fr_FR', sentenceGap: ' ' },
  es: { prefix: 'es', name: 'Español', ogLocale: 'es_ES', sentenceGap: ' ' },
  ru: { prefix: 'ru', name: 'Русский', ogLocale: 'ru_RU', sentenceGap: ' ' },
  'pt-BR': { prefix: 'pt-br', name: 'Português (Brasil)', ogLocale: 'pt_BR', sentenceGap: ' ' },
};

/** The prefixes of the translated languages, for the sitemap and the link checker. */
export const PREFIXES = LANGS.map((lang) => LANG_INFO[lang].prefix).filter(Boolean);

/**
 * A page's language from its `lang` frontmatter or prop. Nothing means English;
 * a value that is not one of ours fails the build rather than render a page in
 * the wrong language.
 */
export function toLang(value: unknown): Lang {
  if (value === undefined || value === null || value === '') return DEFAULT_LANG;
  const wanted = String(value).toLowerCase();
  const lang = LANGS.find((l) => l.toLowerCase() === wanted);
  if (!lang) throw new Error(`Unknown page language "${value}"; use one of ${LANGS.join(', ')}`);
  return lang;
}

/** The language a site path belongs to, and the path without its prefix. */
export function splitPath(pathname: string): { lang: Lang; path: string } {
  const path = normalizePath(pathname);
  for (const lang of LANGS) {
    const { prefix } = LANG_INFO[lang];
    if (prefix && (path === `/${prefix}/` || path.startsWith(`/${prefix}/`))) {
      return { lang, path: path.slice(prefix.length + 1) };
    }
  }
  return { lang: DEFAULT_LANG, path };
}

/** An English site path in a language: /use-cases/ becomes /de/use-cases/. */
export function pathIn(lang: Lang, path: string): string {
  const { prefix } = LANG_INFO[lang];
  return prefix ? `/${prefix}${path}` : path;
}

/** A path with one trailing slash, the form the build writes (/de/use-cases/x/). */
export function normalizePath(pathname: string): string {
  const path = pathname.replace(/\/index\.html$/, '/').replace(/\.html$/, '');
  return path.endsWith('/') ? path : `${path}/`;
}

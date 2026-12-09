import { DEFAULT_LANG, type Lang } from '../locales';
import en, { type SiteText } from './en';

// One file per language beside this one. A language without a file, or a file
// that lacks a text, falls back to English instead of breaking the build.
const files = import.meta.glob<{ default: SiteText }>(['./*.ts', '!./index.ts', '!./en.ts'], { eager: true });

const byLang = new Map<string, SiteText>(
  Object.entries(files).map(([file, mod]) => [file.replace(/^\.\/|\.ts$/g, ''), mod.default]),
);

function fill<T>(base: T, over: unknown): T {
  if (over === undefined || over === null) return base;
  if (Array.isArray(base)) return (Array.isArray(over) && over.length === base.length ? over : base) as T;
  if (typeof base === 'object' && base !== null) {
    if (typeof over !== 'object') return base;
    const out: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(base)) out[key] = fill(value, (over as Record<string, unknown>)[key]);
    return out as T;
  }
  return (typeof over === typeof base ? over : base) as T;
}

const cache = new Map<Lang, SiteText>();

/** The site's text in a language, English where it has none. */
export function siteText(lang: Lang): SiteText {
  if (lang === DEFAULT_LANG) return en;
  let text = cache.get(lang);
  if (!text) {
    text = fill(en, byLang.get(lang));
    cache.set(lang, text);
  }
  return text;
}

/** Fills {name} placeholders. */
export function format(text: string, values: Record<string, string | number>): string {
  return text.replace(/\{(\w+)\}/g, (whole, name: string) => (name in values ? String(values[name]) : whole));
}

export type { SiteText };

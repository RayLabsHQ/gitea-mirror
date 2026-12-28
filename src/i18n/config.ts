/**
 * Languages of the interface.
 *
 * Only the interface is translated. Server logs, API error messages and the
 * activity log stay in English: they are pasted into issues and searched for.
 */
export const LOCALES = ["en", "zh-CN", "de", "fr", "es", "ru", "pt-BR", "ar"] as const;

export type Locale = (typeof LOCALES)[number];

export const DEFAULT_LOCALE: Locale = "en";

/** Cookie that holds the reader's choice. Without it the browser's languages decide. */
export const LOCALE_COOKIE = "gm-locale";

/** Each language's name in itself, for the language picker. */
export const LOCALE_NAMES: Record<Locale, string> = {
  en: "English",
  "zh-CN": "简体中文",
  de: "Deutsch",
  fr: "Français",
  es: "Español",
  ru: "Русский",
  "pt-BR": "Português (Brasil)",
  ar: "العربية",
};

export function isLocale(value: unknown): value is Locale {
  return typeof value === "string" && (LOCALES as readonly string[]).includes(value);
}

const languageOf = (tag: string) => tag.toLowerCase().split("-")[0];

/**
 * The supported locale closest to a language tag: the exact tag, then the
 * same language (zh-TW reads zh-CN, pt-PT reads pt-BR, de-AT reads de).
 */
export function matchLocale(tag: string): Locale | null {
  const wanted = tag.trim().toLowerCase();
  if (!wanted) return null;
  const exact = LOCALES.find((locale) => locale.toLowerCase() === wanted);
  if (exact) return exact;
  const language = languageOf(wanted);
  return LOCALES.find((locale) => languageOf(locale) === language) ?? null;
}

/** Languages written right to left, by any tag of theirs (ar, ar-SA). */
export function isRtl(tag: string | undefined): boolean {
  return tag !== undefined && languageOf(tag.toLowerCase()) === "ar";
}

/** Accept-Language tags by preference, highest first. */
export function parseAcceptLanguage(header: string): string[] {
  return header
    .split(",")
    .map((part, index) => {
      const [tag = "", ...params] = part.trim().split(";");
      const q = params.map((param) => param.trim()).find((param) => param.startsWith("q="));
      const quality = q === undefined ? 1 : Number(q.slice(2));
      return { tag: tag.trim(), quality: Number.isFinite(quality) ? quality : 0, index };
    })
    .filter((entry) => entry.tag && entry.tag !== "*" && entry.quality > 0)
    .sort((a, b) => b.quality - a.quality || a.index - b.index)
    .map((entry) => entry.tag);
}

/** The reader's locale: their saved choice, then their browser's languages, then English. */
export function resolveLocale({
  cookie,
  acceptLanguage,
}: {
  cookie?: string | null;
  acceptLanguage?: string | null;
}): Locale {
  if (isLocale(cookie)) return cookie;
  for (const tag of parseAcceptLanguage(acceptLanguage ?? "")) {
    const match = matchLocale(tag);
    if (match) return match;
  }
  return DEFAULT_LOCALE;
}

/** Save the reader's choice for a year; the page reloads to render in it. */
export function localeCookie(locale: Locale): string {
  return `${LOCALE_COOKIE}=${encodeURIComponent(locale)}; Path=/; Max-Age=31536000; SameSite=Lax`;
}

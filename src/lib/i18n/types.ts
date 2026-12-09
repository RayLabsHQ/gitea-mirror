export const SUPPORTED_LOCALES = ["en", "zh-CN", "zh-TW"] as const;

export type Locale = (typeof SUPPORTED_LOCALES)[number];

export const DEFAULT_LOCALE: Locale = "en";

export interface LocaleMeta {
  /** Native display name shown in the language menu. */
  native: string;
  /** Short label shown on the compact switcher trigger. */
  short: string;
  /** BCP 47 tag written to <html lang="..."> and passed to Intl APIs. */
  htmlLang: string;
}

export const LOCALE_LABELS: Record<Locale, LocaleMeta> = {
  en: {
    native: "English",
    short: "EN",
    htmlLang: "en",
  },
  "zh-CN": {
    native: "简体中文",
    short: "简中",
    htmlLang: "zh-CN",
  },
  "zh-TW": {
    native: "繁體中文",
    short: "繁中",
    htmlLang: "zh-TW",
  },
};

export type TranslationParams = Record<string, string | number | null | undefined>;

/**
 * Replace `{key}` placeholders in a translation template. Missing keys stay
 * intact so a typo is easy to spot during development.
 */
export function formatMessage(template: string, params?: TranslationParams): string {
  if (!params) return template;
  return template.replace(/\{([a-zA-Z0-9_]+)\}/g, (match, key: string) => {
    const value = params[key];
    return value === undefined || value === null ? match : String(value);
  });
}

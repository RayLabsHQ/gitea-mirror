/**
 * Client-side locale persistence and subscription store.
 *
 * Follows the same pattern as src/lib/utils/time-format.ts: persisted in
 * localStorage, synced across tabs via the native "storage" event, and
 * consumable by React via useSyncExternalStore without extra providers.
 */
import { DEFAULT_LOCALE, LOCALE_LABELS, SUPPORTED_LOCALES, type Locale } from "./types";

export const LOCALE_STORAGE_KEY = "gitea-mirror:locale";
export const LOCALE_CHANGE_EVENT = "gitea-mirror:locale-change";

export function isLocale(value: unknown): value is Locale {
  return typeof value === "string" && (SUPPORTED_LOCALES as readonly string[]).includes(value);
}

/**
 * Map a browser language list (such as navigator.languages) onto one of the
 * supported locales. Traditional Chinese regions/scripts map to zh-TW, other
 * Chinese tags map to zh-CN, and everything else falls back to en.
 */
export function resolveBrowserLocale(
  candidates?: string | readonly string[] | null
): Locale {
  const rawList =
    candidates === undefined
      ? typeof navigator !== "undefined"
        ? navigator.languages?.length
          ? navigator.languages
          : navigator.language
            ? [navigator.language]
            : []
        : []
      : typeof candidates === "string"
        ? [candidates]
        : candidates ?? [];

  for (const raw of rawList) {
    if (typeof raw !== "string") continue;
    const tag = raw.trim().toLowerCase().replace(/_/g, "-");
    if (!tag) continue;
    if (tag === "zh-tw" || tag === "zh-hk" || tag === "zh-mo" || tag.startsWith("zh-hant")) {
      return "zh-TW";
    }
    if (tag === "zh" || tag.startsWith("zh-")) {
      return "zh-CN";
    }
    if (tag === "en" || tag.startsWith("en-")) {
      return "en";
    }
  }

  return DEFAULT_LOCALE;
}

/**
 * Read the active locale: stored preference first, then browser language on
 * the client, falling back to English on the server and in tests.
 */
export function getLocale(): Locale {
  if (typeof localStorage !== "undefined") {
    try {
      const stored = localStorage.getItem(LOCALE_STORAGE_KEY);
      if (isLocale(stored)) return stored;
    } catch {
      // Storage may be unavailable in private mode; fall through to detection.
    }
  }
  return resolveBrowserLocale();
}

export function syncDocumentLanguage(locale: Locale): void {
  if (typeof document !== "undefined" && document.documentElement) {
    document.documentElement.lang = LOCALE_LABELS[locale].htmlLang;
  }
}

/** Persist the selected locale, update <html lang>, and notify all listeners. */
export function setLocale(locale: Locale): void {
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.setItem(LOCALE_STORAGE_KEY, locale);
    }
  } catch {
    // Best-effort persistence; still notify listeners in this tab.
  }
  syncDocumentLanguage(locale);
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent(LOCALE_CHANGE_EVENT, { detail: locale }));
  }
}

/** Subscribe to locale changes (same tab + other tabs). */
export function subscribeToLocaleChange(callback: () => void): () => void {
  if (typeof window === "undefined") return () => {};
  const onCustom = () => callback();
  const onStorage = (event: StorageEvent) => {
    if (event.key === LOCALE_STORAGE_KEY) callback();
  };
  window.addEventListener(LOCALE_CHANGE_EVENT, onCustom);
  window.addEventListener("storage", onStorage);
  return () => {
    window.removeEventListener(LOCALE_CHANGE_EVENT, onCustom);
    window.removeEventListener("storage", onStorage);
  };
}

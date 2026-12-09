import { useCallback, useEffect, useSyncExternalStore } from "react";
import {
  DEFAULT_LOCALE,
  LOCALE_LABELS,
  SUPPORTED_LOCALES,
  getLocale,
  setLocale as persistLocale,
  subscribeToLocaleChange,
  syncDocumentLanguage,
  translate,
  type Locale,
  type MessageKey,
  type TranslationParams,
} from "@/lib/i18n";

const getServerSnapshot = (): Locale => DEFAULT_LOCALE;

/**
 * React hook for reading and changing the UI language.
 *
 * Uses useSyncExternalStore so SPA navigation and standalone pages (login,
 * signup, 404) stay synchronized without requiring a dedicated context wrapper.
 */
export function useI18n() {
  const locale = useSyncExternalStore(
    subscribeToLocaleChange,
    getLocale,
    getServerSnapshot
  );

  useEffect(() => {
    syncDocumentLanguage(locale);
  }, [locale]);

  const setLocale = useCallback((next: Locale) => {
    persistLocale(next);
  }, []);

  const t = useCallback(
    (key: MessageKey, params?: TranslationParams) => translate(locale, key, params),
    [locale]
  );

  return {
    locale,
    setLocale,
    t,
    locales: SUPPORTED_LOCALES,
    localeLabels: LOCALE_LABELS,
  };
}

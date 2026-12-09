/**
 * The locale dates and numbers are formatted in, outside React.
 *
 * I18nProvider sets it from the interface language. When the browser speaks
 * the same language its own tag wins, so English with an en-GB browser still
 * gets day-first dates and German with de-AT keeps Austrian month names.
 * Only the browser formats dates: the server renders the loading screen,
 * which shows none, so this module-level value is never shared between
 * requests.
 */
let interfaceLocale: string | undefined;
let neverText = "Never";

/** Called by I18nProvider in the browser; the server keeps the defaults. */
export function setFormatLocale(locale: string | undefined, never?: string): void {
  if (typeof window === "undefined") return;
  interfaceLocale = locale;
  if (never) neverText = never;
}

/** What a missing date reads as ("Never"), in the interface language. */
export function neverLabel(): string {
  return neverText;
}

export function formatLocale(): string | undefined {
  if (!interfaceLocale) return undefined;
  const browser = typeof navigator === "undefined" ? undefined : navigator.language;
  if (browser && browser.toLowerCase().split("-")[0] === interfaceLocale.toLowerCase().split("-")[0]) {
    return browser;
  }
  return interfaceLocale;
}

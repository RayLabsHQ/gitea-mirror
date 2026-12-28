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

/** For scripts/site-screens.tsx, which renders the interface one language at a time. */
export function setServerFormatLocale(locale: string, never: string): void {
  interfaceLocale = locale;
  neverText = never;
}

/** What a missing date reads as ("Never"), in the interface language. */
export function neverLabel(): string {
  return neverText;
}

/**
 * The browser's own language tag, if Intl takes it. Chrome on Linux started
 * with LANG=C says "en-US@posix", and formatting with that throws.
 */
export function browserLocale(): string | undefined {
  if (typeof window === "undefined") return undefined;
  try {
    return Intl.getCanonicalLocales(navigator.language)[0];
  } catch {
    return undefined;
  }
}

export function formatLocale(): string | undefined {
  if (!interfaceLocale) return undefined;
  const browser = browserLocale();
  const tag =
    browser && browser.toLowerCase().split("-")[0] === interfaceLocale.toLowerCase().split("-")[0]
      ? browser
      : interfaceLocale;
  // Arabic keeps Western digits and the Gregorian calendar (ar-SA can default to Arabic-Indic digits and Hijri dates).
  if (tag.toLowerCase().split("-")[0] !== "ar") return tag;
  return new Intl.Locale(tag, { calendar: "gregory", numberingSystem: "latn" }).toString();
}

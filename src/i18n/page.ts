import type { AstroGlobal } from "astro";
import { createTranslator } from "use-intl/core";
import { isRtl, LOCALE_COOKIE, resolveLocale } from "./config";
import { getMessages, type Messages, type Namespace } from "./messages";

/**
 * The reader's locale and messages for an Astro page, plus a translator for
 * the text the page renders itself (its <title>). Pass `locale` and
 * `messages` to the page's island.
 */
export function pageI18n(Astro: AstroGlobal, namespaces?: readonly Namespace[]) {
  const locale = resolveLocale({
    cookie: Astro.cookies.get(LOCALE_COOKIE)?.value,
    acceptLanguage: Astro.request.headers.get("accept-language"),
  });
  // The page differs by language, so a cache in front must not mix them up.
  Astro.response.headers.append("Vary", "Accept-Language, Cookie");
  const messages = getMessages(locale, namespaces);
  const t = createTranslator({ locale, messages: getMessages(locale, ["titles"]) as Messages, namespace: "titles" });
  const dir = isRtl(locale) ? "rtl" : "ltr";
  return { locale, dir, messages, t } as const;
}

import { DirectionProvider } from "@radix-ui/react-direction";
import type { ReactNode } from "react";
import { IntlErrorCode, IntlProvider, type IntlError } from "use-intl";
import { isRtl, type Locale } from "./config";
import { setFormatLocale } from "./format-locale";
import type { Messages } from "./messages";

function onError(error: IntlError) {
  // Dates are formatted with the browser's time zone on purpose.
  if (error.code === IntlErrorCode.ENVIRONMENT_FALLBACK) return;
  console.warn(`[i18n] ${error.message}`);
}

/** A key missing from English too is a bug; show the key so it is easy to find. */
function getMessageFallback({ namespace, key }: { namespace?: string; key: string }) {
  return namespace ? `${namespace}.${key}` : key;
}

/** Wraps every island: the page passes the reader's locale and its messages. */
export function I18nProvider({
  locale,
  messages,
  children,
}: {
  locale: Locale;
  messages: Messages;
  children: ReactNode;
}) {
  setFormatLocale(locale, messages.common?.never);
  return (
    <IntlProvider
      locale={locale}
      messages={messages}
      onError={onError}
      getMessageFallback={getMessageFallback}
    >
      {/* Menus, tabs and sliders ask Radix which way the page runs. */}
      <DirectionProvider dir={isRtl(locale) ? "rtl" : "ltr"}>{children}</DirectionProvider>
    </IntlProvider>
  );
}

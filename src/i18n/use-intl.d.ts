import type { Locale } from "./config";
import type en from "./messages/en.json";

// Type-checks every t("...") key and its arguments against the English catalog.
declare module "use-intl" {
  interface AppConfig {
    Locale: Locale;
    Messages: typeof en;
  }
}

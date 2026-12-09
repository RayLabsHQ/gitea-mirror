import { en, type MessageKey } from "./messages/en";
import { zhCN } from "./messages/zh-CN";
import { zhTW } from "./messages/zh-TW";
import { getLocale } from "./store";
import {
  DEFAULT_LOCALE,
  formatMessage,
  type Locale,
  type TranslationParams,
} from "./types";

export * from "./types";
export * from "./store";
export type { MessageKey };

export const MESSAGES: Record<Locale, Record<MessageKey, string>> = {
  en,
  "zh-CN": zhCN,
  "zh-TW": zhTW,
};

export function translate(
  locale: Locale,
  key: MessageKey,
  params?: TranslationParams
): string {
  const catalog = MESSAGES[locale] ?? MESSAGES[DEFAULT_LOCALE];
  const template = catalog[key] ?? MESSAGES[DEFAULT_LOCALE][key] ?? key;
  return formatMessage(template, params);
}

/** Translate using the currently active locale. */
export function t(key: MessageKey, params?: TranslationParams): string {
  return translate(getLocale(), key, params);
}

const STATUS_KEY_MAP: Record<string, MessageKey> = {
  imported: "status.imported",
  mirroring: "status.mirroring",
  mirrored: "status.mirrored",
  syncing: "status.syncing",
  synced: "status.synced",
  failed: "status.failed",
  archived: "status.archived",
  ignored: "status.ignored",
  warning: "status.warning",
  pending: "status.pending",
  held: "status.held",
};

/** Translate a repository, organization, or activity status value. */
export function translateStatus(status: string, locale: Locale = getLocale()): string {
  const key = STATUS_KEY_MAP[status.toLowerCase()];
  if (key) return translate(locale, key);
  return status.charAt(0).toUpperCase() + status.slice(1);
}

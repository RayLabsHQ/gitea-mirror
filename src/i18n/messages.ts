/**
 * Message catalogs, one JSON file per locale in ./messages. English is the
 * source; every other file has the same keys (messages.test.ts checks).
 *
 * Imported by Astro pages on the server only. A page hands its island the
 * reader's locale alone, so the browser never downloads the other languages.
 */
import { DEFAULT_LOCALE, type Locale } from "./config";
import ar from "./messages/ar.json";
import de from "./messages/de.json";
import en from "./messages/en.json";
import es from "./messages/es.json";
import fr from "./messages/fr.json";
import ptBR from "./messages/pt-BR.json";
import ru from "./messages/ru.json";
import zhCN from "./messages/zh-CN.json";

export type Messages = typeof en;
export type Namespace = keyof Messages;

export const CATALOGS: Record<Locale, unknown> = {
  en,
  "zh-CN": zhCN,
  de,
  fr,
  es,
  ru,
  "pt-BR": ptBR,
  ar,
};

type Tree = { [key: string]: string | Tree };

const isTree = (value: unknown): value is Tree =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** English with the locale's messages on top, so a gap shows English, never a key. */
function withFallback(base: Tree, overlay: unknown): Tree {
  if (!isTree(overlay)) return base;
  const merged: Tree = {};
  for (const [key, value] of Object.entries(base)) {
    const translated = overlay[key];
    if (isTree(value)) merged[key] = withFallback(value, translated);
    else merged[key] = typeof translated === "string" && translated.trim() ? translated : value;
  }
  return merged;
}

/** A locale's messages, optionally only some namespaces, with English filling gaps. */
export function getMessages(locale: Locale, namespaces?: readonly Namespace[]): Messages {
  const full = (locale === DEFAULT_LOCALE ? en : withFallback(en as Tree, CATALOGS[locale])) as Messages;
  if (!namespaces) return full;
  const picked: Partial<Messages> = {};
  for (const namespace of namespaces) (picked as Record<string, unknown>)[namespace] = full[namespace];
  return picked as Messages;
}

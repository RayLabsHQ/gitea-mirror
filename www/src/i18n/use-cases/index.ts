/**
 * The use case index in other languages: the texts come from
 * ./<prefix>.ts (zh-cn.ts, de.ts, ...), one file per language. A language
 * without a file, or a text a file lacks, shows the English one.
 */
import { LANGS, LANG_INFO, type Lang } from '../locales';
import { parseInline, plainText } from '../inline';
import type { UseCaseTranslations } from './types';

const files = import.meta.glob<{ default: UseCaseTranslations }>(['./*.ts', '!./index.ts', '!./types.ts'], {
  eager: true,
});

const byLang = new Map<Lang, UseCaseTranslations>();
for (const [file, mod] of Object.entries(files)) {
  const prefix = file.replace(/^\.\/|\.ts$/g, '');
  const lang = LANGS.find((l) => LANG_INFO[l].prefix === prefix);
  if (lang && mod.default) byLang.set(lang, mod.default);
}

export function useCaseTranslations(lang: Lang): UseCaseTranslations | undefined {
  return byLang.get(lang);
}

const normalize = (text: string) => plainText(text).replace(/\s+/g, ' ').trim();
const hasLink = (text: string) => parseInline(text).some((token) => token.kind === 'link');

/**
 * A text of use-cases/index.mdx in a language. `english` is the text as the
 * page shows it, links as [label](href). The file may key it with or without
 * the link, as a whole paragraph or sentence by sentence; the translation
 * keeps its links as [label](href) or <a href>. A sentence whose translation
 * lost its link becomes the link.
 */
export function indexText(lang: Lang, english: string): string {
  const texts = byLang.get(lang)?.text;
  if (!texts) return english;
  const found = new Map(Object.entries(texts).map(([key, value]) => [normalize(key), value]));

  const translate = (source: string) => {
    const value = found.get(normalize(source));
    if (!value) return undefined;
    if (hasLink(value) || !hasLink(source)) return value;
    const links = parseInline(source).filter((token) => token.kind === 'link');
    const single = links.length === 1 && !/[.?!]\s+\S/.test(normalize(source));
    return single && links[0].kind === 'link' ? `[${value}](${links[0].href})` : value;
  };

  const whole = translate(english);
  if (whole) return whole;

  const sentences = english.split(/(?<=[.?!])\s+(?=\S)/);
  if (sentences.length < 2 || !sentences.some((sentence) => found.has(normalize(sentence)))) return english;
  return sentences.map((sentence) => translate(sentence) ?? sentence).join(LANG_INFO[lang].sentenceGap);
}

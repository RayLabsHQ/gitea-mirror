import { describe, expect, test } from "bun:test";
import { parse, TYPE, type MessageFormatElement } from "@formatjs/icu-messageformat-parser";
import { LOCALES, type Locale } from "./config";
import { CATALOGS, getMessages } from "./messages";

type Tree = { [key: string]: string | Tree };

function flatten(tree: Tree, prefix = ""): Map<string, string> {
  const out = new Map<string, string>();
  for (const [key, value] of Object.entries(tree)) {
    const path = prefix ? `${prefix}.${key}` : key;
    if (typeof value === "string") out.set(path, value);
    else for (const [k, v] of flatten(value, path)) out.set(k, v);
  }
  return out;
}

/** Which arguments, tags and plural forms a message uses. */
interface Shape {
  args: Set<string>;
  tags: Set<string>;
  plurals: { name: string; forms: string[] }[];
}

function shapeOf(elements: MessageFormatElement[], shape: Shape = { args: new Set(), tags: new Set(), plurals: [] }): Shape {
  for (const element of elements) {
    switch (element.type) {
      case TYPE.argument:
      case TYPE.number:
      case TYPE.date:
      case TYPE.time:
        shape.args.add(element.value);
        break;
      case TYPE.select:
        shape.args.add(element.value);
        for (const option of Object.values(element.options)) shapeOf(option.value, shape);
        break;
      case TYPE.plural:
        shape.args.add(element.value);
        shape.plurals.push({ name: element.value, forms: Object.keys(element.options) });
        for (const option of Object.values(element.options)) shapeOf(option.value, shape);
        break;
      case TYPE.tag:
        shape.tags.add(element.value);
        shapeOf(element.children, shape);
        break;
      default:
        break;
    }
  }
  return shape;
}

const english = flatten(CATALOGS.en as Tree);
const sorted = (set: Set<string>) => [...set].sort();

describe("message catalogs", () => {
  test("English has messages", () => {
    expect(english.size).toBeGreaterThan(50);
  });

  for (const locale of LOCALES) {
    const catalog = flatten(CATALOGS[locale] as Tree);

    describe(locale, () => {
      test("has exactly the English keys", () => {
        const missing = [...english.keys()].filter((key) => !catalog.has(key));
        const extra = [...catalog.keys()].filter((key) => !english.has(key));
        expect({ missing, extra }).toEqual({ missing: [], extra: [] });
      });

      test("no message is empty", () => {
        const empty = [...catalog].filter(([, value]) => !value.trim()).map(([key]) => key);
        expect(empty).toEqual([]);
      });

      test("every message parses and uses the same arguments and tags as English", () => {
        const problems: string[] = [];
        for (const [key, source] of english) {
          const message = catalog.get(key);
          if (message === undefined) continue;
          let theirs: Shape;
          let ours: Shape;
          try {
            ours = shapeOf(parse(source, { requiresOtherClause: true }));
          } catch (error) {
            problems.push(`${key}: English does not parse (${(error as Error).message})`);
            continue;
          }
          try {
            theirs = shapeOf(parse(message, { requiresOtherClause: true }));
          } catch (error) {
            problems.push(`${key}: does not parse (${(error as Error).message})`);
            continue;
          }
          if (sorted(theirs.args).join() !== sorted(ours.args).join()) {
            problems.push(`${key}: arguments {${sorted(theirs.args)}} but English has {${sorted(ours.args)}}`);
          }
          if (sorted(theirs.tags).join() !== sorted(ours.tags).join()) {
            problems.push(`${key}: tags <${sorted(theirs.tags)}> but English has <${sorted(ours.tags)}>`);
          }
        }
        expect(problems).toEqual([]);
      });

      test("plural forms are ones the language has", () => {
        const categories = new Set(new Intl.PluralRules(locale).resolvedOptions().pluralCategories);
        // Russian needs all three counted forms or numbers read wrong (1 файл, 2 файла, 5 файлов); Arabic also needs two.
        const required =
          locale === "ru" ? ["one", "few", "many", "other"] : locale === "ar" ? ["one", "two", "few", "many", "other"] : ["other"];
        const problems: string[] = [];
        for (const [key, message] of catalog) {
          let shape: Shape;
          try {
            shape = shapeOf(parse(message));
          } catch {
            continue; // reported above
          }
          for (const plural of shape.plurals) {
            const unknown = plural.forms.filter((form) => !form.startsWith("=") && !categories.has(form as Intl.LDMLPluralRule));
            const absent = required.filter((form) => !plural.forms.includes(form));
            if (unknown.length) problems.push(`${key}: ${locale} has no plural form ${unknown.join(", ")}`);
            if (absent.length) problems.push(`${key}: missing plural form ${absent.join(", ")}`);
          }
        }
        expect(problems).toEqual([]);
      });
    });
  }
});

describe("getMessages", () => {
  test("fills a missing translation with English", () => {
    const messages = getMessages("de" as Locale) as unknown as Tree;
    expect(flatten(messages).size).toBe(english.size);
  });

  test("returns only the asked namespaces", () => {
    const messages = getMessages("fr", ["common", "nav"]);
    expect(Object.keys(messages).sort()).toEqual(["common", "nav"]);
    expect(messages.nav.dashboard).toBe("Tableau de bord");
  });
});

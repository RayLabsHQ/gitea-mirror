import { describe, expect, test } from "bun:test";
import { localeCookie, matchLocale, parseAcceptLanguage, resolveLocale } from "./config";

describe("matchLocale", () => {
  test("matches exact tags in any case", () => {
    expect(matchLocale("de")).toBe("de");
    expect(matchLocale("zh-cn")).toBe("zh-CN");
    expect(matchLocale("PT-br")).toBe("pt-BR");
    expect(matchLocale("ar")).toBe("ar");
  });

  test("falls back to the same language", () => {
    expect(matchLocale("de-AT")).toBe("de");
    expect(matchLocale("zh-TW")).toBe("zh-CN");
    expect(matchLocale("zh-Hans-CN")).toBe("zh-CN");
    expect(matchLocale("pt-PT")).toBe("pt-BR");
    expect(matchLocale("en-GB")).toBe("en");
    expect(matchLocale("ar-SA")).toBe("ar");
  });

  test("returns null for languages without a translation", () => {
    expect(matchLocale("ja")).toBeNull();
    expect(matchLocale("")).toBeNull();
  });
});

describe("parseAcceptLanguage", () => {
  test("orders by quality, then by position", () => {
    expect(parseAcceptLanguage("fr-CH, fr;q=0.9, en;q=0.8, de;q=0.7, *;q=0.5")).toEqual(["fr-CH", "fr", "en", "de"]);
    expect(parseAcceptLanguage("en;q=0.5, ru")).toEqual(["ru", "en"]);
  });

  test("drops refused and malformed entries", () => {
    expect(parseAcceptLanguage("de;q=0, es;q=abc, it")).toEqual(["it"]);
    expect(parseAcceptLanguage("")).toEqual([]);
  });
});

describe("resolveLocale", () => {
  test("the saved choice wins", () => {
    expect(resolveLocale({ cookie: "ru", acceptLanguage: "de" })).toBe("ru");
  });

  test("an unknown cookie is ignored", () => {
    expect(resolveLocale({ cookie: "xx", acceptLanguage: "es-MX,es;q=0.9" })).toBe("es");
  });

  test("the first supported browser language wins", () => {
    expect(resolveLocale({ acceptLanguage: "ja, zh-TW;q=0.8, en;q=0.5" })).toBe("zh-CN");
  });

  test("English when nothing matches", () => {
    expect(resolveLocale({ acceptLanguage: "ja, ko" })).toBe("en");
    expect(resolveLocale({})).toBe("en");
  });
});

test("localeCookie lasts a year for the whole site", () => {
  expect(localeCookie("pt-BR")).toBe("gm-locale=pt-BR; Path=/; Max-Age=31536000; SameSite=Lax");
});

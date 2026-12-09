import { afterEach, describe, expect, test } from "bun:test";
import {
  DEFAULT_LOCALE,
  LOCALE_STORAGE_KEY,
  MESSAGES,
  SUPPORTED_LOCALES,
  formatMessage,
  getLocale,
  isLocale,
  resolveBrowserLocale,
  setLocale,
  subscribeToLocaleChange,
  translate,
  translateStatus,
  type MessageKey,
} from "./index";

function extractPlaceholders(template: string): string[] {
  return [...template.matchAll(/\{([a-zA-Z0-9_]+)\}/g)].map((match) => match[1]).sort();
}

describe("i18n message catalogs", () => {
  const baseKeys = Object.keys(MESSAGES[DEFAULT_LOCALE]).sort() as MessageKey[];

  test("every locale defines the exact same non-empty key set", () => {
    for (const locale of SUPPORTED_LOCALES) {
      const catalog = MESSAGES[locale];
      const keys = Object.keys(catalog).sort();
      expect(keys).toEqual(baseKeys);
      for (const key of baseKeys) {
        expect(catalog[key].trim().length).toBeGreaterThan(0);
      }
    }
  });

  test("placeholders match across en, zh-CN, and zh-TW", () => {
    for (const key of baseKeys) {
      const expected = extractPlaceholders(MESSAGES.en[key]);
      for (const locale of SUPPORTED_LOCALES) {
        expect(extractPlaceholders(MESSAGES[locale][key])).toEqual(expected);
      }
    }
  });
});

describe("formatMessage and translate", () => {
  test("interpolates named placeholders and keeps unknown placeholders intact", () => {
    expect(formatMessage("Hello {name}, {count} items", { name: "Leo", count: 3 })).toBe(
      "Hello Leo, 3 items"
    );
    expect(formatMessage("Keep {missing}", {})).toBe("Keep {missing}");
  });

  test("translates messages in en, zh-CN, and zh-TW", () => {
    expect(translate("en", "nav.dashboard")).toBe("Dashboard");
    expect(translate("zh-CN", "nav.dashboard")).toBe("仪表盘");
    expect(translate("zh-TW", "nav.dashboard")).toBe("儀表板");

    expect(translate("zh-CN", "sources.connectedSuccess", { provider: "Gitee" })).toBe(
      "成功连接到 Gitee！"
    );
    expect(translate("zh-TW", "sources.connectedSuccess", { provider: "Gitee" })).toBe(
      "成功連線至 Gitee！"
    );
  });

  test("translateStatus localizes known statuses and capitalizes unknown ones", () => {
    expect(translateStatus("mirrored", "en")).toBe("Mirrored");
    expect(translateStatus("mirrored", "zh-CN")).toBe("已镜像");
    expect(translateStatus("mirrored", "zh-TW")).toBe("已鏡像");
    expect(translateStatus("custom", "zh-CN")).toBe("Custom");
  });
});

describe("resolveBrowserLocale and isLocale", () => {
  test("recognizes supported locale codes strictly", () => {
    expect(isLocale("en")).toBe(true);
    expect(isLocale("zh-CN")).toBe(true);
    expect(isLocale("zh-TW")).toBe(true);
    expect(isLocale("zh")).toBe(false);
    expect(isLocale("ja")).toBe(false);
    expect(isLocale(null)).toBe(false);
  });

  test("maps Traditional Chinese tags to zh-TW, other Chinese tags to zh-CN, and falls back to en", () => {
    expect(resolveBrowserLocale("zh-TW")).toBe("zh-TW");
    expect(resolveBrowserLocale("zh-HK")).toBe("zh-TW");
    expect(resolveBrowserLocale("zh-MO")).toBe("zh-TW");
    expect(resolveBrowserLocale("zh-Hant")).toBe("zh-TW");
    expect(resolveBrowserLocale("zh_Hant_TW")).toBe("zh-TW");

    expect(resolveBrowserLocale("zh-CN")).toBe("zh-CN");
    expect(resolveBrowserLocale("zh-SG")).toBe("zh-CN");
    expect(resolveBrowserLocale("zh-Hans")).toBe("zh-CN");
    expect(resolveBrowserLocale("zh")).toBe("zh-CN");

    expect(resolveBrowserLocale(["fr-FR", "zh-TW", "en-US"])).toBe("zh-TW");
    expect(resolveBrowserLocale(["de-DE", "en-GB"])).toBe("en");
    expect(resolveBrowserLocale(["fr-FR"])).toBe("en");
    expect(resolveBrowserLocale([])).toBe("en");
    expect(resolveBrowserLocale(null)).toBe("en");
  });
});

describe("locale store persistence and subscriptions", () => {
  const originalLocalStorage = globalThis.localStorage;
  const originalWindow = globalThis.window;
  const originalDocument = globalThis.document;

  afterEach(() => {
    Object.defineProperty(globalThis, "localStorage", {
      value: originalLocalStorage,
      configurable: true,
      writable: true,
    });
    Object.defineProperty(globalThis, "window", {
      value: originalWindow,
      configurable: true,
      writable: true,
    });
    Object.defineProperty(globalThis, "document", {
      value: originalDocument,
      configurable: true,
      writable: true,
    });
  });

  test("persists selection, updates documentElement.lang, and notifies subscribers", () => {
    const store = new Map<string, string>();
    const target = new EventTarget();
    const docEl = { lang: "en" };

    Object.defineProperty(globalThis, "localStorage", {
      value: {
        getItem: (key: string) => store.get(key) ?? null,
        setItem: (key: string, value: string) => {
          store.set(key, value);
        },
      },
      configurable: true,
      writable: true,
    });
    Object.defineProperty(globalThis, "window", {
      value: target,
      configurable: true,
      writable: true,
    });
    Object.defineProperty(globalThis, "document", {
      value: { documentElement: docEl },
      configurable: true,
      writable: true,
    });

    let notifications = 0;
    const unsubscribe = subscribeToLocaleChange(() => {
      notifications += 1;
    });

    setLocale("zh-CN");
    expect(store.get(LOCALE_STORAGE_KEY)).toBe("zh-CN");
    expect(getLocale()).toBe("zh-CN");
    expect(docEl.lang).toBe("zh-CN");
    expect(notifications).toBe(1);

    setLocale("zh-TW");
    expect(getLocale()).toBe("zh-TW");
    expect(docEl.lang).toBe("zh-TW");
    expect(notifications).toBe(2);

    unsubscribe();
    setLocale("en");
    expect(notifications).toBe(2);
  });
});

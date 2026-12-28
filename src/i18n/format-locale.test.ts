import { afterEach, expect, test } from "bun:test";
import { formatLocale, setServerFormatLocale } from "./format-locale";

afterEach(() => setServerFormatLocale("en", "Never"));

test("Arabic keeps Western digits and the Gregorian calendar", () => {
  setServerFormatLocale("ar-SA-u-hc-h23-nu-arab", "Never");
  expect(formatLocale()).toBe("ar-SA-u-ca-gregory-hc-h23-nu-latn");
  const { calendar, numberingSystem } = new Intl.DateTimeFormat(formatLocale()).resolvedOptions();
  expect({ calendar, numberingSystem }).toEqual({ calendar: "gregory", numberingSystem: "latn" });
});

test("other languages keep their tag", () => {
  setServerFormatLocale("de-AT", "Never");
  expect(formatLocale()).toBe("de-AT");
});

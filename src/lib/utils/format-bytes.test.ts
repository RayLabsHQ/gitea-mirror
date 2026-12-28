import { describe, expect, test } from "bun:test";
import { formatBytes } from "./format-bytes";

describe("formatBytes", () => {
  test("uses decimal units like the size settings (#791)", () => {
    expect(formatBytes(512)).toBe("512 B");
    expect(formatBytes(1500)).toBe("1.5 KB");
    expect(formatBytes(5 * 1000 ** 2)).toBe("5.0 MB");
    expect(formatBytes(141 * 1000 ** 3)).toBe("141 GB");
    expect(formatBytes(2.25 * 1000 ** 4)).toBe("2.3 TB");
  });

  test("writes the number the interface language's way", () => {
    expect(formatBytes(1500, "de")).toBe("1,5 KB");
    expect(formatBytes(1500, "fr")).toBe("1,5 KB");
    expect(formatBytes(141 * 1000 ** 3, "de")).toBe("141 GB");
    expect(formatBytes(999.6 * 1000 ** 2, "en-US")).toBe("1000 MB");
  });

  test("keeps the number before its unit in Arabic", () => {
    expect(formatBytes(28.9 * 1000 ** 3, "ar-u-nu-latn")).toBe("\u206828.9 GB\u2069");
  });

  test("shows nothing as zero", () => {
    expect(formatBytes(0)).toBe("0 B");
    expect(formatBytes(-5)).toBe("0 B");
    expect(formatBytes(Number.NaN)).toBe("0 B");
  });
});

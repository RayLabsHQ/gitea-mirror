import { describe, expect, test } from "bun:test";
import { formatLogTime, logTimeZoneProblem } from "./log-time";

describe("formatLogTime (#646)", () => {
  const winter = new Date("2026-12-02T01:33:06.965Z");
  const summer = new Date("2026-07-01T23:59:59.001Z");

  test("TZ unset or empty writes UTC exactly as before", () => {
    expect(formatLogTime(winter, undefined)).toBe("2026-12-02T01:33:06.965Z");
    expect(formatLogTime(winter, "")).toBe("2026-12-02T01:33:06.965Z");
    expect(formatLogTime(winter, "  ")).toBe("2026-12-02T01:33:06.965Z");
  });

  test("a zone at UTC still ends in Z", () => {
    expect(formatLogTime(winter, "UTC")).toBe("2026-12-02T01:33:06.965Z");
    expect(formatLogTime(winter, "Etc/UTC")).toBe("2026-12-02T01:33:06.965Z");
    expect(formatLogTime(winter, "Europe/London")).toBe("2026-12-02T01:33:06.965Z");
  });

  test("local time with the offset, across daylight saving time", () => {
    expect(formatLogTime(winter, "Europe/Berlin")).toBe("2026-12-02T02:33:06.965+01:00");
    expect(formatLogTime(summer, "Europe/Berlin")).toBe("2026-07-02T01:59:59.001+02:00");
    expect(formatLogTime(summer, "Europe/London")).toBe("2026-07-02T00:59:59.001+01:00");
    expect(formatLogTime(winter, "America/New_York")).toBe("2026-12-01T20:33:06.965-05:00");
    expect(formatLogTime(summer, "America/New_York")).toBe("2026-07-01T19:59:59.001-04:00");
  });

  test("offsets that are not whole hours", () => {
    expect(formatLogTime(winter, "Asia/Kolkata")).toBe("2026-12-02T07:03:06.965+05:30");
    expect(formatLogTime(winter, "Asia/Kathmandu")).toBe("2026-12-02T07:18:06.965+05:45");
    expect(formatLogTime(winter, "America/St_Johns")).toBe("2026-12-01T22:03:06.965-03:30");
  });

  test("midnight and the moment the clocks change", () => {
    expect(formatLogTime(new Date("2026-12-01T23:00:00.000Z"), "Europe/Berlin")).toBe("2026-12-02T00:00:00.000+01:00");
    expect(formatLogTime(new Date("2026-03-29T00:59:59.999Z"), "Europe/Berlin")).toBe("2026-03-29T01:59:59.999+01:00");
    expect(formatLogTime(new Date("2026-03-29T01:00:00.000Z"), "Europe/Berlin")).toBe("2026-03-29T03:00:00.000+02:00");
  });

  test("the POSIX leading colon is accepted", () => {
    expect(formatLogTime(winter, ":Europe/Berlin")).toBe("2026-12-02T02:33:06.965+01:00");
  });

  test("an unknown zone stays in UTC and says why", () => {
    expect(formatLogTime(winter, "Nope/Zone")).toBe("2026-12-02T01:33:06.965Z");
    expect(logTimeZoneProblem("Nope/Zone")).toContain('TZ="Nope/Zone"');
    expect(formatLogTime(winter, "CET-1CEST,M3.5.0,M10.5.0/3")).toBe("2026-12-02T01:33:06.965Z");
  });

  test("no problem to report when TZ is unset or valid", () => {
    expect(logTimeZoneProblem(undefined)).toBeNull();
    expect(logTimeZoneProblem("Europe/Berlin")).toBeNull();
  });

  test("follows TZ from the environment by default", () => {
    const before = process.env.TZ;
    try {
      process.env.TZ = "Asia/Kolkata";
      expect(formatLogTime(winter)).toBe("2026-12-02T07:03:06.965+05:30");
      delete process.env.TZ;
      expect(formatLogTime(winter)).toBe("2026-12-02T01:33:06.965Z");
    } finally {
      if (before === undefined) delete process.env.TZ;
      else process.env.TZ = before;
    }
  });
});

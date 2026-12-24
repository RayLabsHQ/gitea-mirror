import { describe, expect, test } from "bun:test";
import {
  buildClockCronExpression,
  getNextCronOccurrence,
  getNextScheduledRun,
  enforceMinimumSchedule,
  isCronExpression,
  normalizeTimezone,
  parseClockCronExpression,
  runsMoreThanHourly,
  scheduleRunGapMs,
} from "./schedule-utils";

test("isCronExpression - detects 5-part cron expressions", () => {
  expect(isCronExpression("0 22 * * *")).toBe(true);
  expect(isCronExpression("8h")).toBe(false);
  expect(isCronExpression(3600)).toBe(false);
});

test("buildClockCronExpression - creates daily and hourly expressions", () => {
  expect(buildClockCronExpression("22:00", 24)).toBe("0 22 * * *");
  expect(buildClockCronExpression("22:15", 8)).toBe("15 22,6,14 * * *");
  expect(buildClockCronExpression("10:30", 1)).toBe("30 * * * *");
  expect(buildClockCronExpression("10:30", 7)).toBeNull();
});

test("parseClockCronExpression - parses generated expressions", () => {
  expect(parseClockCronExpression("0 22 * * *")).toEqual({
    startTime: "22:00",
    frequencyHours: 24,
  });
  expect(parseClockCronExpression("15 22,6,14 * * *")).toEqual({
    startTime: "22:15",
    frequencyHours: 8,
  });
  expect(parseClockCronExpression("30 * * * *")).toEqual({
    startTime: "00:30",
    frequencyHours: 1,
  });
  expect(parseClockCronExpression("0 3 * * 1-5")).toBeNull();
});

test("getNextCronOccurrence - computes next run in UTC", () => {
  const from = new Date("2026-03-18T15:20:00.000Z");
  const next = getNextCronOccurrence("0 22 * * *", from, "UTC");
  expect(next.toISOString()).toBe("2026-03-18T22:00:00.000Z");
});

test("getNextCronOccurrence - respects timezone", () => {
  const from = new Date("2026-03-18T15:20:00.000Z");
  // 22:00 IST equals 16:30 UTC
  const next = getNextCronOccurrence("0 22 * * *", from, "Asia/Kolkata");
  expect(next.toISOString()).toBe("2026-03-18T16:30:00.000Z");
});

describe("getNextCronOccurrence around clock changes", () => {
  const next = (cron: string, from: string, zone: string) =>
    getNextCronOccurrence(cron, new Date(from), zone).toISOString();

  test("a time the clock skips moving forward does not run that day", () => {
    // Berlin goes from 02:00 to 03:00 on 2026-03-29.
    expect(next("30 2 * * *", "2026-03-28T12:00:00Z", "Europe/Berlin")).toBe("2026-03-30T00:30:00.000Z");
    expect(next("0 3 * * 0", "2026-03-28T12:00:00Z", "Europe/Berlin")).toBe("2026-03-29T01:00:00.000Z");
    // New York goes from 02:00 to 03:00 on 2026-03-08.
    expect(next("0 2 * * *", "2026-03-07T12:00:00Z", "America/New_York")).toBe("2026-03-09T06:00:00.000Z");
    // Lord Howe moves half an hour, from 02:00 to 02:30 on 2026-10-04.
    expect(next("15 2 * * *", "2026-10-03T00:00:00Z", "Australia/Lord_Howe")).toBe("2026-10-04T15:15:00.000Z");
  });

  test("a time the clock shows twice moving back runs the first time, then the second", () => {
    // Berlin goes from 03:00 back to 02:00 on 2026-10-25.
    expect(next("30 2 * * *", "2026-10-24T12:00:00Z", "Europe/Berlin")).toBe("2026-10-25T00:30:00.000Z");
    expect(next("30 2 * * *", "2026-10-25T00:45:00Z", "Europe/Berlin")).toBe("2026-10-25T01:30:00.000Z");
    expect(next("30 1 * * *", "2026-10-31T12:00:00Z", "America/New_York")).toBe("2026-11-01T05:30:00.000Z");
    // Lord Howe goes from 02:00 back to 01:30 on 2026-04-05.
    expect(next("45 1 * * *", "2026-04-04T00:00:00Z", "Australia/Lord_Howe")).toBe("2026-04-04T14:45:00.000Z");
  });

  test("finds rare dates and reads either day field when both are set", () => {
    expect(next("0 12 29 2 *", "2026-12-11T12:00:00Z", "UTC")).toBe("2028-02-29T12:00:00.000Z");
    // The 13th or a Friday: 2026-12-11 is a Friday, past midnight, so the 13th.
    expect(next("0 0 13 * 5", "2026-12-11T12:00:00Z", "UTC")).toBe("2026-12-13T00:00:00.000Z");
    expect(() => getNextCronOccurrence("0 0 30 2 *", new Date("2026-12-11T12:00:00Z"), "UTC")).toThrow(
      "Could not find next cron occurrence"
    );
  });

  test("takes milliseconds, not seconds, for weekly, monthly and yearly schedules", () => {
    const started = performance.now();
    for (const cron of ["0 3 * * 1", "0 0 1 * *", "0 12 29 2 *", "0 0 1 1 *"]) {
      getNextCronOccurrence(cron, new Date("2026-12-11T12:00:00Z"), "Europe/Berlin");
    }
    expect(performance.now() - started).toBeLessThan(250);
  });
});

describe("cron ranges that end on Sunday and steps from a value", () => {
  /** The days (or hours) a schedule runs in the week from Monday 2026-03-16, in UTC. */
  const runs = (cron: string, format: "weekday" | "hour") => {
    const found: string[] = [];
    let at = new Date("2026-03-15T23:59:00Z");
    while ((at = getNextCronOccurrence(cron, at, "UTC")) < new Date("2026-03-23T00:00:00Z")) {
      found.push(
        format === "hour"
          ? String(at.getUTCHours())
          : at.toLocaleDateString("en-US", { weekday: "short", timeZone: "UTC" })
      );
    }
    return found.join(" ");
  };

  test.each([
    ["5-7", "Fri Sat Sun"],
    ["fri-sun", "Fri Sat Sun"],
    ["1-7", "Mon Tue Wed Thu Fri Sat Sun"],
    ["0-7", "Mon Tue Wed Thu Fri Sat Sun"],
    ["1-7/2", "Mon Wed Fri Sun"],
    ["7", "Sun"],
    ["7-7", "Sun"],
    ["0-0", "Sun"],
    ["0-2", "Mon Tue Sun"],
    ["7-2", "Mon Tue Sun"],
    ["2/2", "Tue Thu Sat"],
    ["*/3", "Wed Sat Sun"],
  ])("weekday %s runs on %s", (weekday, days) => {
    expect(runs(`0 2 * * ${weekday}`, "weekday")).toBe(days);
  });

  test("a step after a single value repeats up to the end of the field", () => {
    expect(runs("0 2/6 * * 1", "hour")).toBe("2 8 14 20");
    expect(runs("0 5,20/2 * * 1", "hour")).toBe("5 20 22");
    expect(runsMoreThanHourly("0/15 * * * *")).toBe(true);
    expect(runsMoreThanHourly("30/30 * * * *")).toBe(false);
  });

  test("7 stays 7 in the other fields", () => {
    expect(runs("0 5-7 * * 1", "hour")).toBe("5 6 7");
    expect(runs("0 7/8 * * 1", "hour")).toBe("7 15 23");
  });

  test("still refuses a range that goes backwards", () => {
    for (const cron of ["0 2 * * 5-1", "0 22-6 * * *", "0 2 * * 5-8"]) {
      expect(() => getNextCronOccurrence(cron, new Date("2026-03-16T00:00:00Z"), "UTC")).toThrow();
    }
  });
});

test("getNextScheduledRun - handles interval and cron schedules", () => {
  const from = new Date("2026-03-18T00:00:00.000Z");
  const intervalNext = getNextScheduledRun("8h", from, "UTC");
  expect(intervalNext.toISOString()).toBe("2026-03-18T08:00:00.000Z");

  const cronNext = getNextScheduledRun("0 */6 * * *", from, "UTC");
  expect(cronNext.toISOString()).toBe("2026-03-18T06:00:00.000Z");
});

test("normalizeTimezone - falls back to UTC for invalid values", () => {
  expect(normalizeTimezone("Invalid/Zone")).toBe("UTC");
  expect(normalizeTimezone("Asia/Kolkata")).toBe("Asia/Kolkata");
});

test("runsMoreThanHourly reads intervals by length and cron by its minute field", () => {
  expect(runsMoreThanHourly("1h")).toBe(false);
  expect(runsMoreThanHourly("3600")).toBe(false);
  expect(runsMoreThanHourly(3600)).toBe(false);
  expect(runsMoreThanHourly("8h")).toBe(false);
  expect(runsMoreThanHourly("30m")).toBe(true);
  expect(runsMoreThanHourly(1800)).toBe(true);
  expect(runsMoreThanHourly("0 2 * * *")).toBe(false);
  expect(runsMoreThanHourly("0 * * * *")).toBe(false);
  expect(runsMoreThanHourly("15 */6 * * *")).toBe(false);
  expect(runsMoreThanHourly("*/15 * * * *")).toBe(true);
  expect(runsMoreThanHourly("0,30 9 * * *")).toBe(true);
  expect(runsMoreThanHourly("* * * * *")).toBe(true);
});

test("enforceMinimumSchedule raises anything more often than hourly to 1h (#740)", () => {
  expect(enforceMinimumSchedule("30m")).toEqual({ schedule: "1h", raised: true });
  expect(enforceMinimumSchedule("*/5 * * * *")).toEqual({ schedule: "1h", raised: true });
  expect(enforceMinimumSchedule("0 2 * * *")).toEqual({ schedule: "0 2 * * *", raised: false });
  expect(enforceMinimumSchedule("3600")).toEqual({ schedule: "3600", raised: false });
});

test("scheduleRunGapMs gives the average time between runs, reading cron from its fields (#740)", () => {
  const HOUR = 60 * 60 * 1000;
  const DAY = 24 * HOUR;
  expect(scheduleRunGapMs("8h")).toBe(8 * HOUR);
  expect(scheduleRunGapMs(3600)).toBe(HOUR);
  expect(scheduleRunGapMs("0 22 * * *")).toBeCloseTo(DAY, -1);
  expect(scheduleRunGapMs("0 */6 * * *")).toBeCloseTo(6 * HOUR, -1);
  expect(scheduleRunGapMs("0 3 * * 1")).toBeCloseTo(7 * DAY, -1);
  expect(scheduleRunGapMs("0 9 * * 1-5")).toBeCloseTo(1.4 * DAY, -1);
  expect(scheduleRunGapMs("0 0 1 * *")).toBeCloseTo((365.25 / 12) * DAY, -1);
  expect(scheduleRunGapMs("not a schedule")).toBeNull();
});

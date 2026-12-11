import { expect, test } from "bun:test";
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

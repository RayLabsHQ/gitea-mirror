import { parseInterval } from "@/lib/utils/duration-parser";

const WEEKDAY_INDEX: Record<string, number> = {
  sun: 0,
  mon: 1,
  tue: 2,
  wed: 3,
  thu: 4,
  fri: 5,
  sat: 6,
};

const MONTH_INDEX: Record<string, number> = {
  jan: 1,
  feb: 2,
  mar: 3,
  apr: 4,
  may: 5,
  jun: 6,
  jul: 7,
  aug: 8,
  sep: 9,
  oct: 10,
  nov: 11,
  dec: 12,
};

interface ParsedCronField {
  wildcard: boolean;
  values: Set<number>;
}

interface ParsedCronExpression {
  minute: ParsedCronField;
  hour: ParsedCronField;
  dayOfMonth: ParsedCronField;
  month: ParsedCronField;
  dayOfWeek: ParsedCronField;
}

const zoneOffsetFormatterCache = new Map<string, Intl.DateTimeFormat>();
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

function pad2(value: number): string {
  return value.toString().padStart(2, "0");
}

export function isCronExpression(value: unknown): value is string {
  return typeof value === "string" && value.trim().split(/\s+/).length === 5;
}

export function normalizeTimezone(timezone?: string): string {
  const candidate = timezone?.trim() || "UTC";
  try {
    // Validate timezone eagerly.
    new Intl.DateTimeFormat("en-US", { timeZone: candidate });
    return candidate;
  } catch {
    return "UTC";
  }
}

function getZoneOffsetFormatter(timezone: string): Intl.DateTimeFormat {
  const cached = zoneOffsetFormatterCache.get(timezone);
  if (cached) return cached;

  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone: timezone,
    hourCycle: "h23",
    year: "numeric",
    month: "numeric",
    day: "numeric",
    hour: "numeric",
    minute: "numeric",
    second: "numeric",
  });

  zoneOffsetFormatterCache.set(timezone, formatter);
  return formatter;
}

/** The zone's wall clock minus UTC at the instant `ms`, in milliseconds. */
function zoneOffsetMs(ms: number, timezone: string): number {
  const parts = getZoneOffsetFormatter(timezone).formatToParts(new Date(ms));
  const part = (type: Intl.DateTimeFormatPartTypes) =>
    Number(parts.find((entry) => entry.type === type)?.value);
  const wall = Date.UTC(part("year"), part("month") - 1, part("day"), part("hour") % 24, part("minute"), part("second"));
  if (Number.isNaN(wall)) throw new Error("Unable to extract timezone-aware date parts");
  return wall - Math.floor(ms / 1000) * 1000;
}

function parseCronAtom(
  atom: string,
  min: number,
  max: number,
  aliases?: Record<string, number>,
  allowSevenAsSunday = false
): number {
  const normalized = atom.trim().toLowerCase();
  if (normalized.length === 0) {
    throw new Error("Empty cron atom");
  }

  const aliasValue = aliases?.[normalized];
  const parsed = aliasValue ?? Number(normalized);
  if (!Number.isInteger(parsed)) {
    throw new Error(`Invalid cron value: "${atom}"`);
  }

  const normalizedDowValue = allowSevenAsSunday && parsed === 7 ? 0 : parsed;
  if (normalizedDowValue < min || normalizedDowValue > max) {
    throw new Error(
      `Cron value "${atom}" out of range (${min}-${max})`
    );
  }

  return normalizedDowValue;
}

function addRangeValues(
  target: Set<number>,
  start: number,
  end: number,
  step: number,
  min: number,
  max: number
): void {
  if (step <= 0) {
    throw new Error(`Invalid cron step: ${step}`);
  }
  if (start < min || end > max || start > end) {
    throw new Error(`Invalid cron range: ${start}-${end}`);
  }

  for (let value = start; value <= end; value += step) {
    target.add(value);
  }
}

function parseCronField(
  field: string,
  min: number,
  max: number,
  aliases?: Record<string, number>,
  allowSevenAsSunday = false
): ParsedCronField {
  const raw = field.trim();
  if (raw === "*") {
    const values = new Set<number>();
    for (let i = min; i <= max; i += 1) values.add(i);
    return { wildcard: true, values };
  }

  const values = new Set<number>();
  const segments = raw.split(",");
  for (const segment of segments) {
    const trimmedSegment = segment.trim();
    if (!trimmedSegment) {
      throw new Error(`Invalid cron field "${field}"`);
    }

    const [basePart, stepPart] = trimmedSegment.split("/");
    const step = stepPart ? Number(stepPart) : 1;
    if (!Number.isInteger(step) || step <= 0) {
      throw new Error(`Invalid cron step "${stepPart}"`);
    }

    if (basePart === "*") {
      addRangeValues(values, min, max, step, min, max);
      continue;
    }

    if (basePart.includes("-")) {
      const [startRaw, endRaw] = basePart.split("-");
      const start = parseCronAtom(
        startRaw,
        min,
        max,
        aliases,
        allowSevenAsSunday
      );
      const end = parseCronAtom(
        endRaw,
        min,
        max,
        aliases,
        allowSevenAsSunday
      );
      // A range that ends on Sunday, such as 5-7 or fri-sun, runs up to day 7.
      const endsOnSunday = allowSevenAsSunday && end === 0 && startRaw !== endRaw;
      addRangeValues(values, start, endsOnSunday ? 7 : end, step, min, endsOnSunday ? 7 : max);
      if (endsOnSunday && values.delete(7)) values.add(0);
      continue;
    }

    const value = parseCronAtom(
      basePart,
      min,
      max,
      aliases,
      allowSevenAsSunday
    );
    if (stepPart) {
      // 2/6 is 2-23/6: every sixth hour from 2.
      addRangeValues(values, value, max, step, min, max);
    } else {
      values.add(value);
    }
  }

  return { wildcard: false, values };
}

function parseCronExpression(expression: string): ParsedCronExpression {
  const parts = expression.trim().split(/\s+/);
  if (parts.length !== 5) {
    throw new Error(
      'Cron expression must have 5 parts: "minute hour day month weekday"'
    );
  }

  const [minute, hour, dayOfMonth, month, dayOfWeek] = parts;
  return {
    minute: parseCronField(minute, 0, 59),
    hour: parseCronField(hour, 0, 23),
    dayOfMonth: parseCronField(dayOfMonth, 1, 31),
    month: parseCronField(month, 1, 12, MONTH_INDEX),
    dayOfWeek: parseCronField(dayOfWeek, 0, 6, WEEKDAY_INDEX, true),
  };
}

function cronMatchesDay(cron: ParsedCronExpression, dayOfMonth: number, dayOfWeek: number): boolean {
  const dayOfMonthWildcard = cron.dayOfMonth.wildcard;
  const dayOfWeekWildcard = cron.dayOfWeek.wildcard;
  const dayOfMonthMatches = cron.dayOfMonth.values.has(dayOfMonth);
  const dayOfWeekMatches = cron.dayOfWeek.values.has(dayOfWeek);

  if (dayOfMonthWildcard && dayOfWeekWildcard) return true;
  if (dayOfMonthWildcard) return dayOfWeekMatches;
  if (dayOfWeekWildcard) return dayOfMonthMatches;
  return dayOfMonthMatches || dayOfWeekMatches;
}

/**
 * The next time a cron schedule runs in `timezone`, after `fromDate`.
 *
 * Walks the zone's calendar days and skips those the schedule does not
 * match, then turns each of its times on a matching day into an instant.
 * (Checking every minute took seconds for a weekly schedule.) A time the
 * clock skips when it moves forward does not run that day; a time it shows
 * twice when it moves back runs the first time.
 */
export function getNextCronOccurrence(
  expression: string,
  fromDate: Date,
  timezone = "UTC",
  maxLookaheadMinutes = 2 * 365 * 24 * 60
): Date {
  const cron = parseCronExpression(expression);
  const safeTimezone = normalizeTimezone(timezone);

  const base = new Date(fromDate);
  base.setSeconds(0, 0);
  const startMs = base.getTime() + 60_000;
  const endMs = startMs + maxLookaheadMinutes * 60_000;
  const hours = [...cron.hour.values].sort((a, b) => a - b);
  const minutes = [...cron.minute.values].sort((a, b) => a - b);

  // Offsets at whole wall-clock days, kept for this call: a day's times
  // fall between the offsets a day before it and two days after it.
  const offsets = new Map<number, number>();
  const offsetAtDay = (day: number) => {
    let offset = offsets.get(day);
    if (offset === undefined) {
      offset = zoneOffsetMs(day * DAY_MS, safeTimezone);
      offsets.set(day, offset);
    }
    return offset;
  };

  // Days count from 1970-01-01 on the zone's wall clock. Start a day early,
  // since a clock set back can show the day before after the start.
  const firstDay = Math.floor((startMs + zoneOffsetMs(startMs, safeTimezone)) / DAY_MS) - 1;
  const lastDay = Math.floor((endMs + 14 * HOUR_MS) / DAY_MS) + 1;
  let best: number | null = null;
  let foundOnDay = Number.POSITIVE_INFINITY;

  // Times on the day after the first match can still come earlier in rare
  // clock changes, so that day is checked too.
  for (let day = firstDay; day <= lastDay && day <= foundOnDay + 1; day += 1) {
    const date = new Date(day * DAY_MS);
    if (!cron.month.values.has(date.getUTCMonth() + 1)) continue;
    if (!cronMatchesDay(cron, date.getUTCDate(), date.getUTCDay())) continue;

    const before = offsetAtDay(day - 1);
    const after = offsetAtDay(day + 2);
    for (const hour of hours) {
      for (const minute of minutes) {
        const wall = day * DAY_MS + hour * HOUR_MS + minute * 60_000;
        // Without a clock change around this day the time is one instant;
        // with one, each offset gives an instant if the clock shows it.
        const instants =
          before === after
            ? [wall - before]
            : [...new Set([wall - before, wall - after])].filter(
                (instant) => zoneOffsetMs(instant, safeTimezone) === wall - instant
              );
        for (const instant of instants) {
          if (instant < startMs || instant > endMs) continue;
          if (best === null || instant < best) {
            best = instant;
            foundOnDay = Math.min(foundOnDay, day);
          }
        }
      }
    }
  }

  if (best !== null) return new Date(best);

  throw new Error(
    `Could not find next cron occurrence for "${expression}" within ${maxLookaheadMinutes} minutes`
  );
}

const DAYS_PER_YEAR = 365.25;

/**
 * The average time between runs of a schedule, or null when it cannot be
 * worked out. A cron schedule is read from its fields (runs a year are its
 * minutes times its hours times the days it matches) rather than by finding
 * its runs, which steps through every minute and takes seconds for a weekly
 * one. An uneven schedule, such as weekdays only, gives its average.
 */
export function scheduleRunGapMs(schedule: string | number): number | null {
  try {
    if (!isCronExpression(schedule)) return parseInterval(schedule);
    const cron = parseCronExpression(schedule);
    const monthShare = cron.month.values.size / 12;
    const byDayOfMonth = cron.dayOfMonth.values.size * 12;
    const byDayOfWeek = (cron.dayOfWeek.values.size * DAYS_PER_YEAR) / 7;
    // As in matchesCron: when both day fields are set, either one matches.
    const days =
      cron.dayOfMonth.wildcard && cron.dayOfWeek.wildcard
        ? DAYS_PER_YEAR
        : cron.dayOfWeek.wildcard
          ? byDayOfMonth
          : cron.dayOfMonth.wildcard
            ? byDayOfWeek
            : byDayOfMonth + byDayOfWeek - (byDayOfMonth * byDayOfWeek) / DAYS_PER_YEAR;
    const runs = cron.minute.values.size * cron.hour.values.size * days * monthShare;
    return runs > 0 ? (DAYS_PER_YEAR * 24 * 60 * 60 * 1000) / runs : null;
  } catch {
    return null;
  }
}

export function getNextScheduledRun(
  schedule: string | number,
  fromDate: Date,
  timezone = "UTC"
): Date {
  if (isCronExpression(schedule)) {
    return getNextCronOccurrence(schedule, fromDate, timezone);
  }

  const intervalMs = parseInterval(schedule);
  return new Date(fromDate.getTime() + intervalMs);
}

export function buildClockCronExpression(
  startTime: string,
  frequencyHours: number
): string | null {
  const parsed = startTime.match(/^([01]\d|2[0-3]):([0-5]\d)$/);
  if (!parsed) return null;

  if (!Number.isInteger(frequencyHours) || frequencyHours <= 0) {
    return null;
  }

  const hour = Number(parsed[1]);
  const minute = Number(parsed[2]);

  if (frequencyHours === 24) {
    return `${minute} ${hour} * * *`;
  }

  if (frequencyHours === 1) {
    return `${minute} * * * *`;
  }

  if (24 % frequencyHours !== 0) {
    return null;
  }

  const hourCount = 24 / frequencyHours;
  const hours: number[] = [];
  for (let i = 0; i < hourCount; i += 1) {
    hours.push((hour + i * frequencyHours) % 24);
  }

  return `${minute} ${hours.join(",")} * * *`;
}

export function parseClockCronExpression(
  expression: string
): { startTime: string; frequencyHours: number } | null {
  const parts = expression.trim().split(/\s+/);
  if (parts.length !== 5) return null;

  const [minuteRaw, hourRaw, dayRaw, monthRaw, weekdayRaw] = parts;
  if (dayRaw !== "*" || monthRaw !== "*" || weekdayRaw !== "*") {
    return null;
  }

  const minute = Number(minuteRaw);
  if (!Number.isInteger(minute) || minute < 0 || minute > 59) {
    return null;
  }

  if (hourRaw === "*") {
    return {
      startTime: `00:${pad2(minute)}`,
      frequencyHours: 1,
    };
  }

  const hourTokens = hourRaw.split(",");
  if (hourTokens.length === 0) return null;

  const hours = hourTokens.map((token) => Number(token));
  if (hours.some((hour) => !Number.isInteger(hour) || hour < 0 || hour > 23)) {
    return null;
  }

  if (hours.length === 1) {
    return {
      startTime: `${pad2(hours[0])}:${pad2(minute)}`,
      frequencyHours: 24,
    };
  }

  // Verify evenly spaced circular sequence to infer "every N hours".
  const deltas: number[] = [];
  for (let i = 0; i < hours.length; i += 1) {
    const current = hours[i];
    const next = i === hours.length - 1 ? hours[0] : hours[i + 1];
    const delta = (next - current + 24) % 24;
    deltas.push(delta);
  }

  const expectedDelta = deltas[0];
  const uniform = deltas.every((delta) => delta === expectedDelta && delta > 0);
  if (!uniform || expectedDelta <= 0 || 24 % expectedDelta !== 0) {
    return null;
  }

  return {
    startTime: `${pad2(hours[0])}:${pad2(minute)}`,
    frequencyHours: expectedDelta,
  };
}

/**
 * Scheduled syncs run at most once an hour. More often costs a sync of every
 * repository each time for almost nothing new, and with change detection
 * (#740) an hour already picks up a push within the hour.
 */
export const MIN_SCHEDULE_INTERVAL_MS = 60 * 60 * 1000;

/** What a schedule that runs more often is raised to. */
export const MIN_SCHEDULE_INTERVAL = "1h";

/**
 * Whether a schedule runs more often than once an hour. An interval, by its
 * length; a cron expression, when its minute field names more than one
 * minute: with a single minute, two runs are always at least an hour apart.
 * Null when the schedule cannot be read.
 */
export function runsMoreThanHourly(schedule: string | number): boolean | null {
  try {
    if (isCronExpression(schedule)) return parseCronExpression(schedule).minute.values.size > 1;
    return parseInterval(schedule) < MIN_SCHEDULE_INTERVAL_MS;
  } catch {
    return null;
  }
}

/**
 * The schedule to run: the one given, or hourly when it would run more often
 * than once an hour. A schedule that cannot be read is returned as is, for
 * the caller's own error handling.
 */
export function enforceMinimumSchedule(
  schedule: string | number
): { schedule: string | number; raised: boolean } {
  if (runsMoreThanHourly(schedule) !== true) return { schedule, raised: false };
  return { schedule: MIN_SCHEDULE_INTERVAL, raised: true };
}

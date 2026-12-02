/**
 * How times are written in the log and in messages (#646).
 *
 * With TZ unset the time is UTC, exactly as `toISOString()` writes it. With
 * TZ set to a time zone name, such as `Europe/Berlin`, the time is local to
 * that zone and ends with its offset, so a pasted log still says which moment
 * it means:
 *
 *   2026-12-02T08:03:06.965+01:00
 *
 * A zone that is at UTC at that moment ends in `Z`, as before. The zone is
 * applied through Intl, like the schedule's time zone, so it does not depend
 * on time zone files in the image. A TZ value Intl does not know leaves the
 * times in UTC, and `logTimeZoneProblem()` says why.
 *
 * The schedule has its own time zone (SCHEDULE_TIMEZONE), which TZ does not
 * change.
 */

interface ResolvedZone {
  raw: string | undefined;
  /** null means UTC. */
  format: Intl.DateTimeFormat | null;
  invalid?: string;
}

let resolved: ResolvedZone | undefined;

/** Read a TZ value. Empty means UTC; a value Intl rejects is returned as `invalid`. */
export function resolveTimeZone(raw: string | undefined): Omit<ResolvedZone, "raw"> {
  // POSIX lets TZ start with a colon (":Europe/Berlin").
  const name = raw?.trim().replace(/^:/, "");
  if (!name) return { format: null };
  try {
    const format = new Intl.DateTimeFormat("en-US", {
      timeZone: name,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
    return { format };
  } catch {
    return { format: null, invalid: raw };
  }
}

function zoneFor(raw: string | undefined): ResolvedZone {
  if (!resolved || resolved.raw !== raw) {
    resolved = { raw, ...resolveTimeZone(raw) };
  }
  return resolved;
}

function pad(value: number, width = 2): string {
  return String(value).padStart(width, "0");
}

/** Write `at` in the given zone (null: UTC) as ISO 8601 with milliseconds and the offset. */
export function formatInZone(at: Date, format: Intl.DateTimeFormat | null): string {
  if (!format || Number.isNaN(at.getTime())) return at.toISOString();

  const parts: Record<string, number> = {};
  for (const part of format.formatToParts(at)) {
    if (part.type !== "literal") parts[part.type] = Number(part.value);
  }
  const hour = parts.hour === 24 ? 0 : parts.hour;
  const millis = ((at.getTime() % 1000) + 1000) % 1000;

  // The offset is how far the zone's wall clock is from UTC at this moment.
  const wallClock = Date.UTC(parts.year, parts.month - 1, parts.day, hour, parts.minute, parts.second);
  const offsetMinutes = Math.round((wallClock - (at.getTime() - millis)) / 60_000);

  let offset = "Z";
  if (offsetMinutes !== 0) {
    const sign = offsetMinutes > 0 ? "+" : "-";
    const abs = Math.abs(offsetMinutes);
    offset = `${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`;
  }

  return (
    `${pad(parts.year, 4)}-${pad(parts.month)}-${pad(parts.day)}` +
    `T${pad(hour)}:${pad(parts.minute)}:${pad(parts.second)}.${pad(millis, 3)}${offset}`
  );
}

/** A time for the log or a message, in TZ's zone if it is set, UTC otherwise. */
export function formatLogTime(at: Date, tz: string | undefined = process.env.TZ): string {
  return formatInZone(at, zoneFor(tz).format);
}

/** Why TZ is not applied, or null when it is unset or valid. */
export function logTimeZoneProblem(tz: string | undefined = process.env.TZ): string | null {
  const { invalid } = zoneFor(tz);
  if (invalid === undefined) return null;
  return `TZ="${invalid}" is not a time zone name this app knows, so log times stay in UTC. Use a name such as Europe/Berlin or America/New_York.`;
}

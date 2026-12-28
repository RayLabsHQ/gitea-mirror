import { formatLocale, isolate } from "@/i18n/format-locale";

const UNITS = ["B", "KB", "MB", "GB", "TB", "PB"] as const;

/**
 * A byte count in decimal units, 1 KB being 1000 bytes like the MB of every
 * size setting (#791): one decimal below 100 of a unit, none above. The
 * number follows the interface language ("1,5 MB" in German).
 */
export function formatBytes(bytes: number, locale: string | undefined = formatLocale()): string {
  return isolate(format(bytes, locale), locale);
}

function format(bytes: number, locale: string | undefined): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";

  let value = bytes;
  let unit = 0;
  while (value >= 1000 && unit < UNITS.length - 1) {
    value /= 1000;
    unit += 1;
  }

  if (unit === 0) return `${Math.round(value)} B`;
  const digits = value >= 100 ? 0 : 1;
  const number = new Intl.NumberFormat(locale ?? "en-US", {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
    useGrouping: false,
  }).format(value);
  return `${number} ${UNITS[unit]}`;
}

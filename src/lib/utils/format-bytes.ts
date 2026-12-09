import { formatLocale } from "@/i18n/format-locale";

const UNITS = ["B", "KiB", "MiB", "GiB", "TiB", "PiB"] as const;

/**
 * A byte count in binary units, the way Gitea and Forgejo show repository
 * sizes: one decimal below 100 of a unit, none above. The number follows the
 * interface language ("1,5 MiB" in German).
 */
export function formatBytes(bytes: number, locale: string | undefined = formatLocale()): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";

  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < UNITS.length - 1) {
    value /= 1024;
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

import type { ReactNode } from "react";

/**
 * The last line of a row on a phone: the status, when it was last mirrored and
 * the destination. When they do not all fit, as in languages with long words,
 * the time wraps out of sight so the destination stays readable.
 */
export function PhoneRowDetails({ status, time, children }: { status: ReactNode; time: ReactNode; children: ReactNode }) {
  return (
    <div className="mt-1.5 flex items-center gap-2 pr-2">
      {status}
      {/* The clip margin and the row gap leave room for the focus ring of the destination's field. */}
      <div className="flex h-[21px] min-w-0 flex-1 flex-row-reverse flex-wrap justify-between gap-2 overflow-clip [overflow-clip-margin:4px]">
        <div className="flex h-[21px] min-w-0 max-w-full items-center gap-1.5">{children}</div>
        <span className="h-[21px] shrink-0 text-xs leading-[21px] text-muted-foreground">{time}</span>
      </div>
    </div>
  );
}

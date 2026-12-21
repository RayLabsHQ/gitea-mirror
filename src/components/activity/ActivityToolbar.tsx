import type { ReactNode } from "react";

/** The tabs and the controls of the open one: a single row, or two on a phone. */
export function ActivityToolbar({ tabs, children }: { tabs: ReactNode; children: ReactNode }) {
  return (
    <div className="flex w-full flex-col gap-3 lg:flex-row lg:items-center lg:gap-2">
      {tabs}
      <div className="flex min-w-0 flex-1 items-center gap-2">{children}</div>
    </div>
  );
}

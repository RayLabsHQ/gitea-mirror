import type { LucideIcon } from "lucide-react";
import type { ReactNode } from "react";
import { PageLink } from "@/components/layout/PageLink";

interface StatusCardProps {
  title: string;
  value: string;
  icon: LucideIcon;
  /** The page with more about it. */
  href: string;
  /** The line under the number: a bar, a few icons or a short text. */
  children?: ReactNode;
}

export function StatusCard({ title, value, icon: Icon, href, children }: StatusCardProps) {
  return (
    <PageLink
      href={href}
      className="group flex min-w-0 flex-col rounded-xl border bg-card p-4 text-card-foreground shadow-sm transition-colors hover:border-foreground/20 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:p-5"
    >
      {/* On a phone the icon goes without its box, which leaves room for the longer titles. */}
      <span className="flex min-h-8 min-w-0 items-center gap-1.5 sm:gap-2.5">
        <span className="flex shrink-0 items-center justify-center text-muted-foreground transition-colors group-hover:text-foreground sm:h-8 sm:w-8 sm:rounded-lg sm:border sm:bg-background">
          <Icon className="h-4 w-4" />
        </span>
        <span className="min-w-0 text-[13px] font-medium leading-4 text-muted-foreground sm:text-sm sm:leading-4">{title}</span>
      </span>
      <span className="mt-3 whitespace-nowrap text-[1.375rem] font-bold leading-tight tabular-nums tracking-tight sm:text-2xl xl:text-[1.75rem]">
        {value}
      </span>
      <span className="mt-2 flex h-5 min-w-0 items-center text-[13px] text-muted-foreground">{children}</span>
    </PageLink>
  );
}

import type { ReactNode } from "react";
import { PageLink } from "@/components/layout/PageLink";
import { useTranslations } from "use-intl";

/** One of the dashboard's two lists, with a link to the page that has all of it. */
export function DashboardList({ title, href, children }: { title: string; href: string; children: ReactNode }) {
  const t = useTranslations("common");
  return (
    <section className="h-full rounded-xl border bg-card px-4 pb-1 pt-4 text-card-foreground shadow-sm sm:px-6 sm:pt-5">
      <div className="flex items-baseline justify-between gap-4 pb-1.5">
        <h2 className="text-[15px] font-semibold">{title}</h2>
        <PageLink
          href={href}
          className="shrink-0 rounded-sm text-[13px] text-muted-foreground underline-offset-4 hover:text-foreground hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          {t("viewAll")}
        </PageLink>
      </div>
      {children}
    </section>
  );
}

/** The two lines every row has: what it is, and whom it belongs to. */
export function RowText({ title, detail }: { title: string; detail?: string }) {
  return (
    <span className="min-w-0 flex-1">
      <span className="block truncate text-sm font-medium">{title}</span>
      {/* Keeps its height without a detail, so all rows are as tall. */}
      <span className="block min-h-5 truncate text-[13px] leading-5 text-muted-foreground">{detail}</span>
    </span>
  );
}

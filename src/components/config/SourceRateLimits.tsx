import { useEffect, useRef, useState } from "react";
import { usePageInFocus } from "@/hooks/usePageInFocus";
import { useTranslations } from "use-intl";
import { Progress } from "@/components/ui/progress";
import { withBase } from "@/lib/base-path";
import { formatLocale } from "@/i18n/format-locale";
import type { RateLimitBudget, SourceRateLimits } from "@/lib/github-rate-limits";
import type { SourceApiRecord } from "@/types/config";
import { InfoHint } from "./settings-ui";

const RATE_LIMITS_PATH = withBase("/api/sources/rate-limits");
const REFRESH_MS = 60_000;
/** Share of a budget used from which its bar turns amber. */
const WARN_AT = 0.8;

/**
 * The GitHub sources' REST and GraphQL budgets, read when the card shows and
 * every minute while the page is visible. Reading them costs no requests.
 */
export function useSourceRateLimits(sources: SourceApiRecord[]): Record<string, SourceRateLimits> {
  const githubIds = sources
    .filter((source) => source.provider === "github")
    .map((source) => source.id)
    .join(",");
  const [limits, setLimits] = useState<Record<string, SourceRateLimits>>({});

  const isPageInFocus = usePageInFocus();
  const loadedFor = useRef("");

  useEffect(() => {
    if (!githubIds) {
      setLimits({});
      return;
    }
    // Opened in the background it reads them once.
    if (!isPageInFocus && loadedFor.current === githubIds) return;
    loadedFor.current = githubIds;
    let cancelled = false;
    const load = async () => {
      try {
        const response = await fetch(RATE_LIMITS_PATH);
        if (!response.ok) return;
        const body = (await response.json()) as { rateLimits?: SourceRateLimits[] };
        if (!cancelled && Array.isArray(body.rateLimits)) {
          setLimits(Object.fromEntries(body.rateLimits.map((entry) => [entry.sourceId, entry])));
        }
      } catch {
        // Keep what was shown; the next refresh tries again.
      }
    };
    void load();
    const timer = isPageInFocus ? window.setInterval(load, REFRESH_MS) : undefined;
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [githubIds, isPageInFocus]);

  return limits;
}

function minutesUntil(iso: string): number {
  return Math.max(1, Math.ceil((Date.parse(iso) - Date.now()) / 60_000));
}

function BudgetRow({ label, info, budget }: { label: string; info?: string; budget: RateLimitBudget | null | undefined }) {
  const t = useTranslations("config.sources");
  const locale = formatLocale();
  const used = budget ? Math.min(budget.used, budget.limit) : 0;
  const share = budget && budget.limit > 0 ? used / budget.limit : 0;
  const paused = Boolean(budget?.pausedUntil && Date.parse(budget.pausedUntil) > Date.now());
  const indicator =
    budget && (paused || budget.used >= budget.limit)
      ? "bg-destructive"
      : share >= WARN_AT
        ? "bg-amber-500"
        : "bg-primary";

  let counts = "";
  let when = "";
  if (budget === null) counts = t("rateLimitNeedsToken");
  else if (budget) {
    counts = t("rateLimitUsed", {
      used: budget.used.toLocaleString(locale),
      limit: budget.limit.toLocaleString(locale),
    });
    when = paused
      ? t("rateLimitPaused", { count: minutesUntil(budget.pausedUntil!) })
      : t("rateLimitResetsIn", { count: minutesUntil(budget.resetAt) });
  }
  const detail = when ? `${counts} · ${when}` : counts;

  // Cells in the meters' shared grid, so both rows' bars line up: label,
  // bar and numbers on one line when there is room; otherwise the label and
  // counts above a full-width bar, with the reset time below it, so longer
  // languages are not cut off.
  return (
    <>
      <span className="col-start-1 flex items-center gap-1 text-[11px] font-medium text-muted-foreground">
        {label}
        {info && <InfoHint content={info} />}
      </span>
      <span
        className="truncate text-right text-[11px] tabular-nums text-muted-foreground @min-[26rem]/limits:col-start-3"
        title={detail}
      >
        {counts}
        {when && <span className="hidden @min-[26rem]/limits:inline"> · {when}</span>}
      </span>
      {/* No bar without a budget to fill it: GraphQL needs a token. */}
      {budget !== null && (
        <Progress
          value={share * 100}
          aria-label={label}
          className="col-span-2 h-1.5 @min-[26rem]/limits:col-span-1 @min-[26rem]/limits:col-start-2"
          indicatorClassName={indicator}
        />
      )}
      {when && (
        <span className="col-span-2 mb-1.5 text-right text-[11px] text-muted-foreground @min-[26rem]/limits:hidden">
          {when}
        </span>
      )}
    </>
  );
}

/** A GitHub source's REST and GraphQL use this hour, across the foot of its row. */
export function SourceRateLimitMeters({
  source,
  limits,
}: {
  source: SourceApiRecord;
  limits: SourceRateLimits | undefined;
}) {
  const t = useTranslations("config.sources");
  if (source.provider !== "github") return null;

  if (limits?.state === "unlimited") {
    return <p className="pt-3 text-[11px] text-muted-foreground">{t("rateLimitUnlimited")}</p>;
  }
  if (limits?.state === "error") {
    return (
      <p className="pt-3 text-[11px] text-muted-foreground" title={limits.message}>
        {t("rateLimitUnavailable")}
      </p>
    );
  }

  const info =
    source.authType === "app"
      ? t("rateLimitInfoApp")
      : source.hasToken
        ? t("rateLimitInfo")
        : t("rateLimitInfoTokenless");
  // Before the first answer the rows show empty, so nothing moves when it comes.
  const loaded = limits?.state === "ok" ? limits : undefined;
  return (
    <div className="@container/limits pt-3">
      <div className="grid grid-flow-dense grid-cols-[auto_minmax(0,1fr)] items-center gap-x-3 gap-y-1 @min-[26rem]/limits:grid-cols-[auto_minmax(0,1fr)_auto] @min-[26rem]/limits:gap-y-2">
        <BudgetRow label={t("rateLimitRest")} info={info} budget={loaded?.rest} />
        <BudgetRow label={t("rateLimitGraphql")} budget={loaded ? loaded.graphql : undefined} />
      </div>
    </div>
  );
}

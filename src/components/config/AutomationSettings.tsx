import { useMemo, type ReactNode } from "react";
import { useLocale, useTranslations } from "use-intl";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Label } from "@/components/ui/label";
import {
  Clock,
  Database,
  RefreshCw,
  Calendar,
  Activity,
  Archive,
  ArchiveRestore,
  CircleOff,
  Globe,
  History,
  Info,
  Trash2,
} from "lucide-react";
import type { ScheduleConfig, DatabaseCleanupConfig } from "@/types/config";
import type { Locale } from "@/i18n/config";
import { cn, formatDate } from "@/lib/utils";
import { useTimeFormat } from "@/hooks/useTimeFormat";
import {
  buildClockCronExpression,
  getNextCronOccurrence,
} from "@/lib/utils/schedule-utils";
import {
  SettingsCard,
  SectionTitle,
  SwitchRow,
  OptionRow,
  OptionTile,
  StatusFooterItem,
  CardDivider,
  CardSection,
} from "./settings-ui";
import { ReconcileDestinationButton } from "./ReconcileDialog";
import {
  DatabaseMaintenanceRunRow,
  RepositoryCleanupFooterStatus,
  RunRepositoryCleanupButton,
  useDatabaseMaintenanceRun,
  useRepositoryCleanupRun,
} from "./CleanupRunButtons";
import { cleanupFrequency } from "@/lib/utils/cleanup-schedule";

interface AutomationSettingsProps {
  scheduleConfig: ScheduleConfig;
  cleanupConfig: DatabaseCleanupConfig;
  onScheduleChange: (config: ScheduleConfig) => void;
  onCleanupChange: (config: DatabaseCleanupConfig) => void;
  isAutoSavingSchedule?: boolean;
  isAutoSavingCleanup?: boolean;
  /** A Run now finished; shows its last and next run without saving the settings. */
  onCleanupRunRecorded?: (times: { lastRun: Date; nextRun: Date }) => void;
  /** Shown full width under the two schedule cards: what a sync does when the source rewrote history. */
  protectionCard?: ReactNode;
}

// The last and next run lines in the footers of the two schedule cards. They
// go side by side only where the card is wide enough for both with the
// longest date ("Sep 30, 2026 at 09:57 PM" in English), and stack otherwise.
// Labels and dates are longer in some languages, so each has its own width,
// measured with 12 hour times plus a little room. The choice follows the
// card's width rather than the text, so the two cards, which always have the
// same width, switch together and their footers line up.
const RUN_TIMES_SIDE_BY_SIDE: Record<Locale, string> = {
  en: "@min-[29.5rem]:flex-row @min-[29.5rem]:items-center @min-[29.5rem]:justify-between @min-[29.5rem]:gap-4",
  "zh-CN": "@min-[30.5rem]:flex-row @min-[30.5rem]:items-center @min-[30.5rem]:justify-between @min-[30.5rem]:gap-4",
  de: "@min-[34rem]:flex-row @min-[34rem]:items-center @min-[34rem]:justify-between @min-[34rem]:gap-4",
  es: "@min-[37rem]:flex-row @min-[37rem]:items-center @min-[37rem]:justify-between @min-[37rem]:gap-4",
  fr: "@min-[38rem]:flex-row @min-[38rem]:items-center @min-[38rem]:justify-between @min-[38rem]:gap-4",
  ru: "@min-[39.5rem]:flex-row @min-[39.5rem]:items-center @min-[39.5rem]:justify-between @min-[39.5rem]:gap-4",
  "pt-BR": "@min-[39.5rem]:flex-row @min-[39.5rem]:items-center @min-[39.5rem]:justify-between @min-[39.5rem]:gap-4",
};

function RunTimesFooter({ children }: { children: ReactNode }) {
  const locale = useLocale() as Locale;
  return (
    <div className="@container w-full">
      <div className={cn("flex flex-col gap-1.5", RUN_TIMES_SIDE_BY_SIDE[locale] ?? RUN_TIMES_SIDE_BY_SIDE.en)}>
        {children}
      </div>
    </div>
  );
}

/** Hours between syncs; 24 reads as "Daily". */
const clockFrequencies = [1, 2, 4, 8, 12, 24];

type RetentionUnit = "day" | "week" | "month";

const retentionPeriods: { value: number; unit: RetentionUnit; count: number }[] = [
  { value: 86400, unit: "day", count: 1 },
  { value: 259200, unit: "day", count: 3 },
  { value: 604800, unit: "week", count: 1 },
  { value: 1209600, unit: "week", count: 2 },
  { value: 2592000, unit: "month", count: 1 },
  { value: 5184000, unit: "month", count: 2 },
  { value: 7776000, unit: "month", count: 3 },
];

/**
 * A plain interval as a count of its largest fitting unit: every 8 hours,
 * every 30 minutes, every 2 days. `none` when there is no usable interval.
 */
function intervalParts(
  interval: number | string | undefined
): { unit: "day" | "hour" | "minute" | "second" | "none"; count: number } {
  const seconds = typeof interval === "number" ? interval : Number(interval);
  if (!Number.isFinite(seconds) || seconds <= 0) return { unit: "none", count: 0 };
  const units: [number, "day" | "hour" | "minute"][] = [
    [86400, "day"],
    [3600, "hour"],
    [60, "minute"],
  ];
  for (const [size, unit] of units) {
    if (seconds % size === 0 || seconds >= size * 2) {
      return { unit, count: Math.round(seconds / size) };
    }
  }
  return { unit: "second", count: seconds };
}

export function AutomationSettings({
  scheduleConfig,
  cleanupConfig,
  onScheduleChange,
  onCleanupChange,
  isAutoSavingSchedule,
  isAutoSavingCleanup,
  onCleanupRunRecorded,
  protectionCard,
}: AutomationSettingsProps) {
  const t = useTranslations("config.automation");
  const tCommon = useTranslations("common");
  // Re-render timestamps when the user changes the 12h/24h preference.
  useTimeFormat();

  /**
   * The three choices for a repository whose source is gone. What archive and
   * delete do depends on the destination switch right under them: with it off
   * only gitea-mirror's own list changes (#558), so the tiles say so instead of
   * promising a change on the destination.
   */
  const orphanActions = (applyToDestination: boolean) => [
    {
      value: "skip" as const,
      label: t("orphanSkip"),
      description: t("orphanSkipDescription"),
      icon: CircleOff,
      info: t("orphanSkipInfo"),
    },
    {
      value: "archive" as const,
      label: t("orphanArchive"),
      description: applyToDestination
        ? t("orphanArchiveDescription")
        : t("orphanArchiveDescriptionLocal"),
      icon: Archive,
      info: applyToDestination
        ? t("orphanArchiveInfo")
        : t("orphanArchiveInfoLocal"),
    },
    {
      value: "delete" as const,
      label: t("orphanDelete"),
      description: applyToDestination
        ? t("orphanDeleteDescription")
        : t("orphanDeleteDescriptionLocal"),
      icon: Trash2,
      info: applyToDestination
        ? t("orphanDeleteInfo")
        : t("orphanDeleteInfoLocal"),
    },
  ];

  const browserTimezone =
    typeof Intl !== "undefined"
      ? Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC"
      : "UTC";

  // The timezone the scheduler really uses. It used to be shown as the
  // browser timezone whenever UTC was stored, which made the card promise a
  // local 22:00 while the sync ran at 22:00 UTC (#427). The chip below offers
  // a one-click switch to the browser timezone when the two differ.
  const effectiveTimezone = scheduleConfig.timezone || browserTimezone;
  const timezoneDiffers = effectiveTimezone !== browserTimezone;

  // The stored schedule is a plain interval (seconds or a duration such as
  // 8h) rather than a clock schedule. That is what SCHEDULE_INTERVAL and
  // GITEA_MIRROR_INTERVAL produce, and what older versions stored. The card
  // only edits clock schedules, so say what actually runs instead of showing
  // the 22:00 placeholder as if it were saved (#427).
  const isIntervalSchedule = scheduleConfig.scheduleMode === "interval";

  const nextScheduledRun = useMemo(() => {
    if (!scheduleConfig.enabled || isIntervalSchedule) return null;
    const startTime = scheduleConfig.startTime || "22:00";
    const frequencyHours = scheduleConfig.clockFrequencyHours || 24;
    const cronExpression = buildClockCronExpression(startTime, frequencyHours);
    if (!cronExpression) return null;
    try {
      return getNextCronOccurrence(cronExpression, new Date(), effectiveTimezone);
    } catch {
      return null;
    }
  }, [scheduleConfig.enabled, isIntervalSchedule, scheduleConfig.startTime, scheduleConfig.clockFrequencyHours, effectiveTimezone]);

  const switchToBrowserTimezone = () =>
    onScheduleChange({
      ...scheduleConfig,
      scheduleMode: "clock",
      startTime: scheduleConfig.startTime || "22:00",
      clockFrequencyHours: scheduleConfig.clockFrequencyHours || 24,
      timezone: browserTimezone,
    });

  // The next maintenance run is worked out by the server when the settings
  // are saved (#548), and the page shows it from the saved config.

  // Run now on both cleanup cards (#547). Database maintenance reports in its
  // Run now row, repository cleanup in its footer line; the divider above each
  // shows progress while a run is going.
  const maintenanceRun = useDatabaseMaintenanceRun(onCleanupRunRecorded);
  const repositoryRun = useRepositoryCleanupRun();
  // A period outside the list (set through the API or an environment
  // variable) is shown in days.
  const retention =
    retentionPeriods.find((option) => option.value === cleanupConfig.retentionDays) ??
    { unit: "day" as const, count: Math.round(cleanupConfig.retentionDays / 86400) };
  // As it reads after "older than", which some languages inflect.
  const retentionAge = t("retentionAge", { unit: retention.unit, count: retention.count });
  const cleanupRuns = cleanupFrequency(cleanupConfig.retentionDays);
  const interval = intervalParts(scheduleConfig.interval);

  const savingSpinner = (saving?: boolean) =>
    saving ? (
      <Activity className="h-4 w-4 animate-spin text-muted-foreground" />
    ) : undefined;

  return (
    <div className="flex flex-col gap-6">
      {/* The two schedules side by side at the same height, then the two
          full width cards that decide what happens when the source changes:
          history rewritten, or the repository gone. A card that is switched
          off shrinks to its header and footer, so the pair only shares a row
          when both are on or both are off; otherwise the off card would be
          stretched into an empty box. */}
      <div
        className={cn(
          "grid grid-cols-1 items-stretch gap-6",
          scheduleConfig.enabled === cleanupConfig.enabled && "lg:grid-cols-2"
        )}
      >
        {/* Automatic Syncing */}
        <SettingsCard
          icon={RefreshCw}
          title={t("automaticSyncing")}
          enabled={scheduleConfig.enabled}
          onEnabledChange={(checked) =>
            onScheduleChange({
              ...scheduleConfig,
              enabled: checked,
              timezone: checked ? browserTimezone : scheduleConfig.timezone,
              startTime: scheduleConfig.startTime || "22:00",
              clockFrequencyHours: scheduleConfig.clockFrequencyHours || 24,
              scheduleMode: "clock",
            })
          }
          headerAction={savingSpinner(isAutoSavingSchedule)}
          footer={
            <RunTimesFooter>
              <StatusFooterItem
                icon={History}
                label={t("lastSync")}
                value={
                  scheduleConfig.lastRun
                    ? formatDate(scheduleConfig.lastRun)
                    : tCommon("never")
                }
              />
              {scheduleConfig.enabled ? (
                <StatusFooterItem
                  icon={Calendar}
                  label={t("nextSync")}
                  value={
                    scheduleConfig.nextRun
                      ? formatDate(scheduleConfig.nextRun)
                      : nextScheduledRun
                        ? formatDate(nextScheduledRun)
                        : t("calculating")
                  }
                  valueClassName="text-foreground"
                />
              ) : (
                <span className="text-xs text-muted-foreground/70">
                  {t("syncingOffHint")}
                </span>
              )}
            </RunTimesFooter>
          }
        >
          {scheduleConfig.enabled && (
            <>
              <CardSection>
                <SectionTitle
                  action={
                    timezoneDiffers ? (
                      <button
                        type="button"
                        onClick={switchToBrowserTimezone}
                        title={t("switchTimezone", { timezone: browserTimezone })}
                        className="inline-flex items-center gap-1.5 rounded-full bg-muted px-2.5 py-1 text-[11px] text-muted-foreground hover:bg-muted/70 hover:text-foreground"
                      >
                        <Globe className="h-3 w-3" />
                        {effectiveTimezone}
                        <span className="text-muted-foreground/60">· {t("useTimezone", { timezone: browserTimezone })}</span>
                      </button>
                    ) : (
                      <span className="inline-flex items-center gap-1.5 rounded-full bg-muted px-2.5 py-1 text-[11px] text-muted-foreground">
                        <Globe className="h-3 w-3" />
                        {effectiveTimezone}
                      </span>
                    )
                  }
                >
                  {t("schedule")}
                </SectionTitle>

                {isIntervalSchedule && (
                  <p className="flex items-start gap-2 rounded-md border border-dashed border-border px-3 py-2 text-xs text-muted-foreground">
                    <Info className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                    <span>
                      {t("intervalSyncing", { unit: interval.unit, count: interval.count })}
                      {" "}{t("intervalSource")}
                      {" "}{t("intervalSwitch")}
                    </span>
                  </p>
                )}

                <div className="grid gap-3 sm:grid-cols-2">
                  <div className="space-y-1.5">
                    <Label
                      htmlFor="clock-frequency"
                      className="text-xs font-medium text-muted-foreground"
                    >
                      {t("frequency")}
                    </Label>
                    <Select
                      value={isIntervalSchedule ? "" : String(scheduleConfig.clockFrequencyHours || 24)}
                      onValueChange={(value) =>
                        onScheduleChange({
                          ...scheduleConfig,
                          scheduleMode: "clock",
                          clockFrequencyHours: parseInt(value, 10),
                          startTime: scheduleConfig.startTime || "22:00",
                          timezone: effectiveTimezone,
                        })
                      }
                    >
                      <SelectTrigger id="clock-frequency" className="w-full">
                        <SelectValue placeholder={t("chooseFrequency")} />
                      </SelectTrigger>
                      <SelectContent>
                        {clockFrequencies.map((hours) => (
                          <SelectItem
                            key={hours}
                            value={hours.toString()}
                          >
                            {hours === 24 ? t("daily") : t("everyHours", { hours })}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>

                  <div className="space-y-1.5">
                    <Label
                      htmlFor="clock-start-time"
                      className="text-xs font-medium text-muted-foreground"
                    >
                      {t("startTime")}
                    </Label>
                    <div className="relative">
                      <div className="text-muted-foreground pointer-events-none absolute inset-y-0 left-0 flex items-center justify-center pl-3">
                        <Clock className="size-4" />
                      </div>
                      <Input
                        id="clock-start-time"
                        type="time"
                        value={isIntervalSchedule ? "" : scheduleConfig.startTime || "22:00"}
                        onChange={(event) =>
                          onScheduleChange({
                            ...scheduleConfig,
                            scheduleMode: "clock",
                            startTime: event.target.value,
                            clockFrequencyHours:
                              scheduleConfig.clockFrequencyHours || 24,
                            timezone: effectiveTimezone,
                          })
                        }
                        className="appearance-none pl-9 dark:bg-input/30 [&::-webkit-calendar-picker-indicator]:hidden [&::-webkit-calendar-picker-indicator]:appearance-none"
                      />
                    </div>
                  </div>
                </div>
              </CardSection>
              <CardDivider />
              <CardSection>
                <SwitchRow
                  label={t("autoImport")}
                  description={t("autoImportDescription")}
                  info={t("autoImportInfo")}
                  checked={scheduleConfig.autoImport !== false}
                  onCheckedChange={(checked) =>
                    onScheduleChange({ ...scheduleConfig, autoImport: checked })
                  }
                />
                <SwitchRow
                  label={t("autoMirror")}
                  description={t("autoMirrorDescription")}
                  info={t("autoMirrorInfo")}
                  checked={scheduleConfig.autoMirror ?? false}
                  onCheckedChange={(checked) =>
                    onScheduleChange({ ...scheduleConfig, autoMirror: checked })
                  }
                />
              </CardSection>
              <CardDivider />
              <CardSection>
                {/* Change detection (#740): on unless turned off. */}
                <SwitchRow
                  label={t("syncOnlyChanged")}
                  description={t("syncOnlyChangedDescription")}
                  info={t("syncOnlyChangedInfo")}
                  checked={scheduleConfig.syncOnlyChanged !== false}
                  onCheckedChange={(checked) =>
                    onScheduleChange({ ...scheduleConfig, syncOnlyChanged: checked })
                  }
                />
                {scheduleConfig.syncOnlyChanged !== false && (
                  <OptionRow
                    label={t("fullSync")}
                    description={t("fullSyncDescription")}
                    info={t("fullSyncInfo")}
                    right={
                      <Select
                        value={scheduleConfig.fullSyncEvery === "week" ? "week" : "day"}
                        onValueChange={(value) =>
                          onScheduleChange({
                            ...scheduleConfig,
                            fullSyncEvery: value === "week" ? "week" : "day",
                          })
                        }
                      >
                        <SelectTrigger
                          aria-label={t("fullSync")}
                          className="w-full @min-[24rem]/row:w-[150px]"
                        >
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value="day">{t("fullSyncEveryDay")}</SelectItem>
                          <SelectItem value="week">{t("fullSyncEveryWeek")}</SelectItem>
                        </SelectContent>
                      </Select>
                    }
                  />
                )}
              </CardSection>
            </>
          )}
        </SettingsCard>

        {/* Database Maintenance */}
        <SettingsCard
          icon={Database}
          title={t("databaseMaintenance")}
          enabled={cleanupConfig.enabled}
          onEnabledChange={(checked) =>
            onCleanupChange({ ...cleanupConfig, enabled: checked })
          }
          headerAction={savingSpinner(isAutoSavingCleanup)}
          className="md:h-full"
          footer={
            <RunTimesFooter>
              <StatusFooterItem
                icon={History}
                label={t("lastRun")}
                value={
                  cleanupConfig.lastRun
                    ? formatDate(cleanupConfig.lastRun)
                    : tCommon("never")
                }
              />
              {cleanupConfig.enabled && cleanupConfig.nextRun ? (
                <StatusFooterItem
                  icon={Calendar}
                  label={t("nextRun")}
                  value={formatDate(cleanupConfig.nextRun)}
                  valueClassName="text-foreground"
                />
              ) : (
                <span className="text-xs text-muted-foreground/70">
                  {cleanupConfig.enabled
                    ? t("maintenanceOnHint")
                    : t("maintenanceOffHint")}
                </span>
              )}
            </RunTimesFooter>
          }
        >
          {cleanupConfig.enabled && (
            <>
              <CardSection>
                <SectionTitle>{t("dataRetention")}</SectionTitle>
                <div className="flex items-center gap-3">
                  <Select
                    value={cleanupConfig.retentionDays.toString()}
                    onValueChange={(value) =>
                      onCleanupChange({
                        ...cleanupConfig,
                        retentionDays: parseInt(value, 10),
                      })
                    }
                  >
                    <SelectTrigger id="retention-period" className="w-40">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {retentionPeriods.map((option) => (
                        <SelectItem
                          key={option.value}
                          value={option.value.toString()}
                        >
                          {t("retentionPeriod", { unit: option.unit, count: option.count })}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                  <p className="text-xs text-muted-foreground">
                    {t("cleanupRuns", { unit: cleanupRuns.unit, count: cleanupRuns.count })}
                  </p>
                </div>
                <p className="max-w-md text-[13px] leading-relaxed text-muted-foreground">
                  {t("retentionHelp")}
                </p>
              </CardSection>
              {/* Sits at the bottom of the card, above the footer, like the rows on
                  the syncing card next to it. */}
              <div className="mt-auto">
                <CardDivider busy={maintenanceRun.state.kind === "running"} />
                <CardSection>
                  <DatabaseMaintenanceRunRow
                    state={maintenanceRun.state}
                    retentionAge={retentionAge}
                    onRun={() => maintenanceRun.run(retentionAge)}
                  />
                </CardSection>
              </div>
            </>
          )}
        </SettingsCard>
      </div>

      {protectionCard}

      {/* Repository Cleanup */}
      <SettingsCard
        icon={ArchiveRestore}
        title={t("repositoryCleanup")}
        enabled={Boolean(cleanupConfig.deleteIfNotInGitHub)}
        onEnabledChange={(checked) =>
          onCleanupChange({ ...cleanupConfig, deleteIfNotInGitHub: checked })
        }
        headerAction={savingSpinner(isAutoSavingCleanup)}
        footerBusy={repositoryRun.state.kind === "running"}
        footer={
          // On narrow screens the status line gets its own row above the
          // buttons, so it is never squeezed out.
          <div className="flex w-full min-w-0 flex-col gap-3 sm:flex-row sm:items-center sm:justify-between sm:gap-4">
            <RepositoryCleanupFooterStatus state={repositoryRun.state} />
            <div className="flex shrink-0 flex-wrap items-center justify-end gap-2">
              {cleanupConfig.deleteIfNotInGitHub && (
                <RunRepositoryCleanupButton
                  config={cleanupConfig}
                  state={repositoryRun.state}
                  onRun={repositoryRun.run}
                />
              )}
              <ReconcileDestinationButton />
            </div>
          </div>
        }
      >
        {cleanupConfig.deleteIfNotInGitHub && (
          <>
            <CardSection>
              <SectionTitle>{t("whenSourceGone")}</SectionTitle>
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                {orphanActions(Boolean(cleanupConfig.deleteFromGitea)).map((action) => (
                  <OptionTile
                    key={action.value}
                    icon={action.icon}
                    label={action.label}
                    description={action.description}
                    info={action.info}
                    selected={
                      (cleanupConfig.orphanedRepoAction ?? "archive") ===
                      action.value
                    }
                    onSelect={() =>
                      onCleanupChange({
                        ...cleanupConfig,
                        orphanedRepoAction: action.value,
                      })
                    }
                  />
                ))}
              </div>
              {/* Part of the choice above, so it sits right under it and is
                  named after the action (#601). Off, the action still
                  happens, in gitea-mirror's own list only. */}
              {(cleanupConfig.orphanedRepoAction ?? "archive") !== "skip" && (
                <SwitchRow
                  label={
                    cleanupConfig.orphanedRepoAction === "delete"
                      ? t("deleteOnDestination")
                      : t("archiveOnDestination")
                  }
                  description={
                    cleanupConfig.orphanedRepoAction === "delete"
                      ? t("deleteOnDestinationDescription")
                      : t("archiveOnDestinationDescription")
                  }
                  info={t("onDestinationInfo")}
                  checked={Boolean(cleanupConfig.deleteFromGitea)}
                  onCheckedChange={(checked) =>
                    onCleanupChange({ ...cleanupConfig, deleteFromGitea: checked })
                  }
                />
              )}
            </CardSection>
            <CardDivider />
            <CardSection>
              {(cleanupConfig.orphanedRepoAction ?? "archive") !== "skip" && (
                <OptionRow
                  label={t("waitBeforeActing")}
                  description={t("waitDescription")}
                  info={t("waitInfo")}
                  right={
                    <div className="flex shrink-0 items-center gap-2 text-xs text-muted-foreground">
                      <input
                        id="cleanup-grace-days"
                        type="number"
                        min="0"
                        inputMode="numeric"
                        value={cleanupConfig.orphanedRepoGraceDays ?? 0}
                        onChange={(event) => {
                          const value = parseInt(event.target.value, 10);
                          onCleanupChange({
                            ...cleanupConfig,
                            orphanedRepoGraceDays: Number.isFinite(value) ? Math.max(0, value) : 0,
                          });
                        }}
                        className="w-16 rounded border border-input bg-background px-2 py-1 text-xs text-foreground"
                      />
                      <label htmlFor="cleanup-grace-days">
                        {t("graceDaysUnit", { count: cleanupConfig.orphanedRepoGraceDays ?? 0 })}
                      </label>
                    </div>
                  }
                />
              )}
              <SwitchRow
                label={t("dryRun")}
                description={t("dryRunDescription")}
                checked={Boolean(cleanupConfig.dryRun)}
                onCheckedChange={(checked) =>
                  onCleanupChange({ ...cleanupConfig, dryRun: checked })
                }
              />
            </CardSection>
          </>
        )}
      </SettingsCard>
    </div>
  );
}

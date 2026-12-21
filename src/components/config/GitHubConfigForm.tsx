import React, { useState } from "react";
import { Button } from "@/components/ui/button";
import { githubApi } from "@/lib/api";
import type {
  GitHubConfig,
  MirrorOptions,
  AdvancedOptions,
  GiteaConfig,
  BackupStrategy,
  BackupWatchBranches,
  SourceProvider,
  ConfigLockState,
} from "@/types/config";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { toast } from "sonner";
import { useTranslations } from "use-intl";
import {
  Activity,
  CircleOff,
  DatabaseBackup,
  ExternalLink,
  Hand,
  KeyRound,
  PlugZap,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
} from "lucide-react";
import { SiGitea, SiGitee, SiGithub, SiGitlab } from "react-icons/si";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  SOURCE_PROVIDER_DEFAULT_URLS,
  SOURCE_PROVIDER_LABELS,
  isBetaSourceProvider,
} from "@/lib/source-providers/kinds";
import { DESTINATION_PROVIDER_LABELS, isPushDestinationKind } from "@/lib/destination-kinds";
import { GitHubMirrorSettings } from "./GitHubMirrorSettings";
import { HostLockNotice } from "./HostLockNotice";
import { BrowseSnapshotsButton } from "@/components/snapshots/SnapshotsDialog";
import { useSourceProviderCopy } from "./SourcesCard";
import {
  SettingsCard,
  SectionTitle,
  SwitchRow,
  OptionRow,
  OptionTile,
  SegmentedControl,
  StatusFooterItem,
  CardDivider,
  CardSection,
} from "./settings-ui";

interface GitHubConfigFormProps {
  config: GitHubConfig;
  setConfig: React.Dispatch<React.SetStateAction<GitHubConfig>>;
  mirrorOptions: MirrorOptions;
  setMirrorOptions: React.Dispatch<React.SetStateAction<MirrorOptions>>;
  advancedOptions: AdvancedOptions;
  setAdvancedOptions: React.Dispatch<React.SetStateAction<AdvancedOptions>>;
  giteaConfig?: GiteaConfig;
  setGiteaConfig?: React.Dispatch<React.SetStateAction<GiteaConfig>>;
  onAutoSave?: (
    githubConfig: GitHubConfig,
    options?: { confirmSourceChange?: boolean }
  ) => Promise<void>;
  onMirrorOptionsAutoSave?: (mirrorOptions: MirrorOptions) => Promise<void>;
  onAdvancedOptionsAutoSave?: (advancedOptions: AdvancedOptions) => Promise<void>;
  onGiteaAutoSave?: (
    giteaConfig: GiteaConfig,
    options?: { confirmDestinationChange?: boolean }
  ) => Promise<void>;
  isAutoSaving?: boolean;
  /** Set once repositories were imported: the source can only change with confirmation. */
  sourceLock?: ConfigLockState["source"];
  /** Whether automatic syncing is on, which turning off the destination's own schedule needs (#731). */
  scheduleEnabled?: boolean;
  /** Which card to render: the connection card, Repository Selection (the
   *  Mirroring tab), Destructive Update Protection (the Automation tab), or
   *  both of the last two stacked. */
  part?: "connection" | "selection" | "protection" | "settings";
}

type SourceProviderMeta = {
  value: SourceProvider;
  label: string;
  icon: React.ComponentType<{ className?: string }>;
  /** Appended to the instance URL to reach the token settings page. */
  tokenSettingsPath: string;
  scopes: string[];
  /** Short pill shown next to the option, e.g. BETA. */
  badge?: string;
};

// The text of each provider (placeholders, token steps) comes from
// useSourceProviderCopy, shared with the Sources card.
const sourceProviders: SourceProviderMeta[] = [
  {
    value: "github",
    label: SOURCE_PROVIDER_LABELS.github,
    icon: SiGithub,
    tokenSettingsPath: "/settings/tokens",
    scopes: ["repo", "admin:org"],
  },
  {
    value: "gitlab",
    label: SOURCE_PROVIDER_LABELS.gitlab,
    icon: SiGitlab,
    badge: isBetaSourceProvider("gitlab") ? "BETA" : undefined,
    tokenSettingsPath: "/-/user_settings/personal_access_tokens",
    scopes: ["read_api", "read_repository"],
  },
  {
    value: "gitea",
    label: SOURCE_PROVIDER_LABELS.gitea,
    icon: SiGitea,
    badge: isBetaSourceProvider("gitea") ? "BETA" : undefined,
    tokenSettingsPath: "/user/settings/applications",
    scopes: ["read:repository", "read:user", "read:organization", "read:issue"],
  },
  {
    value: "gitee",
    label: SOURCE_PROVIDER_LABELS.gitee,
    icon: SiGitee,
    badge: isBetaSourceProvider("gitee") ? "BETA" : undefined,
    tokenSettingsPath: "/profile/personal_access_tokens",
    scopes: ["projects", "user_info", "groups"],
  },
];

export function GitHubConfigForm({
  config,
  setConfig,
  mirrorOptions,
  setMirrorOptions,
  advancedOptions,
  setAdvancedOptions,
  giteaConfig,
  setGiteaConfig,
  onAutoSave,
  onMirrorOptionsAutoSave,
  onAdvancedOptionsAutoSave,
  onGiteaAutoSave,
  isAutoSaving,
  sourceLock,
  scheduleEnabled = false,
  part = "connection"
}: GitHubConfigFormProps) {
  const t = useTranslations("config.github");
  const tSources = useTranslations("config.sources");
  const tCommon = useTranslations("common");
  const providerCopy = useSourceProviderCopy();
  const [isLoading, setIsLoading] = useState(false);
  const [sourceUnlocked, setSourceUnlocked] = useState(false);
  const sourceLocked = Boolean(sourceLock?.locked) && !sourceUnlocked;

  const provider: SourceProvider = config.provider ?? "github";
  const providerMeta =
    sourceProviders.find((option) => option.value === provider) ?? sourceProviders[0];
  const providerLabel = providerMeta.label;
  const copy = providerCopy[providerMeta.value];
  const backupStrategies = [
    {
      value: "disabled" as const,
      label: t("backup.disabled.label"),
      description: t("backup.disabled.description"),
      icon: CircleOff,
      info: t("backup.disabled.info"),
      footer: t("backup.disabled.footer"),
    },
    {
      value: "always" as const,
      label: t("backup.always.label"),
      description: t("backup.always.description"),
      icon: DatabaseBackup,
      info: t("backup.always.info"),
      footer: t("backup.always.footer"),
    },
    {
      value: "on-force-push" as const,
      label: t("backup.smart.label"),
      description: t("backup.smart.description"),
      icon: Sparkles,
      info: t("backup.smart.info"),
      footer: t("backup.smart.footer"),
    },
    {
      value: "block-on-force-push" as const,
      label: t("backup.block.label"),
      description: t("backup.block.description"),
      icon: Hand,
      info: t("backup.block.info"),
      footer: t("backup.block.footer"),
    },
  ];
  const defaultInstanceUrl = SOURCE_PROVIDER_DEFAULT_URLS[provider];
  const instanceUrl = (config.url ?? "").trim() || defaultInstanceUrl;
  const tokenSettingsUrl = `${instanceUrl.replace(/\/+$/, "")}${providerMeta.tokenSettingsPath}`;

  const handleProviderChange = (value: string) => {
    const nextProvider = value as SourceProvider;
    const newConfig: GitHubConfig = {
      ...config,
      provider: nextProvider,
      // GitHub has no per-config instance URL (GHES routing uses GH_API_URL).
      url: nextProvider === "github" ? "" : config.url ?? "",
    };
    setConfig(newConfig);
    if (onAutoSave) {
      onAutoSave(newConfig, { confirmSourceChange: sourceUnlocked });
    }
  };

  const handleChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const { name, value, type, checked } = e.target;

    const newConfig = {
      ...config,
      [name]: type === "checkbox" ? checked : value,
    };

    setConfig(newConfig);

    // Auto-save for all field changes. Once the source was unlocked through
    // the dialog, the save carries the confirmation the API requires.
    if (onAutoSave) {
      onAutoSave(newConfig, { confirmSourceChange: sourceUnlocked });
    }
  };

  const testConnection = async () => {
    if (!config.token) {
      toast.error(tSources("tokenRequired", { provider: providerLabel }));
      return;
    }

    setIsLoading(true);

    try {
      const result = await githubApi.testConnection(config.token, {
        provider,
        url: config.url,
      });
      if (result.success) {
        toast.success(tSources("connected", { provider: providerLabel }));
      } else {
        toast.error(
          result.message || tSources("connectFailed", { provider: providerLabel })
        );
      }
    } catch (error) {
      toast.error(
        error instanceof Error ? error.message : tCommon("unknownError")
      );
    } finally {
      setIsLoading(false);
    }
  };

  const updateGitea = (newConfig: GiteaConfig) => {
    if (!setGiteaConfig) return;
    setGiteaConfig(newConfig);
    if (onGiteaAutoSave) onGiteaAutoSave(newConfig);
  };

  const backupStrategy = giteaConfig?.backupStrategy ?? "on-force-push";
  const destinationLabel = DESTINATION_PROVIDER_LABELS[giteaConfig?.provider ?? "gitea"];
  const backupWatchBranches: BackupWatchBranches =
    giteaConfig?.backupWatchBranches === "default" ? "default" : "all";

  if (part === "connection") {
    return (
      <SettingsCard
        icon={providerMeta.icon}
        title={t("connectionTitle", { provider: providerLabel })}
        headerAction={
          <div className="flex items-center gap-3">
            {isAutoSaving && (
              <Activity className="h-4 w-4 animate-spin text-muted-foreground" />
            )}
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={testConnection}
              disabled={isLoading || !config.token}
            >
              <PlugZap className="mr-1.5 h-3.5 w-3.5" />
              {isLoading ? tCommon("testing") : tCommon("test")}
            </Button>
          </div>
        }
      >
        <CardSection>
          <div className="space-y-1.5">
            <Label
              htmlFor="source-provider"
              className="text-xs font-medium text-muted-foreground"
            >
              {tSources("sourceLabel")}
            </Label>
            <Select value={provider} onValueChange={handleProviderChange} disabled={sourceLocked}>
              <SelectTrigger id="source-provider" className="w-full">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {sourceProviders.map((option) => (
                  <SelectItem key={option.value} value={option.value}>
                    <span className="flex items-center gap-2">
                      <option.icon className="h-3.5 w-3.5" />
                      {option.label}
                      {option.badge && (
                        <span className="rounded-full bg-muted px-1.5 py-0.5 text-[9px] font-semibold tracking-wider text-muted-foreground">
                          {option.badge}
                        </span>
                      )}
                    </span>
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <p className="text-[11px] text-muted-foreground/80">
              {provider === "github" || provider === "gitlab"
                ? providerCopy[provider].help
                : providerCopy.gitea.help}
            </p>
            {sourceLock?.locked && (
              <HostLockNotice
                summary={tSources("lockSummary", {
                  count: sourceLock.repositoryCount,
                  provider: providerLabel,
                })}
                title={tSources("changeTitle")}
                consequences={[
                  tSources("consequenceTied"),
                  tSources("consequenceCleanup"),
                  tSources("consequenceNewImports"),
                ]}
                changeLabel={tSources("changeSource")}
                unlocked={sourceUnlocked}
                onUnlock={() => setSourceUnlocked(true)}
              />
            )}
          </div>

          {provider !== "github" && (
            <div className="space-y-1.5">
              <Label
                htmlFor="source-url"
                className="text-xs font-medium text-muted-foreground"
              >
                {tSources("instanceUrl")}
              </Label>
              <Input
                id="source-url"
                name="url"
                type="url"
                value={config.url ?? ""}
                onChange={handleChange}
                placeholder={defaultInstanceUrl}
                disabled={sourceLocked}
              />
              <p className="text-[11px] text-muted-foreground/80">
                {tSources("instanceUrlHint", { host: defaultInstanceUrl.replace(/^https?:\/\//, "") })}
              </p>
            </div>
          )}

          <div className="space-y-1.5">
            <Label
              htmlFor="github-username"
              className="text-xs font-medium text-muted-foreground"
            >
              {tSources("username")}
            </Label>
            <Input
              id="github-username"
              name="username"
              type="text"
              autoComplete="off"
              value={config.username}
              onChange={handleChange}
              placeholder={copy.usernamePlaceholder}
              required
            />
          </div>

          <div className="space-y-1.5">
            <Label
              htmlFor="github-token"
              className="text-xs font-medium text-muted-foreground"
            >
              {tSources("tokenLabel")}
            </Label>
            <Input
              id="github-token"
              name="token"
              type="password"
              autoComplete="new-password"
              value={config.token}
              onChange={handleChange}
              placeholder={copy.tokenPlaceholder}
            />
            <p className="text-[11px] text-muted-foreground/80">
              {copy.tokenHint}
            </p>
          </div>

          <div className="space-y-3 rounded-lg bg-muted/40 p-4">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2">
                <KeyRound className="h-4 w-4 text-muted-foreground" />
                <span className="text-[13px] font-semibold text-muted-foreground">
                  {tSources("creatingToken")}
                </span>
              </div>
              <a
                href={tokenSettingsUrl}
                target="_blank"
                rel="noopener noreferrer"
                title={tSources("openUrl", { url: tokenSettingsUrl.replace(/^https?:\/\//, "") })}
                aria-label={tSources("openTokenSettings", { provider: providerLabel })}
                className="text-muted-foreground hover:text-foreground"
              >
                <ExternalLink className="h-4 w-4" />
              </a>
            </div>
            <ol className="list-decimal space-y-1.5 pl-4 text-xs leading-relaxed text-muted-foreground">
              {copy.tokenSteps.map((step) => (
                <li key={step}>{step}</li>
              ))}
            </ol>
            <div className="flex flex-wrap items-center gap-2">
              {providerMeta.scopes.map((scope) => (
                <code
                  key={scope}
                  className="rounded bg-muted px-2 py-0.5 font-mono text-[11px] text-muted-foreground"
                >
                  {scope}
                </code>
              ))}
            </div>
          </div>
        </CardSection>
      </SettingsCard>
    );
  }

  const selection = (
    <GitHubMirrorSettings
      part="selection"
      githubConfig={config}
      mirrorOptions={mirrorOptions}
      advancedOptions={advancedOptions}
      onGitHubConfigChange={(newConfig) => {
        setConfig(newConfig);
        if (onAutoSave) onAutoSave(newConfig);
      }}
      onMirrorOptionsChange={(newOptions) => {
        setMirrorOptions(newOptions);
        if (onMirrorOptionsAutoSave) onMirrorOptionsAutoSave(newOptions);
      }}
      onAdvancedOptionsChange={(newOptions) => {
        setAdvancedOptions(newOptions);
        if (onAdvancedOptionsAutoSave) onAdvancedOptionsAutoSave(newOptions);
      }}
    />
  );

  const protection =
    giteaConfig && setGiteaConfig ? (
      <SettingsCard
        icon={ShieldAlert}
        title={t("protectionTitle")}
        footer={
          // What the selected mode means for snapshots, including that
          // approving a held sync takes one. Snapshots taken before the mode
          // was turned off stay browsable (#810). On narrow screens the
          // status line gets its own row above the button.
          <div className="flex w-full min-w-0 flex-col gap-3 sm:flex-row sm:items-center sm:justify-between sm:gap-4">
            <StatusFooterItem
              icon={backupStrategy === "disabled" ? ShieldAlert : ShieldCheck}
              label={
                (
                  backupStrategies.find((opt) => opt.value === backupStrategy) ??
                  backupStrategies.find((opt) => opt.value === "on-force-push")!
                ).footer
              }
            />
            {!isPushDestinationKind(giteaConfig.provider ?? "gitea") && (
              <div className="flex shrink-0 justify-end">
                <BrowseSnapshotsButton />
              </div>
            )}
          </div>
        }
      >
        <CardSection>
          <SectionTitle>{t("forcePushHeading")}</SectionTitle>
          {/* Full width on the Automation tab: one row of four where it fits,
              like the three choices on Repository Cleanup. */}
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-4">
            {backupStrategies.map((opt) => (
              <OptionTile
                key={opt.value}
                icon={opt.icon}
                label={opt.label}
                description={opt.description}
                info={opt.info}
                selected={backupStrategy === opt.value}
                onSelect={() =>
                  updateGitea({
                    ...giteaConfig,
                    backupStrategy: opt.value as BackupStrategy,
                  })
                }
              />
            ))}
          </div>
        </CardSection>

        {(backupStrategy === "on-force-push" || backupStrategy === "block-on-force-push") && (
          <>
            <CardDivider />
            <CardSection>
              {/* Which branches count (#657). */}
              <OptionRow
                label={t("branchesToWatch")}
                description={
                  backupWatchBranches === "default"
                    ? t("watchDefaultHelp")
                    : t("watchAllHelp")
                }
                right={
                  <SegmentedControl<BackupWatchBranches>
                    className="@min-[24rem]/row:w-72"
                    options={[
                      { value: "all", label: t("allBranches") },
                      { value: "default", label: t("defaultBranch") },
                    ]}
                    value={backupWatchBranches}
                    onChange={(value) => updateGitea({ ...giteaConfig, backupWatchBranches: value })}
                  />
                }
              />
            </CardSection>
          </>
        )}

        {backupStrategy !== "disabled" && (
          <>
            <CardDivider />
            <CardSection>
              {/* Two short number fields and the path, which gets the rest of
                  the row instead of three equal thirds. */}
              <div className="grid grid-cols-1 gap-4 sm:grid-cols-[10rem_10rem_minmax(0,1fr)]">
                <div className="space-y-1.5">
                  <Label
                    htmlFor="backup-retention"
                    className="text-xs font-medium text-muted-foreground"
                  >
                    {t("retentionCount")}
                  </Label>
                  <Input
                    id="backup-retention"
                    name="backupRetentionCount"
                    type="number"
                    min={1}
                    value={giteaConfig.backupRetentionCount ?? 5}
                    onChange={(e) =>
                      updateGitea({
                        ...giteaConfig,
                        backupRetentionCount: Math.max(1, Number.parseInt(e.target.value, 10) || 5),
                      })
                    }
                  />
                </div>
                <div className="space-y-1.5">
                  <Label
                    htmlFor="backup-retention-days"
                    className="text-xs font-medium text-muted-foreground"
                  >
                    {t("retentionDays")}
                  </Label>
                  <Input
                    id="backup-retention-days"
                    name="backupRetentionDays"
                    type="number"
                    min={0}
                    value={giteaConfig.backupRetentionDays ?? 30}
                    onChange={(e) =>
                      updateGitea({
                        ...giteaConfig,
                        backupRetentionDays: Math.max(0, Number.parseInt(e.target.value, 10) || 0),
                      })
                    }
                  />
                  <p className="text-[11px] text-muted-foreground/80">
                    {t("retentionDaysHelp")}
                  </p>
                </div>
                <div className="space-y-1.5">
                  <Label
                    htmlFor="backup-directory"
                    className="text-xs font-medium text-muted-foreground"
                  >
                    {t("snapshotDirectory")}
                  </Label>
                  <Input
                    id="backup-directory"
                    name="backupDirectory"
                    type="text"
                    value={giteaConfig.backupDirectory || "data/repo-backups"}
                    onChange={(e) =>
                      updateGitea({ ...giteaConfig, backupDirectory: e.target.value })
                    }
                    placeholder="data/repo-backups"
                  />
                </div>
              </div>

              {(backupStrategy === "always" || backupStrategy === "on-force-push") && (
                <SwitchRow
                  label={t("blockOnFailure")}
                  description={t("blockOnFailureHelp")}
                  checked={Boolean(giteaConfig.blockSyncOnBackupFailure)}
                  onCheckedChange={(checked) =>
                    updateGitea({ ...giteaConfig, blockSyncOnBackupFailure: checked })
                  }
                />
              )}

              {/* Gitea's own pulls skip the check; with automatic syncing on,
                  they can be turned off (#731). A push destination has none. */}
              {!isPushDestinationKind(giteaConfig.provider ?? "gitea") && (
                <SwitchRow
                  label={t("ownScheduleOff", { destination: destinationLabel })}
                  description={
                    scheduleEnabled
                      ? t("ownScheduleOffHelp")
                      : t("ownScheduleOffNeedsSchedule")
                  }
                  checked={Boolean(giteaConfig.disableMirrorInterval) && Boolean(scheduleEnabled)}
                  disabled={!scheduleEnabled}
                  onCheckedChange={(checked) =>
                    updateGitea({ ...giteaConfig, disableMirrorInterval: checked })
                  }
                />
              )}
            </CardSection>
          </>
        )}
      </SettingsCard>
    ) : null;

  if (part === "selection") return selection;
  if (part === "protection") return protection;

  return (
    <div className="flex flex-col gap-6">
      {selection}
      {protection}
    </div>
  );
}

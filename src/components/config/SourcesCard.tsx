import React, { useState } from "react";
import { isolate } from "@/i18n/format-locale";
import { Button } from "@/components/ui/button";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  Activity,
  Download,
  ExternalLink,
  Globe,
  KeyRound,
  Layers,
  Lock,
  Pencil,
  Plus,
  PlugZap,
  Trash2,
} from "lucide-react";
import { SiGit, SiGitea, SiGitee, SiGithub, SiGitlab } from "react-icons/si";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { toast } from "sonner";
import { useTranslations } from "use-intl";
import { githubApi } from "@/lib/api";
import { withBase } from "@/lib/base-path";
import type { SourceApiRecord, SourceProvider } from "@/types/config";
import {
  SOURCE_PROVIDER_DEFAULT_URLS,
  SOURCE_PROVIDER_LABELS,
  isBetaSourceProvider,
  isValidSourceUrl,
} from "@/lib/source-providers/kinds";
import { invalidateConfigCache } from "@/hooks/useConfigStatus";
import { HostLockNotice } from "./HostLockNotice";
import { SourceRateLimitMeters, useSourceRateLimits } from "./SourceRateLimits";
import { CardDivider, CardSection, SettingsCard, StatusFooterItem } from "./settings-ui";

const SOURCES_API_PATH = withBase("/api/sources");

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
  {
    value: "git",
    label: SOURCE_PROVIDER_LABELS.git,
    icon: SiGit,
    badge: isBetaSourceProvider("git") ? "BETA" : undefined,
    tokenSettingsPath: "",
    scopes: [],
  },
];

function providerMetaFor(provider: SourceProvider): SourceProviderMeta {
  return sourceProviders.find((option) => option.value === provider) ?? sourceProviders[0];
}

export type SourceProviderCopy = {
  usernamePlaceholder: string;
  tokenPlaceholder: string;
  tokenHint: string;
  tokenSteps: string[];
  /** What the provider mirrors, under the provider picker. */
  help: string;
};

/** The text of each source provider's form, shared with GitHubConfigForm. */
export function useSourceProviderCopy(): Record<SourceProvider, SourceProviderCopy> {
  const t = useTranslations("config.sources");
  const reposHint = t("tokenHintRepos");
  const otherHelp = t("help.other");
  return {
    github: {
      usernamePlaceholder: t("providers.github.usernamePlaceholder"),
      tokenPlaceholder: t("providers.github.tokenPlaceholder"),
      tokenHint: reposHint,
      tokenSteps: [
        t("providers.github.step1"),
        t("providers.github.step2"),
        t("providers.github.step3"),
      ],
      help: t("help.github"),
    },
    gitlab: {
      usernamePlaceholder: t("providers.gitlab.usernamePlaceholder"),
      tokenPlaceholder: t("providers.gitlab.tokenPlaceholder"),
      tokenHint: t("providers.gitlab.tokenHint"),
      tokenSteps: [t("providers.gitlab.step1"), t("providers.gitlab.step2"), t("stepPaste")],
      help: t("help.gitlab"),
    },
    gitea: {
      usernamePlaceholder: t("providers.gitea.usernamePlaceholder"),
      tokenPlaceholder: t("providers.gitea.tokenPlaceholder"),
      tokenHint: reposHint,
      tokenSteps: [t("providers.gitea.step1"), t("providers.gitea.step2"), t("stepPaste")],
      help: t("help.gitea"),
    },
    gitee: {
      usernamePlaceholder: t("providers.gitee.usernamePlaceholder"),
      tokenPlaceholder: t("providers.gitee.tokenPlaceholder"),
      tokenHint: reposHint,
      tokenSteps: [t("providers.gitee.step1"), t("providers.gitee.step2"), t("stepPaste")],
      help: otherHelp,
    },
    git: {
      usernamePlaceholder: t("providers.git.usernamePlaceholder"),
      tokenPlaceholder: t("providers.git.tokenPlaceholder"),
      tokenHint: t("providers.git.tokenHint"),
      tokenSteps: [],
      help: t("help.git"),
    },
  };
}

function sourceHost(source: SourceApiRecord): string {
  const url = (source.url ?? "").trim() || SOURCE_PROVIDER_DEFAULT_URLS[source.provider];
  return url.replace(/^https?:\/\//, "").replace(/\/+$/, "");
}

/**
 * The token settings page of an instance, or null when the URL is not an
 * http(s) URL. The link is built scheme first from constant strings and the
 * parsed host and path, never from the typed text itself, so a pasted
 * `javascript:` URL can never become the link target.
 */
function tokenSettingsUrlFor(instanceUrl: string, settingsPath: string): string | null {
  if (!isValidSourceUrl(instanceUrl)) return null;
  let parsed: URL;
  try {
    parsed = new URL(instanceUrl);
  } catch {
    return null;
  }
  const scheme = parsed.protocol === "http:" ? "http://" : "https://";
  const basePath = parsed.pathname.replace(/\/+$/, "");
  return scheme + parsed.host + basePath + settingsPath;
}

interface SourcesCardProps {
  /** Connected sources from the config API; empty until one is added. */
  sources: SourceApiRecord[];
  /** Refetches the config so the list, locks and counts stay fresh. */
  onRefresh: () => Promise<void>;
  /** The import button, shown in the footer once a source exists. */
  importAction?: React.ReactNode;
  /**
   * Side by side with another card (md and up), take that card's height and
   * scroll the list when it is longer. The editor still grows the card, so a
   * form never scrolls inside it.
   */
  matchHeight?: boolean;
}

type SourcesMutationResponse = {
  success?: boolean;
  message?: string;
  /** Present when a locked source change needs explicit confirmation. */
  lock?: string;
  source?: SourceApiRecord;
};

type EditorState = {
  /** Source being edited; null when adding a new one. */
  source: SourceApiRecord | null;
  provider: SourceProvider;
  url: string;
  username: string;
  token: string;
  authType: "pat" | "app";
  appId: string;
  installationId: string;
  privateKey: string;
  /** Set once the lock dialog confirmed changing provider or instance URL. */
  sourceUnlocked: boolean;
};

/**
 * The Connections tab source card: one row per connected source, with the
 * add/edit form reusing the connection fields of the single-source era.
 */
export function SourcesCard({ sources, onRefresh, importAction, matchHeight = false }: SourcesCardProps) {
  const t = useTranslations("config.sources");
  const tCommon = useTranslations("common");
  const rateLimits = useSourceRateLimits(sources);
  const providerCopy = useSourceProviderCopy();
  const sourceChangeConsequences = [
    t("consequenceTied"),
    t("consequenceCleanup"),
    t("consequenceNewImports"),
  ];
  const [editor, setEditor] = useState<EditorState | null>(null);
  const [isTesting, setIsTesting] = useState(false);
  const [isSaving, setIsSaving] = useState(false);
  const [isRemoving, setIsRemoving] = useState(false);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [confirmChangeMessage, setConfirmChangeMessage] = useState<string | null>(null);
  const [removeTarget, setRemoveTarget] = useState<SourceApiRecord | null>(null);

  const editing = editor?.source ?? null;
  const editingLocked = Boolean(editing?.locked) && !editor?.sourceUnlocked;
  const provider = editor?.provider ?? "github";
  const providerMeta = providerMetaFor(provider);
  const providerLabel = providerMeta.label;
  const copy = providerCopy[provider] ?? providerCopy.github;
  const defaultInstanceUrl = SOURCE_PROVIDER_DEFAULT_URLS[provider];
  const instanceUrl = (editor?.url ?? "").trim() || defaultInstanceUrl;
  // Falls back to the provider default while the typed URL is not usable yet.
  const tokenSettingsUrl =
    tokenSettingsUrlFor(instanceUrl, providerMeta.tokenSettingsPath) ??
    tokenSettingsUrlFor(defaultInstanceUrl, providerMeta.tokenSettingsPath) ??
    defaultInstanceUrl;
  // The API never returns a saved token, only hasToken. An empty field while
  // editing keeps the saved one, and Test asks the server to use it.
  const typedToken = editor?.token.trim() ?? "";
  const hasSavedToken = Boolean(editing?.hasToken);
  const hasAnyToken = Boolean(typedToken) || hasSavedToken;
  const isApp = provider === "github" && editor?.authType === "app";
  const isGit = provider === "git";
  const isPublicOnlyDraft =
    !!editor && !editor.username.trim() && !hasAnyToken && !isApp;

  const refreshSources = async () => {
    setIsRefreshing(true);
    try {
      await onRefresh();
    } finally {
      setIsRefreshing(false);
    }
  };

  // Raw fetch (like ConfigTabs's config save) so 409 bodies with a lock
  // flag can be distinguished from plain validation errors.
  const requestMutation = async (
    path: string,
    init: RequestInit
  ): Promise<{ ok: boolean; status: number; body: SourcesMutationResponse }> => {
    const response = await fetch(`${SOURCES_API_PATH}${path}`, {
      headers: { "Content-Type": "application/json" },
      ...init,
    });
    const body = await response.json().catch(() => ({}));
    return { ok: response.ok, status: response.status, body };
  };

  const openAddEditor = () => {
    setEditor({
      source: null,
      provider: "github",
      url: "",
      username: "",
      token: "",
      authType: "pat",
      appId: "",
      installationId: "",
      privateKey: "",
      sourceUnlocked: false,
    });
  };

  const openEditEditor = (source: SourceApiRecord) => {
    setEditor({
      source,
      provider: source.provider,
      url: source.url ?? "",
      username: source.username ?? "",
      token: "",
      authType: source.authType ?? "pat",
      appId: source.appId ?? "",
      installationId: source.installationId ?? "",
      privateKey: "",
      sourceUnlocked: false,
    });
  };

  const handleProviderChange = (value: string) => {
    setEditor((prev) => {
      if (!prev) return prev;
      const nextProvider = value as SourceProvider;
      return {
        ...prev,
        provider: nextProvider,
      };
    });
  };

  const handleFieldChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const { name, value } = e.target;
    setEditor((prev) => (prev ? { ...prev, [name]: value } : prev));
  };

  const handleTestConnection = async () => {
    if (!editor) return;
    if (isGit && !editor.url.trim()) {
      toast.error(t("hostUrlFirst"));
      return;
    }
    if (!hasAnyToken && !isApp && !isGit) {
      toast.error(t("tokenRequired", { provider: providerLabel }));
      return;
    }

    setIsTesting(true);

    try {
      const result = isApp ? await (async () => {
        const response = await fetch(withBase("/api/github/test-connection"), {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ provider, url: editor.url, username: editor.username.trim(), authType: "app", appId: editor.appId, installationId: editor.installationId, privateKey: editor.privateKey, sourceId: editing?.id }),
        });
        return response.json();
      })() : await githubApi.testConnection(typedToken, {
        provider,
        url: editor.url.trim() || undefined,
        username: editor.username.trim() || undefined,
        sourceId: typedToken ? undefined : editing?.id,
      });
      if (result.success) {
        toast.success(result.message || t("connected", { provider: providerLabel }));
      } else {
        toast.error(
          result.message || t("connectFailed", { provider: providerLabel })
        );
      }
    } catch (error) {
      toast.error(
        error instanceof Error ? error.message : tCommon("unknownError")
      );
    } finally {
      setIsTesting(false);
    }
  };

  const handleSave = async (confirmSourceChange: boolean) => {
    if (!editor) return;
    if (isGit && !editor.url.trim()) {
      toast.error(t("gitUrlNeedsHost", { example: "https://git.example.org" }));
      return;
    }
    setIsSaving(true);

    try {
      const body: Record<string, unknown> = {
        provider,
        username: editor.username.trim(),
      };
      if (provider === "github") {
        body.authType = editor.authType;
        if (isApp) {
          body.appId = editor.appId;
          body.installationId = editor.installationId;
          body.privateKey = editor.privateKey;
        }
      }
      if (editor.url.trim()) {
        body.url = editor.url.trim();
      }
      // Empty token on edit keeps the stored one (existing save convention).
      if (!isApp && (!editing || editor.token.trim())) {
        body.token = editor.token.trim();
      }
      if (editing?.authType === "app" && !isApp && !editor.token.trim()) {
        toast.error(t("appTokenRequired"));
        return;
      }
      if (editing && (confirmSourceChange || editor.sourceUnlocked)) {
        body.confirmSourceChange = true;
      }

      const { ok, status, body: result } = await requestMutation(
        editing ? `/${editing.id}` : "",
        { method: editing ? "PUT" : "POST", body: JSON.stringify(body) }
      );

      if (ok) {
        toast.success(editing ? t("sourceUpdated") : t("sourceAdded"));
        setEditor(null);
        invalidateConfigCache();
        await refreshSources();
        return;
      }

      if (status === 409 && result.lock === "source") {
        setConfirmChangeMessage(
          result.message ||
            t("lockedFallback", { count: editing?.repositoryCount ?? 0 })
        );
        return;
      }

      toast.error(
        result.message || (editing ? t("updateFailed") : t("addFailed"))
      );
    } catch (error) {
      toast.error(
        error instanceof Error ? error.message : tCommon("unknownError")
      );
    } finally {
      setIsSaving(false);
    }
  };

  const handleRemove = async () => {
    if (!removeTarget) return;
    setIsRemoving(true);

    try {
      const { ok, body: result } = await requestMutation(`/${removeTarget.id}`, {
        method: "DELETE",
        body: JSON.stringify({ confirmRemoveSource: true }),
      });

      if (ok) {
        toast.success(t("sourceRemoved"));
        setRemoveTarget(null);
        invalidateConfigCache();
        await refreshSources();
        return;
      }

      toast.error(result.message || t("removeFailed"));
    } catch (error) {
      toast.error(
        error instanceof Error ? error.message : tCommon("unknownError")
      );
    } finally {
      setIsRemoving(false);
    }
  };

  const isBusy = isSaving || isRemoving || isRefreshing;
  // Size containment keeps the list out of the grid row's height, so the card
  // beside it sets the row and this card stretches to it. With the editor open
  // the card takes its natural height and the one beside it keeps its own.
  const fitted = matchHeight && !editor;

  return (
    <SettingsCard
      icon={Layers}
      title={t("title")}
      className={fitted ? "md:self-stretch md:contain-size md:min-h-80" : undefined}
      headerAction={
        <div className="flex items-center gap-3">
          {isBusy && (
            <Activity className="h-4 w-4 animate-spin text-muted-foreground" />
          )}
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={openAddEditor}
            disabled={editor !== null || isSaving}
          >
            <Plus className="me-1.5 h-3.5 w-3.5" />
            {t("addSource")}
          </Button>
        </div>
      }
      footer={
        sources.length > 0 && importAction ? (
          <>
            {/* The note gives way to the button where the card is narrow: on a
                phone, and in the two-column layout below 1024px. */}
            <div className="hidden whitespace-nowrap sm:block md:hidden lg:block">
              <StatusFooterItem icon={Download} label={t("importsFromAll")} />
            </div>
            <div className="ms-auto shrink-0">{importAction}</div>
          </>
        ) : undefined
      }
    >
      {editor && (
        <>
          <CardSection>
            <div className="space-y-1.5">
              <Label
                htmlFor="source-provider"
                className="text-xs font-medium text-muted-foreground"
              >
                {t("sourceLabel")}
              </Label>
              <Select value={provider} onValueChange={handleProviderChange} disabled={editingLocked}>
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
                {copy.help}
              </p>
              {editing?.locked && (
                <HostLockNotice
                  summary={t("lockSummary", {
                    count: editing.repositoryCount,
                    provider: providerLabel,
                  })}
                  title={t("changeTitle")}
                  consequences={sourceChangeConsequences}
                  changeLabel={t("changeSource")}
                  unlocked={editor.sourceUnlocked}
                  onUnlock={() =>
                    setEditor((prev) =>
                      prev ? { ...prev, sourceUnlocked: true } : prev
                    )
                  }
                />
              )}
            </div>

            <div className="space-y-1.5">
              <Label
                htmlFor="source-url"
                className="text-xs font-medium text-muted-foreground"
              >
                {isGit ? t("hostUrl") : t("instanceUrl")}
              </Label>
                <Input
                  id="source-url"
                  name="url"
                  type="url"
                  value={editor.url}
                  onChange={handleFieldChange}
                  placeholder={isGit ? "https://git.example.org" : defaultInstanceUrl}
                  disabled={editingLocked}
                />
                <p className="text-[11px] text-muted-foreground/80">
                  {isGit
                    ? t("hostUrlHint")
                    : t("instanceUrlHint", { host: defaultInstanceUrl.replace(/^https?:\/\//, "") })}
                </p>
            </div>

            <div className="space-y-1.5">
              <Label
                htmlFor="source-username"
                className="text-xs font-medium text-muted-foreground"
              >
                {t("username")}
              </Label>
              <Input
                id="source-username"
                name="username"
                type="text"
                autoComplete="off"
                value={editor.username}
                onChange={handleFieldChange}
                placeholder={copy.usernamePlaceholder}
              />
              {isPublicOnlyDraft && (
                <p className="text-[11px] text-muted-foreground/80">
                  {t("publicOnlyDraft")}
                </p>
              )}
            </div>

            {provider === "github" && (
              <div className="space-y-1.5">
                <Label htmlFor="source-auth-type" className="text-xs font-medium text-muted-foreground">{t("authentication")}</Label>
                <Select value={editor.authType} onValueChange={(authType: "pat" | "app") => setEditor((prev) => prev ? { ...prev, authType } : prev)}>
                  <SelectTrigger id="source-auth-type"><SelectValue /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value="pat">{t("authPat")}</SelectItem>
                    <SelectItem value="app">{t("authApp")}</SelectItem>
                  </SelectContent>
                </Select>
              </div>
            )}

            {isApp ? (
              <div className="space-y-3">
                <div className="space-y-1.5"><Label htmlFor="source-app-id">{t("appId")}</Label><Input id="source-app-id" name="appId" inputMode="numeric" value={editor.appId} onChange={handleFieldChange} /></div>
                <div className="space-y-1.5"><Label htmlFor="source-installation-id">{t("installationId")}</Label><Input id="source-installation-id" name="installationId" inputMode="numeric" value={editor.installationId} onChange={handleFieldChange} /></div>
                <div className="space-y-1.5"><Label htmlFor="source-private-key">{t("privateKey")}</Label><textarea id="source-private-key" name="privateKey" value={editor.privateKey} onChange={(event) => setEditor((prev) => prev ? { ...prev, privateKey: event.target.value } : prev)} placeholder={editing?.authType === "app" ? t("privateKeyKeep") : "-----BEGIN PRIVATE KEY-----"} className="min-h-28 w-full rounded-md border border-input bg-background p-2 font-mono text-xs" /></div>
                <p className="text-[11px] text-muted-foreground">{t("appHelp")}</p>
              </div>
            ) : <div className="space-y-1.5">
              <Label
                htmlFor="source-token"
                className="text-xs font-medium text-muted-foreground"
              >
                {isGit ? t("passwordOrToken") : t("tokenLabel")}
              </Label>
              <Input
                id="source-token"
                name="token"
                type="password"
                autoComplete="new-password"
                value={editor.token}
                onChange={handleFieldChange}
                placeholder={
                  hasSavedToken
                    ? t("tokenSaved")
                    : copy.tokenPlaceholder
                }
              />
              <p className="text-[11px] text-muted-foreground/80">
                {copy.tokenHint}
              </p>
            </div>}

            {!isApp && !isGit && <div className="space-y-3 rounded-lg bg-muted/40 p-4">
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-2">
                  <KeyRound className="h-4 w-4 text-muted-foreground" />
                  <span className="text-[13px] font-semibold text-muted-foreground">
                    {t("creatingToken")}
                  </span>
                </div>
                <a
                  href={tokenSettingsUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  title={t("openUrl", { url: tokenSettingsUrl.replace(/^https?:\/\//, "") })}
                  aria-label={t("openTokenSettings", { provider: providerLabel })}
                  className="text-muted-foreground hover:text-foreground"
                >
                  <ExternalLink className="h-4 w-4" />
                </a>
              </div>
              <ol className="list-decimal space-y-1.5 ps-4 text-xs leading-relaxed text-muted-foreground">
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
            </div>}

            <div className="flex items-center justify-between gap-2">
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={handleTestConnection}
                disabled={isTesting || (isGit ? !editor.url.trim() : !hasAnyToken && !isApp)}
              >
                <PlugZap className="me-1.5 h-3.5 w-3.5" />
                {isTesting ? tCommon("testing") : tCommon("test")}
              </Button>
              <div className="flex gap-2">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => setEditor(null)}
                  disabled={isSaving}
                >
                  {tCommon("cancel")}
                </Button>
                <Button
                  type="button"
                  size="sm"
                  onClick={() => handleSave(false)}
                  disabled={
                    isSaving || (isApp ? !editor.appId.trim() || !editor.installationId.trim() || (!editor.privateKey.trim() && editing?.authType !== "app") : !editor.username.trim() && !!editor.token.trim())
                  }
                >
                  {isSaving ? tCommon("saving") : editing ? tCommon("saveChanges") : t("addSourceSubmit")}
                </Button>
              </div>
            </div>
          </CardSection>
          {sources.length > 0 && <CardDivider />}
        </>
      )}

      <CardSection className="min-h-0 flex-1 overflow-y-auto">
        {sources.length === 0 && !editor ? (
          <div className="flex flex-col items-center justify-center gap-3 rounded-lg border border-dashed border-border px-4 py-8 text-center">
            <p className="text-sm text-muted-foreground">
              {t("empty")}
            </p>
            <Button type="button" variant="outline" size="sm" onClick={openAddEditor}>
              <Plus className="me-1.5 h-3.5 w-3.5" />
              {t("addSource")}
            </Button>
          </div>
        ) : (
          <div className="space-y-3">
            {sources.map((source) => {
              const meta = providerMetaFor(source.provider);
              const ProviderIcon = meta.icon;
              return (
                <div key={source.id} className="rounded-lg border border-border p-3.5">
                  <div className="flex items-center justify-between gap-3">
                    <div className="min-w-0 flex-1 space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <ProviderIcon className="h-4 w-4 shrink-0 text-muted-foreground" />
                        <span className="text-sm font-medium leading-none">
                          {source.name || meta.label}
                        </span>
                        <span className="text-[11px] text-muted-foreground">
                          {meta.label}
                        </span>
                        {meta.badge && (
                          <span className="rounded-full bg-muted px-1.5 py-0.5 text-[9px] font-semibold tracking-wider text-muted-foreground">
                            {meta.badge}
                          </span>
                        )}
                        {/* i18n-ignore: a product name */}
                        {source.authType === "app" && <span className="text-[11px] text-muted-foreground">GitHub App</span>}
                        {!source.hasToken && source.authType !== "app" && (
                          <span className="inline-flex items-center gap-1 rounded-full border border-border bg-muted/40 px-2 py-0.5 text-[10px] font-medium text-muted-foreground">
                            <Globe className="h-3 w-3" />
                            {t("publicOnly")}
                          </span>
                        )}
                        {source.locked && (
                          <span className="inline-flex items-center gap-1 rounded-full border border-border bg-muted/40 px-2 py-0.5 text-[10px] font-medium text-muted-foreground">
                            <Lock className="h-3 w-3" />
                            {t("locked")}
                          </span>
                        )}
                      </div>
                      <p className="wrap-anywhere text-[13px] text-muted-foreground">
                        {[
                          sourceHost(source),
                          source.username,
                          tCommon("repositories", { count: source.repositoryCount }),
                        ]
                          .filter((part) => part !== undefined && part !== null && part !== "")
                          .map((part) => isolate(part!))
                          .join(" · ")}
                      </p>
                    </div>
                    <div className="flex shrink-0 items-center gap-1.5">
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon"
                        className="h-8 w-8"
                        onClick={() => openEditEditor(source)}
                        disabled={isBusy}
                        title={t("editSource")}
                        aria-label={t("editSourceAria", { name: source.name || meta.label })}
                      >
                        <Pencil className="h-3.5 w-3.5" />
                      </Button>
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon"
                        className="h-8 w-8 text-muted-foreground hover:text-destructive"
                        onClick={() => setRemoveTarget(source)}
                        disabled={isBusy}
                        title={t("removeSource")}
                        aria-label={t("removeSourceAria", { name: source.name || meta.label })}
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </Button>
                    </div>
                  </div>
                  <SourceRateLimitMeters source={source} limits={rateLimits[source.id]} />
                </div>
              );
            })}
          </div>
        )}
      </CardSection>

      <Dialog open={confirmChangeMessage !== null} onOpenChange={(open) => !open && setConfirmChangeMessage(null)}>
        <DialogContent className="sm:max-w-[440px]">
          <DialogHeader>
            <DialogTitle>{t("changeTitle")}</DialogTitle>
            <DialogDescription>{confirmChangeMessage}</DialogDescription>
          </DialogHeader>
          <ul className="list-disc space-y-1.5 ps-5 text-sm text-muted-foreground">
            {sourceChangeConsequences.map((line) => (
              <li key={line}>{line}</li>
            ))}
          </ul>
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              onClick={() => setConfirmChangeMessage(null)}
            >
              {t("keepIt")}
            </Button>
            <Button
              type="button"
              variant="destructive"
              onClick={() => {
                setConfirmChangeMessage(null);
                handleSave(true);
              }}
            >
              {t("changeSource")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={removeTarget !== null} onOpenChange={(open) => !open && setRemoveTarget(null)}>
        <DialogContent className="sm:max-w-[440px]">
          <DialogHeader>
            <DialogTitle>{t("removeTitle")}</DialogTitle>
            <DialogDescription>
              {removeTarget && removeTarget.repositoryCount > 0
                ? t("removeWithRepos", { count: removeTarget.repositoryCount })
                : t("removeNoRepos")}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              onClick={() => setRemoveTarget(null)}
              disabled={isRemoving}
            >
              {tCommon("cancel")}
            </Button>
            <Button
              type="button"
              variant="destructive"
              onClick={handleRemove}
              disabled={isRemoving}
            >
              {isRemoving ? tCommon("removing") : t("removeSource")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </SettingsCard>
  );
}

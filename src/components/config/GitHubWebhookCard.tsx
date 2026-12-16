import { useState } from "react";
import { Activity, Check, Copy, Trash2, Webhook } from "lucide-react";
import { toast } from "sonner";
import { useTranslations } from "use-intl";
import type { GitHubConfig } from "@/types/config";
import { withBase } from "@/lib/base-path";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  SettingsCard,
  SwitchRow,
  CardSection,
  CardDivider,
} from "./settings-ui";

interface GitHubWebhookCardProps {
  config: GitHubConfig;
  setConfig: React.Dispatch<React.SetStateAction<GitHubConfig>>;
  onSave: (githubConfig: GitHubConfig) => Promise<boolean>;
  isSaving?: boolean;
}

export function GitHubWebhookCard({
  config,
  setConfig,
  onSave,
  isSaving,
}: GitHubWebhookCardProps) {
  const t = useTranslations("config.githubWebhook");
  const [secretInput, setSecretInput] = useState("");
  const [copied, setCopied] = useState(false);

  const enabled = Boolean(config.webhookEnabled);
  const hasSecret = Boolean(config.hasWebhookSecret);
  const webhookPath = withBase("/api/webhooks/github");
  const webhookUrl =
    typeof window !== "undefined" ? `${window.location.origin}${webhookPath}` : webhookPath;

  const handleToggle = async (checked: boolean) => {
    const next: GitHubConfig = { ...config, webhookEnabled: checked };
    const saved = await onSave(next);
    if (saved) {
      setConfig(next);
    }
  };

  const handleSaveSecret = async () => {
    const trimmed = secretInput.trim();
    if (!trimmed) return;
    const next: GitHubConfig = {
      ...config,
      webhookSecret: trimmed,
      hasWebhookSecret: true,
    };
    const saved = await onSave(next);
    if (saved) {
      setConfig({ ...next, webhookSecret: "" });
      setSecretInput("");
    }
  };

  const handleRemoveSecret = async () => {
    const next: GitHubConfig = {
      ...config,
      webhookSecret: null,
      hasWebhookSecret: false,
    };
    const saved = await onSave(next);
    if (saved) {
      setConfig({ ...next, webhookSecret: "" });
      setSecretInput("");
    }
  };

  const handleCopyUrl = async () => {
    try {
      await navigator.clipboard.writeText(webhookUrl);
      setCopied(true);
      toast.success(t("urlCopied"));
      setTimeout(() => setCopied(false), 2000);
    } catch {
      toast.error(t("urlCopyFailed"));
    }
  };

  return (
    <SettingsCard
      icon={Webhook}
      title={t("title")}
      description={t("description")}
      headerAction={
        isSaving ? <Activity className="h-4 w-4 animate-spin text-muted-foreground" /> : undefined
      }
    >
      <CardSection>
        <SwitchRow
          id="github-webhook-enabled"
          label={t("enableLabel")}
          description={t("enableDescription")}
          checked={enabled}
          onCheckedChange={handleToggle}
        />

        {enabled && (
          <>
            <CardDivider />

            <div className="space-y-1.5">
              <Label
                htmlFor="github-webhook-url"
                className="text-xs font-medium text-muted-foreground"
              >
                {t("payloadUrl")}
              </Label>
              <div className="flex items-center gap-2">
                <Input
                  id="github-webhook-url"
                  type="text"
                  readOnly
                  value={webhookUrl}
                  className="font-mono text-xs"
                />
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={handleCopyUrl}
                  aria-label={t("copyUrlAria")}
                >
                  {copied ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
                </Button>
              </div>
              <p className="text-[11px] text-muted-foreground/80">
                {t("payloadUrlHelp")}
              </p>
            </div>

            <div className="space-y-1.5">
              <div className="flex items-center justify-between">
                <Label
                  htmlFor="github-webhook-secret"
                  className="text-xs font-medium text-muted-foreground"
                >
                  {t("signingSecret")}
                </Label>
                {hasSecret && (
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    onClick={handleRemoveSecret}
                    className="h-6 px-2 text-xs text-muted-foreground hover:text-destructive"
                  >
                    <Trash2 className="mr-1 h-3 w-3" />
                    {t("removeSecret")}
                  </Button>
                )}
              </div>
              <div className="flex items-center gap-2">
                <Input
                  id="github-webhook-secret"
                  type="password"
                  autoComplete="new-password"
                  value={secretInput}
                  onChange={(e) => setSecretInput(e.target.value)}
                  placeholder={hasSecret ? t("secretSavedPlaceholder") : t("secretPlaceholder")}
                />
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={!secretInput.trim() || isSaving}
                  onClick={handleSaveSecret}
                >
                  {t("saveSecret")}
                </Button>
              </div>
              {!hasSecret && (
                <p className="text-[11px] text-amber-600 dark:text-amber-400">
                  {t("secretRequiredHint")}
                </p>
              )}
            </div>
          </>
        )}
      </CardSection>
    </SettingsCard>
  );
}

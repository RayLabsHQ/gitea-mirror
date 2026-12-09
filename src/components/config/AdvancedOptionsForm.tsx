import React from "react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Checkbox } from "../ui/checkbox";
import type { AdvancedOptions } from "@/types/config";
import { RefreshCw } from "lucide-react";
import { useTranslations } from "use-intl";

interface AdvancedOptionsFormProps {
  config: AdvancedOptions;
  setConfig: React.Dispatch<React.SetStateAction<AdvancedOptions>>;
  onAutoSave?: (config: AdvancedOptions) => Promise<void>;
  isAutoSaving?: boolean;
}

export function AdvancedOptionsForm({
  config,
  setConfig,
  onAutoSave,
  isAutoSaving = false,
}: AdvancedOptionsFormProps) {
  const t = useTranslations("config.advanced");
  const handleChange = (name: string, checked: boolean) => {
    const newConfig = {
      ...config,
      [name]: checked,
    };

    setConfig(newConfig);

    // Auto-save
    if (onAutoSave) {
      onAutoSave(newConfig);
    }
  };

  return (
    <Card className="self-start">
      <CardHeader>
        <CardTitle className="text-lg font-semibold flex items-center justify-between">
          {t("title")}
          {isAutoSaving && (
            <div className="flex items-center text-sm text-muted-foreground">
              <RefreshCw className="h-3 w-3 animate-spin mr-1" />
              <span className="text-xs">{t("autoSaving")}</span>
            </div>
          )}
        </CardTitle>
      </CardHeader>
      <CardContent className="space-y-4">
        <div className="space-y-3">
          <div className="flex items-center">
            <Checkbox
              id="skip-forks"
              checked={config.skipForks}
              onCheckedChange={(checked) =>
                handleChange("skipForks", Boolean(checked))
              }
            />
            <label
              htmlFor="skip-forks"
              className="ml-2 text-sm select-none"
            >
              {t("skipForks")}
            </label>
          </div>
          <p className="text-xs text-muted-foreground ml-6">
            {t("skipForksHelp")}
          </p>

          <div className="flex items-center">
            <Checkbox
              id="starred-code-only"
              checked={config.starredCodeOnly}
              onCheckedChange={(checked) =>
                handleChange("starredCodeOnly", Boolean(checked))
              }
            />
            <label
              htmlFor="starred-code-only"
              className="ml-2 text-sm select-none"
            >
              {t("starredCodeOnly")}
            </label>
          </div>
          <p className="text-xs text-muted-foreground ml-6">
            {t("starredCodeOnlyHelp")}
          </p>
        </div>
      </CardContent>
    </Card>
  );
}

import { FileCode2 } from "lucide-react";
import { useTranslations } from "use-intl";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { isPushDestinationKind } from "@/lib/destination-kinds";
import type { DestinationProvider, DuplicateNameStrategy, GitHubConfig } from "@/types/config";
import { CardDivider, CardSection, OptionRow, SectionTitle, SwitchRow } from "./settings-ui";

interface MirrorNamingProps {
  githubConfig: GitHubConfig;
  destinationProvider?: DestinationProvider;
  onChange: (config: GitHubConfig) => void;
}

/** The names mirrors get, a section of the Organization Structure card. */
export function MirrorNaming({ githubConfig, destinationProvider, onChange }: MirrorNamingProps) {
  const t = useTranslations("config.mirror");
  // A GitHub or GitLab destination does not use the owner in names.
  const isPushTarget = isPushDestinationKind(destinationProvider ?? "gitea");

  return (
    <>
      <CardDivider />
      <CardSection>
        <SectionTitle>{t("selection.namingHeading")}</SectionTitle>
        <SwitchRow
          icon={FileCode2}
          label={t("selection.addOwnerLabel")}
          description={t("selection.addOwnerDescription")}
          disabled={isPushTarget}
          checked={githubConfig.addOwnerToMirrorName ?? false}
          onCheckedChange={(checked) => onChange({ ...githubConfig, addOwnerToMirrorName: checked })}
        />

        {(githubConfig.mirrorStarred || githubConfig.addOwnerToMirrorName) && (
          <OptionRow
            icon={FileCode2}
            label={t("selection.collisionLabel")}
            description={t("selection.collisionDescription")}
            right={
              <Select
                value={githubConfig.starredDuplicateStrategy || "suffix"}
                onValueChange={(value) => onChange({ ...githubConfig, starredDuplicateStrategy: value as DuplicateNameStrategy })}
              >
                <SelectTrigger className="h-8 w-full text-xs @min-[24rem]/row:w-[150px]">
                  <SelectValue placeholder={t("selection.selectStrategy")} />
                </SelectTrigger>
                <SelectContent align="end">
                  <SelectItem value="suffix" className="text-xs">
                    <span className="font-mono">repo-owner</span>
                  </SelectItem>
                  <SelectItem value="prefix" className="text-xs">
                    <span className="font-mono">owner-repo</span>
                  </SelectItem>
                </SelectContent>
              </Select>
            }
          />
        )}
      </CardSection>
    </>
  );
}

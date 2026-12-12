import React from "react";
import { useTranslations } from "use-intl";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Star, Globe, Lock, Shield, Info, MonitorCog } from "lucide-react";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import type { MirrorStrategy, GiteaOrgVisibility, StarredReposMode } from "@/types/config";
import { normalizeStarredReposMode } from "@/lib/utils/starred-destination";

/**
 * The three places starred repositories can go (#551). "Preserve source owner"
 * keeps the GitHub owner's name whatever the strategy says, which is not the
 * same as following the strategy; the descriptions spell that out.
 */
const STARRED_MODE_OPTIONS = [
  { value: "dedicated-org", messageKey: "dedicatedOrg" },
  { value: "preserve-owner", messageKey: "preserveOwner" },
  { value: "follow-strategy", messageKey: "followStrategy" },
] as const satisfies readonly { value: StarredReposMode; messageKey: string }[];

/**
 * Where Preserve Structure puts the source account's own repositories (#752):
 * the destination account, or an organization with the source account's
 * name, the way everyone else's repositories keep their owner's name.
 */
const OWN_REPOS_OPTIONS = [
  { value: false, messageKey: "account" },
  { value: true, messageKey: "ownerName" },
] as const;

interface OrganizationConfigurationProps {
  strategy: MirrorStrategy;
  destinationOrg?: string;
  starredReposOrg?: string;
  starredReposMode?: StarredReposMode;
  personalReposOrg?: string;
  ownReposInOrg?: boolean;
  /** The source account and the destination account, for the examples. */
  sourceUsername?: string;
  destinationUsername?: string;
  visibility: GiteaOrgVisibility;
  onDestinationOrgChange: (org: string) => void;
  onOwnReposInOrgChange: (value: boolean) => void;
  onStarredReposOrgChange: (org: string) => void;
  onStarredReposModeChange: (mode: StarredReposMode) => void;
  onPersonalReposOrgChange: (org: string) => void;
  onVisibilityChange: (visibility: GiteaOrgVisibility) => void;
}

const visibilityOptions = [
  { value: "public", icon: Globe },
  { value: "private", icon: Lock },
  { value: "limited", icon: Shield },
] as const satisfies readonly { value: GiteaOrgVisibility; icon: typeof Globe }[];

export const OrganizationConfiguration: React.FC<OrganizationConfigurationProps> = ({
  strategy,
  destinationOrg,
  starredReposOrg,
  starredReposMode,
  personalReposOrg,
  ownReposInOrg,
  sourceUsername,
  destinationUsername,
  visibility,
  onDestinationOrgChange,
  onOwnReposInOrgChange,
  onStarredReposOrgChange,
  onStarredReposModeChange,
  onPersonalReposOrgChange,
  onVisibilityChange,
}) => {
  const t = useTranslations("config.orgConfig");
  const tc = useTranslations("common");
  const ts = useTranslations("config.strategy");
  const usernamePlaceholder = `<${ts("usernamePlaceholder")}>`;
  const activeStarredMode = normalizeStarredReposMode(starredReposMode);
  const activeStarredOption = STARRED_MODE_OPTIONS.find((option) => option.value === activeStarredMode);
  const showStarredReposOrgInput = activeStarredMode === "dedicated-org";
  const showDestinationOrgInput = strategy === "single-org" || strategy === "mixed";
  const activeOwnRepos = OWN_REPOS_OPTIONS.find((option) => option.value === (ownReposInOrg === true))!;

  return (
    <div className="space-y-4">
      <span className="text-xs font-semibold uppercase tracking-widest text-muted-foreground">
        {t("heading")}
      </span>

      <div className="space-y-2">
        <Label className="text-xs font-medium text-muted-foreground flex items-center gap-2">
          {t("starredDestination")}
          <TooltipProvider>
            <Tooltip>
              <TooltipTrigger>
                <Info className="h-3.5 w-3.5 text-muted-foreground" />
              </TooltipTrigger>
              <TooltipContent>
                <p>{t("starredDestinationTooltip")}</p>
              </TooltipContent>
            </Tooltip>
          </TooltipProvider>
        </Label>
        <div className="flex w-full gap-1 rounded-lg bg-muted p-1" role="tablist">
          {STARRED_MODE_OPTIONS.map((option) => (
            <button
              key={option.value}
              type="button"
              role="tab"
              aria-selected={activeStarredMode === option.value}
              onClick={() => onStarredReposModeChange(option.value)}
              className={cn(
                "flex min-h-8 flex-1 items-center justify-center rounded-md px-2 py-1 text-center text-xs leading-tight transition-colors",
                activeStarredMode === option.value
                  ? "bg-background font-medium text-foreground shadow-sm"
                  : "text-muted-foreground hover:text-foreground"
              )}
            >
              {t(`starredModes.${option.messageKey}.label`)}
            </button>
          ))}
        </div>
        <p className="text-[11px] text-muted-foreground/80">
          {activeStarredOption && t(`starredModes.${activeStarredOption.messageKey}.description`)}
        </p>
      </div>

      {/* First row - Organization inputs */}
      {(showStarredReposOrgInput || showDestinationOrgInput) && (
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          {showStarredReposOrgInput ? (
            <div className="space-y-1">
              <Label htmlFor="starredReposOrg" className="text-sm font-normal flex items-center gap-2">
                <Star className="h-3.5 w-3.5" />
                {t("starredReposOrg")}
                <TooltipProvider>
                  <Tooltip>
                    <TooltipTrigger>
                      <Info className="h-3.5 w-3.5 text-muted-foreground" />
                    </TooltipTrigger>
                    <TooltipContent>
                      <p>{t("starredReposOrgTooltip")}</p>
                    </TooltipContent>
                  </Tooltip>
                </TooltipProvider>
              </Label>
              <Input
                id="starredReposOrg"
                value={starredReposOrg || ""}
                onChange={(e) => onStarredReposOrgChange(e.target.value)}
                placeholder="starred"
                className=""
              />
              <p className="text-xs text-muted-foreground mt-1">
                {t("starredReposOrgHelp")}
              </p>
            </div>
          ) : (
            <div className="hidden md:block" />
          )}

          {showDestinationOrgInput ? (
          <div className="space-y-1">
            <Label htmlFor="destinationOrg" className="text-sm font-normal flex items-center gap-2">
              {strategy === "mixed" ? t("personalReposOrg") : t("destinationOrg")}
              <TooltipProvider>
                <Tooltip>
                  <TooltipTrigger>
                    <Info className="h-3.5 w-3.5 text-muted-foreground" />
                  </TooltipTrigger>
                  <TooltipContent>
                    <p>
                      {strategy === "mixed" ? t("personalReposOrgTooltip") : t("destinationOrgTooltip")}
                    </p>
                  </TooltipContent>
                </Tooltip>
              </TooltipProvider>
            </Label>
            <Input
              id="destinationOrg"
              value={destinationOrg || ""}
              onChange={(e) => onDestinationOrgChange(e.target.value)}
              placeholder={strategy === "mixed" ? "github-personal" : "github-mirrors"}
              className=""
            />
            <p className="text-xs text-muted-foreground mt-1">
              {strategy === "mixed" ? t("personalReposOrgHelp") : t("destinationOrgHelp")}
            </p>
          </div>
          ) : (
            <div className="hidden md:block" />
          )}
        </div>
      )}

      {strategy === "preserve" && (
        <div className="space-y-2">
          <Label className="text-xs font-medium text-muted-foreground flex items-center gap-2">
            {t("ownRepos")}
            <TooltipProvider>
              <Tooltip>
                <TooltipTrigger>
                  <Info className="h-3.5 w-3.5 text-muted-foreground" />
                </TooltipTrigger>
                <TooltipContent>
                  <p>{t("ownReposTooltip")}</p>
                </TooltipContent>
              </Tooltip>
            </TooltipProvider>
          </Label>
          <div className="flex w-full gap-1 rounded-lg bg-muted p-1" role="tablist">
            {OWN_REPOS_OPTIONS.map((option) => (
              <button
                key={option.messageKey}
                type="button"
                role="tab"
                aria-selected={activeOwnRepos.value === option.value}
                onClick={() => onOwnReposInOrgChange(option.value)}
                className={cn(
                  "flex min-h-8 flex-1 items-center justify-center rounded-md px-2 py-1 text-center text-xs leading-tight transition-colors",
                  activeOwnRepos.value === option.value
                    ? "bg-background font-medium text-foreground shadow-sm"
                    : "text-muted-foreground hover:text-foreground"
                )}
              >
                {t(`ownReposModes.${option.messageKey}.label`)}
              </button>
            ))}
          </div>
          <p className="text-[11px] text-muted-foreground/80">
            {t(`ownReposModes.${activeOwnRepos.messageKey}.description`, {
              destination: destinationUsername || usernamePlaceholder,
              source: sourceUsername || usernamePlaceholder,
            })}
          </p>
        </div>
      )}

      {/* Second row - Organization Visibility (always shown) */}
      <div className="space-y-2">
        <Label className="text-sm font-normal flex items-center gap-2">
          {t("visibility")}
          <TooltipProvider>
            <Tooltip>
              <TooltipTrigger>
                <Info className="h-3.5 w-3.5 text-muted-foreground" />
              </TooltipTrigger>
              <TooltipContent>
                <p>{t("visibilityTooltip")}</p>
              </TooltipContent>
            </Tooltip>
          </TooltipProvider>
        </Label>
        <div className="flex w-full gap-1 rounded-lg bg-muted p-1" role="tablist">
          {visibilityOptions.map((option) => {
            const Icon = option.icon;
            const isSelected = visibility === option.value;
            return (
              <TooltipProvider key={option.value}>
                <Tooltip>
                  <TooltipTrigger asChild>
                    <button
                      type="button"
                      role="tab"
                      aria-selected={isSelected}
                      onClick={() => onVisibilityChange(option.value)}
                      className={cn(
                        "flex h-8 flex-1 items-center justify-center gap-1.5 rounded-md text-xs transition-colors",
                        isSelected
                          ? "bg-background font-medium text-foreground shadow-sm"
                          : "text-muted-foreground hover:text-foreground"
                      )}
                    >
                      <Icon className="h-3 w-3" />
                      {option.value === "limited" ? t("visibilityLimited") : tc(option.value)}
                    </button>
                  </TooltipTrigger>
                  <TooltipContent>
                    <p className="text-xs">{t(`visibilityDescriptions.${option.value}`)}</p>
                  </TooltipContent>
                </Tooltip>
              </TooltipProvider>
            );
          })}
        </div>
      </div>
    </div>
  );
};

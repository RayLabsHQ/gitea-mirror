import React from "react";
import { useTranslations } from "use-intl";
import { Checkbox } from "@/components/ui/checkbox";
import { Label } from "@/components/ui/label";
import { Separator } from "@/components/ui/separator";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { RemoveLargeCopiesButton } from "./RemoveLargeCopiesButton";
import { Input } from "@/components/ui/input";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import {
  Info,
  Check,
  Container,
  GitBranch,
  Star,
  Lock,
  Archive,
  GitPullRequest,
  Tag,
  FileText,
  MessageSquare,
  MessagesSquare,
  SquareKanban,
  Paperclip,
  Target,
  ShieldAlert,
  BookOpen,
  GitFork,
  ChevronDown,
  Building,
  HardDrive,
  Plus,
  Users,
  UserX,
  X,
} from "lucide-react";
import type { GitHubConfig, MirrorOptions, AdvancedOptions, DestinationProvider } from "@/types/config";
import { DESTINATION_PROVIDER_LABELS, isPushDestinationKind } from "@/lib/destination-kinds";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from "@/components/ui/command";
import { cn } from "@/lib/utils";
import { githubApi } from "@/lib/api";
import { withBase } from "@/lib/base-path";
import { splitReleaseTagEntries } from "@/lib/utils/mirror-overrides";
import {
  DEFAULT_CONTAINER_IMAGE_KEEP_TAGS,
  DEFAULT_CONTAINER_IMAGE_LIMIT,
  MAX_CONTAINER_IMAGE_LIMIT,
  normalizeContainerImageLimit,
  normalizeContainerImageTags,
  splitContainerImageTags,
} from "@/lib/utils/container-image-settings";
import {
  DEFAULT_UPLOAD_MAX_SIZE_MB,
  MAX_UPLOAD_MAX_SIZE_MB,
  normalizeUploadMaxSizeMb,
} from "@/lib/utils/upload-settings";
import {
  sourceKindSupportsContainerImages,
  sourceKindSupportsIssues,
  sourceKindSupportsReleases,
  SOURCE_PROVIDER_LABELS,
  SOURCE_PROVIDER_ORG_NOUNS,
} from "@/lib/source-providers/kinds";
import {
  SettingsCard,
  SettingsFold,
  SectionTitle,
  SwitchRow,
  OptionRow,
  StatusFooterItem,
  CardDivider,
  CardSection,
} from "./settings-ui";
import { ReleaseTagRulesDialog } from "./ReleaseTagRulesDialog";

interface GitHubMirrorSettingsProps {
  githubConfig: GitHubConfig;
  mirrorOptions: MirrorOptions;
  /** The configured destination. GitHub and GitLab targets receive code only. */
  destinationProvider?: DestinationProvider;
  advancedOptions: AdvancedOptions;
  onGitHubConfigChange: (config: GitHubConfig) => void;
  onMirrorOptionsChange: (options: MirrorOptions) => void;
  onAdvancedOptionsChange: (options: AdvancedOptions) => void;
  /** Which card to render; defaults to both. */
  part?: "selection" | "content" | "both";
  /**
   * Connected sources. The GitHub-only switches stay available while any of
   * them is GitHub; `githubConfig.provider` alone only describes the primary.
   */
  sources?: ReadonlyArray<{ provider: string }>;
}

/** The number boxes in the releases table. */
const releaseNumberInput =
  "h-8 w-full rounded-md border border-input bg-background px-2 text-[13px] tabular-nums text-foreground placeholder:text-muted-foreground disabled:opacity-50";

/** An optional count box: empty means no limit (null), otherwise a whole number of 0 or more. */
function parseOptionalCount(raw: string): number | null {
  const trimmed = raw.trim();
  if (trimmed === "") return null;
  const value = parseInt(trimmed, 10);
  return Number.isFinite(value) ? Math.max(0, value) : null;
}

export function GitHubMirrorSettings({
  githubConfig,
  mirrorOptions,
  advancedOptions,
  onGitHubConfigChange,
  onMirrorOptionsChange,
  onAdvancedOptionsChange,
  destinationProvider,
  part = "both",
  sources,
}: GitHubMirrorSettingsProps) {
  const t = useTranslations("config.mirror");
  const tCommon = useTranslations("common");
  // A GitHub or GitLab destination is pushed by the engine: branches and
  // tags only, so every content switch is off and disabled for it.
  const isPushTarget = isPushDestinationKind(destinationProvider ?? "gitea");
  const destinationLabel = DESTINATION_PROVIDER_LABELS[destinationProvider ?? "gitea"];
  const pushTargetReason = t("content.pushTargetReason", { destination: destinationLabel });
  // Star lists, security advisories and discussions read the GitHub API, so
  // they are only offered for GitHub sources.
  const sourceProvider = githubConfig.provider ?? "github";
  const hasGithubSource =
    sources && sources.length > 0
      ? sources.some((source) => source.provider === "github")
      : sourceProvider === "github";
  const isGithubSource = hasGithubSource && !isPushTarget;
  // Issues, pull requests, labels, milestones and uploads are read from
  // GitHub, Gitea, Forgejo (#720) and GitLab (#726) alike.
  const hasIssueCapableSource =
    sources && sources.length > 0
      ? sources.some((source) => sourceKindSupportsIssues(source.provider))
      : sourceKindSupportsIssues(sourceProvider);
  const isIssueCapableSource = hasIssueCapableSource && !isPushTarget;
  // Container images come from GitHub Packages or a GitLab project's
  // registry (#749).
  const hasImageSource =
    sources && sources.length > 0
      ? sources.some((source) => sourceKindSupportsContainerImages(source.provider))
      : sourceKindSupportsContainerImages(sourceProvider);
  const isImageSource = hasImageSource && !isPushTarget;
  // Advisories and discussions only exist on GitHub, so Select all leaves
  // them as they are for other sources.
  // Project boards also need Gitea: Forgejo has no API for them (#824).
  const boardsAvailable = isGithubSource && (destinationProvider ?? "gitea") === "gitea";
  const metadataSelectable = (key: string) =>
    key === "projectBoards"
      ? boardsAvailable
      : isGithubSource || (key !== "securityAdvisories" && key !== "discussions");
  const allMetadataSelected = Object.entries(mirrorOptions.metadataComponents)
    .filter(([key]) => metadataSelectable(key))
    .every(([, on]) => Boolean(on));
  // Releases are listed through the source API, which Gitea and Forgejo
  // expose as well (#440), so they follow their own capability check.
  const hasReleaseCapableSource =
    sources && sources.length > 0
      ? sources.some((source) => sourceKindSupportsReleases(source.provider))
      : sourceKindSupportsReleases(sourceProvider);
  const isReleaseCapableSource = hasReleaseCapableSource && !isPushTarget;
  const sourceLabel = SOURCE_PROVIDER_LABELS[sourceProvider];
  const orgNoun = SOURCE_PROVIDER_ORG_NOUNS[sourceProvider];
  const [starListsOpen, setStarListsOpen] = React.useState(false);
  const [starListSearch, setStarListSearch] = React.useState("");
  const [customStarListName, setCustomStarListName] = React.useState("");
  const [customOrgName, setCustomOrgName] = React.useState("");
  const [availableStarLists, setAvailableStarLists] = React.useState<string[]>([]);
  const [loadingStarLists, setLoadingStarLists] = React.useState(false);
  const [loadedStarLists, setLoadedStarLists] = React.useState(false);
  const [attemptedStarListLoad, setAttemptedStarListLoad] = React.useState(false);

  // The tag patterns are edited in a dialog rather than inline: the wildcard
  // and regex syntax, and the fact that a now-unmatching release is deleted
  // from Gitea, both need room to explain themselves.
  const [tagRulesOpen, setTagRulesOpen] = React.useState(false);
  // Folded until opened. Switching something on opens its settings, which is
  // when they are likely to be looked at.
  const [starredOpen, setStarredOpen] = React.useState(false);
  const [releasesOpen, setReleasesOpen] = React.useState(false);
  const [imagesOpen, setImagesOpen] = React.useState(false);
  // What is typed in the All releases / Keep latest box while it has focus.
  // That box always needs a number (#595): clearing it while typing used to
  // snap straight back to 10, so the draft can be empty and only a whole
  // number of 1 or more is saved. Leaving the box puts the saved value back.
  const [releaseLimitDraft, setReleaseLimitDraft] = React.useState<string | null>(null);
  // The container image boxes keep what is typed while they have focus, so a
  // half typed list ("pr-*, ") is not tidied up under the cursor (#633).
  const [imageLimitDraft, setImageLimitDraft] = React.useState<string | null>(null);
  const [uploadSizeDraft, setUploadSizeDraft] = React.useState<string | null>(null);
  const [imageKeepDraft, setImageKeepDraft] = React.useState<string | null>(null);
  const [imageSkipDraft, setImageSkipDraft] = React.useState<string | null>(null);
  const tagPatternCount =
    (mirrorOptions.releaseIncludeTags?.length ?? 0) +
    (mirrorOptions.releaseExcludeTags?.length ?? 0);

  // Global rules hit every repository, so the tag dialog also offers the
  // preview picker here, listing the whole account. The list is fetched once,
  // lazily, the first time the dialog opens.
  const [globalPreviewRepos, setGlobalPreviewRepos] = React.useState<
    { id: string; label: string }[] | null
  >(null);
  React.useEffect(() => {
    if (!tagRulesOpen || globalPreviewRepos !== null) return;
    let cancelled = false;
    fetch(withBase("/api/repositories/preview-repositories"))
      .then((res) => (res.ok ? res.json() : null))
      .then((payload) => {
        if (cancelled) return;
        const data = payload?.data ?? payload;
        setGlobalPreviewRepos(
          Array.isArray(data?.repositories) ? data.repositories : []
        );
      })
      .catch(() => {
        if (!cancelled) setGlobalPreviewRepos([]);
      });
    return () => {
      cancelled = true;
    };
  }, [tagRulesOpen, globalPreviewRepos]);

  const normalizeStarListNames = React.useCallback((lists: string[] | undefined): string[] => {
    if (!Array.isArray(lists)) return [];

    const seen = new Set<string>();
    const normalized: string[] = [];
    for (const list of lists) {
      const trimmed = list.trim();
      if (!trimmed) continue;
      const key = trimmed.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      normalized.push(trimmed);
    }

    return normalized;
  }, []);

  const selectedStarLists = React.useMemo(
    () => normalizeStarListNames(githubConfig.starredLists),
    [githubConfig.starredLists, normalizeStarListNames],
  );

  const allKnownStarLists = React.useMemo(
    () => normalizeStarListNames([...availableStarLists, ...selectedStarLists]),
    [availableStarLists, selectedStarLists, normalizeStarListNames],
  );

  const handleGitHubChange = (field: keyof GitHubConfig, value: boolean | string | string[] | number | null) => {
    onGitHubConfigChange({ ...githubConfig, [field]: value });
  };

  const handleMirrorChange = (
    field: keyof MirrorOptions,
    value: boolean | number | string | string[] | null,
  ) => {
    onMirrorOptionsChange({ ...mirrorOptions, [field]: value });
  };

  const handleMetadataComponentChange = (component: keyof MirrorOptions['metadataComponents'], value: boolean) => {
    onMirrorOptionsChange({
      ...mirrorOptions,
      metadataComponents: {
        ...mirrorOptions.metadataComponents,
        [component]: value,
      },
    });
  };

  const handleAdvancedChange = (field: keyof AdvancedOptions, value: boolean) => {
    onAdvancedOptionsChange({ ...advancedOptions, [field]: value });
  };

  const setSelectedStarLists = React.useCallback((lists: string[]) => {
    onGitHubConfigChange({
      ...githubConfig,
      starredLists: normalizeStarListNames(lists),
    });
  }, [githubConfig, normalizeStarListNames, onGitHubConfigChange]);

  const includedOrgs = React.useMemo(
    () => githubConfig.includeOrganizations ?? [],
    [githubConfig.includeOrganizations],
  );

  const addIncludedOrg = React.useCallback(() => {
    const trimmed = customOrgName.trim();
    if (!trimmed) return;
    const exists = includedOrgs.some(
      (org) => org.toLowerCase() === trimmed.toLowerCase(),
    );
    if (!exists) {
      onGitHubConfigChange({
        ...githubConfig,
        includeOrganizations: [...includedOrgs, trimmed],
      });
    }
    setCustomOrgName("");
  }, [customOrgName, includedOrgs, githubConfig, onGitHubConfigChange]);

  const removeIncludedOrg = React.useCallback(
    (name: string) => {
      onGitHubConfigChange({
        ...githubConfig,
        includeOrganizations: includedOrgs.filter(
          (org) => org.toLowerCase() !== name.toLowerCase(),
        ),
      });
    },
    [includedOrgs, githubConfig, onGitHubConfigChange],
  );

  const loadStarLists = React.useCallback(async () => {
    if (
      loadingStarLists ||
      loadedStarLists ||
      attemptedStarListLoad ||
      !githubConfig.mirrorStarred
    ) return;

    setAttemptedStarListLoad(true);
    setLoadingStarLists(true);
    try {
      const response = await githubApi.getStarredLists();
      setAvailableStarLists(normalizeStarListNames(response.lists));
      setLoadedStarLists(true);
    } catch {
      // Keep UX usable with manual custom input even if list fetch fails.
      // Allow retry on next popover open.
      setLoadedStarLists(false);
    } finally {
      setLoadingStarLists(false);
    }
  }, [
    attemptedStarListLoad,
    githubConfig.mirrorStarred,
    loadedStarLists,
    loadingStarLists,
    normalizeStarListNames,
  ]);

  React.useEffect(() => {
    if (!starListsOpen || !githubConfig.mirrorStarred) return;
    void loadStarLists();
  }, [starListsOpen, githubConfig.mirrorStarred, loadStarLists]);

  React.useEffect(() => {
    if (!githubConfig.mirrorStarred) {
      setStarListsOpen(false);
    }
  }, [githubConfig.mirrorStarred]);

  React.useEffect(() => {
    if (!starListsOpen) {
      setAttemptedStarListLoad(false);
    }
  }, [starListsOpen]);

  // Calculate what content is included for starred repos
  const starredRepoContent = {
    code: true, // Always included
    releases: !advancedOptions.starredCodeOnly && mirrorOptions.mirrorReleases,
    issues: !advancedOptions.starredCodeOnly && mirrorOptions.mirrorMetadata && mirrorOptions.metadataComponents.issues,
    pullRequests: !advancedOptions.starredCodeOnly && mirrorOptions.mirrorMetadata && mirrorOptions.metadataComponents.pullRequests,
    wiki: !advancedOptions.starredCodeOnly && mirrorOptions.mirrorMetadata && mirrorOptions.metadataComponents.wiki,
  };

  const starredContentCount = Object.entries(starredRepoContent).filter(([key, value]) => key !== 'code' && value).length;
  const totalStarredOptions = 4; // releases, issues, PRs, wiki

  const normalizedStarListSearch = starListSearch.trim();
  const canAddSearchAsStarList = normalizedStarListSearch.length > 0
    && !allKnownStarLists.some((list) => list.toLowerCase() === normalizedStarListSearch.toLowerCase());

  const addCustomStarList = () => {
    const trimmed = customStarListName.trim();
    if (!trimmed) return;
    setSelectedStarLists([...selectedStarLists, trimmed]);
    setCustomStarListName("");
  };

  const starredContentPopover = (
    <Popover>
      <PopoverTrigger asChild>
        <Button
          variant="outline"
          size="sm"
          disabled={!githubConfig.mirrorStarred}
          className="h-8 w-full min-w-[140px] justify-between text-xs font-normal @min-[24rem]/row:w-auto"
        >
          <span>
            {advancedOptions.starredCodeOnly ? (
              t("starred.codeOnly")
            ) : starredContentCount === 0 ? (
              t("starred.codeOnly")
            ) : starredContentCount === totalStarredOptions ? (
              t("starred.fullContent")
            ) : (
              t("countSelected", { selected: starredContentCount + 1, total: totalStarredOptions + 1 })
            )}
          </span>
          <ChevronDown className="ms-2 h-3 w-3 opacity-50" />
        </Button>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-72">
        <div className="space-y-3">
          <div className="flex items-center justify-between">
            <div className="text-sm font-medium">{t("starred.title")}</div>
            <TooltipProvider>
              <Tooltip>
                <TooltipTrigger>
                  <Info className="h-3.5 w-3.5 text-muted-foreground" />
                </TooltipTrigger>
                <TooltipContent side="left" className="max-w-xs">
                  <p className="text-xs">{t("starred.help")}</p>
                </TooltipContent>
              </Tooltip>
            </TooltipProvider>
          </div>

          <Separator className="my-2" />

          <div className="space-y-3">
            <div className="flex items-center space-x-3 py-1 px-1 rounded hover:bg-accent">
              <Checkbox
                id="starred-lightweight"
                checked={advancedOptions.starredCodeOnly}
                onCheckedChange={(checked) => handleAdvancedChange('starredCodeOnly', !!checked)}
              />
              <Label
                htmlFor="starred-lightweight"
                className="text-sm font-normal cursor-pointer flex-1"
              >
                <div className="space-y-0.5">
                  <div className="font-medium">{t("starred.lightweightMode")}</div>
                  <div className="text-xs text-muted-foreground">
                    {t("starred.lightweightDescription")}
                  </div>
                </div>
              </Label>
            </div>

            {!advancedOptions.starredCodeOnly && (
              <>
                <Separator className="my-2" />
                <div className="space-y-2">
                  <p className="text-xs font-medium text-muted-foreground">
                    {t("starred.includedHeading")}
                  </p>

                  <div className="space-y-1.5">
                    <div className="flex items-center gap-2 text-xs ps-2">
                      <GitBranch className="h-3 w-3 text-muted-foreground" />
                      <span>{t("starred.sourceCode")}</span>
                      <Badge variant="secondary" className="ms-auto text-[10px] px-2 h-4">{t("starred.always")}</Badge>
                    </div>

                    <div className={cn(
                      "flex items-center gap-2 text-xs ps-2",
                      starredRepoContent.releases ? "" : "opacity-50"
                    )}>
                      <Tag className="h-3 w-3 text-muted-foreground" />
                      <span>{t("starred.releasesAndTags")}</span>
                      {starredRepoContent.releases && <Badge variant="outline" className="ms-auto text-[10px] px-2 h-4">{t("starred.included")}</Badge>}
                    </div>

                    <div className={cn(
                      "flex items-center gap-2 text-xs ps-2",
                      starredRepoContent.issues ? "" : "opacity-50"
                    )}>
                      <MessageSquare className="h-3 w-3 text-muted-foreground" />
                      <span>{t("metadata.issues")}</span>
                      {starredRepoContent.issues && <Badge variant="outline" className="ms-auto text-[10px] px-2 h-4">{t("starred.included")}</Badge>}
                    </div>

                    <div className={cn(
                      "flex items-center gap-2 text-xs ps-2",
                      starredRepoContent.pullRequests ? "" : "opacity-50"
                    )}>
                      <GitPullRequest className="h-3 w-3 text-muted-foreground" />
                      <span>{t("metadata.pullRequests")}</span>
                      {starredRepoContent.pullRequests && <Badge variant="outline" className="ms-auto text-[10px] px-2 h-4">{t("starred.included")}</Badge>}
                    </div>

                    <div className={cn(
                      "flex items-center gap-2 text-xs ps-2",
                      starredRepoContent.wiki ? "" : "opacity-50"
                    )}>
                      <BookOpen className="h-3 w-3 text-muted-foreground" />
                      <span>{t("metadata.wiki")}</span>
                      {starredRepoContent.wiki && <Badge variant="outline" className="ms-auto text-[10px] px-2 h-4">{t("starred.included")}</Badge>}
                    </div>
                  </div>

                  <p className="text-[10px] text-muted-foreground mt-2">
                    {t("starred.moreHint")}
                  </p>
                </div>
              </>
            )}
          </div>
        </div>
      </PopoverContent>
    </Popover>
  );

  const metadataPopover = (
    <Popover>
      <PopoverTrigger asChild>
        <Button
          variant="outline"
          size="sm"
          disabled={!mirrorOptions.mirrorMetadata}
          className="h-8 w-full min-w-[140px] justify-between text-xs font-normal @min-[24rem]/row:w-auto"
        >
          <span>
            {(() => {
              const selectedCount = Object.values(mirrorOptions.metadataComponents).filter(Boolean).length;
              const totalCount = Object.keys(mirrorOptions.metadataComponents).length;
              if (selectedCount === 0) return t("metadata.noneSelected");
              if (selectedCount === totalCount) return t("metadata.allSelected");
              return t("countSelected", { selected: selectedCount, total: totalCount });
            })()}
          </span>
          <ChevronDown className="ms-2 h-3 w-3 opacity-50" />
        </Button>
      </PopoverTrigger>
      <PopoverContent align="end" className="max-h-(--radix-popover-content-available-height) w-72 overflow-y-auto">
        <div className="space-y-3">
          <div className="flex items-center justify-between">
            <div className="text-sm font-medium">{t("metadata.title")}</div>
            <Button
              variant="ghost"
              size="sm"
              className="h-auto px-2 py-1 text-xs font-normal text-primary hover:text-primary/80"
              disabled={!isIssueCapableSource}
              onClick={() => {
                const newValue = !allMetadataSelected;

                // Update all metadata components at once
                onMirrorOptionsChange({
                  ...mirrorOptions,
                  metadataComponents: {
                    issues: newValue,
                    pullRequests: newValue,
                    labels: newValue,
                    milestones: newValue,
                    securityAdvisories: isGithubSource
                      ? newValue
                      : mirrorOptions.metadataComponents.securityAdvisories,
                    discussions: isGithubSource ? newValue : mirrorOptions.metadataComponents.discussions,
                    projectBoards: boardsAvailable ? newValue : mirrorOptions.metadataComponents.projectBoards,
                    wiki: newValue,
                  },
                });
              }}
            >
              {allMetadataSelected ? t("metadata.deselectAll") : tCommon("selectAll")}
            </Button>
          </div>

          <Separator className="my-2" />

          <div className="space-y-2">
            <div className="flex items-center space-x-3 py-1 px-1 rounded hover:bg-accent">
              <Checkbox
                id="metadata-issues-popup"
                disabled={!isIssueCapableSource}
                checked={mirrorOptions.metadataComponents.issues}
                onCheckedChange={(checked) => handleMetadataComponentChange('issues', !!checked)}
              />
              <Label
                htmlFor="metadata-issues-popup"
                className="text-sm font-normal cursor-pointer flex items-center gap-2 flex-1"
              >
                <MessageSquare className="h-3.5 w-3.5 text-muted-foreground" />
                {t("metadata.issues")}
              </Label>
            </div>

            {isIssueCapableSource && mirrorOptions.metadataComponents.issues && (
              <div className="ms-8 space-y-2 border-s ps-3">
                <div className="flex items-center justify-between gap-2">
                  <Label htmlFor="issue-state-popup" className="text-xs font-normal">
                    {t("metadata.issueState")}
                  </Label>
                  <Select
                    value={mirrorOptions.issueState ?? "all"}
                    onValueChange={(value) =>
                      handleMirrorChange("issueState", value)
                    }
                  >
                    <SelectTrigger id="issue-state-popup" className="h-8 w-28 text-xs">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent align="end">
                      <SelectItem value="all" className="text-xs">{t("metadata.allIssues")}</SelectItem>
                      <SelectItem value="open" className="text-xs">{t("metadata.openOnly")}</SelectItem>
                      <SelectItem value="closed" className="text-xs">{t("metadata.closedOnly")}</SelectItem>
                    </SelectContent>
                  </Select>
                </div>

                <div className="flex items-center space-x-2">
                  <Checkbox
                    id="issue-comments-popup"
                    checked={mirrorOptions.issueComments ?? true}
                    onCheckedChange={(checked) =>
                      handleMirrorChange("issueComments", !!checked)
                    }
                  />
                  <Label
                    htmlFor="issue-comments-popup"
                    className="text-xs font-normal cursor-pointer"
                  >
                    {t("metadata.copyComments")}
                  </Label>
                </div>

                <div className="flex items-center space-x-2">
                  <Checkbox
                    id="issue-media-popup"
                    checked={mirrorOptions.issueMedia ?? true}
                    onCheckedChange={(checked) =>
                      handleMirrorChange("issueMedia", !!checked)
                    }
                  />
                  <Label
                    htmlFor="issue-media-popup"
                    className="text-xs font-normal cursor-pointer"
                  >
                    {t("metadata.includeMedia")}
                  </Label>
                </div>
              </div>
            )}

            <div className="flex items-center space-x-3 py-1 px-1 rounded hover:bg-accent">
              <Checkbox
                id="metadata-prs-popup"
                disabled={!isIssueCapableSource}
                checked={mirrorOptions.metadataComponents.pullRequests}
                onCheckedChange={(checked) => handleMetadataComponentChange('pullRequests', !!checked)}
              />
              <Label
                htmlFor="metadata-prs-popup"
                className="text-sm font-normal cursor-pointer flex items-center gap-2 flex-1"
              >
                <GitPullRequest className="h-3.5 w-3.5 text-muted-foreground" />
                {t("metadata.pullRequests")}
                <TooltipProvider>
                  <Tooltip>
                    <TooltipTrigger asChild>
                      <Info className="h-3 w-3 text-muted-foreground" />
                    </TooltipTrigger>
                    <TooltipContent side="right" className="max-w-sm">
                      <div className="space-y-2">
                        <p className="font-semibold">{t("metadata.pullRequestsInfoTitle")}</p>
                        <p className="text-xs">{t("metadata.pullRequestsInfoBody")}</p>
                        <ul className="text-xs space-y-1 ms-3">
                          <li>• {t("metadata.pullRequestsInfoTitlePrefix")}</li>
                          <li>• {t("metadata.pullRequestsInfoDescription")}</li>
                          <li>• {t("metadata.pullRequestsInfoCommits")}</li>
                          <li>• {t("metadata.pullRequestsInfoFiles")}</li>
                          <li>• {t("metadata.pullRequestsInfoLabels")}</li>
                          <li>• {t("metadata.pullRequestsInfoComments")}</li>
                          <li>• {t("metadata.pullRequestsInfoStatus")}</li>
                        </ul>
                      </div>
                    </TooltipContent>
                  </Tooltip>
                </TooltipProvider>
              </Label>
            </div>

            {isIssueCapableSource && mirrorOptions.metadataComponents.pullRequests && (
              <div className="ms-8 space-y-2 border-s ps-3">
                <div className="flex items-center space-x-2">
                  <Checkbox
                    id="pull-request-comments-popup"
                    checked={mirrorOptions.pullRequestComments ?? true}
                    onCheckedChange={(checked) =>
                      handleMirrorChange("pullRequestComments", !!checked)
                    }
                  />
                  <Label
                    htmlFor="pull-request-comments-popup"
                    className="text-xs font-normal cursor-pointer"
                  >
                    {t("metadata.copyCommentsAndReviews")}
                  </Label>
                </div>
              </div>
            )}

            <div className="flex items-center space-x-3 py-1 px-1 rounded hover:bg-accent">
              <Checkbox
                id="metadata-labels-popup"
                disabled={!isIssueCapableSource}
                checked={mirrorOptions.metadataComponents.labels}
                onCheckedChange={(checked) => handleMetadataComponentChange('labels', !!checked)}
              />
              <Label
                htmlFor="metadata-labels-popup"
                className="text-sm font-normal cursor-pointer flex items-center gap-2 flex-1"
              >
                <Tag className="h-3.5 w-3.5 text-muted-foreground" />
                {t("metadata.labels")}
              </Label>
            </div>

            <div className="flex items-center space-x-3 py-1 px-1 rounded hover:bg-accent">
              <Checkbox
                id="metadata-milestones-popup"
                disabled={!isIssueCapableSource}
                checked={mirrorOptions.metadataComponents.milestones}
                onCheckedChange={(checked) => handleMetadataComponentChange('milestones', !!checked)}
              />
              <Label
                htmlFor="metadata-milestones-popup"
                className="text-sm font-normal cursor-pointer flex items-center gap-2 flex-1"
              >
                <Target className="h-3.5 w-3.5 text-muted-foreground" />
                {t("metadata.milestones")}
              </Label>
            </div>

            <div className="flex items-center space-x-3 py-1 px-1 rounded hover:bg-accent">
              <Checkbox
                id="metadata-advisories-popup"
                disabled={!isGithubSource}
                checked={mirrorOptions.metadataComponents.securityAdvisories ?? false}
                onCheckedChange={(checked) => handleMetadataComponentChange('securityAdvisories', !!checked)}
              />
              <Label
                htmlFor="metadata-advisories-popup"
                className="text-sm font-normal cursor-pointer flex items-center gap-2 flex-1"
              >
                <ShieldAlert className="h-3.5 w-3.5 text-muted-foreground" />
                {t("metadata.securityAdvisories")}
                <TooltipProvider>
                  <Tooltip>
                    <TooltipTrigger asChild>
                      <Info className="h-3 w-3 text-muted-foreground" />
                    </TooltipTrigger>
                    <TooltipContent side="right" className="max-w-sm">
                      <div className="space-y-2">
                        <p className="font-semibold">{t("metadata.securityAdvisoriesInfoTitle")}</p>
                        <p className="text-xs">{t("metadata.securityAdvisoriesInfoBody")}</p>
                      </div>
                    </TooltipContent>
                  </Tooltip>
                </TooltipProvider>
              </Label>
            </div>

            <div className="flex items-center space-x-3 py-1 px-1 rounded hover:bg-accent">
              <Checkbox
                id="metadata-discussions-popup"
                disabled={!isGithubSource}
                checked={mirrorOptions.metadataComponents.discussions ?? false}
                onCheckedChange={(checked) => handleMetadataComponentChange('discussions', !!checked)}
              />
              <Label
                htmlFor="metadata-discussions-popup"
                className="text-sm font-normal cursor-pointer flex items-center gap-2 flex-1"
              >
                <MessagesSquare className="h-3.5 w-3.5 text-muted-foreground" />
                {t("metadata.discussions")}
                <TooltipProvider>
                  <Tooltip>
                    <TooltipTrigger asChild>
                      <Info className="h-3 w-3 text-muted-foreground" />
                    </TooltipTrigger>
                    <TooltipContent side="right" className="max-w-sm">
                      <div className="space-y-2">
                        <p className="font-semibold">{t("metadata.discussionsInfoTitle")}</p>
                        <p className="text-xs">{t("metadata.discussionsInfoBody")}</p>
                      </div>
                    </TooltipContent>
                  </Tooltip>
                </TooltipProvider>
              </Label>
            </div>

            <div className="flex items-center space-x-3 py-1 px-1 rounded hover:bg-accent">
              <Checkbox
                id="metadata-boards-popup"
                disabled={!boardsAvailable}
                checked={mirrorOptions.metadataComponents.projectBoards ?? false}
                onCheckedChange={(checked) => handleMetadataComponentChange('projectBoards', !!checked)}
              />
              <Label
                htmlFor="metadata-boards-popup"
                className="text-sm font-normal cursor-pointer flex items-center gap-2 flex-1"
              >
                <SquareKanban className="h-3.5 w-3.5 text-muted-foreground" />
                {t("metadata.projectBoards")}
                <TooltipProvider>
                  <Tooltip>
                    <TooltipTrigger asChild>
                      <Info className="h-3 w-3 text-muted-foreground" />
                    </TooltipTrigger>
                    <TooltipContent side="right" className="max-w-sm">
                      <div className="space-y-2">
                        <p className="font-semibold">{t("metadata.projectBoardsInfoTitle")}</p>
                        <p className="text-xs">{t("metadata.projectBoardsInfoBody")}</p>
                      </div>
                    </TooltipContent>
                  </Tooltip>
                </TooltipProvider>
              </Label>
            </div>

            <div className="flex items-center space-x-3 py-1 px-1 rounded hover:bg-accent">
              <Checkbox
                id="metadata-wiki-popup"
                checked={mirrorOptions.metadataComponents.wiki}
                onCheckedChange={(checked) => handleMetadataComponentChange('wiki', !!checked)}
              />
              <Label
                htmlFor="metadata-wiki-popup"
                className="text-sm font-normal cursor-pointer flex items-center gap-2 flex-1"
              >
                <BookOpen className="h-3.5 w-3.5 text-muted-foreground" />
                {t("metadata.wiki")}
              </Label>
            </div>
          </div>
        </div>
      </PopoverContent>
    </Popover>
  );

  return (
    <>
      {/* Repository Selection */}
      {part !== "content" && (
      <SettingsCard
        icon={GitBranch}
        title={t("selection.title")}
        footer={
          <StatusFooterItem
            icon={Info}
            label={t("selection.footer")}
          />
        }
      >
        <CardSection>
          <SectionTitle>{t("selection.repositoriesHeading")}</SectionTitle>

          <SwitchRow
            icon={Lock}
            label={t("selection.privateLabel")}
            description={t("selection.privateDescription")}
            info={t("selection.privateInfo")}
            checked={githubConfig.privateRepositories ?? true}
            onCheckedChange={(checked) => handleGitHubChange('privateRepositories', checked)}
          />

          <SwitchRow
            icon={Users}
            label={t("selection.collaboratorLabel")}
            description={t("selection.collaboratorDescription")}
            checked={githubConfig.includeCollaboratorRepos ?? true}
            onCheckedChange={(checked) => handleGitHubChange('includeCollaboratorRepos', checked)}
          />

          <SwitchRow
            icon={Archive}
            label={t("selection.archivedLabel")}
            description={t("selection.archivedDescription")}
            info={t("selection.archivedInfo")}
            checked={githubConfig.includeArchived ?? true}
            onCheckedChange={(checked) => handleGitHubChange('includeArchived', checked)}
          />

          <SwitchRow
            icon={Star}
            label={t("selection.starredLabel")}
            description={t("selection.starredDescription", { source: sourceLabel })}
            checked={githubConfig.mirrorStarred}
            onCheckedChange={(checked) => {
              setStarredOpen(checked);
              handleGitHubChange('mirrorStarred', checked);
            }}
          />

          {githubConfig.mirrorStarred && (
            <SettingsFold
              open={starredOpen}
              onOpenChange={setStarredOpen}
              summary={[
                selectedStarLists.length === 0
                  ? t("selection.allStarred")
                  : t("selection.listsSelected", { count: selectedStarLists.length }),
                advancedOptions.autoMirrorStarred ? t("summary.mirroredAutomatically") : t("summary.importedOnly"),
                advancedOptions.starredCodeOnly && t("summary.codeOnly"),
                !!githubConfig.starredMaxSizeMb && t("summary.sizeLimit", { count: githubConfig.starredMaxSizeMb }),
              ]}
            >
              <div className="space-y-4">
                <SwitchRow
                  label={t("selection.autoMirrorLabel")}
                  description={t("selection.autoMirrorDescription")}
                  info={t("selection.autoMirrorInfo")}
                  checked={advancedOptions.autoMirrorStarred ?? false}
                  onCheckedChange={(checked) => handleAdvancedChange('autoMirrorStarred', checked)}
                />

                <OptionRow
                  label={t("starred.title")}
                  description={t("selection.starredContentDescription")}
                  right={starredContentPopover}
                />

                {isGithubSource && (
                <div className="space-y-2">
                  <Label className="text-xs font-medium text-muted-foreground">
                    {t("selection.starListsLabel")}
                  </Label>
                  <Popover open={starListsOpen} onOpenChange={setStarListsOpen}>
                    <PopoverTrigger asChild>
                      <Button
                        variant="outline"
                        role="combobox"
                        aria-expanded={starListsOpen}
                        className="w-full justify-between h-9 text-xs font-normal"
                      >
                        <span className="truncate text-start">
                          {selectedStarLists.length === 0
                            ? t("selection.allStarred")
                            : t("selection.listsSelected", { count: selectedStarLists.length })}
                        </span>
                        <ChevronDown className="ms-2 h-3 w-3 opacity-50 shrink-0" />
                      </Button>
                    </PopoverTrigger>
                    <PopoverContent className="w-[360px] p-0" align="start">
                      <Command>
                        <CommandInput
                          value={starListSearch}
                          onValueChange={setStarListSearch}
                          placeholder={t("selection.searchStarLists")}
                        />
                        <CommandList>
                          <CommandEmpty>
                            {loadingStarLists ? t("selection.loadingStarLists") : t("selection.noMatchingLists")}
                          </CommandEmpty>
                          <CommandGroup>
                            {allKnownStarLists.map((list) => {
                              const isSelected = selectedStarLists.some(
                                (selected) => selected.toLowerCase() === list.toLowerCase(),
                              );

                              return (
                                <CommandItem
                                  key={list}
                                  value={list}
                                  onSelect={() => {
                                    if (isSelected) {
                                      setSelectedStarLists(
                                        selectedStarLists.filter(
                                          (selected) => selected.toLowerCase() !== list.toLowerCase(),
                                        ),
                                      );
                                    } else {
                                      setSelectedStarLists([...selectedStarLists, list]);
                                    }
                                  }}
                                >
                                  <Check
                                    className={cn(
                                      "me-2 h-4 w-4",
                                      isSelected ? "opacity-100" : "opacity-0",
                                    )}
                                  />
                                  <span className="truncate">{list}</span>
                                </CommandItem>
                              );
                            })}
                          </CommandGroup>
                        </CommandList>
                      </Command>

                      {canAddSearchAsStarList && (
                        <div className="border-t p-2">
                          <Button
                            variant="ghost"
                            size="sm"
                            className="w-full justify-start text-xs"
                            onClick={() => {
                              setSelectedStarLists([...selectedStarLists, normalizedStarListSearch]);
                              setStarListSearch("");
                            }}
                          >
                            <Plus className="me-2 h-3.5 w-3.5" />
                            {t("selection.addList", { name: normalizedStarListSearch })}
                          </Button>
                        </div>
                      )}
                    </PopoverContent>
                  </Popover>

                  <p className="text-[11px] text-muted-foreground/80">
                    {t("selection.starListsHint")}
                  </p>

                  {selectedStarLists.length > 0 && (
                    <div className="flex flex-wrap gap-1.5">
                      {selectedStarLists.map((list) => (
                        <Badge key={list} variant="secondary" className="gap-1">
                          <span>{list}</span>
                          <button
                            type="button"
                            onClick={() =>
                              setSelectedStarLists(
                                selectedStarLists.filter(
                                  (selected) => selected.toLowerCase() !== list.toLowerCase(),
                                ),
                              )
                            }
                            className="rounded-sm hover:text-foreground/80"
                            aria-label={t("selection.removeList", { name: list })}
                          >
                            <X className="h-3 w-3" />
                          </button>
                        </Badge>
                      ))}
                    </div>
                  )}

                  <div className="flex items-center gap-2">
                    <Input
                      value={customStarListName}
                      onChange={(event) => setCustomStarListName(event.target.value)}
                      placeholder={t("selection.customListPlaceholder")}
                      className="h-8 text-xs"
                    />
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      className="h-8"
                      onClick={addCustomStarList}
                      disabled={!customStarListName.trim()}
                    >
                      {tCommon("add")}
                    </Button>
                  </div>
                </div>
                )}

                <OptionRow
                  icon={HardDrive}
                  label={t("selection.sizeLimitLabel")}
                  description={t("selection.sizeLimitDescription")}
                  info={t("selection.sizeLimitInfo")}
                  right={
                    <div className="flex items-center gap-1.5">
                      <Input
                        id="starred-max-size"
                        type="number"
                        inputMode="numeric"
                        min={1}
                        step={1}
                        placeholder={t("selection.noLimit")}
                        aria-label={t("selection.sizeLimitAria")}
                        value={githubConfig.starredMaxSizeMb ?? ''}
                        onChange={(e) => {
                          const value = parseOptionalCount(e.target.value);
                          handleGitHubChange('starredMaxSizeMb', value && value >= 1 ? value : null);
                        }}
                        className="h-8 w-24 text-xs tabular-nums"
                      />
                      <span className="text-xs text-muted-foreground">{t("megabytes")}</span>
                    </div>
                  }
                />
              </div>
            </SettingsFold>
          )}
        </CardSection>

        <CardDivider />

        <CardSection>
          <SectionTitle>{t("selection.filteringHeading")}</SectionTitle>

          <SwitchRow
            icon={GitFork}
            label={t("selection.skipForksLabel")}
            description={t("selection.skipForksDescription")}
            checked={advancedOptions.skipForks}
            onCheckedChange={(checked) => handleAdvancedChange('skipForks', checked)}
          />

          <SwitchRow
            icon={UserX}
            label={t("selection.skipPersonalLabel")}
            description={t("selection.skipPersonalDescription", { noun: orgNoun })}
            checked={advancedOptions.skipPersonalRepos ?? false}
            onCheckedChange={(checked) => handleAdvancedChange('skipPersonalRepos', checked)}
          />

          <div className="space-y-2">
            <OptionRow
              icon={Building}
              label={t("selection.limitOrgsLabel", { noun: orgNoun })}
              description={t("selection.limitOrgsDescription", { noun: orgNoun })}
            />

            {includedOrgs.length > 0 && (
              <div className="flex flex-wrap gap-1.5">
                {includedOrgs.map((org) => (
                  <Badge key={org} variant="secondary" className="gap-1">
                    <span>{org}</span>
                    <button
                      type="button"
                      onClick={() => removeIncludedOrg(org)}
                      className="rounded-sm hover:text-foreground/80"
                      aria-label={t("selection.removeOrg", { name: org })}
                    >
                      <X className="h-3 w-3" />
                    </button>
                  </Badge>
                ))}
              </div>
            )}

            <div className="flex items-center gap-2">
              <Input
                value={customOrgName}
                onChange={(event) => setCustomOrgName(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter") {
                    event.preventDefault();
                    addIncludedOrg();
                  }
                }}
                placeholder={t("selection.addOrgPlaceholder", { noun: orgNoun })}
                className="h-8 text-xs"
              />
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="h-8"
                onClick={addIncludedOrg}
                disabled={!customOrgName.trim()}
              >
                {tCommon("add")}
              </Button>
            </div>
          </div>
        </CardSection>
      </SettingsCard>
      )}

      {/* Mirror Content */}
      {part !== "selection" && (
      <SettingsCard
        icon={Archive}
        title={t("content.title")}
        footer={
          <StatusFooterItem
            icon={Info}
            label={
              isPushTarget
                ? t("content.footerPushTarget", { destination: destinationLabel })
                : isIssueCapableSource
                  ? t("content.footerGithub")
                  : isReleaseCapableSource
                    ? t("content.footerReleases")
                    : t("content.footerOther")
            }
          />
        }
      >
        <CardSection>
          <SectionTitle>{t("content.heading")}</SectionTitle>

          <OptionRow
            icon={GitBranch}
            label={t("content.codeLabel")}
            description={t("content.codeDescription")}
            aside={
              <span className="rounded-full bg-muted px-2.5 py-1 text-[10px] font-semibold tracking-wider text-muted-foreground">
                {t("content.alwaysBadge")}
              </span>
            }
          />

          <SwitchRow
            icon={Tag}
            align="start"
            label={t("content.releasesLabel")}
            description={
              isPushTarget
                ? pushTargetReason
                : !isReleaseCapableSource
                ? t("content.releasesNeedSource")
                : mirrorOptions.mirrorReleases
                  ? t("content.releasesOnDescription")
                  : t("content.releasesOffDescription")
            }
            disabled={!isReleaseCapableSource}
            checked={mirrorOptions.mirrorReleases}
            onCheckedChange={(checked) => {
              setReleasesOpen(checked);
              handleMirrorChange('mirrorReleases', checked);
            }}
          />
          {mirrorOptions.mirrorReleases && (
                <SettingsFold
                  open={releasesOpen}
                  onOpenChange={setReleasesOpen}
                  summary={[
                    t("summary.keepLatest", { count: mirrorOptions.releaseLimit || 10 }),
                    mirrorOptions.releaseType === "stable"
                      ? t("summary.noPrereleases")
                      : mirrorOptions.prereleaseLimit != null && t("summary.prereleaseLimit", { count: mirrorOptions.prereleaseLimit }),
                    mirrorOptions.releaseAssetLimit != null && t("summary.assetLimit", { count: mirrorOptions.releaseAssetLimit }),
                    tagPatternCount > 0 && t("summary.tagRules", { count: tagPatternCount }),
                  ]}
                  warning={mirrorOptions.pruneOldReleaseAssets === true && t("summary.oldAssetsDeleted")}
                >
                  <div className="space-y-3">
                    {/* The four release numbers in one table: how many to keep and
                        how many of those get assets, for all releases and for
                        pre-releases (#311, #560, #588). Empty boxes mean no limit. */}
                    <div>
                      <div className="grid grid-cols-[minmax(0,1fr)_3.75rem_3.75rem] items-end gap-2 @min-[21rem]/fold:grid-cols-[max-content_5rem_5rem] @min-[21rem]/fold:gap-x-3">
                        <span className="text-[11px] font-medium text-muted-foreground @min-[21rem]/fold:pe-4">{t("content.perRepository")}</span>
                        <span className="break-words text-[11px] font-medium text-muted-foreground">{t("content.keepLatest")}</span>
                        <span className="break-words text-[11px] font-medium text-muted-foreground">{t("content.withAssets")}</span>

                        <span className="self-center text-[13px] @min-[21rem]/fold:whitespace-nowrap @min-[21rem]/fold:pe-4">{t("content.allReleases")}</span>
                        <input
                          id="release-limit"
                          type="number"
                          min="1"
                          aria-label={t("content.releasesToKeep")}
                          title={t("content.releaseLimitTitle")}
                          value={releaseLimitDraft ?? String(mirrorOptions.releaseLimit || 10)}
                          onChange={(e) => {
                            setReleaseLimitDraft(e.target.value);
                            const value = Number(e.target.value);
                            if (e.target.value.trim() !== '' && Number.isInteger(value) && value >= 1) {
                              handleMirrorChange('releaseLimit', value);
                            }
                          }}
                          onBlur={() => setReleaseLimitDraft(null)}
                          className={releaseNumberInput}
                        />
                        <input
                          id="release-asset-limit"
                          type="number"
                          min="0"
                          placeholder={t("content.allPlaceholder")}
                          aria-label={t("content.releasesWithAssets")}
                          title={t("content.releaseAssetLimitTitle")}
                          value={mirrorOptions.releaseAssetLimit ?? ''}
                          onChange={(e) => handleMirrorChange('releaseAssetLimit', parseOptionalCount(e.target.value))}
                          className={releaseNumberInput}
                        />

                        <label
                          className="flex min-w-0 items-center gap-2 self-center text-[13px] @min-[21rem]/fold:whitespace-nowrap @min-[21rem]/fold:pe-4"
                          title={
                            !isReleaseCapableSource
                              ? t("content.releaseFilterNeedsSource")
                              : t("content.prereleasesTitle")
                          }
                        >
                          <Checkbox
                            id="include-prereleases"
                            checked={mirrorOptions.releaseType !== "stable"}
                            disabled={!isReleaseCapableSource}
                            onCheckedChange={(checked) => handleMirrorChange('releaseType', checked === true ? "all" : "stable")}
                          />
                          {t("content.prereleases")}
                        </label>
                        {mirrorOptions.releaseType !== "stable" ? (
                          <>
                            <input
                              id="prerelease-limit"
                              type="number"
                              min="0"
                              placeholder={t("content.allPlaceholder")}
                              aria-label={t("content.prereleasesToKeep")}
                              title={t("content.prereleaseLimitTitle")}
                              value={mirrorOptions.prereleaseLimit ?? ''}
                              onChange={(e) => handleMirrorChange('prereleaseLimit', parseOptionalCount(e.target.value))}
                              className={releaseNumberInput}
                            />
                            <input
                              id="prerelease-asset-limit"
                              type="number"
                              min="0"
                              placeholder={t("content.allPlaceholder")}
                              aria-label={t("content.prereleasesWithAssets")}
                              title={t("content.prereleaseAssetLimitTitle")}
                              value={mirrorOptions.prereleaseAssetLimit ?? ''}
                              onChange={(e) => handleMirrorChange('prereleaseAssetLimit', parseOptionalCount(e.target.value))}
                              className={releaseNumberInput}
                            />
                          </>
                        ) : (
                          <span className="col-span-2 flex h-8 items-center text-xs text-muted-foreground">{t("content.skipped")}</span>
                        )}
                      </div>
                      <p className="mt-2 text-xs text-muted-foreground">
                        {mirrorOptions.releaseType !== "stable"
                          ? t("content.releaseLimitsHelp")
                          : t("content.prereleasesSkippedHelp")}
                      </p>
                      {/* Deleting what a lowered number already uploaded is
                          destructive, so it stays off until asked for. It acts on
                          the "With assets" column, so it sits under it. */}
                      <label className="mt-3 flex items-start gap-2 border-t pt-3 text-[13px]">
                        <Checkbox
                          id="prune-old-release-assets"
                          className="mt-0.5"
                          checked={mirrorOptions.pruneOldReleaseAssets === true}
                          disabled={!isReleaseCapableSource}
                          onCheckedChange={(checked) => handleMirrorChange('pruneOldReleaseAssets', checked === true)}
                        />
                        <span className="space-y-0.5">
                          <span className="block">{t("content.pruneAssetsLabel")}</span>
                          <span className="block text-xs text-muted-foreground">
                            {t("content.pruneAssetsDescription")}
                          </span>
                        </span>
                      </label>
                    </div>
                    <div className="flex flex-wrap items-center gap-2">
                      <Button
                        type="button"
                        variant="link"
                        size="sm"
                        className="h-auto whitespace-normal p-0 text-start text-[13px] font-normal"
                        onClick={() => setTagRulesOpen(true)}
                      >
                        {t("content.customTagRules")}
                      </Button>
                      {tagPatternCount > 0 && (
                        <span className="rounded-full bg-muted px-2 py-0.5 text-[10px] font-semibold text-muted-foreground">
                          {t("content.patternCount", { count: tagPatternCount })}
                        </span>
                      )}
                    </div>
                  </div>
                </SettingsFold>
          )}

          <SwitchRow
            icon={Container}
            align="start"
            label={t("content.containerImagesLabel")}
            description={
              isPushTarget
                ? pushTargetReason
                : !isImageSource
                  ? t("content.containerImagesNeedSource")
                  : mirrorOptions.mirrorContainerImages
                    ? t("content.containerImagesOnDescription", { destination: destinationLabel })
                    : t("content.containerImagesOffDescription")
            }
            disabled={!isImageSource}
            checked={!!mirrorOptions.mirrorContainerImages}
            onCheckedChange={(checked) => {
              setImagesOpen(checked);
              handleMirrorChange('mirrorContainerImages', checked);
            }}
          />
          {mirrorOptions.mirrorContainerImages && isImageSource && (
                <SettingsFold
                  open={imagesOpen}
                  onOpenChange={setImagesOpen}
                  summary={[
                    t("summary.keepLatest", { count: mirrorOptions.containerImageLimit ?? DEFAULT_CONTAINER_IMAGE_LIMIT }),
                    !!mirrorOptions.containerImageSkipTags?.length && t("summary.tagsSkipped"),
                  ]}
                  warning={mirrorOptions.pruneOldContainerImageTags === true && t("summary.oldTagsDeleted")}
                >
                  <div className="space-y-3">
                    <div className="flex items-center justify-between gap-3">
                      <label htmlFor="container-image-limit" className="text-[13px]">
                        {t("content.keepLatest")}
                      </label>
                      <input
                        id="container-image-limit"
                        type="number"
                        min="0"
                        max={MAX_CONTAINER_IMAGE_LIMIT}
                        title={t("content.containerImageLimitTitle")}
                        value={imageLimitDraft ?? String(mirrorOptions.containerImageLimit ?? DEFAULT_CONTAINER_IMAGE_LIMIT)}
                        onChange={(e) => {
                          setImageLimitDraft(e.target.value);
                          const value = normalizeContainerImageLimit(e.target.value);
                          if (value !== undefined) handleMirrorChange('containerImageLimit', value);
                        }}
                        onBlur={() => setImageLimitDraft(null)}
                        className={`${releaseNumberInput} max-w-20`}
                      />
                    </div>
                    <div className="space-y-1">
                      <label htmlFor="container-image-keep-tags" className="block text-[13px]">
                        {t("content.alwaysCopy")}
                      </label>
                      <Input
                        id="container-image-keep-tags"
                        className="h-8 text-[13px]"
                        placeholder="latest"
                        value={imageKeepDraft ?? (mirrorOptions.containerImageKeepTags ?? DEFAULT_CONTAINER_IMAGE_KEEP_TAGS).join(", ")}
                        onChange={(e) => {
                          setImageKeepDraft(e.target.value);
                          handleMirrorChange(
                            'containerImageKeepTags',
                            normalizeContainerImageTags(splitContainerImageTags(e.target.value)) ?? []
                          );
                        }}
                        onBlur={() => setImageKeepDraft(null)}
                      />
                    </div>
                    <div className="space-y-1">
                      <label htmlFor="container-image-skip-tags" className="block text-[13px]">
                        {t("content.skipTags")}
                      </label>
                      <Input
                        id="container-image-skip-tags"
                        className="h-8 text-[13px]"
                        placeholder="pr-*, nightly-*"
                        value={imageSkipDraft ?? (mirrorOptions.containerImageSkipTags ?? []).join(", ")}
                        onChange={(e) => {
                          setImageSkipDraft(e.target.value);
                          handleMirrorChange('containerImageSkipTags', splitReleaseTagEntries(e.target.value));
                        }}
                        onBlur={() => setImageSkipDraft(null)}
                      />
                    </div>
                    <p className="text-xs text-muted-foreground">
                      {t("content.containerImagesHelp", { destination: destinationLabel })}
                    </p>
                    {/* Deleting tags is destructive, so it stays off until asked
                        for (#745), like Remove old release assets. */}
                    <label className="flex items-start gap-2 border-t pt-3 text-[13px]">
                      <Checkbox
                        id="prune-old-container-image-tags"
                        className="mt-0.5"
                        checked={mirrorOptions.pruneOldContainerImageTags === true}
                        onCheckedChange={(checked) => handleMirrorChange('pruneOldContainerImageTags', checked === true)}
                      />
                      <span className="space-y-0.5">
                        <span className="block">{t("content.pruneImageTagsLabel")}</span>
                        <span className="block text-xs text-muted-foreground">
                          {t("content.pruneImageTagsDescription", { destination: destinationLabel })}
                        </span>
                      </span>
                    </label>
                  </div>
                </SettingsFold>
          )}

          <SwitchRow
            icon={HardDrive}
            label={t("content.lfsLabel")}
            description={
              isPushTarget ? pushTargetReason : t("content.lfsDescription")
            }
            disabled={isPushTarget}
            checked={mirrorOptions.mirrorLFS}
            onCheckedChange={(checked) => handleMirrorChange('mirrorLFS', checked)}
          />

          <SwitchRow
            icon={FileText}
            label={t("content.metadataLabel")}
            description={
              isPushTarget
                ? pushTargetReason
                : isGithubSource
                  ? t("content.metadataGithubDescription")
                  : isIssueCapableSource
                    ? t("content.metadataGiteaDescription")
                    : t("content.metadataOtherDescription")
            }
            disabled={isPushTarget}
            checked={mirrorOptions.mirrorMetadata}
            onCheckedChange={(checked) => handleMirrorChange('mirrorMetadata', checked)}
            extra={mirrorOptions.mirrorMetadata ? metadataPopover : undefined}
          />

          <SwitchRow
            icon={Paperclip}
            align="start"
            label={t("content.uploadsLabel")}
            description={
              isPushTarget
                ? pushTargetReason
                : !isIssueCapableSource
                  ? t("content.uploadsNeedIssueSource")
                  : mirrorOptions.uploads
                    ? t("content.uploadsOnDescription", { destination: destinationLabel })
                    : t("content.uploadsOffDescription")
            }
            disabled={isPushTarget || !isIssueCapableSource}
            checked={!!mirrorOptions.uploads}
            onCheckedChange={(checked) => handleMirrorChange('uploads', checked)}
            subContent={
              mirrorOptions.uploads && isIssueCapableSource ? (
                <div className="max-w-md space-y-1 rounded-lg border bg-muted/30 p-3 pt-2">
                  <div className="flex items-center justify-between gap-3">
                    <label htmlFor="upload-max-size" className="text-[13px]">
                      {t("content.largestFile")}
                    </label>
                    <input
                      id="upload-max-size"
                      type="number"
                      min="1"
                      max={MAX_UPLOAD_MAX_SIZE_MB}
                      value={uploadSizeDraft ?? String(mirrorOptions.uploadMaxSizeMb ?? DEFAULT_UPLOAD_MAX_SIZE_MB)}
                      onChange={(e) => {
                        setUploadSizeDraft(e.target.value);
                        const value = normalizeUploadMaxSizeMb(e.target.value);
                        if (value !== undefined) handleMirrorChange('uploadMaxSizeMb', value);
                      }}
                      onBlur={() => setUploadSizeDraft(null)}
                      className={`${releaseNumberInput} max-w-20`}
                    />
                  </div>
                  <p className="text-xs text-muted-foreground">
                    {t("content.uploadsHelp")}
                  </p>
                  <div className="pt-1.5">
                    <RemoveLargeCopiesButton
                      limitMb={mirrorOptions.uploadMaxSizeMb ?? DEFAULT_UPLOAD_MAX_SIZE_MB}
                      destination={destinationLabel}
                    />
                  </div>
                </div>
              ) : undefined
            }
          />
        </CardSection>
      </SettingsCard>
      )}

      <ReleaseTagRulesDialog
        open={tagRulesOpen}
        onOpenChange={setTagRulesOpen}
        includeTags={mirrorOptions.releaseIncludeTags ?? []}
        excludeTags={mirrorOptions.releaseExcludeTags ?? []}
        previewRepositories={globalPreviewRepos}
        releaseType={mirrorOptions.releaseType}
        onSave={(includeTags, excludeTags) => {
          // Both fields in one call: handleMirrorChange would spread the same
          // stale mirrorOptions twice and drop the first list.
          onMirrorOptionsChange({
            ...mirrorOptions,
            releaseIncludeTags: includeTags,
            releaseExcludeTags: excludeTags,
          });
        }}
      />
    </>
  );
}

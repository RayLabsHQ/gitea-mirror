import React from "react";
import { Checkbox } from "@/components/ui/checkbox";
import { Label } from "@/components/ui/label";
import { Separator } from "@/components/ui/separator";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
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
  Paperclip,
  Target,
  ShieldAlert,
  BookOpen,
  GitFork,
  ChevronDown,
  Building,
  HardDrive,
  FileCode2,
  Plus,
  Users,
  UserX,
  X,
} from "lucide-react";
import type { GitHubConfig, MirrorOptions, AdvancedOptions, DuplicateNameStrategy, DestinationProvider } from "@/types/config";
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
  sourceKindSupportsReleases,
  SOURCE_PROVIDER_LABELS,
  SOURCE_PROVIDER_ORG_NOUNS,
} from "@/lib/source-providers/kinds";
import {
  SettingsCard,
  SectionTitle,
  SwitchRow,
  OptionRow,
  StatusFooterItem,
  CardDivider,
  CardSection,
} from "./settings-ui";
import { ReleaseTagRulesDialog } from "./ReleaseTagRulesDialog";
import { useI18n } from "@/hooks/useI18n";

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
  // A GitHub or GitLab destination is pushed by the engine: branches and
  // tags only, so every content switch is off and disabled for it.
  const isPushTarget = isPushDestinationKind(destinationProvider ?? "gitea");
  const { t } = useI18n();
  const destinationLabel = DESTINATION_PROVIDER_LABELS[destinationProvider ?? "gitea"];
  const pushTargetReason = `Not available for ${destinationLabel} destinations: only branches and tags are pushed`;
  // Star lists, issues, pull requests, labels and milestones all read the
  // GitHub API, so they are only offered for GitHub sources.
  const sourceProvider = githubConfig.provider ?? "github";
  const hasGithubSource =
    sources && sources.length > 0
      ? sources.some((source) => source.provider === "github")
      : sourceProvider === "github";
  const isGithubSource = hasGithubSource && !isPushTarget;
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
              "Code only"
            ) : starredContentCount === 0 ? (
              "Code only"
            ) : starredContentCount === totalStarredOptions ? (
              "Full content"
            ) : (
              `${starredContentCount + 1} of ${totalStarredOptions + 1} selected`
            )}
          </span>
          <ChevronDown className="ml-2 h-3 w-3 opacity-50" />
        </Button>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-72">
        <div className="space-y-3">
          <div className="flex items-center justify-between">
            <div className="text-sm font-medium">Starred repos content</div>
            <TooltipProvider>
              <Tooltip>
                <TooltipTrigger>
                  <Info className="h-3.5 w-3.5 text-muted-foreground" />
                </TooltipTrigger>
                <TooltipContent side="left" className="max-w-xs">
                  <p className="text-xs">
                    Choose what content to mirror from starred repositories.
                    Selecting "Lightweight mode" will only mirror code for better performance.
                  </p>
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
                  <div className="font-medium">Lightweight mode</div>
                  <div className="text-xs text-muted-foreground">
                    Only mirror code, skip all metadata
                  </div>
                </div>
              </Label>
            </div>

            {!advancedOptions.starredCodeOnly && (
              <>
                <Separator className="my-2" />
                <div className="space-y-2">
                  <p className="text-xs font-medium text-muted-foreground">
                    Content included for starred repos:
                  </p>

                  <div className="space-y-1.5">
                    <div className="flex items-center gap-2 text-xs pl-2">
                      <GitBranch className="h-3 w-3 text-muted-foreground" />
                      <span>Source code</span>
                      <Badge variant="secondary" className="ml-auto text-[10px] px-2 h-4">Always</Badge>
                    </div>

                    <div className={cn(
                      "flex items-center gap-2 text-xs pl-2",
                      starredRepoContent.releases ? "" : "opacity-50"
                    )}>
                      <Tag className="h-3 w-3 text-muted-foreground" />
                      <span>Releases & Tags</span>
                      {starredRepoContent.releases && <Badge variant="outline" className="ml-auto text-[10px] px-2 h-4">Included</Badge>}
                    </div>

                    <div className={cn(
                      "flex items-center gap-2 text-xs pl-2",
                      starredRepoContent.issues ? "" : "opacity-50"
                    )}>
                      <MessageSquare className="h-3 w-3 text-muted-foreground" />
                      <span>Issues</span>
                      {starredRepoContent.issues && <Badge variant="outline" className="ml-auto text-[10px] px-2 h-4">Included</Badge>}
                    </div>

                    <div className={cn(
                      "flex items-center gap-2 text-xs pl-2",
                      starredRepoContent.pullRequests ? "" : "opacity-50"
                    )}>
                      <GitPullRequest className="h-3 w-3 text-muted-foreground" />
                      <span>Pull Requests</span>
                      {starredRepoContent.pullRequests && <Badge variant="outline" className="ml-auto text-[10px] px-2 h-4">Included</Badge>}
                    </div>

                    <div className={cn(
                      "flex items-center gap-2 text-xs pl-2",
                      starredRepoContent.wiki ? "" : "opacity-50"
                    )}>
                      <BookOpen className="h-3 w-3 text-muted-foreground" />
                      <span>Wiki</span>
                      {starredRepoContent.wiki && <Badge variant="outline" className="ml-auto text-[10px] px-2 h-4">Included</Badge>}
                    </div>
                  </div>

                  <p className="text-[10px] text-muted-foreground mt-2">
                    To include more content, enable them in the Mirror Content card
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
              if (selectedCount === 0) return "No items selected";
              if (selectedCount === totalCount) return "All items selected";
              return `${selectedCount} of ${totalCount} selected`;
            })()}
          </span>
          <ChevronDown className="ml-2 h-3 w-3 opacity-50" />
        </Button>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-72">
        <div className="space-y-3">
          <div className="flex items-center justify-between">
            <div className="text-sm font-medium">Metadata to mirror</div>
            <Button
              variant="ghost"
              size="sm"
              className="h-auto px-2 py-1 text-xs font-normal text-primary hover:text-primary/80"
              disabled={!isGithubSource}
              onClick={() => {
                const allSelected = Object.values(mirrorOptions.metadataComponents).every(Boolean);
                const newValue = !allSelected;

                // Update all metadata components at once
                onMirrorOptionsChange({
                  ...mirrorOptions,
                  metadataComponents: {
                    issues: newValue,
                    pullRequests: newValue,
                    labels: newValue,
                    milestones: newValue,
                    securityAdvisories: newValue,
                    discussions: newValue,
                    wiki: newValue,
                  },
                });
              }}
            >
              {Object.values(mirrorOptions.metadataComponents).every(Boolean) ? 'Deselect all' : 'Select all'}
            </Button>
          </div>

          <Separator className="my-2" />

          <div className="space-y-2">
            <div className="flex items-center space-x-3 py-1 px-1 rounded hover:bg-accent">
              <Checkbox
                id="metadata-issues-popup"
                disabled={!isGithubSource}
                checked={mirrorOptions.metadataComponents.issues}
                onCheckedChange={(checked) => handleMetadataComponentChange('issues', !!checked)}
              />
              <Label
                htmlFor="metadata-issues-popup"
                className="text-sm font-normal cursor-pointer flex items-center gap-2 flex-1"
              >
                <MessageSquare className="h-3.5 w-3.5 text-muted-foreground" />
                Issues
              </Label>
            </div>

            {isGithubSource && mirrorOptions.metadataComponents.issues && (
              <div className="ml-8 space-y-2 border-l pl-3">
                <div className="flex items-center justify-between gap-2">
                  <Label htmlFor="issue-state-popup" className="text-xs font-normal">
                    State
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
                      <SelectItem value="all" className="text-xs">All issues</SelectItem>
                      <SelectItem value="open" className="text-xs">Open only</SelectItem>
                      <SelectItem value="closed" className="text-xs">Closed only</SelectItem>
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
                    Copy comments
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
                    Include images and attachments
                  </Label>
                </div>
              </div>
            )}

            <div className="flex items-center space-x-3 py-1 px-1 rounded hover:bg-accent">
              <Checkbox
                id="metadata-prs-popup"
                disabled={!isGithubSource}
                checked={mirrorOptions.metadataComponents.pullRequests}
                onCheckedChange={(checked) => handleMetadataComponentChange('pullRequests', !!checked)}
              />
              <Label
                htmlFor="metadata-prs-popup"
                className="text-sm font-normal cursor-pointer flex items-center gap-2 flex-1"
              >
                <GitPullRequest className="h-3.5 w-3.5 text-muted-foreground" />
                Pull Requests
                <TooltipProvider>
                  <Tooltip>
                    <TooltipTrigger asChild>
                      <Info className="h-3 w-3 text-muted-foreground" />
                    </TooltipTrigger>
                    <TooltipContent side="right" className="max-w-sm">
                      <div className="space-y-2">
                        <p className="font-semibold">Pull Requests are mirrored as issues</p>
                        <p className="text-xs">
                          Due to Gitea API limitations, PRs cannot be created as actual pull requests.
                          Instead, they are mirrored as issues with:
                        </p>
                        <ul className="text-xs space-y-1 ml-3">
                          <li>• [PR #number] prefix in title</li>
                          <li>• Full PR description and metadata</li>
                          <li>• Commit history (up to 10 commits)</li>
                          <li>• Changed files (up to 20)</li>
                          <li>• Labels and milestone</li>
                          <li>• Comments and reviews, when copied</li>
                          <li>• Merge/close status tracking</li>
                        </ul>
                      </div>
                    </TooltipContent>
                  </Tooltip>
                </TooltipProvider>
              </Label>
            </div>

            {isGithubSource && mirrorOptions.metadataComponents.pullRequests && (
              <div className="ml-8 space-y-2 border-l pl-3">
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
                    Copy comments and reviews
                  </Label>
                </div>
              </div>
            )}

            <div className="flex items-center space-x-3 py-1 px-1 rounded hover:bg-accent">
              <Checkbox
                id="metadata-labels-popup"
                disabled={!isGithubSource}
                checked={mirrorOptions.metadataComponents.labels}
                onCheckedChange={(checked) => handleMetadataComponentChange('labels', !!checked)}
              />
              <Label
                htmlFor="metadata-labels-popup"
                className="text-sm font-normal cursor-pointer flex items-center gap-2 flex-1"
              >
                <Tag className="h-3.5 w-3.5 text-muted-foreground" />
                Labels
              </Label>
            </div>

            <div className="flex items-center space-x-3 py-1 px-1 rounded hover:bg-accent">
              <Checkbox
                id="metadata-milestones-popup"
                disabled={!isGithubSource}
                checked={mirrorOptions.metadataComponents.milestones}
                onCheckedChange={(checked) => handleMetadataComponentChange('milestones', !!checked)}
              />
              <Label
                htmlFor="metadata-milestones-popup"
                className="text-sm font-normal cursor-pointer flex items-center gap-2 flex-1"
              >
                <Target className="h-3.5 w-3.5 text-muted-foreground" />
                Milestones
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
                Security advisories
                <TooltipProvider>
                  <Tooltip>
                    <TooltipTrigger asChild>
                      <Info className="h-3 w-3 text-muted-foreground" />
                    </TooltipTrigger>
                    <TooltipContent side="right" className="max-w-sm">
                      <div className="space-y-2">
                        <p className="font-semibold">Security advisories are mirrored as issues</p>
                        <p className="text-xs">
                          Gitea has no advisories of its own, so each published GitHub security
                          advisory becomes an issue labeled security-advisory, titled with its
                          GHSA id. It is updated when the advisory changes and closed if the
                          advisory is withdrawn. Drafts are never mirrored.
                        </p>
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
                Discussions
                <TooltipProvider>
                  <Tooltip>
                    <TooltipTrigger asChild>
                      <Info className="h-3 w-3 text-muted-foreground" />
                    </TooltipTrigger>
                    <TooltipContent side="right" className="max-w-sm">
                      <div className="space-y-2">
                        <p className="font-semibold">Discussions are mirrored as issues</p>
                        <p className="text-xs">
                          Gitea has no discussions, so each GitHub discussion becomes an issue
                          titled [GH-DISCUSSION #number], labeled discussion and with its
                          category, with its comments and replies. Closed discussions close
                          their issue.
                        </p>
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
                Wiki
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
        title="Repository Selection"
        footer={
          <StatusFooterItem
            icon={Info}
            label="Changes apply on the next sync or repository discovery"
          />
        }
      >
        <CardSection>
          <SectionTitle>Repositories to mirror</SectionTitle>

          <SwitchRow
            icon={Lock}
            label="Private repositories"
            description="Mirror your private repositories"
            checked={githubConfig.privateRepositories}
            onCheckedChange={(checked) => handleGitHubChange('privateRepositories', checked)}
          />

          <SwitchRow
            icon={Users}
            label="Collaborator repositories"
            description="Repos where you collaborate but are not the owner"
            checked={githubConfig.includeCollaboratorRepos ?? true}
            onCheckedChange={(checked) => handleGitHubChange('includeCollaboratorRepos', checked)}
          />

          <SwitchRow
            icon={Star}
            label="Starred repositories"
            description={`Include repositories you've starred on ${sourceLabel}`}
            checked={githubConfig.mirrorStarred}
            onCheckedChange={(checked) => handleGitHubChange('mirrorStarred', checked)}
          />

          {githubConfig.mirrorStarred && (
            <div className="space-y-4 rounded-lg border border-border bg-muted/30 p-4">
              <SwitchRow
                label="Auto-mirror new starred repositories"
                description="Off means starred repos are imported for browsing only"
                info="When disabled, starred repos wait for a manual mirror click. You can still mirror individual repos manually."
                checked={advancedOptions.autoMirrorStarred ?? false}
                onCheckedChange={(checked) => handleAdvancedChange('autoMirrorStarred', checked)}
              />

              <OptionRow
                label="Starred repos content"
                description="Full content or lightweight code-only mirroring"
                right={starredContentPopover}
              />

              {isGithubSource && (
              <div className="space-y-2">
                <Label className="text-xs font-medium text-muted-foreground">
                  Star lists (optional)
                </Label>
                <Popover open={starListsOpen} onOpenChange={setStarListsOpen}>
                  <PopoverTrigger asChild>
                    <Button
                      variant="outline"
                      role="combobox"
                      aria-expanded={starListsOpen}
                      className="w-full justify-between h-9 text-xs font-normal"
                    >
                      <span className="truncate text-left">
                        {selectedStarLists.length === 0
                          ? "All starred repositories"
                          : `${selectedStarLists.length} list${selectedStarLists.length === 1 ? "" : "s"} selected`}
                      </span>
                      <ChevronDown className="ml-2 h-3 w-3 opacity-50 shrink-0" />
                    </Button>
                  </PopoverTrigger>
                  <PopoverContent className="w-[360px] p-0" align="start">
                    <Command>
                      <CommandInput
                        value={starListSearch}
                        onValueChange={setStarListSearch}
                        placeholder="Search GitHub star lists..."
                      />
                      <CommandList>
                        <CommandEmpty>
                          {loadingStarLists ? "Loading star lists..." : "No matching lists"}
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
                                    "mr-2 h-4 w-4",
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
                          <Plus className="mr-2 h-3.5 w-3.5" />
                          Add "{normalizedStarListSearch}"
                        </Button>
                      </div>
                    )}
                  </PopoverContent>
                </Popover>

                <p className="text-[11px] text-muted-foreground/80">
                  Leave empty to mirror all starred repositories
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
                          aria-label={`Remove ${list} list`}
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
                    placeholder="Add custom list name"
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
                    Add
                  </Button>
                </div>
              </div>
              )}

              <OptionRow
                icon={HardDrive}
                label="Size limit"
                description="Skip starred repos larger than this"
                info="Starred repositories above the limit are not imported. Ones imported before you set it are left out of auto-mirroring and Mirror All, and can still be mirrored one at a time. The size is the packed git size GitHub reports, recorded at import. Leave empty for no limit."
                right={
                  <div className="flex items-center gap-1.5">
                    <Input
                      id="starred-max-size"
                      type="number"
                      inputMode="numeric"
                      min={1}
                      step={1}
                      placeholder="No limit"
                      aria-label="Size limit for starred repositories in MB"
                      value={githubConfig.starredMaxSizeMb ?? ''}
                      onChange={(e) => {
                        const value = parseOptionalCount(e.target.value);
                        handleGitHubChange('starredMaxSizeMb', value && value >= 1 ? value : null);
                      }}
                      className="h-8 w-24 text-xs tabular-nums"
                    />
                    <span className="text-xs text-muted-foreground">MB</span>
                  </div>
                }
              />

              <OptionRow
                icon={FileCode2}
                label="Name collision strategy"
                description="For repos with the same name from different owners"
                right={
                  <Select
                    value={githubConfig.starredDuplicateStrategy || "suffix"}
                    onValueChange={(value) => handleGitHubChange('starredDuplicateStrategy', value as DuplicateNameStrategy)}
                  >
                    <SelectTrigger className="h-8 w-full text-xs @min-[24rem]/row:w-[150px]">
                      <SelectValue placeholder="Select strategy" />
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
            </div>
          )}
        </CardSection>

        <CardDivider />

        <CardSection>
          <SectionTitle>Filtering</SectionTitle>

          <SwitchRow
            icon={GitFork}
            label="Skip forked repositories"
            description="Exclude repositories that are forks of other projects"
            checked={advancedOptions.skipForks}
            onCheckedChange={(checked) => handleAdvancedChange('skipForks', checked)}
          />

          <SwitchRow
            icon={UserX}
            label="Skip personal repositories"
            description={`Only mirror repos belonging to ${orgNoun}s`}
            checked={advancedOptions.skipPersonalRepos ?? false}
            onCheckedChange={(checked) => handleAdvancedChange('skipPersonalRepos', checked)}
          />

          <div className="space-y-2">
            <OptionRow
              icon={Building}
              label={`Limit to specific ${orgNoun}s`}
              description={`Empty mirrors every ${orgNoun} you belong to`}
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
                      aria-label={`Remove ${org} organization`}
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
                placeholder={`Add ${orgNoun} name`}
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
                Add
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
        title={t("mirror.contentTitle")}
        footer={
          <StatusFooterItem
            icon={Info}
            label={
              isPushTarget
                ? `${destinationLabel} destinations receive branches and tags only`
                : isGithubSource
                  ? "Pull requests are mirrored as issues due to Gitea API limits"
                  : isReleaseCapableSource
                    ? "Releases are mirrored. Issues, pull requests, labels, milestones and security advisories need a GitHub source"
                    : "Issues, pull requests and releases are mirrored for GitHub sources only"
            }
          />
        }
      >
        <CardSection>
          <SectionTitle>Content & data</SectionTitle>

          <OptionRow
            icon={GitBranch}
            label="Source code & branches"
            description="Always included in every mirror"
            aside={
              <span className="rounded-full bg-muted px-2.5 py-1 text-[10px] font-semibold tracking-wider text-muted-foreground">
                ALWAYS
              </span>
            }
          />

          <SwitchRow
            icon={Tag}
            align="start"
            label="Releases & tags"
            description={
              isPushTarget
                ? pushTargetReason
                : !isReleaseCapableSource
                ? "Release assets need a GitHub, Gitea/Forgejo or Gitee source. Tags always come with the code"
                : mirrorOptions.mirrorReleases
                  ? "Release notes and tags, with the files attached to each release (assets)"
                  : "Includes release assets and tags"
            }
            disabled={!isReleaseCapableSource}
            checked={mirrorOptions.mirrorReleases}
            onCheckedChange={(checked) => handleMirrorChange('mirrorReleases', checked)}
            subContent={
              mirrorOptions.mirrorReleases ? (
                <div className="space-y-2 pt-2">
                  {/* The four release numbers in one table: how many to keep and
                      how many of those get assets, for all releases and for
                      pre-releases (#311, #560, #588). Empty boxes mean no limit. */}
                  <div className="max-w-md rounded-lg border bg-muted/30 p-3">
                    <div className="grid grid-cols-[max-content_3.25rem_3.25rem] items-center gap-x-2 gap-y-2 sm:grid-cols-[max-content_5rem_5rem] sm:gap-x-3">
                      <span className="text-[11px] font-medium text-muted-foreground sm:pr-4">Per repository</span>
                      <span className="text-[11px] font-medium text-muted-foreground">Keep latest</span>
                      <span className="text-[11px] font-medium text-muted-foreground">With assets</span>

                      <span className="whitespace-nowrap text-[13px] sm:pr-4">All releases</span>
                      <input
                        id="release-limit"
                        type="number"
                        min="1"
                        aria-label="Releases to keep"
                        title="How many of the newest releases to mirror. This one always needs a number"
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
                        placeholder="all"
                        aria-label="Releases with assets"
                        title="Leave empty to upload assets for every mirrored release, or 0 for notes only"
                        value={mirrorOptions.releaseAssetLimit ?? ''}
                        onChange={(e) => handleMirrorChange('releaseAssetLimit', parseOptionalCount(e.target.value))}
                        className={releaseNumberInput}
                      />

                      <label
                        className="flex items-center gap-2 whitespace-nowrap text-[13px] sm:pr-4"
                        title={
                          !isReleaseCapableSource
                            ? "Release filtering needs a GitHub, Gitea/Forgejo or Gitee source"
                            : "Clear to skip releases the source marks as pre-release"
                        }
                      >
                        <Checkbox
                          id="include-prereleases"
                          checked={mirrorOptions.releaseType !== "stable"}
                          disabled={!isReleaseCapableSource}
                          onCheckedChange={(checked) => handleMirrorChange('releaseType', checked === true ? "all" : "stable")}
                        />
                        Pre-releases
                      </label>
                      {mirrorOptions.releaseType !== "stable" ? (
                        <>
                          <input
                            id="prerelease-limit"
                            type="number"
                            min="0"
                            placeholder="all"
                            aria-label="Pre-releases to keep"
                            title="Leave empty to count pre-releases like any other release, or 0 for none"
                            value={mirrorOptions.prereleaseLimit ?? ''}
                            onChange={(e) => handleMirrorChange('prereleaseLimit', parseOptionalCount(e.target.value))}
                            className={releaseNumberInput}
                          />
                          <input
                            id="prerelease-asset-limit"
                            type="number"
                            min="0"
                            placeholder="all"
                            aria-label="Pre-releases with assets"
                            title="Leave empty to give pre-releases assets like any other release, or 0 for notes only"
                            value={mirrorOptions.prereleaseAssetLimit ?? ''}
                            onChange={(e) => handleMirrorChange('prereleaseAssetLimit', parseOptionalCount(e.target.value))}
                            className={releaseNumberInput}
                          />
                        </>
                      ) : (
                        <span className="col-span-2 flex h-8 items-center text-xs text-muted-foreground">Skipped</span>
                      )}
                    </div>
                    <p className="mt-2 text-xs text-muted-foreground">
                      {mirrorOptions.releaseType !== "stable"
                        ? "All releases needs a number to keep. The other boxes can stay empty for no limit, and 0 assets keeps only the notes. Pre-releases count toward All releases."
                        : "Pre-releases are skipped, and ones already in Gitea are removed on the next sync."}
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
                        <span className="block">Remove old release assets</span>
                        <span className="block text-xs text-muted-foreground">
                          Off, assets already uploaded stay. On, every sync deletes the assets of releases past the With assets numbers.
                        </span>
                      </span>
                    </label>
                  </div>
                  <div className="flex items-center gap-2">
                    <Button
                      type="button"
                      variant="link"
                      size="sm"
                      className="h-auto p-0 text-[13px] font-normal"
                      onClick={() => setTagRulesOpen(true)}
                    >
                      Custom tag rules...
                    </Button>
                    {tagPatternCount > 0 && (
                      <span className="rounded-full bg-muted px-2 py-0.5 text-[10px] font-semibold text-muted-foreground">
                        {tagPatternCount} {tagPatternCount === 1 ? "pattern" : "patterns"}
                      </span>
                    )}
                  </div>
                </div>
              ) : undefined
            }
          />

          <SwitchRow
            icon={Container}
            align="start"
            label="Container images"
            description={
              isPushTarget
                ? pushTargetReason
                : !isGithubSource
                  ? "Needs a GitHub source: images are copied from GitHub Packages"
                  : mirrorOptions.mirrorContainerImages
                    ? `Images from the repository's GitHub Packages, copied into ${destinationLabel}'s container registry`
                    : "Copies the repository's images from GitHub Packages (ghcr.io)"
            }
            disabled={!isGithubSource}
            checked={!!mirrorOptions.mirrorContainerImages}
            onCheckedChange={(checked) => handleMirrorChange('mirrorContainerImages', checked)}
            subContent={
              mirrorOptions.mirrorContainerImages && isGithubSource ? (
                <div className="max-w-md space-y-3 rounded-lg border bg-muted/30 p-3 pt-2">
                  <div className="flex items-center justify-between gap-3">
                    <label htmlFor="container-image-limit" className="text-[13px]">
                      Keep latest
                    </label>
                    <input
                      id="container-image-limit"
                      type="number"
                      min="0"
                      max={MAX_CONTAINER_IMAGE_LIMIT}
                      title="How many of the newest images to copy, each with its tags. 0 copies only the tags under Always copy"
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
                      Always copy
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
                      Skip tags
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
                    Keep latest counts images, newest first, each with all of its tags except the skipped ones. Skip tags takes patterns such as nightly-* or /regex/. Tags under Always copy are copied wherever they are. Nothing is deleted from {destinationLabel}. A public image named after the repository needs no GitHub token; private images and other names need a classic token with read:packages. The {destinationLabel} token needs write:package.
                  </p>
                </div>
              ) : undefined
            }
          />

          <SwitchRow
            icon={HardDrive}
            label="Git LFS objects"
            description={
              isPushTarget ? pushTargetReason : "Requires LFS enabled on your Gitea server and Git v2.1.2+"
            }
            disabled={isPushTarget}
            checked={mirrorOptions.mirrorLFS}
            onCheckedChange={(checked) => handleMirrorChange('mirrorLFS', checked)}
          />

          <SwitchRow
            icon={FileText}
            label="Repository metadata"
            description={
              isPushTarget
                ? pushTargetReason
                : isGithubSource
                  ? "Issues, pull requests, labels, milestones, security advisories and wiki"
                  : "Wiki only. Issues, pull requests, labels, milestones and security advisories need a GitHub source"
            }
            disabled={isPushTarget}
            checked={mirrorOptions.mirrorMetadata}
            onCheckedChange={(checked) => handleMirrorChange('mirrorMetadata', checked)}
            extra={mirrorOptions.mirrorMetadata ? metadataPopover : undefined}
          />

          <SwitchRow
            icon={Paperclip}
            align="start"
            label="Uploaded images and files"
            description={
              isPushTarget
                ? pushTargetReason
                : !isGithubSource
                  ? "Needs a GitHub source: uploads are copied from GitHub"
                  : mirrorOptions.uploads
                    ? `Copied into the issue or comment they appear in on ${destinationLabel}, which then links the copy`
                    : "Images and files uploaded to issues, pull requests, discussions and advisories stay on GitHub"
            }
            disabled={isPushTarget || !isGithubSource}
            checked={!!mirrorOptions.uploads}
            onCheckedChange={(checked) => handleMirrorChange('uploads', checked)}
            subContent={
              mirrorOptions.uploads && isGithubSource && !isPushTarget ? (
                <div className="max-w-md space-y-1 rounded-lg border bg-muted/30 p-3 pt-2">
                  <div className="flex items-center justify-between gap-3">
                    <label htmlFor="upload-max-size" className="text-[13px]">
                      Largest file (MB)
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
                    Larger uploads keep their GitHub link.
                  </p>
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

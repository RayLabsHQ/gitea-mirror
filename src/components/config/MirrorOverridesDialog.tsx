import { useEffect, useMemo, useState } from "react";
import { useTranslations } from "use-intl";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { ChevronRight } from "lucide-react";
import { cn } from "@/lib/utils";
import { withBase } from "@/lib/base-path";
import type { IssueStateFilter, MirrorOverrides, ReleaseType } from "@/lib/db/schema";
import {
  CONTAINER_IMAGE_NAME,
  compileReleaseTagPattern,
  normalizeContainerImageNames,
  DEFAULT_ISSUE_STATE,
  getMirrorOverrideGating,
  normalizeIssueState,
  normalizeReleaseAssetLimit,
  normalizePrereleaseAssetLimit,
  normalizePrereleaseLimit,
  MIRROR_GATING_REASONS,
  normalizeReleaseLimit,
  normalizeReleaseTagPatterns,
  normalizeReleaseType,
  splitReleaseTagEntries,
  UI_MIRROR_OVERRIDE_KEYS,
  type InheritedMirrorOptions,
  type MirrorGatingReason,
  type MirrorOverrideKey,
  type MirrorOverrideLabelKey,
  type OrgSelectionOverrideKey,
} from "@/lib/utils/mirror-overrides";
import {
  normalizeContainerImageLimit,
  normalizeContainerImageTags,
  splitContainerImageTags,
} from "@/lib/utils/container-image-settings";
import { normalizeSourceProviderKind } from "@/lib/source-providers/kinds";
import { ReleaseTagRulesDialog } from "./ReleaseTagRulesDialog";

/**
 * Tri-state value for one flag in the dialog. "inherit" persists as absent,
 * which is what lets the next tier out supply the value.
 */
type TriState = "inherit" | "on" | "off";

/**
 * The release type is a choice rather than a flag, so it gets its own three
 * values: inherit plus the two kinds. "inherit" persists as absent.
 */
type ReleaseTypeChoice = "inherit" | ReleaseType;

/** Issue state is a choice too, so "inherit" persists as absent. */
type IssueStateChoice = "inherit" | IssueStateFilter;

/**
 * What the single Releases row offers. It covers both stored fields at once:
 * "off" pins the `mirrorReleases` flag false, the two kinds pin it true
 * together with a `releaseType`, and "inherit" pins neither.
 */
type ReleaseChoice = "inherit" | ReleaseType | "off";

type DialogOverrideKey = MirrorOverrideKey | OrgSelectionOverrideKey;

function toTriState(value: boolean | null | undefined): TriState {
  if (value === true) return "on";
  if (value === false) return "off";
  return "inherit";
}

function fromTriState(value: TriState): boolean | undefined {
  if (value === "on") return true;
  if (value === "off") return false;
  return undefined;
}

/**
 * The release limit is edited as free text so the user can clear the field
 * back to "inherit" or type a multi-digit number without every intermediate
 * keystroke being rejected. Empty means inherit.
 */
function parseReleaseLimitDraft(text: string): number | undefined {
  const trimmed = text.trim();
  if (!trimmed) return undefined;
  return normalizeReleaseLimit(Number(trimmed));
}

/** Same free-text handling for the asset limit, where 0 is a valid pin. */
function parseReleaseAssetLimitDraft(text: string): number | undefined {
  const trimmed = text.trim();
  if (!trimmed) return undefined;
  return normalizeReleaseAssetLimit(Number(trimmed));
}

function parsePrereleaseLimitDraft(text: string): number | undefined {
  const trimmed = text.trim();
  if (!trimmed) return undefined;
  return normalizePrereleaseLimit(Number(trimmed));
}

function parsePrereleaseAssetLimitDraft(text: string): number | undefined {
  const trimmed = text.trim();
  if (!trimmed) return undefined;
  return normalizePrereleaseAssetLimit(Number(trimmed));
}

type TagPatternKey = "releaseIncludeTags" | "releaseExcludeTags";

/**
 * The stored list as the comma-separated text the box edits. An absent or
 * unusable list reads as empty, which is what "inherit" means here: an empty
 * list is not a pin, so a repository cannot clear a pattern its organization
 * set.
 */
function buildReleaseTagDraft(
  value: MirrorOverrides | null | undefined,
  key: TagPatternKey
): string {
  return (normalizeReleaseTagPatterns(value?.[key]) ?? []).join(", ");
}

/**
 * Read one tag-pattern box.
 *
 * `patterns` is what gets stored, or undefined when the box means "inherit".
 * `unusable` names the entries that would not take effect - too long, or a
 * regular expression that does not compile - so a typo is visible before saving
 * rather than silently ignored during a mirror run.
 */
function readTagPatternDraft(text: string): {
  patterns: string[] | undefined;
  unusable: string[];
} {
  // Commas inside a /.../ regex are part of it, as on the Configuration page.
  const entries = splitReleaseTagEntries(text);
  const patterns = normalizeReleaseTagPatterns(entries) ?? [];
  const kept = new Set(patterns.map((pattern) => pattern.toLowerCase()));
  const unusable = entries.filter(
    (entry) => !kept.has(entry.toLowerCase()) || compileReleaseTagPattern(entry) === null
  );
  return { patterns: patterns.length > 0 ? patterns : undefined, unusable };
}

/** The stored container image options as the text their boxes edit (#694); empty means inherit. */
function buildImageLimitDraft(value: MirrorOverrides | null | undefined): string {
  const limit = normalizeContainerImageLimit(value?.containerImageLimit);
  return limit === undefined ? "" : String(limit);
}
function buildImageKeepTagsDraft(value: MirrorOverrides | null | undefined): string {
  return (normalizeContainerImageTags(value?.containerImageKeepTags) ?? []).join(", ");
}
function buildImageSkipTagsDraft(value: MirrorOverrides | null | undefined): string {
  return (normalizeReleaseTagPatterns(value?.containerImageSkipTags) ?? []).join(", ");
}

/**
 * Read the Always copy box. `tags` is what gets stored, undefined when the box
 * is empty (inherit); `unusable` names the entries that cannot be a tag.
 */
function readImageKeepTagsDraft(text: string): { tags: string[] | undefined; unusable: string[] } {
  const entries = splitContainerImageTags(text);
  const tags = normalizeContainerImageTags(entries) ?? [];
  return {
    tags: tags.length > 0 ? tags : undefined,
    unusable: entries.filter((entry) => !tags.includes(entry)),
  };
}

/** The stored image names as the comma-separated text the box edits. */
function buildImageNamesDraft(value: MirrorOverrides | null | undefined): string {
  return (normalizeContainerImageNames(value?.containerImageNames) ?? []).join(", ");
}

/**
 * Read the image names box (#680). `names` is what gets stored, undefined
 * when the box is empty; `unusable` names the entries that cannot be an image
 * name, so a typo shows before saving.
 */
function readImageNamesDraft(text: string): { names: string[] | undefined; unusable: string[] } {
  const entries = text
    .split(/[,\s]+/)
    .map((entry) => entry.trim())
    .filter(Boolean);
  return {
    names: normalizeContainerImageNames(entries),
    unusable: entries.filter((entry) => !CONTAINER_IMAGE_NAME.test(entry.toLowerCase())),
  };
}

export interface MirrorOverridesDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Display name of the repo or org being edited. */
  targetName: string;
  /** "repository" or "organization", used for wording and gating rules. */
  targetKind: "repository" | "organization";
  /**
   * Database id of the repository being edited. Only a single repository has one,
   * and only with it can the tag-rule dialog show which published releases its
   * rules keep or delete.
   */
  targetId?: string | null;
  value?: MirrorOverrides | null;
  /**
   * Effective values from the tiers above this one, used to label what
   * "Inherit" actually resolves to right now. For a repository this should
   * already be global merged with its organization's overrides.
   */
  inheritedFrom?: InheritedMirrorOptions;
  /**
   * Where Inherit takes its values from: "organization" for a repository in an
   * organization (its organization's settings, then the global ones), "global"
   * otherwise.
   */
  inheritedScope?: "organization" | "global";
  /**
   * True while the inherited values are still being fetched. The hint is
   * suppressed rather than shown wrong and then corrected.
   */
  inheritedLoading?: boolean;
  /** Repository-only: drives the starred-code-only gating. */
  isStarred?: boolean;
  starredCodeOnly?: boolean;
  /** The configured destination kind; GitHub and GitLab targets disable every toggle. */
  destinationProvider?: string | null;
  /**
   * The source kind of the repository, or of the organization's source when
   * it has one (#742). Rows that source has no API for are disabled.
   */
  sourceProvider?: string | null;
  onSave: (overrides: MirrorOverrides | null) => Promise<void>;
}

export function MirrorOverridesDialog({
  open,
  onOpenChange,
  targetName,
  targetKind,
  targetId,
  value,
  inheritedFrom,
  inheritedScope = "global",
  inheritedLoading = false,
  isStarred,
  starredCodeOnly,
  destinationProvider,
  sourceProvider,
  onSave,
}: MirrorOverridesDialogProps) {
  const t = useTranslations("config.overrides");
  const tc = useTranslations("common");
  const rowLabel = (key: MirrorOverrideLabelKey) => t(`labels.${key}`);
  const reasonText = (reason: MirrorGatingReason | undefined) =>
    reason ? t(`reasons.${reason}`) : null;
  // Skip forks steers which repositories an organization imports and mirrors
  // at all, so it leads the list; it is meaningless for a single repository.
  const dialogKeys = useMemo<DialogOverrideKey[]>(
    () =>
      targetKind === "organization"
        ? ["skipForks", ...UI_MIRROR_OVERRIDE_KEYS]
        : [...UI_MIRROR_OVERRIDE_KEYS],
    [targetKind]
  );

  const [draft, setDraft] = useState<Record<DialogOverrideKey, TriState>>(
    () => buildDraft(value, dialogKeys)
  );
  const [releaseLimitDraft, setReleaseLimitDraft] = useState(() =>
    buildReleaseLimitDraft(value)
  );
  const [releaseAssetLimitDraft, setReleaseAssetLimitDraft] = useState(() =>
    buildReleaseAssetLimitDraft(value)
  );
  const [prereleaseLimitDraft, setPrereleaseLimitDraft] = useState(() =>
    buildPrereleaseLimitDraft(value)
  );
  const [prereleaseAssetLimitDraft, setPrereleaseAssetLimitDraft] = useState(() =>
    buildPrereleaseAssetLimitDraft(value)
  );
  const [releaseTypeDraft, setReleaseTypeDraft] = useState<ReleaseTypeChoice>(
    () => buildReleaseTypeDraft(value)
  );
  const [issueStateDraft, setIssueStateDraft] = useState<IssueStateChoice>(
    () => buildIssueStateDraft(value)
  );
  const [includeTagsDraft, setIncludeTagsDraft] = useState(() =>
    buildReleaseTagDraft(value, "releaseIncludeTags")
  );
  const [excludeTagsDraft, setExcludeTagsDraft] = useState(() =>
    buildReleaseTagDraft(value, "releaseExcludeTags")
  );
  const [imageNamesDraft, setImageNamesDraft] = useState(() => buildImageNamesDraft(value));
  const [imagesOnlyDraft, setImagesOnlyDraft] = useState(() => value?.containerImageNamesOnly === true);
  const [imageLimitDraft, setImageLimitDraft] = useState(() => buildImageLimitDraft(value));
  const [imageKeepTagsDraft, setImageKeepTagsDraft] = useState(() => buildImageKeepTagsDraft(value));
  const [imageSkipTagsDraft, setImageSkipTagsDraft] = useState(() => buildImageSkipTagsDraft(value));
  const [isSaving, setIsSaving] = useState(false);
  const [tagRulesOpen, setTagRulesOpen] = useState(false);
  // The repositories an organization override covers. Its tag-rule preview needs
  // one chosen repository, so the rule dialog offers these in a picker.
  const [orgPreviewRepos, setOrgPreviewRepos] = useState<
    { id: string; label: string }[]
  >([]);

  // Re-seed whenever the dialog opens or targets a different object, so a
  // previous edit never leaks into the next one.
  useEffect(() => {
    if (open) {
      setDraft(buildDraft(value, dialogKeys));
      setReleaseLimitDraft(buildReleaseLimitDraft(value));
      setReleaseAssetLimitDraft(buildReleaseAssetLimitDraft(value));
      setPrereleaseLimitDraft(buildPrereleaseLimitDraft(value));
      setReleaseTypeDraft(buildReleaseTypeDraft(value));
      setIssueStateDraft(buildIssueStateDraft(value));
      setIncludeTagsDraft(buildReleaseTagDraft(value, "releaseIncludeTags"));
      setExcludeTagsDraft(buildReleaseTagDraft(value, "releaseExcludeTags"));
      setImageNamesDraft(buildImageNamesDraft(value));
      setImagesOnlyDraft(value?.containerImageNamesOnly === true);
      setImageLimitDraft(buildImageLimitDraft(value));
      setImageKeepTagsDraft(buildImageKeepTagsDraft(value));
      setImageSkipTagsDraft(buildImageSkipTagsDraft(value));
    }
  }, [open, value, dialogKeys]);

  // An organization override fans out over every repository it mirrors, so its
  // tag-rule preview cannot name a single destination up front. Fetch the
  // repositories it covers per open/target; the releases for whichever one the
  // user then picks come from the repository releases route.
  useEffect(() => {
    if (!open || targetKind !== "organization" || !targetId) {
      setOrgPreviewRepos([]);
      return;
    }
    const controller = new AbortController();
    void (async () => {
      try {
        const response = await fetch(
          withBase(`/api/organizations/${targetId}/preview-repositories`),
          {
            signal: controller.signal,
            credentials: "include",
            headers: { Accept: "application/json" },
          }
        );
        const payload = await response.json().catch(() => null);
        const list = Array.isArray(payload?.repositories) ? payload.repositories : [];
        setOrgPreviewRepos(
          list
            .filter((entry: { id?: unknown }) => typeof entry.id === "string")
            .map((entry: { id: string; label?: unknown }) => ({
              id: entry.id,
              label: typeof entry.label === "string" ? entry.label : entry.id,
            }))
        );
      } catch {
        if (!controller.signal.aborted) setOrgPreviewRepos([]);
      }
    })();
    return () => controller.abort();
  }, [open, targetKind, targetId]);

  // What each flag currently resolves to, including the in-progress edit.
  // Drives the labels and release-limit gates so they react live as issues
  // and releases are toggled.
  const effective = useMemo(() => {
    const next: InheritedMirrorOptions = {};
    for (const key of UI_MIRROR_OVERRIDE_KEYS) {
      const pinned = fromTriState(draft[key]);
      next[key] = pinned ?? inheritedFrom?.[key] ?? false;
    }
    next.skipForks =
      fromTriState(draft.skipForks) ?? inheritedFrom?.skipForks ?? false;
    return next;
  }, [draft, inheritedFrom]);

  const gating = useMemo(
    () =>
      getMirrorOverrideGating({
        targetKind,
        isStarred,
        starredCodeOnly,
        effective,
        destinationProvider,
        // Unknown stays undefined, which leaves every row open.
        sourceProvider: sourceProvider ?? undefined,
      }),
    [targetKind, isStarred, starredCodeOnly, effective, destinationProvider, sourceProvider]
  );

  // What the tag-rule dialog previews. A repository override has the one row it
  // edits; an organization override has the list its picker offers, and nothing
  // until that list arrives. The global settings page never reaches this dialog.
  const previewRepositories = useMemo<
    readonly { id: string; label: string }[] | null
  >(() => {
    if (targetKind === "repository") {
      return targetId ? [{ id: targetId, label: targetName }] : null;
    }
    return orgPreviewRepos.length > 0 ? orgPreviewRepos : null;
  }, [targetKind, targetId, targetName, orgPreviewRepos]);

  const pinnedReleaseLimit = parseReleaseLimitDraft(releaseLimitDraft);
  // Non-empty text that does not parse to a usable limit (0, negative, junk).
  const releaseLimitInvalid =
    releaseLimitDraft.trim() !== "" && pinnedReleaseLimit === undefined;

  const pinnedReleaseAssetLimit = parseReleaseAssetLimitDraft(releaseAssetLimitDraft);
  const releaseAssetLimitInvalid =
    releaseAssetLimitDraft.trim() !== "" && pinnedReleaseAssetLimit === undefined;

  const pinnedPrereleaseLimit = parsePrereleaseLimitDraft(prereleaseLimitDraft);
  const prereleaseLimitInvalid =
    prereleaseLimitDraft.trim() !== "" && pinnedPrereleaseLimit === undefined;

  const pinnedPrereleaseAssetLimit = parsePrereleaseAssetLimitDraft(prereleaseAssetLimitDraft);
  const prereleaseAssetLimitInvalid =
    prereleaseAssetLimitDraft.trim() !== "" && pinnedPrereleaseAssetLimit === undefined;

  const pinnedReleaseType: ReleaseType | undefined =
    releaseTypeDraft === "inherit" ? undefined : normalizeReleaseType(releaseTypeDraft);

  const pinnedIssueState: IssueStateFilter | undefined =
    issueStateDraft === "inherit" ? undefined : normalizeIssueState(issueStateDraft);

  // One control drives two stored fields. A stored "releases on" with no kind
  // pinned still reads as Inherit and keeps its pin on save, so an override set
  // before the kind filter existed is never dropped by merely opening the dialog.
  const releaseChoice: ReleaseChoice =
    draft.mirrorReleases === "off"
      ? "off"
      : releaseTypeDraft !== "inherit"
        ? releaseTypeDraft
        : "inherit";

  const applyReleaseChoice = (next: ReleaseChoice) => {
    setDraft((prev) => ({
      ...prev,
      mirrorReleases:
        next === "inherit" ? "inherit" : next === "off" ? "off" : "on",
    }));
    // "off" leaves the pinned kind alone, so switching releases back on goes
    // straight back to the kind that was set before.
    if (next !== "off") setReleaseTypeDraft(next);
  };

  const includeTags = readTagPatternDraft(includeTagsDraft);
  const excludeTags = readTagPatternDraft(excludeTagsDraft);
  const imageNames = readImageNamesDraft(imageNamesDraft);
  // Only these images (#743) means nothing without a name.
  const imagesOnly = imagesOnlyDraft && !!imageNames.names;
  const pinnedImageLimit =
    imageLimitDraft.trim() === "" ? undefined : normalizeContainerImageLimit(imageLimitDraft);
  const imageLimitInvalid = imageLimitDraft.trim() !== "" && pinnedImageLimit === undefined;
  const imageKeepTags = readImageKeepTagsDraft(imageKeepTagsDraft);
  const imageKeepTagsInvalid = imageKeepTags.unusable.length > 0;
  const imageSkipTags = readTagPatternDraft(imageSkipTagsDraft);
  const imageSkipTagsInvalid = imageSkipTags.unusable.length > 0;
  const includeTagsInvalid = includeTags.unusable.length > 0;
  const excludeTagsInvalid = excludeTags.unusable.length > 0;
  const tagPatternsInvalid = includeTagsInvalid || excludeTagsInvalid;
  const unusableTagPatterns = [...includeTags.unusable, ...excludeTags.unusable];
  const tagPatternCount =
    (includeTags.patterns?.length ?? 0) + (excludeTags.patterns?.length ?? 0);

  // How many rows pin a value, which is what "Reset all" waits on. The Releases
  // row counts once even though it writes two fields.
  const overriddenCount =
    Object.entries(draft).filter(
      ([key, state]) => key !== "mirrorReleases" && state !== "inherit"
    ).length +
    (draft.mirrorReleases !== "inherit" || releaseTypeDraft !== "inherit"
      ? 1
      : 0) +
    (pinnedIssueState !== undefined ? 1 : 0) +
    (pinnedReleaseLimit !== undefined ? 1 : 0) +
    (pinnedReleaseAssetLimit !== undefined ? 1 : 0) +
    (includeTags.patterns !== undefined ? 1 : 0) +
    (excludeTags.patterns !== undefined ? 1 : 0) +
    (targetKind === "repository" && imageNames.names ? 1 : 0) +
    (targetKind === "repository" && imagesOnly ? 1 : 0) +
    (pinnedImageLimit !== undefined ? 1 : 0) +
    (imageKeepTags.tags !== undefined ? 1 : 0) +
    (imageSkipTags.patterns !== undefined ? 1 : 0);

  const handleSave = async () => {
    setIsSaving(true);
    try {
      // Gated flags keep whatever the user previously stored. The clamp is a
      // runtime concern, so a disabled toggle must not silently erase data.
      const next: MirrorOverrides = {};
      for (const key of UI_MIRROR_OVERRIDE_KEYS) {
        const resolved = fromTriState(draft[key]);
        if (typeof resolved === "boolean") next[key] = resolved;
      }
      if (targetKind === "organization") {
        const resolved = fromTriState(draft.skipForks);
        if (typeof resolved === "boolean") next.skipForks = resolved;
      }
      if (pinnedReleaseLimit !== undefined) next.releaseLimit = pinnedReleaseLimit;
      if (pinnedReleaseAssetLimit !== undefined) {
        next.releaseAssetLimit = pinnedReleaseAssetLimit;
      }
      if (pinnedPrereleaseLimit !== undefined) {
        next.prereleaseLimit = pinnedPrereleaseLimit;
      }
      if (pinnedPrereleaseAssetLimit !== undefined) {
        next.prereleaseAssetLimit = pinnedPrereleaseAssetLimit;
      }
      if (pinnedReleaseType !== undefined) next.releaseType = pinnedReleaseType;
      if (pinnedIssueState !== undefined) {
        next.mirrorIssueState = pinnedIssueState;
      }
      if (includeTags.patterns !== undefined) {
        next.releaseIncludeTags = includeTags.patterns;
      }
      if (excludeTags.patterns !== undefined) {
        next.releaseExcludeTags = excludeTags.patterns;
      }
      if (targetKind === "repository" && imageNames.names) {
        next.containerImageNames = imageNames.names;
      }
      if (targetKind === "repository" && imagesOnly) {
        next.containerImageNamesOnly = true;
      }
      if (pinnedImageLimit !== undefined) next.containerImageLimit = pinnedImageLimit;
      if (imageKeepTags.tags !== undefined) next.containerImageKeepTags = imageKeepTags.tags;
      if (imageSkipTags.patterns !== undefined) next.containerImageSkipTags = imageSkipTags.patterns;
      await onSave(Object.keys(next).length > 0 ? next : null);
      onOpenChange(false);
    } finally {
      setIsSaving(false);
    }
  };

  const handleResetAll = () => {
    setDraft(buildDraft(null, dialogKeys));
    setReleaseLimitDraft("");
    setReleaseAssetLimitDraft("");
    setPrereleaseLimitDraft("");
    setReleaseTypeDraft("inherit");
    setIssueStateDraft("inherit");
    setIncludeTagsDraft("");
    setExcludeTagsDraft("");
    setImageNamesDraft("");
    setImagesOnlyDraft(false);
    setImageLimitDraft("");
    setImageKeepTagsDraft("");
    setImageSkipTagsDraft("");
  };

  const releaseLimitReason = gating.releaseLimit;
  const releaseLimitDisabled = !!releaseLimitReason;
  const inheritedReleaseLimit = inheritedFrom?.releaseLimit;
  // Only while the field is genuinely empty: an invalid entry gets the error
  // line instead, so "currently 10" is not shown next to a rejected "0".
  const showReleaseLimitHint =
    !inheritedLoading &&
    !releaseLimitDisabled &&
    releaseLimitDraft.trim() === "" &&
    inheritedReleaseLimit !== undefined;

  const releaseAssetLimitReason = gating.releaseAssetLimit;
  const releaseAssetLimitDisabled = !!releaseAssetLimitReason;
  // null is a known value here ("all"), so it still earns a hint.
  const inheritedReleaseAssetLimit = inheritedFrom?.releaseAssetLimit;
  const showReleaseAssetLimitHint =
    !inheritedLoading &&
    !releaseAssetLimitDisabled &&
    releaseAssetLimitDraft.trim() === "" &&
    inheritedReleaseAssetLimit !== undefined;

  // The Releases row is only locked by a tier-level clamp: the starred setting,
  // a push destination, or a source with no releases. Choosing "Off" here must
  // not disable the row, or the choice could never be undone.
  const releasesRowReason = gating.mirrorReleases;
  const releasesRowDisabled = !!releasesRowReason;
  // What the row resolves to while it inherits: the kind the tiers above pin,
  // which the runtime defaults to "all" when nothing names one. The tag-rule
  // preview needs it, because the retention pass applies the type filter and
  // the tag patterns together when it decides what stays in the destination.
  const effectiveReleaseType: ReleaseType =
    pinnedReleaseType ?? inheritedFrom?.releaseType ?? "all";

  // Stable only already leaves every pre-release out, so the limit has nothing
  // to do until pre-releases are mirror candidates again.
  const prereleaseLimitReason =
    gating.prereleaseLimit ??
    (effectiveReleaseType === "stable" ? MIRROR_GATING_REASONS.stableOnly : undefined);
  const prereleaseLimitDisabled = !!prereleaseLimitReason;
  // null is a known value here ("no separate limit"), so it still earns a hint.
  const inheritedPrereleaseLimit = inheritedFrom?.prereleaseLimit;
  const showPrereleaseLimitHint =
    !inheritedLoading &&
    !prereleaseLimitDisabled &&
    prereleaseLimitDraft.trim() === "" &&
    inheritedPrereleaseLimit !== undefined;

  // Same gating for the pre-release asset limit (#588).
  const prereleaseAssetLimitReason =
    gating.prereleaseAssetLimit ??
    (effectiveReleaseType === "stable" ? MIRROR_GATING_REASONS.stableOnly : undefined);
  const prereleaseAssetLimitDisabled = !!prereleaseAssetLimitReason;
  const inheritedPrereleaseAssetLimit = inheritedFrom?.prereleaseAssetLimit;
  const showPrereleaseAssetLimitHint =
    !inheritedLoading &&
    !prereleaseAssetLimitDisabled &&
    prereleaseAssetLimitDraft.trim() === "" &&
    inheritedPrereleaseAssetLimit !== undefined;
  const showReleasesHint =
    !inheritedLoading && !releasesRowDisabled && releaseChoice === "inherit";
  const releasesHintText = effective.mirrorReleases
    ? t(`releaseTypeHint.${effectiveReleaseType}`)
    : t("hintOff");

  // Both boxes are gated by the same condition (they narrow the release filter),
  // so one reason covers the pair.
  const releaseTagsReason = gating.releaseIncludeTags ?? gating.releaseExcludeTags;
  const releaseTagsDisabled = !!releaseTagsReason;
  // An empty inherited list is no filter, so it is not worth a hint; only a list
  // that is actually filtering gets named beside the empty box.
  const inheritedIncludeTagText =
    inheritedFrom?.releaseIncludeTags && inheritedFrom.releaseIncludeTags.length > 0
      ? inheritedFrom.releaseIncludeTags.join(", ")
      : undefined;
  const inheritedExcludeTagText =
    inheritedFrom?.releaseExcludeTags && inheritedFrom.releaseExcludeTags.length > 0
      ? inheritedFrom.releaseExcludeTags.join(", ")
      : undefined;
  // The two lists are edited together in one dialog, so the inherited rules are
  // named as a single hint: "only v*, except *-rc.*". An empty inherited list is
  // no filter, so it is not worth naming.
  const inheritedTagText = [
    inheritedIncludeTagText ? t("tagsOnly", { patterns: inheritedIncludeTagText }) : null,
    inheritedExcludeTagText ? t("tagsExcept", { patterns: inheritedExcludeTagText }) : null,
  ]
    .filter((text): text is string => !!text)
    .join(", ");
  const showTagsHint =
    !inheritedLoading &&
    !releaseTagsDisabled &&
    tagPatternCount === 0 &&
    inheritedTagText !== "";

  const inheritNote = t("inheritNote", { scope: inheritedScope });

  const issueStateReason = gating.mirrorIssueState;
  const issueStateDisabled = !!issueStateReason;
  const effectiveIssueState =
    pinnedIssueState ?? inheritedFrom?.mirrorIssueState ?? DEFAULT_ISSUE_STATE;
  const showIssueStateHint =
    !inheritedLoading && !issueStateDisabled && issueStateDraft === "inherit";

  // Rendered under the Container images row (#694), for organizations too.
  // Each box is empty while it inherits, with the inherited value beside the
  // label, like the release limits.
  const imageOptionsReason = gating.containerImageLimit;
  const showImageHints = !inheritedLoading && !imageOptionsReason;
  const inheritedKeepTags = inheritedFrom?.containerImageKeepTags;
  const inheritedSkipTags = inheritedFrom?.containerImageSkipTags;
  const imageOptionRow = ({
    id,
    label,
    hint,
    placeholder,
    value: text,
    onChange,
    error,
  }: {
    id: string;
    label: string;
    hint: string | undefined;
    placeholder: string;
    value: string;
    onChange: (text: string) => void;
    error: string | undefined;
  }) => (
    <div key={id} className="space-y-1">
      <div className="flex items-center justify-between gap-4">
        <Label htmlFor={id} className={imageOptionsReason ? "flex-1 text-muted-foreground" : "flex-1"}>
          {label}
          {showImageHints && hint !== undefined && text.trim() === "" && (
            <span className="ms-2 text-xs font-normal text-muted-foreground">
              {t("currently", { value: hint })}
            </span>
          )}
        </Label>
        <Input
          id={id}
          placeholder={placeholder}
          className="w-32"
          autoComplete="off"
          spellCheck={false}
          disabled={!!imageOptionsReason}
          value={text}
          aria-invalid={error ? true : undefined}
          onChange={(event) => onChange(event.target.value)}
        />
      </div>
      {!imageOptionsReason && error && <p className="text-xs text-destructive">{error}</p>}
    </div>
  );
  const imageOptionRows = [
    imageOptionRow({
      id: "override-containerImageLimit",
      label: rowLabel("containerImageLimit"),
      hint: inheritedFrom?.containerImageLimit === undefined ? undefined : String(inheritedFrom.containerImageLimit),
      placeholder: t("inherit"),
      value: imageLimitDraft,
      onChange: setImageLimitDraft,
      error: imageLimitInvalid ? t("wholeNumberFromZero") : undefined,
    }),
    imageOptionRow({
      id: "override-containerImageKeepTags",
      label: rowLabel("containerImageKeepTags"),
      hint: inheritedKeepTags === undefined ? undefined : inheritedKeepTags.length > 0 ? inheritedKeepTags.join(", ") : t("hintNone"),
      placeholder: t("inherit"),
      value: imageKeepTagsDraft,
      onChange: setImageKeepTagsDraft,
      error: imageKeepTagsInvalid ? t("cannotBeTag", { entries: imageKeepTags.unusable.join(", ") }) : undefined,
    }),
    imageOptionRow({
      id: "override-containerImageSkipTags",
      label: rowLabel("containerImageSkipTags"),
      hint: inheritedSkipTags && inheritedSkipTags.length > 0 ? inheritedSkipTags.join(", ") : undefined,
      placeholder: t("inherit"),
      value: imageSkipTagsDraft,
      onChange: setImageSkipTagsDraft,
      error: imageSkipTagsInvalid
        ? t("cannotBeTagPattern", { entries: imageSkipTags.unusable.join(", ") })
        : undefined,
    }),
  ];

  // Why the rows under Container images are greyed out, said once below them,
  // unless the Container images row already says it.
  const imageRowsNote =
    imageOptionsReason && !gating.mirrorContainerImages ? (
      <p key="containerImageReason" className="text-xs text-muted-foreground">
        {reasonText(imageOptionsReason)}
      </p>
    ) : null;

  // Rendered under the Container images row of a repository (#680). When a
  // reason disables them, the Container images row says it once for all.
  const imageNamesReason = gating.containerImageNames;
  const imageNamesInvalid = imageNames.unusable.length > 0;
  const imageOwner = targetName.split("/")[0].toLowerCase();
  // A GitLab project names its images under its own name (#749).
  const gitLabImages = sourceProvider != null && normalizeSourceProviderKind(sourceProvider) === "gitlab";
  const imageProject = (targetName.split("/").pop() || targetName).toLowerCase();
  const imageNamesRow = (
    <div key="containerImageNames" className="space-y-1">
      <div className="flex items-center justify-between gap-4">
        <Label
          htmlFor="override-containerImageNames"
          className={imageNamesReason ? "flex-1 text-muted-foreground" : "flex-1"}
        >
          {rowLabel("containerImageNames")}
        </Label>
        <Input
          id="override-containerImageNames"
          placeholder={tc("none")}
          className="w-32"
          autoComplete="off"
          spellCheck={false}
          disabled={!!imageNamesReason}
          value={imageNamesDraft}
          aria-invalid={imageNamesInvalid || undefined}
          aria-describedby={imageNamesReason ? undefined : "override-containerImageNames-help"}
          onChange={(event) => setImageNamesDraft(event.target.value)}
        />
      </div>
      {imageNamesReason ? null : imageNamesInvalid ? (
        <p id="override-containerImageNames-help" className="text-xs text-destructive">
          {t("cannotBeImageName", { entries: imageNames.unusable.join(", ") })}
        </p>
      ) : (
        <p id="override-containerImageNames-help" className="text-xs text-muted-foreground">
          {gitLabImages ? t("imageNamesHelpGitLab", { project: imageProject }) : t("imageNamesHelp", { owner: imageOwner })}
        </p>
      )}
    </div>
  );

  // Only these images (#743): its own row, Off or On like the rows above.
  // It needs a name, so it stays off and says so while the list is empty.
  const imagesOnlyDisabled = !!imageNamesReason || !imageNames.names;
  const imagesOnlyRow = (
    <div key="containerImageNamesOnly" className="space-y-1">
      <div className="flex items-center justify-between gap-4">
        <Label
          htmlFor="override-containerImageNamesOnly"
          className={imagesOnlyDisabled ? "flex-1 text-muted-foreground" : "flex-1"}
        >
          {rowLabel("containerImageNamesOnly")}
        </Label>
        <Select
          value={imagesOnly ? "on" : "off"}
          disabled={imagesOnlyDisabled}
          onValueChange={(next) => setImagesOnlyDraft(next === "on")}
        >
          <SelectTrigger
            id="override-containerImageNamesOnly"
            className="w-32"
            aria-describedby={imageNamesReason ? undefined : "override-containerImageNamesOnly-help"}
          >
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="off">{tc("off")}</SelectItem>
            <SelectItem value="on">{tc("on")}</SelectItem>
          </SelectContent>
        </Select>
      </div>
      {imageNamesReason ? null : (
        <p id="override-containerImageNamesOnly-help" className="text-xs text-muted-foreground">
          {!imageNames.names
            ? t("imagesOnlyNeedsName")
            : imagesOnly
              ? t("imagesOnlyOnHelp")
              : gitLabImages
                ? t("imagesOnlyOffHelpGitLab")
                : t("imagesOnlyOffHelp")}
        </p>
      )}
    </div>
  );

  // Rendered under the Issues row, with the other issue options.
  const issueStateRow = (
    <div key="mirrorIssueState" className="space-y-1">
      <div className="flex items-center justify-between gap-4">
        <Label
          htmlFor="override-mirrorIssueState"
          className={
            issueStateDisabled ? "flex-1 text-muted-foreground" : "flex-1"
          }
        >
          {rowLabel("mirrorIssueState")}
          {showIssueStateHint && (
            <span className="ms-2 text-xs font-normal text-muted-foreground">
              {t("currently", { value: t(`issueStateHint.${effectiveIssueState}`) })}
            </span>
          )}
        </Label>
        <Select
          value={issueStateDraft}
          disabled={issueStateDisabled}
          onValueChange={(next) =>
            setIssueStateDraft(next as IssueStateChoice)
          }
        >
          <SelectTrigger
            id="override-mirrorIssueState"
            className="w-32"
          >
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="inherit">{t("inherit")}</SelectItem>
            <SelectItem value="all">{t("issueStateOptions.all")}</SelectItem>
            <SelectItem value="open">{t("issueStateOptions.open")}</SelectItem>
            <SelectItem value="closed">{t("issueStateOptions.closed")}</SelectItem>
          </SelectContent>
        </Select>
      </div>
      {issueStateReason && (
        <p className="text-xs text-muted-foreground">
          {reasonText(issueStateReason)}
        </p>
      )}
    </div>
  );

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{t("title")}</DialogTitle>
          <DialogDescription>
            {t.rich("description", {
              kind: targetKind,
              target: targetName,
              name: (chunks) => <span className="font-medium text-foreground">{chunks}</span>,
            })}
          </DialogDescription>
        </DialogHeader>

        <div className="max-h-[62vh] overflow-y-auto pe-1">
          <div className="space-y-3">
            {dialogKeys.map((key) => {
              // Everything release related is grouped under the Releases row,
              // so the limits and the tag rules never drift away from the
              // filter they narrow.
              if (key === "mirrorReleases") {
                return (
                  <div key={key} className="space-y-3">
                    <div className="space-y-1">
                      <div className="flex items-center justify-between gap-4">
                        <Label
                          htmlFor="override-releases"
                          className={
                            releasesRowDisabled
                              ? "flex-1 text-muted-foreground"
                              : "flex-1"
                          }
                        >
                          {rowLabel("mirrorReleases")}
                          {showReleasesHint && (
                            <span className="ms-2 text-xs font-normal text-muted-foreground">
                              {t("currently", { value: releasesHintText })}
                            </span>
                          )}
                        </Label>
                        <Select
                          value={releaseChoice}
                          disabled={releasesRowDisabled}
                          onValueChange={(next) =>
                            applyReleaseChoice(next as ReleaseChoice)
                          }
                        >
                          <SelectTrigger id="override-releases" className="w-32">
                            <SelectValue />
                          </SelectTrigger>
                          <SelectContent>
                            <SelectItem value="inherit">{t("inherit")}</SelectItem>
                            <SelectItem value="all">{t("allReleases")}</SelectItem>
                            <SelectItem value="stable">{t("stableOnly")}</SelectItem>
                            <SelectItem value="off">{tc("off")}</SelectItem>
                          </SelectContent>
                        </Select>
                      </div>
                      {releasesRowReason && (
                        <p className="text-xs text-muted-foreground">
                          {reasonText(releasesRowReason)}
                        </p>
                      )}
                    </div>

                    <div className="space-y-1">
                      <div className="flex items-center justify-between gap-4">
                        <Label
                          htmlFor="override-releaseLimit"
                          className={
                            releaseLimitDisabled
                              ? "flex-1 text-muted-foreground"
                              : "flex-1"
                          }
                        >
                          {rowLabel("releaseLimit")}
                          {showReleaseLimitHint && (
                            <span className="ms-2 text-xs font-normal text-muted-foreground">
                              {t("currently", { value: String(inheritedReleaseLimit) })}
                            </span>
                          )}
                        </Label>
                        <Input
                          id="override-releaseLimit"
                          type="number"
                          inputMode="numeric"
                          min={1}
                          step={1}
                          placeholder={t("inherit")}
                          className="w-32"
                          value={releaseLimitDraft}
                          disabled={releaseLimitDisabled}
                          aria-invalid={releaseLimitInvalid || undefined}
                          onChange={(event) =>
                            setReleaseLimitDraft(event.target.value)
                          }
                        />
                      </div>
                      {!releaseLimitDisabled && releaseLimitInvalid && (
                        <p className="text-xs text-destructive">{t("wholeNumberFromOne")}</p>
                      )}
                    </div>

                    <div className="space-y-1">
                      <div className="flex items-center justify-between gap-4">
                        <Label
                          htmlFor="override-releaseAssetLimit"
                          className={
                            releaseAssetLimitDisabled
                              ? "flex-1 text-muted-foreground"
                              : "flex-1"
                          }
                        >
                          {rowLabel("releaseAssetLimit")}
                          {showReleaseAssetLimitHint && (
                            <span className="ms-2 text-xs font-normal text-muted-foreground">
                              {t("currently", {
                                value:
                                  inheritedReleaseAssetLimit === null
                                    ? t("hintAll")
                                    : String(inheritedReleaseAssetLimit),
                              })}
                            </span>
                          )}
                        </Label>
                        <Input
                          id="override-releaseAssetLimit"
                          type="number"
                          inputMode="numeric"
                          min={0}
                          step={1}
                          placeholder={t("inherit")}
                          className="w-32"
                          value={releaseAssetLimitDraft}
                          disabled={releaseAssetLimitDisabled}
                          aria-invalid={releaseAssetLimitInvalid || undefined}
                          onChange={(event) =>
                            setReleaseAssetLimitDraft(event.target.value)
                          }
                        />
                      </div>
                      {!releaseAssetLimitDisabled && releaseAssetLimitInvalid && (
                        <p className="text-xs text-destructive">{t("wholeNumberFromZero")}</p>
                      )}
                    </div>

                    {/* How many of the kept releases may be pre-releases, so
                        nightly builds leave room for stable ones (#560). */}
                    <div className="space-y-1">
                      <div className="flex items-center justify-between gap-4">
                        <Label
                          htmlFor="override-prereleaseLimit"
                          className={
                            prereleaseLimitDisabled
                              ? "flex-1 text-muted-foreground"
                              : "flex-1"
                          }
                        >
                          {rowLabel("prereleaseLimit")}
                          {showPrereleaseLimitHint && (
                            <span className="ms-2 text-xs font-normal text-muted-foreground">
                              {t("currently", {
                                value:
                                  inheritedPrereleaseLimit === null
                                    ? t("hintNoLimit")
                                    : String(inheritedPrereleaseLimit),
                              })}
                            </span>
                          )}
                        </Label>
                        <Input
                          id="override-prereleaseLimit"
                          type="number"
                          inputMode="numeric"
                          min={0}
                          step={1}
                          placeholder={t("inherit")}
                          className="w-32"
                          value={prereleaseLimitDraft}
                          disabled={prereleaseLimitDisabled}
                          aria-invalid={prereleaseLimitInvalid || undefined}
                          onChange={(event) =>
                            setPrereleaseLimitDraft(event.target.value)
                          }
                        />
                      </div>
                      {prereleaseLimitDisabled &&
                        prereleaseLimitReason === MIRROR_GATING_REASONS.stableOnly && (
                          <p className="text-xs text-muted-foreground">{t("stableOnlyNote")}</p>
                        )}
                      {!prereleaseLimitDisabled && prereleaseLimitInvalid && (
                        <p className="text-xs text-destructive">{t("wholeNumberFromZero")}</p>
                      )}
                    </div>

                    {/* How many of the releases with assets may be
                        pre-releases, so their builds do not fill the disk (#588). */}
                    <div className="space-y-1">
                      <div className="flex items-center justify-between gap-4">
                        <Label
                          htmlFor="override-prereleaseAssetLimit"
                          className={
                            prereleaseAssetLimitDisabled
                              ? "flex-1 text-muted-foreground"
                              : "flex-1"
                          }
                        >
                          {rowLabel("prereleaseAssetLimit")}
                          {showPrereleaseAssetLimitHint && (
                            <span className="ms-2 text-xs font-normal text-muted-foreground">
                              {t("currently", {
                                value:
                                  inheritedPrereleaseAssetLimit === null
                                    ? t("hintNoLimit")
                                    : String(inheritedPrereleaseAssetLimit),
                              })}
                            </span>
                          )}
                        </Label>
                        <Input
                          id="override-prereleaseAssetLimit"
                          type="number"
                          inputMode="numeric"
                          min={0}
                          step={1}
                          placeholder={t("inherit")}
                          className="w-32"
                          value={prereleaseAssetLimitDraft}
                          disabled={prereleaseAssetLimitDisabled}
                          aria-invalid={prereleaseAssetLimitInvalid || undefined}
                          onChange={(event) =>
                            setPrereleaseAssetLimitDraft(event.target.value)
                          }
                        />
                      </div>
                      {!prereleaseAssetLimitDisabled && prereleaseAssetLimitInvalid && (
                        <p className="text-xs text-destructive">{t("wholeNumberFromZero")}</p>
                      )}
                    </div>

                    {/* Tag patterns narrow the kind filter further, for upstreams
                        that never set the pre-release flag but tag v1.2.3-rc.1. */}
                    <div className="space-y-1">
                      <button
                        id="override-tag-rules"
                        type="button"
                        className={cn(
                          "flex w-full items-center gap-2 rounded-md border border-dashed px-3 py-2 text-start transition-colors hover:bg-muted",
                          releaseTagsDisabled && "cursor-not-allowed opacity-60"
                        )}
                        disabled={releaseTagsDisabled}
                        onClick={() => setTagRulesOpen(true)}
                      >
                        <ChevronRight className="rtl:rotate-180 h-4 w-4 shrink-0 text-muted-foreground" />
                        <span className="text-sm font-medium">{t("customTagRules")}</span>
                        <span className="text-xs text-muted-foreground">
                          {t("optional")}
                        </span>
                        <span className="ms-auto text-xs text-muted-foreground">
                          {tagPatternCount > 0
                            ? t("tagRulesSet", { count: tagPatternCount })
                            : showTagsHint
                              ? t("currently", { value: inheritedTagText })
                              : t("tagRulesNoneSet")}
                        </span>
                      </button>
                      {releaseTagsReason ? (
                        <p className="text-xs text-muted-foreground">
                          {reasonText(releaseTagsReason)}
                        </p>
                      ) : tagPatternsInvalid ? (
                        <p className="text-xs text-destructive">
                          {t("cannotBeTagPattern", { entries: unusableTagPatterns.join(", ") })}
                        </p>
                      ) : null}
                    </div>
                  </div>
                );
              }

              const disabledReason = gating[key];
              const isDisabled = !!disabledReason;
              const inherited =
                key === "skipForks" ? inheritedFrom?.skipForks : inheritedFrom?.[key];
              const showHint =
                !inheritedLoading &&
                !isDisabled &&
                draft[key] === "inherit" &&
                inherited !== undefined;

              const row = (
                <div key={key} className="space-y-1">
                  <div className="flex items-center justify-between gap-4">
                    <Label
                      htmlFor={`override-${key}`}
                      className={isDisabled ? "flex-1 text-muted-foreground" : "flex-1"}
                    >
                      {rowLabel(key)}
                      {showHint && (
                        <span className="ms-2 text-xs font-normal text-muted-foreground">
                          {t("currently", { value: inherited ? t("hintOn") : t("hintOff") })}
                        </span>
                      )}
                    </Label>
                    <Select
                      value={draft[key]}
                      disabled={isDisabled}
                      onValueChange={(next) =>
                        setDraft((prev) => ({ ...prev, [key]: next as TriState }))
                      }
                    >
                      <SelectTrigger id={`override-${key}`} className="w-32">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="inherit">{t("inherit")}</SelectItem>
                        <SelectItem value="on">{tc("on")}</SelectItem>
                        <SelectItem value="off">{tc("off")}</SelectItem>
                      </SelectContent>
                    </Select>
                  </div>
                  {isDisabled && (
                    <p className="text-xs text-muted-foreground">
                      {reasonText(disabledReason)}
                    </p>
                  )}
                </div>
              );
              if (key === "mirrorIssues") return [row, issueStateRow];
              if (key === "mirrorContainerImages") {
                return targetKind === "repository"
                  ? [row, ...imageOptionRows, imageNamesRow, imagesOnlyRow, imageRowsNote]
                  : [row, ...imageOptionRows, imageRowsNote];
              }
              return row;
            })}

            <p className="text-xs text-muted-foreground">{inheritNote}</p>
          </div>
        </div>

        <DialogFooter>
          <Button
            variant="ghost"
            onClick={handleResetAll}
            disabled={isSaving || overriddenCount === 0}
          >
            {t("resetAll")}
          </Button>
          <Button
            variant="outline"
            onClick={() => onOpenChange(false)}
            disabled={isSaving}
          >
            {tc("cancel")}
          </Button>
          <Button
            onClick={handleSave}
            disabled={
              isSaving ||
              releaseLimitInvalid ||
              releaseAssetLimitInvalid ||
              prereleaseLimitInvalid ||
              prereleaseAssetLimitInvalid ||
              includeTagsInvalid ||
              excludeTagsInvalid ||
              imageLimitInvalid ||
              imageKeepTagsInvalid ||
              imageSkipTagsInvalid ||
              (targetKind === "repository" && imageNamesInvalid)
            }
          >
            {isSaving ? tc("saving") : tc("save")}
          </Button>
        </DialogFooter>

        {/* Nested on purpose: the pattern syntax needs more room than this
            compact override dialog has. */}
        <ReleaseTagRulesDialog
          open={tagRulesOpen}
          onOpenChange={setTagRulesOpen}
          includeTags={includeTags.patterns ?? []}
          excludeTags={excludeTags.patterns ?? []}
          previewRepositories={previewRepositories}
          releaseType={effectiveReleaseType}
          onSave={(include, exclude) => {
            setIncludeTagsDraft(include.join(", "));
            setExcludeTagsDraft(exclude.join(", "));
          }}
        />
      </DialogContent>
    </Dialog>
  );
}

function buildDraft(
  value: MirrorOverrides | null | undefined,
  keys: readonly DialogOverrideKey[]
): Record<DialogOverrideKey, TriState> {
  const draft = {} as Record<DialogOverrideKey, TriState>;
  for (const key of keys) {
    draft[key] = toTriState(value?.[key]);
  }
  return draft;
}

function buildReleaseLimitDraft(
  value: MirrorOverrides | null | undefined
): string {
  const limit = normalizeReleaseLimit(value?.releaseLimit);
  return limit === undefined ? "" : String(limit);
}

function buildReleaseAssetLimitDraft(
  value: MirrorOverrides | null | undefined
): string {
  const limit = normalizeReleaseAssetLimit(value?.releaseAssetLimit);
  return limit === undefined ? "" : String(limit);
}

function buildPrereleaseLimitDraft(
  value: MirrorOverrides | null | undefined
): string {
  const limit = normalizePrereleaseLimit(value?.prereleaseLimit);
  return limit === undefined ? "" : String(limit);
}

function buildPrereleaseAssetLimitDraft(
  value: MirrorOverrides | null | undefined
): string {
  const limit = normalizePrereleaseAssetLimit(value?.prereleaseAssetLimit);
  return limit === undefined ? "" : String(limit);
}

/** An unusable stored value reads as inherit, matching how the resolver treats it. */
function buildReleaseTypeDraft(
  value: MirrorOverrides | null | undefined
): ReleaseTypeChoice {
  return normalizeReleaseType(value?.releaseType) ?? "inherit";
}

function buildIssueStateDraft(
  value: MirrorOverrides | null | undefined
): IssueStateChoice {
  return normalizeIssueState(value?.mirrorIssueState) ?? "inherit";
}

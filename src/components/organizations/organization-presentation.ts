import { useTranslations } from "use-intl";
import type { Organization } from "@/lib/db/schema";
import type { SourceApiRecord } from "@/types/config";
import {
  SOURCE_PROVIDER_LABELS,
  normalizeSourceUrl,
  type SourceProviderKind,
} from "@/lib/source-providers/kinds";

/**
 * "user" for a user account added like an organization (#644), else
 * "organization". Button labels select on it ("Mirror User").
 */
export function organizationKind(org: Pick<Organization, "kind">): "user" | "organization" {
  return org.kind === "user" ? "user" : "organization";
}

export interface OrganizationSourceInfo {
  /** The source this organization is pinned to, if any. */
  pinnedSource: SourceApiRecord | null;
  /** A pinned source with no account mirrors public repositories only. */
  isPublicOnlySource: boolean;
  provider: SourceProviderKind;
  /** Normalized instance URL of the source the organization lives on. */
  sourceUrl: string;
  /** Full provider label, for tooltips. */
  label: string;
  /** Shorter label for buttons: Gitea and Forgejo sources both read "Gitea". */
  shortLabel: string;
}

/**
 * Which source an organization belongs to, for the cards and the list.
 * Unpinned organizations follow the configured (or first) source.
 */
/**
 * The source kind an organization's Mirror options apply to (#742): its pinned
 * source, or the only source there is. Undefined when its repositories could
 * come from several, so the dialog leaves every row open.
 */
export function organizationSourceProvider(
  org: Pick<Organization, "sourceId"> | null | undefined,
  sources: SourceApiRecord[] | undefined
): SourceProviderKind | undefined {
  if (!org) return undefined;
  const pinned = (sources ?? []).find((source) => source.id === org.sourceId);
  if (pinned) return pinned.provider;
  return sources?.length === 1 ? sources[0].provider : undefined;
}

export function resolveOrganizationSource(
  org: Pick<Organization, "sourceId">,
  sources: SourceApiRecord[] | undefined,
  fallbackProvider: SourceProviderKind,
  fallbackUrl: string
): OrganizationSourceInfo {
  const pinnedSource = (sources ?? []).find((source) => source.id === org.sourceId) ?? null;
  const provider: SourceProviderKind = pinnedSource?.provider ?? fallbackProvider;
  const label = SOURCE_PROVIDER_LABELS[provider];
  return {
    pinnedSource,
    // GitHub App sources have no token but are not public only.
    isPublicOnlySource: Boolean(
      pinnedSource && !pinnedSource.hasToken && pinnedSource.authType !== "app"
    ),
    provider,
    sourceUrl: pinnedSource
      ? normalizeSourceUrl(pinnedSource.url, pinnedSource.provider)
      : fallbackUrl,
    label,
    shortLabel: provider === "gitea" ? "Gitea" : label,
  };
}

/** "Not Mirrored" for imported organizations; the rest are the shared status names. */
export type OrganizationStatusLabelKey =
  | "notMirrored"
  | "mirroring"
  | "mirrored"
  | "failed"
  | "ignored"
  | "unknown";

export type OrganizationStatusBadge = {
  variant: "default" | "secondary" | "outline" | "destructive";
  labelKey: OrganizationStatusLabelKey;
  icon: "check" | "alert" | "clock" | "ban" | null;
};

/** Badge variant, label key and icon for an organization status. */
export function getOrganizationStatusBadge(status: string | null | undefined): OrganizationStatusBadge {
  switch (status) {
    case "imported":
      return { variant: "secondary", labelKey: "notMirrored", icon: null };
    case "mirroring":
      return { variant: "outline", labelKey: "mirroring", icon: "clock" };
    case "mirrored":
      return { variant: "default", labelKey: "mirrored", icon: "check" };
    case "failed":
      return { variant: "destructive", labelKey: "failed", icon: "alert" };
    case "ignored":
      return { variant: "outline", labelKey: "ignored", icon: "ban" };
    default:
      return { variant: "secondary", labelKey: "unknown", icon: null };
  }
}

/** Turns a badge's label key into text in the interface language. */
export function useOrganizationStatusLabel(): (key: OrganizationStatusLabelKey) => string {
  const t = useTranslations("organizations");
  const tStatus = useTranslations("status");
  const tCommon = useTranslations("common");
  return (key) => {
    if (key === "notMirrored") return t("notMirrored");
    if (key === "unknown") return tCommon("unknown");
    return tStatus(key);
  };
}

type RepositoryCounts = Pick<
  Organization,
  "publicRepositoryCount" | "privateRepositoryCount" | "forkRepositoryCount"
>;

export type RepositoryBreakdownPart = {
  kind: "public" | "private" | "forks";
  count: number;
};

/**
 * The non-zero parts of a "3 public | 2 private | 1 fork" breakdown, in that
 * order. useRepositoryBreakdown words them.
 */
export function describeRepositoryBreakdown(org: RepositoryCounts): RepositoryBreakdownPart[] {
  const parts: RepositoryBreakdownPart[] = [];
  const pub = org.publicRepositoryCount ?? 0;
  const priv = org.privateRepositoryCount ?? 0;
  const forks = org.forkRepositoryCount ?? 0;
  if (pub > 0) parts.push({ kind: "public", count: pub });
  if (priv > 0) parts.push({ kind: "private", count: priv });
  if (forks > 0) parts.push({ kind: "forks", count: forks });
  return parts;
}

/**
 * Words a repository breakdown in the interface language: "3 public" and
 * "2 forks" in the long style, "3 pub" and "2 fork" in the short one the
 * phone cards use.
 */
export function useRepositoryBreakdown(): (org: RepositoryCounts, style?: "long" | "short") => string[] {
  const t = useTranslations("organizations.breakdown");
  return (org, style = "long") =>
    describeRepositoryBreakdown(org).map(({ kind, count }) => {
      if (style === "short") {
        if (kind === "public") return t("publicShort", { count });
        if (kind === "private") return t("privateShort", { count });
        return t("forksShort", { count });
      }
      if (kind === "public") return t("public", { count });
      if (kind === "private") return t("private", { count });
      return t("forks", { count });
    });
}

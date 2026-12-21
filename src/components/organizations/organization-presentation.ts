import { useCallback } from "react";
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
  /** Provider label, for tooltips. */
  label: string;
}

/**
 * Which source an organization belongs to, for its row.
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
    label: SOURCE_PROVIDER_LABELS[provider],
  };
}

/** The statuses an organization can have, in the order the filter lists them. */
export const ORGANIZATION_STATUSES = ["imported", "mirroring", "mirrored", "failed", "ignored"] as const;

/** An organization's status in the interface language: the shared names, except that an imported one is "Not Mirrored". */
export function useOrganizationStatusLabel(): (status: string) => string {
  const t = useTranslations("organizations");
  const tStatus = useTranslations("status");
  const tCommon = useTranslations("common");
  return useCallback(
    (status: string) => {
      const known = ORGANIZATION_STATUSES.find((name) => name === status);
      if (!known) return tCommon("unknown");
      return known === "imported" ? t("notMirrored") : tStatus(known);
    },
    [t, tStatus, tCommon]
  );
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

/** Words a repository breakdown in the interface language: "3 public", "2 forks". */
export function useRepositoryBreakdown(): (org: RepositoryCounts) => string[] {
  const t = useTranslations("organizations.breakdown");
  return (org) => describeRepositoryBreakdown(org).map(({ kind, count }) => t(kind, { count }));
}

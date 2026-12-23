import { useTranslations } from "use-intl";
import type { StorageOverview, StorageOwner, StorageRepository } from "@/lib/repository-storage";
import { cn } from "@/lib/utils";

/** What takes space on the destination, each with its color on the whole page. */
export const STORAGE_KINDS = [
  { id: "git", size: "destinationSize", count: null, color: "bg-primary" },
  { id: "releases", size: "releaseAssetsSize", count: "releaseAssetsCount", color: "bg-amber-500" },
  { id: "images", size: "containerImagesSize", count: "containerImagesCount", color: "bg-blue-500" },
  { id: "attachments", size: "issueAttachmentsSize", count: "issueAttachmentsCount", color: "bg-violet-500" },
] as const;

export type StorageKind = (typeof STORAGE_KINDS)[number];
export type StorageSizes = Pick<StorageRepository | StorageOwner, StorageKind["size"]>;

/**
 * Container images and attachments show once any were measured, so accounts
 * that copy neither don't get empty columns for them.
 */
export function measuredKinds({ repositories }: StorageOverview): StorageKind[] {
  return STORAGE_KINDS.filter(
    ({ id, size }) => id === "git" || id === "releases" || repositories.some((repo) => repo[size] !== null)
  );
}

export function useStorageKindText() {
  const t = useTranslations("storage");
  return {
    name: ({ id }: StorageKind) =>
      ({
        git: "Git + LFS",
        releases: t("columnReleases"),
        images: t("columnImages"),
        attachments: t("columnAttachments"),
      })[id],
    /** What the size is made of: "260 files". */
    detail: ({ id }: StorageKind, count: number) =>
      id === "git" ? t("gitDetail") : id === "images" ? t("imageCount", { count }) : t("fileCount", { count }),
  };
}

export function percent(part: number, whole: number): number {
  return whole > 0 ? Math.round((part / whole) * 100) : 0;
}

/** The sizes next to each other, each as wide as its share. `first` starts the bar, so rows line up on it (#833). */
export function SplitBar({ sizes, first, className }: { sizes: StorageSizes; first?: string; className?: string }) {
  const kinds = [...STORAGE_KINDS].sort((a, b) => Number(b.id === first) - Number(a.id === first));
  return (
    <div className={cn("flex h-2 gap-0.5 overflow-hidden", className)} aria-hidden>
      {kinds.map(({ id, size, color }) =>
        sizes[size] ? <div key={id} className={cn("min-w-0.5", color)} style={{ flex: `${sizes[size]} 1 0` }} /> : null
      )}
    </div>
  );
}

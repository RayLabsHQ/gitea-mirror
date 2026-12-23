import { QUEUED_STATUS, WARNING_STATUS } from "@/lib/repository-status-filter";

/** The badge colours of a shown status. */
export function statusBadgeClass(status: string): string {
  switch (status) {
    case "imported":
      return "bg-yellow-500/10 text-yellow-600 hover:bg-yellow-500/20 dark:text-yellow-400";
    case "mirrored":
    case "synced":
      return "bg-green-500/10 text-green-600 hover:bg-green-500/20 dark:text-green-400";
    case "mirroring":
    case "syncing":
      return "bg-blue-500/10 text-blue-600 hover:bg-blue-500/20 dark:text-blue-400";
    case QUEUED_STATUS:
      return "bg-blue-500/5 text-blue-600/80 hover:bg-blue-500/10 dark:text-blue-400/80";
    case "failed":
      return "bg-red-500/10 text-red-600 hover:bg-red-500/20 dark:text-red-400";
    case "ignored":
      return "bg-gray-500/10 text-gray-600 hover:bg-gray-500/20 dark:text-gray-400";
    case "skipped":
      return "bg-orange-500/10 text-orange-600 hover:bg-orange-500/20 dark:text-orange-400";
    case "pending-approval":
    case WARNING_STATUS:
      return "bg-amber-500/10 text-amber-600 hover:bg-amber-500/20 dark:text-amber-400";
    default:
      return "bg-muted hover:bg-muted/80";
  }
}

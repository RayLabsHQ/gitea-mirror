/**
 * The parts of a sync or first mirror that failed while the rest went on
 * (#832): what the repository's row and its activity entry say about it.
 *
 * The row keeps its "synced" or "mirrored" status with this text as its
 * error message, and the pages show the two together as "warning". The next
 * run that copies everything clears it.
 */

import { triggerJobNotification } from "./notification-service";

const MAX_REASON_CHARS = 300;

export class PartProblems {
  /** The parts by reason: one cause, such as a blocked API, often stops several. */
  private readonly byReason = new Map<string, string[]>();

  add(part: string, error: unknown): void {
    const text = (error instanceof Error ? error.message : String(error)).replace(/\s+/g, " ").trim();
    const reason = text.length > MAX_REASON_CHARS ? `${text.slice(0, MAX_REASON_CHARS)}...` : text;
    const parts = this.byReason.get(reason);
    if (!parts) this.byReason.set(reason, [part]);
    else if (!parts.includes(part)) parts.push(part);
  }

  /** "Not copied: issues and releases (reason)", or null when nothing failed. */
  message(): string | null {
    if (this.byReason.size === 0) return null;
    return `Not copied: ${[...this.byReason].map(([reason, parts]) => `${joinParts(parts)} (${reason})`).join("; ")}`;
  }
}

function joinParts(parts: string[]): string {
  return parts.length < 2 ? parts.join("") : `${parts.slice(0, -1).join(", ")} and ${parts[parts.length - 1]}`;
}

/** Told once, when a repository that was fine first has parts left out, and not on every sync until it is solved. */
export function notifyPartsLeftOut(
  userId: string,
  repository: { name: string; fullName: string; errorMessage?: string | null },
  problem: string
): void {
  if (repository.errorMessage) return;
  void triggerJobNotification({
    userId,
    status: "failed",
    title: `Sync Incomplete: ${repository.name}`,
    repositoryName: repository.name,
    message: `Some parts of ${repository.fullName} were not copied`,
    details: problem,
  });
}

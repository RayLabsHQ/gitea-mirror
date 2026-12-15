import { toValidOwnerName } from "@/lib/destination-owner-name";

/**
 * The source owner as it goes into a mirror name (#800): the first part of
 * `owner/repo`, made a valid Gitea owner name, so `~user` gives `user`.
 * Null when nothing usable is left.
 */
export function mirrorOwnerPart(fullName: string): string | null {
  return toValidOwnerName(fullName.split("/")[0]);
}

/**
 * Whether a mirror name gets its source owner (#800): only when the setting
 * is on, the repository belongs to someone other than the source account,
 * and it lands in an owner that does not already name its source owner.
 * Names compare case-insensitively, as Gitea does.
 */
export function shouldAddOwner(args: {
  enabled: boolean;
  repositoryOwner: string;
  sourceAccount?: string | null;
  ownerPart: string | null;
  destinationOwner: string;
}): boolean {
  const { enabled, repositoryOwner, sourceAccount, ownerPart, destinationOwner } = args;
  if (!enabled || !ownerPart) return false;
  const same = (a: string | null | undefined, b: string | null | undefined) =>
    a != null && b != null && a.toLowerCase() === b.toLowerCase();
  if (same(repositoryOwner, sourceAccount)) return false;
  if (same(destinationOwner, ownerPart)) return false;
  if (same(destinationOwner, toValidOwnerName(repositoryOwner))) return false;
  return true;
}

/**
 * A mirror name with its source owner added, placed like the starred
 * duplicate strategy: `prefix` puts it first, anything else last. An
 * attempt after the first appends its number.
 */
export function ownerAddedName(args: {
  repoName: string;
  ownerPart: string;
  strategy?: string | null;
  attempt: number;
}): string {
  const { repoName, ownerPart, strategy, attempt } = args;
  const name = strategy === "prefix" ? `${ownerPart}-${repoName}` : `${repoName}-${ownerPart}`;
  return attempt > 0 ? `${name}-${attempt}` : name;
}

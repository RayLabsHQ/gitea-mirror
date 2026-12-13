import { isPushDestinationKind, normalizeDestinationProviderKind } from "@/lib/destination-kinds";

/**
 * What Gitea and Forgejo accept for a user or organization name, as Gitea
 * 28.4 answers it: at most 40 characters, a letter or digit first, then
 * letters, digits, `-`, `_` and `.`, never two of those three in a row and
 * none at the end.
 */
export const OWNER_NAME_PATTERN = /^(?=.{1,40}$)[A-Za-z0-9](?:[A-Za-z0-9]|[-._](?=[A-Za-z0-9]))*$/;

/**
 * The closest name Gitea or Forgejo accepts (#771). Other hosts allow names
 * they refuse, like a GitLab group `_foo` or a `~user` folder on a git host,
 * and those could never be created: characters other than letters, digits,
 * `-`, `_` and `.` become `-`, a run of those three keeps its first, they
 * are dropped from both ends, and the name is cut at 40 characters. A
 * valid name comes back as it is; null when nothing usable is left.
 */
export function toValidOwnerName(name: string): string | null {
  if (OWNER_NAME_PATTERN.test(name)) return name;
  const closest = name
    .replace(/[^A-Za-z0-9._-]/g, "-")
    .replace(/[-._]+/g, (run) => run[0])
    .replace(/^[-._]+/, "")
    .slice(0, 40)
    .replace(/[-._]+$/, "");
  return closest || null;
}

/**
 * The owner a source owner or organization name becomes on the destination.
 * Push destinations keep it: GitLab takes names Gitea refuses. On Gitea or
 * Forgejo a name that is not valid becomes the closest one that is, or
 * `fallback` when nothing is left.
 */
export function destinationOwnerName(
  name: string,
  provider: string | null | undefined,
  fallback: string
): string {
  if (isPushDestinationKind(normalizeDestinationProviderKind(provider))) return name;
  return toValidOwnerName(name) ?? fallback;
}

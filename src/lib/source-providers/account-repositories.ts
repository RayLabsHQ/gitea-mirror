import type { GitRepo } from "@/types/Repository";
import type { SourceProvider } from "./types";

/** The organization row fields that pick the listing. */
export interface ListableAccount {
  name: string;
  kind?: string | null;
}

/**
 * The repositories of an organization row. A user account added like an
 * organization (#644) lists the repositories it owns; everything else lists
 * the organization's.
 */
export async function listAccountRepositories(
  provider: Pick<SourceProvider, "listOrganizationRepositories" | "listUserRepositories">,
  account: ListableAccount
): Promise<GitRepo[]> {
  if (account.kind !== "user") {
    return provider.listOrganizationRepositories(account.name);
  }
  if (!provider.listUserRepositories) {
    throw new Error(`This source cannot list the repositories of the user ${account.name}`);
  }
  return provider.listUserRepositories(account.name);
}

/**
 * The source's id of the account a listing belongs to, when the source
 * reports one. It survives a rename (#714).
 */
export function ownerIdOf(repos: GitRepo[]): string | null {
  return repos.find((repo) => repo.sourceOwnerId)?.sourceOwnerId ?? null;
}

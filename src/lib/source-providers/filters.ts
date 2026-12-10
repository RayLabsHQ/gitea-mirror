import type { Config } from "@/lib/db/schema";
import type { GitRepo } from "@/types/Repository";
import { orgForkSkipDecision } from "@/lib/utils/mirror-overrides";
import type { ListRepositoriesOptions } from "./types";

/**
 * Whether an import takes repositories archived on the source. INCLUDE_ARCHIVED
 * was stored but never applied before #721, so archived repositories were
 * always imported: the default stays true, and only false leaves them out.
 * Cleanup passes `override` so an archived source is never taken for gone.
 */
export function importsArchived(config: Partial<Config>, override?: boolean): boolean {
  return override ?? config.githubConfig?.includeArchived ?? true;
}

/** Drops archived repositories unless the import takes them. */
export function withoutArchived<T extends { isArchived?: boolean }>(repos: T[], config: Partial<Config>): T[] {
  return importsArchived(config) ? repos : repos.filter((repo) => !repo.isArchived);
}

/**
 * Apply the repository selection filters from the source config to a list of
 * already mapped repositories. Mirrors the rules getGithubRepositories applies
 * inline for GitHub so GitLab and Gitea sources behave the same way:
 *
 * - skipForks drops forks
 * - skipPersonalRepos drops repos the configured account owns
 * - includeCollaboratorRepos=false drops personal repos of other users
 * - includeOrganizations, when non-empty, keeps only org repos from listed orgs
 * - includeArchived=false drops archived repos (see importsArchived)
 * - options.orgForkOverrides pins skipForks per organization: a fork owned by
 *   a pinned org follows the pin instead of the global skipForks
 */
export function filterSourceRepositories(
  repos: GitRepo[],
  {
    config,
    options = {},
    username,
  }: {
    config: Partial<Config>;
    options?: ListRepositoriesOptions;
    username: string;
  }
): GitRepo[] {
  const includeCollab =
    options.includeCollaboratorReposOverride ??
    config.githubConfig?.includeCollaboratorRepos ??
    true;
  const forkSkipFor = orgForkSkipDecision(options.orgForkOverrides, config);
  const skipPersonalRepos = config.githubConfig?.skipPersonalRepos ?? false;
  const includeOrgs = options.includeAllOrgsOverride
    ? []
    : config.githubConfig?.includeOrganizations ?? [];
  const allowedOrgs = new Set(
    includeOrgs.map((org) => org.trim().toLowerCase()).filter(Boolean)
  );
  const me = username.trim().toLowerCase();
  const includeArchived = importsArchived(config, options.includeArchivedOverride);

  return repos.filter((repo) => {
    const ownerKey = repo.owner.trim().toLowerCase();
    const orgKey = (repo.organization ?? "").trim().toLowerCase();
    const isOrgRepo = orgKey.length > 0;
    const isOwnRepo = !isOrgRepo && me.length > 0 && ownerKey === me;

    if (forkSkipFor(repo.organization) && repo.isForked) return false;

    if (skipPersonalRepos && isOwnRepo) return false;
    if (!includeCollab && !isOrgRepo && !isOwnRepo) return false;
    if (allowedOrgs.size > 0 && isOrgRepo && !allowedOrgs.has(orgKey)) return false;
    if (!includeArchived && repo.isArchived) return false;

    return true;
  });
}

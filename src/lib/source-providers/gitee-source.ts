/**
 * Gitee source adapter for gitee.com.
 *
 * Talks to the v5 REST API with a personal access token in the Authorization
 * header (`Bearer <token>`). Without a token only the configured user's public
 * repositories, organizations and starred repositories are visible. An
 * organization's repositories need a token: Gitee answers 500 to an anonymous
 * GET /orgs/{org}/repos.
 */
import type { Config } from "@/lib/db/schema";
import type { GitRepo, RepositoryVisibility } from "@/types/Repository";
import type { GitOrg } from "@/types/organizations";
import { filterSourceRepositories } from "./filters";
import { resolveFlatRepositoryPath } from "./gitea-source";
import {
  isSourceNotFound,
  sourceFetch,
  stripGitSuffix,
  toDate,
  toOptionalDate,
  withQuery,
} from "./http";
import type {
  ListRepositoriesOptions,
  SourceAccount,
  SourceConnection,
  SourceFailedOrganization,
  SourceOrganizationResult,
  SourceProvider,
  SourceRelease,
  SourceRepositoryPath,
} from "./types";

// Gitee v5 accepts up to 100 items per page.
const PAGE_SIZE = 100;
const MAX_PAGES = 1000;

export interface GiteeUser {
  id?: number;
  login?: string;
  name?: string | null;
  avatar_url?: string | null;
  type?: string;
}

export interface GiteeNamespace {
  id?: number;
  type?: string;
  name?: string;
  path?: string;
  html_url?: string;
}

export interface GiteeRepository {
  id?: number;
  name?: string;
  path?: string;
  full_name?: string;
  human_name?: string;
  html_url?: string;
  clone_url?: string;
  ssh_url?: string;
  namespace?: GiteeNamespace | null;
  owner?: GiteeUser | null;
  private?: boolean;
  public?: boolean | number;
  internal?: boolean;
  fork?: boolean;
  parent?: { full_name?: string } | null;
  has_issues?: boolean;
  archived?: boolean;
  size?: number;
  language?: string | null;
  description?: string | null;
  default_branch?: string | null;
  created_at?: string;
  updated_at?: string;
  pushed_at?: string;
}

export interface GiteeOrganization {
  id?: number;
  login?: string;
  name?: string;
  avatar_url?: string | null;
  created_at?: string;
  public_repos?: number;
  private_repos?: number;
}

export interface GiteeReleaseAsset {
  id?: number;
  name?: string;
  size?: number;
  browser_download_url?: string;
}

export interface GiteeRelease {
  id?: number;
  tag_name?: string;
  url?: string;
  html_url?: string;
  name?: string | null;
  body?: string | null;
  draft?: boolean;
  prerelease?: boolean;
  created_at?: string;
  published_at?: string | null;
  assets?: GiteeReleaseAsset[] | null;
}

function hostOf(url: string | undefined): string | null {
  if (!url) return null;
  try {
    return new URL(url).host;
  } catch {
    return null;
  }
}

function isExternalAsset(
  asset: GiteeReleaseAsset,
  release: GiteeRelease,
  instanceUrl: string
): boolean {
  const assetHost = hostOf(asset.browser_download_url);
  if (!assetHost) return true;
  return ![instanceUrl, release.url, release.html_url].some((url) => hostOf(url) === assetHost);
}

/**
 * Normalize one Gitee release into the shape the release mirror works on.
 *
 * Gitee includes automatic source code archive links (`/repository/archive/...`
 * and `/archive/refs/tags/...`) in the `assets` array; entries without a name,
 * without a download URL, or pointing at source code archives are dropped so
 * only uploaded release attachments are mirrored.
 */
export function mapGiteeRelease(release: GiteeRelease, instanceUrl: string): SourceRelease {
  const createdAt = release.created_at || release.published_at || "";
  return {
    tag_name: release.tag_name || "",
    name: release.name ?? null,
    body: release.body ?? "",
    draft: Boolean(release.draft),
    prerelease: Boolean(release.prerelease),
    created_at: createdAt,
    published_at: release.published_at ?? null,
    assets: (release.assets ?? [])
      .filter(
        (asset) =>
          !!asset?.name &&
          !!asset?.browser_download_url &&
          !/\/(?:repository\/archive|archive\/refs\/tags)\//i.test(asset.browser_download_url)
      )
      .map((asset) => ({
        name: asset.name!,
        size: Number(asset.size) || 0,
        browser_download_url: asset.browser_download_url!,
        ...(isExternalAsset(asset, release, instanceUrl) ? { external: true } : {}),
      })),
  };
}

function normalizeGiteeVisibility(repo: GiteeRepository): RepositoryVisibility {
  if (repo.internal === true || repo.public === 2) return "internal";
  if (repo.private === true || repo.public === false || repo.public === 0) return "private";
  return "public";
}

export function mapGiteeRepository(
  repo: GiteeRepository,
  connection: Pick<SourceConnection, "url">,
  options: { isStarred?: boolean; isOrganization?: boolean } = {}
): GitRepo {
  // On Gitee, `namespace.path` holds the organization/user URL slug while
  // `owner.login` can be the individual member who created an org repo, and
  // `repo.path` is the URL slug while `repo.name` can be a localized display
  // title. Prefer the path fields so clone URLs and destination names match git.
  const owner =
    repo.namespace?.path || repo.full_name?.split("/")[0] || repo.owner?.login || "unknown";
  const name = repo.path || repo.full_name?.split("/").at(-1) || repo.name || "repository";
  const fullName = repo.full_name || `${owner}/${name}`;

  const namespaceType = repo.namespace?.type?.toLowerCase();
  const isOrganization =
    options.isOrganization ??
    (namespaceType === "group" ||
      namespaceType === "enterprise" ||
      repo.owner?.type === "Organization");

  // Gitee's `html_url` often ends with `.git` while `clone_url` may be omitted.
  const rawHtmlUrl = repo.html_url?.trim() || "";
  const url = rawHtmlUrl ? stripGitSuffix(rawHtmlUrl) : `${connection.url}/${fullName}`;
  const cloneUrl =
    repo.clone_url?.trim() ||
    (rawHtmlUrl
      ? rawHtmlUrl.toLowerCase().endsWith(".git")
        ? rawHtmlUrl
        : `${rawHtmlUrl}.git`
      : `${connection.url}/${fullName}.git`);

  const visibility = normalizeGiteeVisibility(repo);

  return {
    name,
    fullName,
    url,
    cloneUrl,

    owner,
    organization: isOrganization ? owner : undefined,
    mirroredLocation: "",
    destinationOrg: null,

    // Internal repositories require authentication on Gitee, so treat them as
    // private on the mirror just like GitLab and Gitea sources.
    isPrivate: visibility !== "public",
    isForked: Boolean(repo.fork || repo.parent),
    forkedFrom: repo.parent?.full_name ?? undefined,

    hasIssues: repo.has_issues !== false,
    isStarred: options.isStarred ?? false,
    isArchived: Boolean(repo.archived),

    size: Number(repo.size) || 0,
    hasLFS: false,
    hasSubmodules: false,

    language: repo.language ?? null,
    description: repo.description ?? null,
    defaultBranch: repo.default_branch || "master",
    visibility,

    status: "imported",
    isDisabled: false,

    importedAt: new Date(),
    createdAt: toDate(repo.created_at),
    updatedAt: toDate(repo.updated_at ?? repo.pushed_at),
    sourcePushedAt: toOptionalDate(repo.pushed_at),

    sourceProvider: "gitee",
    sourceUrl: connection.url,
    sourceRepoId: repo.id != null ? String(repo.id) : null,
  };
}

export function mapGiteeOrganization(org: GiteeOrganization, repositoryCount: number): GitOrg {
  return {
    name: org.login || org.name || "",
    avatarUrl: org.avatar_url || "",
    membershipRole: "member",
    isIncluded: false,
    status: "imported",
    repositoryCount,
    createdAt: toDate(org.created_at),
    updatedAt: new Date(),
  };
}

export class GiteeSourceProvider implements SourceProvider {
  readonly kind = "gitee" as const;
  private readonly apiRoot: string;

  constructor(readonly connection: SourceConnection) {
    this.apiRoot = `${connection.url}/api/v5`;
  }

  private get hasToken(): boolean {
    return this.connection.token.trim().length > 0;
  }

  private headers(): Record<string, string> {
    return this.hasToken ? { Authorization: `Bearer ${this.connection.token}` } : {};
  }

  /** The source's username for the /users/{name}/... listings. */
  private encodedUser(): string {
    const username = this.connection.username.trim();
    if (!username) {
      throw new Error(
        "This source has no username or token, so there is no account to list repositories for."
      );
    }
    return encodeURIComponent(username);
  }

  /** Gitee answers 500 to an anonymous GET /orgs/{org}/repos, so say why up front. */
  private requireTokenForOrganization(name: string): void {
    if (!this.hasToken) {
      throw new Error(
        `Gitee lists the repositories of ${name} only with a token. Add one to this source.`
      );
    }
  }

  private async paginate<T>(
    path: string,
    params: Record<string, string | number | boolean | undefined> = {},
    /** Stop once at least this many items are collected. Absent means every page. */
    maxItems?: number,
    /** Also stop after the first page at which this returns true. */
    enough?: (itemsSoFar: T[]) => boolean
  ): Promise<T[]> {
    const items: T[] = [];
    // The same size for every page: the server finds page N at (N - 1) * size,
    // so a smaller last page would start inside the pages already read.
    const pageSize = maxItems === undefined ? PAGE_SIZE : Math.min(PAGE_SIZE, maxItems);
    for (let page = 1; page <= MAX_PAGES; page += 1) {
      const url = withQuery(`${this.apiRoot}${path}`, {
        ...params,
        per_page: pageSize,
        page,
      });
      const { data, response } = await sourceFetch<T[]>(url, { headers: this.headers() });
      if (!Array.isArray(data) || data.length === 0) break;
      items.push(...data);
      if (maxItems !== undefined && items.length >= maxItems) break;
      if (enough?.(items)) break;

      const totalPageHeader = response.headers.get("total_page");
      const totalPage = totalPageHeader === null ? Number.NaN : Number(totalPageHeader);
      if (Number.isFinite(totalPage) && totalPage > 0) {
        if (page >= totalPage) break;
        continue;
      }

      const totalCountHeader =
        response.headers.get("total_count") ?? response.headers.get("x-total-count");
      const totalCount = totalCountHeader === null ? Number.NaN : Number(totalCountHeader);
      if (Number.isFinite(totalCount)) {
        if (items.length >= totalCount) break;
      } else if (data.length < pageSize) {
        break;
      }
    }
    return items;
  }

  /** Total item count for a list endpoint, from the total_count header. */
  private async total(
    path: string,
    params: Record<string, string | number | boolean | undefined> = {}
  ): Promise<number> {
    const url = withQuery(`${this.apiRoot}${path}`, { ...params, per_page: 1, page: 1 });
    const { data, response } = await sourceFetch<unknown[]>(url, { headers: this.headers() });
    const header = response.headers.get("total_count") ?? response.headers.get("x-total-count");
    const parsed = header === null ? Number.NaN : Number(header);
    if (Number.isFinite(parsed)) return parsed;
    return Array.isArray(data) ? data.length : 0;
  }

  async listRepositories(
    config: Partial<Config>,
    options: ListRepositoriesOptions = {}
  ): Promise<GitRepo[]> {
    // Gitee treats `type`, `visibility` and `affiliation` on /user/repos as
    // mutually exclusive; pass `type=all` alone to list owned, collaborator and
    // organization repositories together.
    const repos = this.hasToken
      ? await this.paginate<GiteeRepository>("/user/repos", {
          type: "all",
          sort: "updated",
          direction: "desc",
        })
      : await this.paginate<GiteeRepository>(`/users/${this.encodedUser()}/repos`, {
          type: "all",
          sort: "updated",
          direction: "desc",
        });

    const mapped = repos.map((repo) => mapGiteeRepository(repo, this.connection));
    await options.onListed?.(mapped, { complete: true });
    return filterSourceRepositories(mapped, {
      config,
      options,
      username: this.connection.username,
    });
  }

  async listStarredRepositories(_config: Partial<Config>): Promise<GitRepo[]> {
    const repos = this.hasToken
      ? await this.paginate<GiteeRepository>("/user/starred", {
          sort: "created",
          direction: "desc",
        })
      : await this.paginate<GiteeRepository>(`/users/${this.encodedUser()}/starred`, {
          sort: "created",
          direction: "desc",
        });

    return repos.map((repo) => mapGiteeRepository(repo, this.connection, { isStarred: true }));
  }

  async listOrganizations(
    _config: Partial<Config>,
    skipOrgNames?: Set<string>
  ): Promise<SourceOrganizationResult> {
    const orgs = this.hasToken
      ? await this.paginate<GiteeOrganization>("/user/orgs")
      : await this.paginate<GiteeOrganization>(`/users/${this.encodedUser()}/orgs`);

    const organizations: GitOrg[] = [];
    const failedOrgs: SourceFailedOrganization[] = [];

    for (const org of orgs) {
      const name = org.login || org.name || "";
      if (!name) continue;
      if (skipOrgNames?.has(name.toLowerCase())) {
        console.debug(`Skipping organization ${name} - ignored by user`);
        continue;
      }

      try {
        this.requireTokenForOrganization(name);
        const count = await this.total(`/orgs/${encodeURIComponent(name)}/repos`, { type: "all" });
        organizations.push(mapGiteeOrganization(org, count));
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        console.warn(`Failed to import organization ${name} - ${reason}`);
        failedOrgs.push({ name, avatarUrl: org.avatar_url || "", reason });
      }
    }

    return { organizations, failedOrgs };
  }

  async getOrganization(name: string): Promise<GitOrg | null> {
    try {
      const { data } = await sourceFetch<GiteeOrganization>(
        `${this.apiRoot}/orgs/${encodeURIComponent(name)}`,
        { headers: this.headers() }
      );
      let count = (data.public_repos ?? 0) + (data.private_repos ?? 0);
      if (this.hasToken) {
        try {
          count = await this.total(`/orgs/${encodeURIComponent(name)}/repos`, { type: "all" });
        } catch {
          // The count is informational only; keep the org payload's count.
        }
      }
      return mapGiteeOrganization(data, count);
    } catch (error) {
      if (isSourceNotFound(error)) return null;
      throw error;
    }
  }

  async listOrganizationRepositories(name: string): Promise<GitRepo[]> {
    this.requireTokenForOrganization(name);
    const repos = await this.paginate<GiteeRepository>(
      `/orgs/${encodeURIComponent(name)}/repos`,
      { type: "all" }
    );
    return repos.map((repo) =>
      mapGiteeRepository(repo, this.connection, { isOrganization: true })
    );
  }

  async getRepository(owner: string, name: string): Promise<GitRepo | null> {
    try {
      const { data } = await sourceFetch<GiteeRepository>(
        `${this.apiRoot}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`,
        { headers: this.headers() }
      );
      return mapGiteeRepository(data, this.connection);
    } catch (error) {
      if (isSourceNotFound(error)) return null;
      throw error;
    }
  }

  async isRepositoryStarred(owner: string, name: string): Promise<boolean> {
    if (!this.hasToken) {
      throw new Error("A token is required to check starred repositories.");
    }
    try {
      await sourceFetch<undefined>(
        `${this.apiRoot}/user/starred/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`,
        { headers: this.headers() }
      );
      return true;
    } catch (error) {
      if (isSourceNotFound(error)) return false;
      throw error;
    }
  }

  /**
   * The newest `limit` releases of a repository.
   *
   * Gitee returns releases oldest first by default, so `direction=desc` is
   * passed explicitly to match the newest-first contract the release mirror
   * expects.
   */
  async listReleases(
    owner: string,
    repo: string,
    limit: number,
    enough?: (releasesSoFar: SourceRelease[]) => boolean
  ): Promise<SourceRelease[]> {
    const max = Math.max(1, Math.floor(limit) || 1);
    const toSourceReleases = (releases: GiteeRelease[]) =>
      releases
        .map((release) => mapGiteeRelease(release, this.connection.url))
        .filter((release) => release.tag_name.length > 0);
    const releases = await this.paginate<GiteeRelease>(
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/releases`,
      { direction: "desc" },
      max,
      enough ? (soFar) => enough(toSourceReleases(soFar)) : undefined
    );
    return toSourceReleases(releases.slice(0, max));
  }

  async testConnection(): Promise<SourceAccount> {
    if (!this.hasToken) {
      throw new Error("A Gitee personal access token is required.");
    }
    const { data } = await sourceFetch<GiteeUser>(`${this.apiRoot}/user`, {
      headers: this.headers(),
    });
    return {
      login: data.login || "",
      name: data.name ?? null,
      avatarUrl: data.avatar_url ?? null,
    };
  }

  resolveRepositoryPath(segments: string[]): SourceRepositoryPath | null {
    return resolveFlatRepositoryPath(segments);
  }
}

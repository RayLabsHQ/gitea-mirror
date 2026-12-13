import {
  getRepositoryDestination,
  isRepositoryOnConfiguredDestination,
  normalizeDestinationBaseUrl,
  normalizeDestinationProviderKind,
  type DestinationProviderKind,
  type RepositoryDestinationFields,
} from "@/lib/destination-kinds";

interface GiteaUrlConfig {
  url?: string | null;
  externalUrl?: string | null;
  provider?: string | null;
}

export function getGiteaWebBaseUrl(
  config?: GiteaUrlConfig | null
): string | null {
  const rawBaseUrl = config?.externalUrl || config?.url;
  if (!rawBaseUrl) {
    return null;
  }

  return rawBaseUrl.endsWith("/") ? rawBaseUrl.slice(0, -1) : rawBaseUrl;
}

export function buildGiteaWebUrl(
  config: GiteaUrlConfig | null | undefined,
  path: string
): string | null {
  const baseUrl = getGiteaWebBaseUrl(config);
  if (!baseUrl) {
    return null;
  }

  const normalizedPath = path.replace(/^\/+/, "");
  return normalizedPath ? `${baseUrl}/${normalizedPath}` : baseUrl;
}

/**
 * The destination a repository's mirror is on, and the web address of
 * `path` there. A row keeps the destination it was mirrored to, so after the
 * destination changes its link and icon still name the old one until it is
 * mirrored again. Links on the configured destination use its public
 * address (externalUrl).
 */
export function repositoryDestinationLink(
  repository: RepositoryDestinationFields,
  config: GiteaUrlConfig | null | undefined,
  path: string
): { provider: DestinationProviderKind; url: string | null } {
  const provider = normalizeDestinationProviderKind(config?.provider);
  const configured = { provider, url: normalizeDestinationBaseUrl(config?.url, provider) };
  if (isRepositoryOnConfiguredDestination(repository, configured)) {
    return { provider, url: buildGiteaWebUrl(config, path) };
  }
  const recorded = getRepositoryDestination(repository);
  return { provider: recorded.provider, url: buildGiteaWebUrl({ url: recorded.url }, path) };
}

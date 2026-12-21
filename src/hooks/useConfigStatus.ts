import { useCallback, useEffect, useState } from 'react';
import { useAuth } from './useAuth';
import { apiRequest } from '@/lib/utils';
import type { ConfigApiResponse, SourceApiRecord } from '@/types/config';
import {
  DEFAULT_SOURCE_PROVIDER,
  normalizeSourceProviderKind,
  normalizeSourceUrl,
  type SourceProviderKind,
} from '@/lib/source-providers/kinds';
import { normalizeStarredMaxSizeMb } from '@/lib/utils/starred-size-limit';

interface ConfigStatus {
  isGitHubConfigured: boolean;
  isLoading: boolean;
  error: string | null;
  autoMirrorStarred: boolean;
  /** Starred repositories above this many MB are left out of "Mirror All"; null means no limit. */
  starredMaxSizeMb: number | null;
  githubOwner: string;
  sources: SourceApiRecord[];
  /** Any source row exists, including tokenless public-only sources. */
  hasAnySource: boolean;
  /** The configured (primary) source kind and its normalized instance URL. */
  sourceProvider: SourceProviderKind;
  sourceUrl: string;
}

// The settings as last read, shared by every component.
let configCache: { data: ConfigApiResponse | null; timestamp: number; userId: string | null } = {
  data: null,
  timestamp: 0,
  userId: null
};

const CACHE_DURATION = 30000; // 30 seconds cache

// Mounted hooks, so invalidating the cache refreshes what is on screen
// instead of only clearing the store behind it.
const cacheSubscribers = new Set<() => void>();

// One in-flight GET shared by every mounted hook: an invalidation wakes all
// of them at once, and without this each would fire its own request.
let inFlightRequest: { userId: string; promise: Promise<ConfigApiResponse> } | null = null;

export function hasConfiguredSource(configResponse: ConfigApiResponse | null): boolean {
  return Boolean(
    configResponse?.githubConfig?.token ||
    configResponse?.githubConfig?.hasToken ||
    configResponse?.sources?.some(source => source.provider === 'github' && source.authType === 'app')
  );
}

export function fetchConfigOnce(userId: string): Promise<ConfigApiResponse> {
  if (inFlightRequest && inFlightRequest.userId === userId) {
    return inFlightRequest.promise;
  }
  const request = {
    userId,
    promise: apiRequest<ConfigApiResponse>(`/config?userId=${userId}`, { method: 'GET' })
      .then((data) => {
        // Not when the cache was invalidated meanwhile: this answer may be older than that.
        if (inFlightRequest === request) configCache = { data, timestamp: Date.now(), userId };
        return data;
      })
      .finally(() => {
        if (inFlightRequest === request) inFlightRequest = null;
      }),
  };
  inFlightRequest = request;
  return request.promise;
}

/**
 * The settings as last read for this user, however old, for the first render
 * of a page. Reading them again takes a moment, and a page that starts without
 * them would say for that moment that nothing is set up.
 */
export function getLastConfig(userId: string | undefined): ConfigApiResponse | null {
  return userId && configCache.userId === userId ? configCache.data : null;
}

/** Before the settings were read. `isLoading` tells it from having no source. */
const UNKNOWN: ConfigStatus = {
  isGitHubConfigured: false,
  isLoading: true,
  error: null,
  autoMirrorStarred: false,
  starredMaxSizeMb: null,
  githubOwner: '',
  sources: [],
  hasAnySource: false,
  sourceProvider: DEFAULT_SOURCE_PROVIDER,
  sourceUrl: normalizeSourceUrl(undefined, DEFAULT_SOURCE_PROVIDER),
};

function statusOf(config: ConfigApiResponse): ConfigStatus {
  const sources = config?.sources ?? [];
  const sourceProvider = normalizeSourceProviderKind(config?.githubConfig?.provider);
  return {
    // Tokens are never returned, only hasToken, and App sources have none,
    // so connected App sources count alongside a saved token.
    isGitHubConfigured: hasConfiguredSource(config),
    isLoading: false,
    error: null,
    autoMirrorStarred: config?.advancedOptions?.autoMirrorStarred ?? false,
    starredMaxSizeMb: normalizeStarredMaxSizeMb(config?.githubConfig?.starredMaxSizeMb),
    githubOwner: config?.githubConfig?.username ?? '',
    sources,
    hasAnySource: sources.length > 0,
    sourceProvider,
    sourceUrl: normalizeSourceUrl(config?.githubConfig?.url, sourceProvider),
  };
}

/**
 * What the settings say about the sources. It starts from the settings as last
 * read and reads them again behind that. Until they were read once,
 * `isLoading` is true and the other values mean nothing.
 */
export function useConfigStatus(): ConfigStatus {
  const { user } = useAuth();
  const [configStatus, setConfigStatus] = useState<ConfigStatus>(() => {
    const known = getLastConfig(user?.id);
    const status = known ? statusOf(known) : UNKNOWN;
    // Having no source is only said once it was just read: one may have been added since.
    return status.isGitHubConfigured || status.hasAnySource ? status : UNKNOWN;
  });

  const checkConfiguration = useCallback(async () => {
    if (!user?.id) {
      setConfigStatus({ ...UNKNOWN, isLoading: false, error: 'No user found' });
      return;
    }
    try {
      setConfigStatus(statusOf(await fetchConfigOnce(user.id)));
    } catch (error) {
      // What was known stays.
      setConfigStatus((prev) => ({
        ...prev,
        isLoading: false,
        error: error instanceof Error ? error.message : 'Failed to check configuration',
      }));
    }
  }, [user?.id]);

  useEffect(() => {
    checkConfiguration();
  }, [checkConfiguration]);

  // Re-read after invalidateConfigCache(): saving the configuration or
  // adding a public organization (which creates its tokenless source row)
  // has to reach the components already on screen, or source-dependent UI
  // like the organization card's "Public only" badge stays stale until a
  // reload.
  useEffect(() => {
    const refresh = () => {
      void checkConfiguration();
    };
    cacheSubscribers.add(refresh);
    return () => {
      cacheSubscribers.delete(refresh);
    };
  }, [checkConfiguration]);

  return configStatus;
}

// Export function to invalidate cache when config is updated. Mounted hooks
// re-fetch (through the shared in-flight request, so this costs one call).
export function invalidateConfigCache() {
  configCache = { data: null, timestamp: 0, userId: null };
  inFlightRequest = null;
  // A copy, since a refresh can subscribe or unsubscribe while this loops.
  for (const refresh of Array.from(cacheSubscribers)) {
    refresh();
  }
}

// Export function to get cached config data for other hooks
export function getCachedConfig(): ConfigApiResponse | null {
  const now = Date.now();
  const isCacheValid = configCache.data && (now - configCache.timestamp) < CACHE_DURATION;
  return isCacheValid ? configCache.data : null;
}

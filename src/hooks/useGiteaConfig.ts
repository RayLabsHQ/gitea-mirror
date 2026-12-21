import { useCallback, useEffect, useState } from 'react';
import { useAuth } from './useAuth';
import type { AdvancedOptions, ConfigApiResponse, GiteaConfig, MirrorOptions } from '@/types/config';
import { fetchConfigOnce, getCachedConfig, getLastConfig } from './useConfigStatus';

interface GiteaConfigHook {
  giteaConfig: GiteaConfig | null;
  /**
   * Advanced options from the same config payload. Exposed so callers can read
   * starredCodeOnly without a second request.
   */
  advancedOptions: AdvancedOptions | null;
  /**
   * Mirror flags in the API's reshaped form. The mirror flags are NOT present
   * on giteaConfig in this payload; use mirrorOptionsToFlags() to read them.
   */
  mirrorOptions: MirrorOptions | null;
  isLoading: boolean;
  error: string | null;
}

function configOf(config: ConfigApiResponse | null): GiteaConfigHook {
  return {
    giteaConfig: config?.giteaConfig || null,
    advancedOptions: config?.advancedOptions || null,
    mirrorOptions: config?.mirrorOptions || null,
    isLoading: false,
    error: null,
  };
}

/**
 * The destination's settings, from the same cache and request as useConfigStatus.
 */
export function useGiteaConfig(): GiteaConfigHook {
  const { user } = useAuth();
  const [giteaConfigState, setGiteaConfigState] = useState<GiteaConfigHook>(() => {
    const known = getLastConfig(user?.id);
    return known ? configOf(known) : { ...configOf(null), isLoading: true };
  });

  const fetchGiteaConfig = useCallback(async () => {
    if (!user?.id) {
      setGiteaConfigState({ ...configOf(null), error: 'User not authenticated' });
      return;
    }
    try {
      setGiteaConfigState(configOf(getCachedConfig() ?? (await fetchConfigOnce(user.id))));
    } catch (error) {
      // What was known stays.
      setGiteaConfigState((prev) => ({
        ...prev,
        isLoading: false,
        error: error instanceof Error ? error.message : 'Failed to fetch Gitea configuration',
      }));
    }
  }, [user?.id]);

  useEffect(() => {
    fetchGiteaConfig();
  }, [fetchGiteaConfig]);

  return giteaConfigState;
}

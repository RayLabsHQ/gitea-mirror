import { useEffect, useMemo, useState, useCallback, useRef } from 'react';
import { GitHubConfigForm } from './GitHubConfigForm';
import { GiteaConfigForm } from './GiteaConfigForm';
import { MirrorPlacementBar, MirrorPlacementProvider } from './MirrorPlacement';
import { MirrorNaming } from './MirrorNaming';
import { SourcesCard } from './SourcesCard';
import { GitHubMirrorSettings } from './GitHubMirrorSettings';
import { AutomationSettings } from './AutomationSettings';
import { SSOSettings } from './SSOSettings';
import { ApiKeysSettings } from './ApiKeysSettings';
import { NotificationSettings } from './NotificationSettings';
import { ImportSettingsDialog } from './ImportSettingsDialog';
import type {
  ConfigApiResponse,
  GiteaConfig,
  GitHubConfig,
  SaveConfigApiRequest,
  SaveConfigApiResponse,
  ScheduleConfig,
  DatabaseCleanupConfig,
  MirrorOptions,
  AdvancedOptions,
  NotificationConfig,
  ConfigLockState,
  SourceApiRecord,
} from '@/types/config';
import { Button } from '../ui/button';
import { useAuth } from '@/hooks/useAuth';
import { apiRequest } from '@/lib/utils';
import { Download, RefreshCw, Upload } from 'lucide-react';
import { toast } from 'sonner';
import { useTranslations } from 'use-intl';
import { Skeleton } from '@/components/ui/skeleton';
import { invalidateConfigCache } from '@/hooks/useConfigStatus';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { DropdownMenuItem } from '@/components/ui/dropdown-menu';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { ListMenu } from '@/components/list/ListToolbar';
import { useNavigation } from '@/components/layout/MainLayout';
import { withBase } from '@/lib/base-path';
import { SettingsSaver } from '@/lib/settings-saver';
import { DEFAULT_CONTAINER_IMAGE_KEEP_TAGS, DEFAULT_CONTAINER_IMAGE_LIMIT } from '@/lib/utils/container-image-settings';

type ConfigState = {
  githubConfig: GitHubConfig;
  giteaConfig: GiteaConfig;
  scheduleConfig: ScheduleConfig;
  cleanupConfig: DatabaseCleanupConfig;
  mirrorOptions: MirrorOptions;
  advancedOptions: AdvancedOptions;
  notificationConfig: NotificationConfig;
};

const CONFIG_API_PATH = withBase('/api/config');
const CONFIG_TABS = [
  { value: 'connections', label: 'tabConnections' },
  { value: 'mirroring', label: 'tabMirroring' },
  { value: 'automation', label: 'tabAutomation' },
  { value: 'notifications', label: 'tabNotifications' },
  { value: 'access', label: 'tabAccess' },
] as const;
type ConfigTab = (typeof CONFIG_TABS)[number]['value'];

/** The tab in the address, so a reload keeps it and the docs can link to one. */
function tabFromAddress(): ConfigTab {
  const wanted = typeof window === 'undefined' ? null : new URLSearchParams(window.location.search).get('tab');
  return CONFIG_TABS.find(({ value }) => value === wanted)?.value ?? 'connections';
}

const SAVE_TOAST_ID = 'config-save';

export function ConfigTabs() {
  const t = useTranslations('config.tabs');
  const tCommon = useTranslations('common');
  const [config, setConfig] = useState<ConfigState>({
    githubConfig: {
      provider: 'github',
      url: '',
      username: '',
      token: '',
      privateRepositories: true,
      mirrorStarred: false,
      starredLists: [],
      starredMaxSizeMb: null,
    },
    giteaConfig: {
      provider: 'gitea',
      url: '',
      externalUrl: '',
      username: '',
      token: '',
      organization: 'github-mirrors',
      visibility: 'public',
      starredReposOrg: 'starred',
      starredReposMode: 'dedicated-org',
      preserveOrgStructure: false,
      backupStrategy: "on-force-push",
      backupWatchBranches: "all",
      backupRetentionCount: 5,
      backupRetentionDays: 30,
      backupDirectory: 'data/repo-backups',
      blockSyncOnBackupFailure: true,
    },
    scheduleConfig: {
      enabled: false, // Don't set defaults here - will be loaded from API
      interval: 0, // Will be replaced with actual value from API
    },
    cleanupConfig: {
      enabled: false, // Don't set defaults here - will be loaded from API  
      retentionDays: 0, // Will be replaced with actual value from API
      deleteIfNotInGitHub: true,
      orphanedRepoAction: "archive",
      orphanedRepoGraceDays: 0,
      dryRun: false,
      deleteFromGitea: false,
      protectedRepos: [],
    },
    mirrorOptions: {
      mirrorReleases: false,
      mirrorContainerImages: false,
      containerImageLimit: DEFAULT_CONTAINER_IMAGE_LIMIT,
      containerImageSkipTags: [],
      containerImageKeepTags: DEFAULT_CONTAINER_IMAGE_KEEP_TAGS,
      mirrorLFS: false,
      mirrorMetadata: false,
      metadataComponents: {
        issues: false,
        pullRequests: false,
        labels: false,
        milestones: false,
        securityAdvisories: false,
        discussions: false,
        projectBoards: false,
        wiki: false,
      },
      issueState: "all",
      issueComments: true,
      issueMedia: true,
      pullRequestComments: true,
      uploads: false,
      uploadMaxSizeMb: 25,
    },
    advancedOptions: {
      skipForks: false,
      starredCodeOnly: false,
      autoMirrorStarred: false,
    },
    notificationConfig: {
      enabled: false,
      provider: "ntfy",
      notifyOnSyncError: true,
      notifyOnSyncSuccess: false,
      notifyOnNewRepo: false,
      notifyOnNewOwnRepo: true,
      notifyOnNewOrgRepo: true,
      notifyOnNewStarredRepo: true,
      notifyOnCleanup: false,
    },
  });
  const { user } = useAuth();
  const [isLoading, setIsLoading] = useState(true);
  const [tab, setTab] = useState<ConfigTab>(tabFromAddress);
  const [importOpen, setImportOpen] = useState(false);
  const { navigationKey } = useNavigation();
  // Also after a link to this page while it is open.
  useEffect(() => setTab(tabFromAddress()), [navigationKey]);
  const selectTab = (next: ConfigTab) => {
    setTab(next);
    const url = new URL(window.location.href);
    if (next === 'connections') url.searchParams.delete('tab');
    else url.searchParams.set('tab', next);
    window.history.replaceState({}, '', url);
  };
  const [isSyncing, setIsSyncing] = useState<boolean>(false);
  // Source and destination locks from the API; null until the config is loaded.
  const [locks, setLocks] = useState<ConfigLockState | null>(null);
  // Set by GITHUB_WEBHOOK_SECRET on the server, not a setting here.
  const [pushSyncEnabled, setPushSyncEnabled] = useState(false);
  // Connected sources; the source of truth for the source side of the page.
  const [sources, setSources] = useState<SourceApiRecord[]>([]);

  // The destination has edits the server does not have yet, or refused.
  const [giteaSaving, setGiteaSaving] = useState<boolean>(false);
  const [giteaSaveFailed, setGiteaSaveFailed] = useState<boolean>(false);

  // Sources are the source of truth for the source connection; the legacy
  // githubConfig check only covers APIs that predate multi-source support.
  const isSourceConnected = (): boolean => {
    if (sources.length > 0) {
      return sources.some((source) => {
        if (!source.enabled) return false;
        if (source.authType === 'app') {
          return Boolean(source.appId?.trim() && source.installationId?.trim());
        }
        return source.hasToken;
      });
    }
    const { githubConfig } = config;
    return !!(githubConfig.username.trim() && (githubConfig.token.trim() || githubConfig.hasToken));
  };

  const isGitHubConfigValid = (): boolean => {
    return isSourceConnected();
  };

  // Removed the problematic useEffect that was causing circular dependencies
  // The lastRun and nextRun should be managed by the backend and fetched via API

  const handleImportGitHubData = async () => {
    if (!user?.id) return;
    setIsSyncing(true);
    try {
      // The import reads the saved settings.
      await saver.settle();
      const result = await apiRequest<{ success: boolean; message?: string; failedOrgs?: string[]; recoveredOrgs?: number }>(
        `/sync?userId=${user.id}`,
        { method: 'POST' },
      );
      if (result.success) {
        toast.success(t('importSuccess'));
        if (result.failedOrgs && result.failedOrgs.length > 0) {
          toast.warning(
            t('orgsFailed', {
              count: result.failedOrgs.length,
              orgs: result.failedOrgs.join(', '),
            }),
          );
        }
        if (result.recoveredOrgs && result.recoveredOrgs > 0) {
          toast.success(t('orgsRecovered', { count: result.recoveredOrgs }));
        }
      } else {
        toast.error(
          t('importFailed', { message: result.message || t('unknownError') }),
        );
      }
    } catch (error) {
      toast.error(
        t('importFailed', {
          message: error instanceof Error ? error.message : String(error),
        }),
      );
    } finally {
      setIsSyncing(false);
    }
  };

  // The settings as they are on the screen, for a save that starts later.
  const configRef = useRef(config);
  configRef.current = config;

  // Every section saves through here, so a save always carries the newest
  // copy of all of them. The toast shares one id: it changes, never stacks.
  const saver = useMemo(() => new SettingsSaver<ConfigState>({
    send: async ({ edits, options, leaving }) => {
      const { notificationConfig, ...current } = { ...configRef.current, ...edits };
      const payload: SaveConfigApiRequest = {
        userId: user?.id ?? '',
        ...current,
        ...(edits.notificationConfig ? { notificationConfig } : {}),
        ...options,
      };
      const response = await fetch(CONFIG_API_PATH, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        keepalive: leaving,
      });
      const result: SaveConfigApiResponse = await response.json();
      if (!result.success) throw new Error(result.message || t('unknownError'));
    },
    onSaved: async (edits) => {
      invalidateConfigCache();
      if (edits.giteaConfig) {
        setGiteaSaveFailed(false);
        setGiteaSaving(Boolean(saver.unsaved.giteaConfig));
      }
      if (Object.keys(saver.unsaved).length === 0) {
        // A reused toast keeps what is not replaced, like the reason and Retry.
        toast.success(t('saved'), {
          id: SAVE_TOAST_ID,
          duration: 1500,
          description: undefined,
          action: undefined,
        });
      }
      if (!edits.scheduleConfig && !edits.cleanupConfig) return;
      // The server works out when the next run is.
      try {
        const updated = await apiRequest<ConfigApiResponse>(
          `/config?userId=${user?.id}`,
          { method: 'GET' },
        );
        if (!updated || updated.error) return;
        setConfig(prev => ({
          ...prev,
          scheduleConfig: updated.scheduleConfig || prev.scheduleConfig,
          cleanupConfig: updated.cleanupConfig || prev.cleanupConfig,
          ...saver.unsaved,
        }));
      } catch (error) {
        console.warn('Failed to fetch updated config after a save:', error);
      }
    },
    onFailed: (error, edits) => {
      if (edits.giteaConfig) {
        setGiteaSaveFailed(true);
        setGiteaSaving(false);
      }
      // Being edited again: that save says how it went.
      if (saver.waiting) return;
      toast.error(t('notSaved'), {
        id: SAVE_TOAST_ID,
        description: error instanceof Error ? error.message : t('unknownError'),
        duration: Infinity,
        action: {
          label: tCommon('retry'),
          onClick: (event) => {
            // Stays open to say how the retry went.
            event.preventDefault();
            void saver.flush();
          },
        },
      });
    },
  }), [user?.id]);

  const autoSaveScheduleConfig = (scheduleConfig: ScheduleConfig) => saver.edit({ scheduleConfig });
  const autoSaveCleanupConfig = (cleanupConfig: DatabaseCleanupConfig) => saver.edit({ cleanupConfig });
  const autoSaveMirrorOptions = async (mirrorOptions: MirrorOptions) => saver.edit({ mirrorOptions });
  const autoSaveAdvancedOptions = async (advancedOptions: AdvancedOptions) => saver.edit({ advancedOptions });
  const autoSaveNotificationConfig = (notificationConfig: NotificationConfig) => saver.edit({ notificationConfig });
  const autoSaveGitHubConfig = async (
    githubConfig: GitHubConfig,
    options: { confirmSourceChange?: boolean } = {},
  ) => saver.edit({ githubConfig }, options);
  const autoSaveGiteaConfig = async (
    giteaConfig: GiteaConfig,
    options: { confirmDestinationChange?: boolean } = {},
  ) => {
    setGiteaSaving(true);
    saver.edit({ giteaConfig }, options);
  };

  // An edit made just before leaving is sent on the way out.
  useEffect(() => {
    const onLeave = () => {
      if (document.visibilityState === 'hidden' && saver.waiting) void saver.flush({ leaving: true });
    };
    const onPageHide = () => {
      if (saver.waiting) void saver.flush({ leaving: true });
    };
    document.addEventListener('visibilitychange', onLeave);
    window.addEventListener('pagehide', onPageHide);
    return () => {
      document.removeEventListener('visibilitychange', onLeave);
      window.removeEventListener('pagehide', onPageHide);
      if (saver.waiting) void saver.flush();
    };
  }, [saver]);

  // Loads (or reloads) the config: fills the forms, locks and the sources
  // list. SourcesCard calls this after every source mutation; only the
  // initial load shows the page skeleton.
  const loadConfig = useCallback(async () => {
    if (!user?.id) return;

    try {
      await saver.settle();
      const response = await apiRequest<ConfigApiResponse>(
        `/config?userId=${user.id}`,
        { method: 'GET' },
      );
      if (response && !response.error) {
        setLocks(response.locks ?? null);
        setPushSyncEnabled(response.pushSync?.enabled ?? false);
        setSources(response.sources ?? []);
        setConfig(prev => ({
          githubConfig: {
            ...prev.githubConfig,
            ...response.githubConfig, // Merge so a response without provider keeps the default
          },
          giteaConfig:
            response.giteaConfig || prev.giteaConfig,
          scheduleConfig:
            response.scheduleConfig || prev.scheduleConfig,
          cleanupConfig: {
            ...prev.cleanupConfig,
            ...response.cleanupConfig, // Merge to preserve all fields
          },
          mirrorOptions: {
            ...prev.mirrorOptions,
            ...response.mirrorOptions, // Merge to preserve all fields including new mirrorLFS
          },
          advancedOptions:
            response.advancedOptions || prev.advancedOptions,
          notificationConfig: {
            ...prev.notificationConfig,
            ...(response as any).notificationConfig, // Merge so a row saved before a switch existed keeps its default
          },
          ...saver.unsaved,
        }));

      }
    } catch (error) {
      console.warn(
        'Could not fetch configuration, using defaults:',
        error,
      );
    }
  }, [user?.id, saver]);

  useEffect(() => {
    if (!user?.id) return;

    setIsLoading(true);
    loadConfig().finally(() => setIsLoading(false));
  }, [loadConfig]); // Only depend on user.id, not the entire user object

  function ConfigCardSkeleton() {
    return (
      <div className="space-y-6">
        <div className="flex items-center gap-2">
          <Skeleton className="h-10 flex-1" />
          <Skeleton className="h-10 w-10" />
        </div>

        {/* Content section - Grid layout */}
        <div className="space-y-4">
          {/* GitHub & Gitea connections - Side by side */}
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <div className="border rounded-lg p-4">
              <div className="flex justify-between items-center mb-4">
                <Skeleton className="h-6 w-40" />
                <Skeleton className="h-9 w-32" />
              </div>
              <div className="space-y-4">
                <Skeleton className="h-20 w-full" />
                <Skeleton className="h-20 w-full" />
                <Skeleton className="h-1 w-full" />
                <Skeleton className="h-32 w-full" />
                <Skeleton className="h-48 w-full" />
                <Skeleton className="h-32 w-full" />
              </div>
            </div>
            <div className="border rounded-lg p-4">
              <div className="flex justify-between items-center mb-4">
                <Skeleton className="h-6 w-40" />
                <Skeleton className="h-9 w-32" />
              </div>
              <div className="space-y-4">
                <Skeleton className="h-20 w-full" />
                <Skeleton className="h-20 w-full" />
                <Skeleton className="h-20 w-full" />
                <Skeleton className="h-64 w-full" />
              </div>
            </div>
          </div>

          {/* Automation & Maintenance - Full width */}
          <div className="border rounded-lg p-4">
            <Skeleton className="h-8 w-48 mb-4" />
            <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
              <div className="space-y-4">
                <Skeleton className="h-6 w-40" />
                <Skeleton className="h-16 w-full" />
                <Skeleton className="h-24 w-full" />
              </div>
              <div className="space-y-4">
                <Skeleton className="h-6 w-40" />
                <Skeleton className="h-16 w-full" />
                <Skeleton className="h-24 w-full" />
              </div>
            </div>
          </div>
        </div>
      </div>
    );
  }

  const githubFormProps = {
    config: config.githubConfig,
    setConfig: (update: React.SetStateAction<typeof config.githubConfig>) =>
      setConfig(prev => ({
        ...prev,
        githubConfig:
          typeof update === 'function'
            ? update(prev.githubConfig)
            : update,
      })),
    mirrorOptions: config.mirrorOptions,
    setMirrorOptions: (update: React.SetStateAction<typeof config.mirrorOptions>) =>
      setConfig(prev => ({
        ...prev,
        mirrorOptions:
          typeof update === 'function'
            ? update(prev.mirrorOptions)
            : update,
      })),
    scheduleEnabled: Boolean(config.scheduleConfig?.enabled),
    advancedOptions: config.advancedOptions,
    setAdvancedOptions: (update: React.SetStateAction<typeof config.advancedOptions>) =>
      setConfig(prev => ({
        ...prev,
        advancedOptions:
          typeof update === 'function'
            ? update(prev.advancedOptions)
            : update,
      })),
    giteaConfig: config.giteaConfig,
    setGiteaConfig: (update: React.SetStateAction<typeof config.giteaConfig>) =>
      setConfig(prev => ({
        ...prev,
        giteaConfig:
          typeof update === 'function'
            ? update(prev.giteaConfig)
            : update,
      })),
    onAutoSave: autoSaveGitHubConfig,
    onMirrorOptionsAutoSave: autoSaveMirrorOptions,
    onAdvancedOptionsAutoSave: autoSaveAdvancedOptions,
    onGiteaAutoSave: autoSaveGiteaConfig,
    sourceLock: locks?.source,
  };
  const giteaFormProps = {
    config: config.giteaConfig,
    setConfig: (update: React.SetStateAction<typeof config.giteaConfig>) =>
      setConfig(prev => ({
        ...prev,
        giteaConfig:
          typeof update === 'function'
            ? update(prev.giteaConfig)
            : update,
      })),
    onAutoSave: autoSaveGiteaConfig,
    githubUsername: config.githubConfig.username,
    destinationLock: locks?.destination,
  };

  // Mirror Content: what travels with the code.
  const mirrorContent = (
    <GitHubMirrorSettings
      part="content"
      githubConfig={config.githubConfig}
      sources={sources}
      destinationProvider={config.giteaConfig.provider}
      mirrorOptions={config.mirrorOptions}
      advancedOptions={config.advancedOptions}
      onGitHubConfigChange={newConfig => {
        setConfig(prev => ({ ...prev, githubConfig: newConfig }));
        autoSaveGitHubConfig(newConfig);
      }}
      onMirrorOptionsChange={newOptions => {
        setConfig(prev => ({ ...prev, mirrorOptions: newOptions }));
        autoSaveMirrorOptions(newOptions);
      }}
      onAdvancedOptionsChange={newOptions => {
        setConfig(prev => ({ ...prev, advancedOptions: newOptions }));
        autoSaveAdvancedOptions(newOptions);
      }}
    />
  );

  // Every enabled source is imported, so the button names none of them.
  const importButton = (
    <Button
      type="button"
      size="sm"
      onClick={handleImportGitHubData}
      disabled={isSyncing || !isGitHubConfigValid()}
      title={
        !isGitHubConfigValid()
          ? t('importConnectFirst')
          : isSyncing
          ? t('importInProgress')
          : t('importTooltip')
      }
    >
      <RefreshCw className={`mr-1.5 h-3.5 w-3.5${isSyncing ? ' animate-spin' : ''}`} />
      {isSyncing ? tCommon('importing') : t('importRepos')}
    </Button>
  );

  return isLoading ? (
    <div className="space-y-6">
      <ConfigCardSkeleton />
    </div>
  ) : (
    <MirrorPlacementProvider
      isSaving={giteaSaving}
      saveFailed={giteaSaveFailed}
      refreshKey={[
        config.giteaConfig.mirrorStrategy,
        config.giteaConfig.ownReposInOrg,
        config.giteaConfig.organization,
        config.giteaConfig.personalReposOrg,
        config.giteaConfig.starredReposOrg,
        config.giteaConfig.starredReposMode,
        config.giteaConfig.preserveOrgStructure,
      ].join("|")}
    >
    <div className="space-y-6">
      <h1 className="sr-only">{t('title')}</h1>
      <Tabs value={tab} onValueChange={(next) => selectTab(next as ConfigTab)} className="space-y-4">
        <div className="flex items-center gap-2">
          {/* The names do not fit side by side on a phone in every language. */}
          <Select value={tab} onValueChange={(next) => selectTab(next as ConfigTab)}>
            <SelectTrigger className="h-10 min-w-0 flex-1 md:hidden" aria-label={t('title')}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {CONFIG_TABS.map(({ value, label }) => (
                <SelectItem key={value} value={value}>{t(label)}</SelectItem>
              ))}
            </SelectContent>
          </Select>
          <TabsList className="hidden h-10 min-w-0 flex-1 md:flex">
            {CONFIG_TABS.map(({ value, label }) => (
              <TabsTrigger key={value} value={value} className="h-8 flex-1 cursor-pointer">
                {t(label)}
              </TabsTrigger>
            ))}
          </TabsList>
          <ListMenu>
            <DropdownMenuItem onSelect={() => setImportOpen(true)}>
              <Upload className="mr-2 h-4 w-4" />
              {t('importSettings')}
            </DropdownMenuItem>
            {/* A JSON copy of the settings without tokens (#587). */}
            <DropdownMenuItem asChild>
              <a href={withBase('/api/config/export')} download title={t('exportTooltip')}>
                <Download className="mr-2 h-4 w-4" />
                {t('exportSettings')}
              </a>
            </DropdownMenuItem>
          </ListMenu>
        </div>

        <TabsContent value="connections" className="space-y-6">
          {/* Side by side the destination card sets the height: a short source
              list does not leave a step beside it, and a long one scrolls. */}
          <div className="grid grid-cols-1 gap-6 md:grid-cols-2 md:items-start">
            <SourcesCard
              matchHeight
              sources={sources}
              onRefresh={loadConfig}
              // A Git URL source has nothing to list, so it gives the import nothing to do.
              importAction={sources.some(source => source.provider !== 'git') ? importButton : undefined}
            />
            <GiteaConfigForm {...giteaFormProps} part="connection" />
          </div>
        </TabsContent>

        <TabsContent value="mirroring" className="space-y-6">
          {/* What is mirrored on the left, where it goes on the right. */}
          <div className="grid grid-cols-1 gap-6 md:grid-cols-2 md:items-start">
            <div className="flex flex-col gap-6">
              <GitHubConfigForm {...githubFormProps} part="selection" />
              {mirrorContent}
            </div>
            <GiteaConfigForm
              {...giteaFormProps}
              part="organization"
              naming={
                <MirrorNaming
                  githubConfig={config.githubConfig}
                  destinationProvider={config.giteaConfig.provider}
                  onChange={(githubConfig) => {
                    setConfig(prev => ({ ...prev, githubConfig }));
                    autoSaveGitHubConfig(githubConfig);
                  }}
                />
              }
            />
          </div>
        </TabsContent>

        <TabsContent value="automation" className="space-y-4">
          <AutomationSettings
            scheduleConfig={config.scheduleConfig}
            cleanupConfig={config.cleanupConfig}
            onScheduleChange={(newConfig) => {
              setConfig(prev => ({ ...prev, scheduleConfig: newConfig }));
              autoSaveScheduleConfig(newConfig);
            }}
            onCleanupChange={(newConfig) => {
              setConfig(prev => ({ ...prev, cleanupConfig: newConfig }));
              autoSaveCleanupConfig(newConfig);
            }}
            onCleanupRunRecorded={({ lastRun, nextRun }) => {
              invalidateConfigCache();
              setConfig(prev => ({
                ...prev,
                cleanupConfig: { ...prev.cleanupConfig, lastRun, nextRun },
              }));
            }}
            protectionCard={<GitHubConfigForm {...githubFormProps} part="protection" />}
            pushSyncEnabled={pushSyncEnabled}
          />
        </TabsContent>

        <TabsContent value="notifications" className="space-y-4">
          <NotificationSettings
            notificationConfig={config.notificationConfig}
            onNotificationChange={(newConfig) => {
              setConfig(prev => ({ ...prev, notificationConfig: newConfig }));
              autoSaveNotificationConfig(newConfig);
            }}
          />
        </TabsContent>

        <TabsContent value="access" className="space-y-4">
          <SSOSettings />
          <ApiKeysSettings />
        </TabsContent>
      </Tabs>
      <ImportSettingsDialog
        open={importOpen}
        onOpenChange={setImportOpen}
        onImported={async () => {
          invalidateConfigCache();
          saver.discard();
          setGiteaSaving(false);
          setGiteaSaveFailed(false);
          toast.dismiss(SAVE_TOAST_ID);
          await loadConfig();
        }}
      />
      <MirrorPlacementBar />
    </div>
    </MirrorPlacementProvider>
  );
}

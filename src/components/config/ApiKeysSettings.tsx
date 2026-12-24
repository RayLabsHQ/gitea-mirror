import { useCallback, useEffect, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Skeleton } from '@/components/ui/skeleton';
import { Badge } from '@/components/ui/badge';
import { toast } from 'sonner';
import { useTranslations } from 'use-intl';
import { Check, Copy, Info, Key, Loader2, Plus, Trash2 } from 'lucide-react';
import { authClient } from '@/lib/auth-client';
import { cn, formatDateShort, formatLastSyncTime } from '@/lib/utils';
import {
  API_KEY_ACCESS_OPTIONS,
  API_KEY_EXPIRY_OPTIONS,
  API_KEY_HEADER,
  API_KEY_NAME_MAX_LENGTH,
  accessToKeyMetadata,
  expiryOptionToSeconds,
  isKeyExpired,
  keyAccessFromMetadata,
  keyExpiry,
  maskKeyStart,
  normalizeKeyName,
  type ApiKeyAccess,
  type ApiKeyExpiryOption,
} from '@/lib/api-keys';

const DOCS_URL = 'https://gitea-mirror.raylabs.io/docs/api/';

/** The subset of the plugin's key record the list needs. The secret never comes back. */
interface ApiKeyRow {
  id: string;
  name: string | null;
  start: string | null;
  createdAt: string | Date;
  lastRequest: string | Date | null;
  expiresAt: string | Date | null;
  enabled: boolean;
  metadata?: unknown;
}

function toRows(data: unknown): ApiKeyRow[] {
  // 1.7 returns { apiKeys, total }; older builds returned the bare array.
  const list = Array.isArray(data)
    ? data
    : data && typeof data === 'object' && Array.isArray((data as { apiKeys?: unknown }).apiKeys)
      ? (data as { apiKeys: unknown[] }).apiKeys
      : [];
  return list
    .map((item) => item as ApiKeyRow)
    .filter((item) => item && typeof item.id === 'string')
    .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
}

function errorMessage(error: unknown, fallback: string): string {
  if (error && typeof error === 'object') {
    const message = (error as { message?: unknown }).message;
    if (typeof message === 'string' && message.trim()) return message;
  }
  return fallback;
}

/**
 * Personal API keys for scripts and CI (issue #314). Keys belong to the
 * signed-in user and carry the same rights as their session, unless made
 * read only. The secret is shown once, right after creation, and only its
 * first characters are stored afterwards.
 */
export function ApiKeysSettings() {
  const t = useTranslations('config.apiKeys');
  const tCommon = useTranslations('common');
  const [keys, setKeys] = useState<ApiKeyRow[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [dialogOpen, setDialogOpen] = useState(false);
  const [name, setName] = useState('');
  const [expiry, setExpiry] = useState<ApiKeyExpiryOption>('never');
  const [access, setAccess] = useState<ApiKeyAccess>('full');
  const [nameError, setNameError] = useState<'empty' | 'tooLong' | null>(null);
  const [isCreating, setIsCreating] = useState(false);
  const [createdKey, setCreatedKey] = useState<{ name: string; secret: string } | null>(null);
  const [copied, setCopied] = useState(false);

  const [pendingRevokeId, setPendingRevokeId] = useState<string | null>(null);
  const [revokingId, setRevokingId] = useState<string | null>(null);

  const loadKeys = useCallback(async () => {
    try {
      const result = await authClient.apiKey.list();
      if (result.error) {
        setLoadError(errorMessage(result.error, t('loadFailed')));
        return;
      }
      setKeys(toRows(result.data));
      setLoadError(null);
    } catch (error) {
      setLoadError(errorMessage(error, t('loadFailed')));
    } finally {
      setIsLoading(false);
    }
  }, [t]);

  useEffect(() => {
    void loadKeys();
  }, [loadKeys]);

  const resetDialog = () => {
    setName('');
    setExpiry('never');
    setAccess('full');
    setNameError(null);
    setCreatedKey(null);
    setCopied(false);
  };

  const handleDialogChange = (open: boolean) => {
    if (!open && isCreating) return;
    setDialogOpen(open);
    if (!open) resetDialog();
  };

  const handleCreate = async (event: React.FormEvent) => {
    event.preventDefault();
    const normalized = normalizeKeyName(name);
    if (normalized.error) {
      setNameError(normalized.error);
      return;
    }
    setNameError(null);
    setIsCreating(true);
    try {
      const expiresIn = expiryOptionToSeconds(expiry);
      const metadata = accessToKeyMetadata(access);
      const result = await authClient.apiKey.create({
        name: normalized.value,
        ...(expiresIn !== undefined ? { expiresIn } : {}),
        ...(metadata ? { metadata } : {}),
      });
      if (result.error || !result.data?.key) {
        toast.error(errorMessage(result.error, t('createFailed')));
        return;
      }
      setCreatedKey({ name: normalized.value, secret: result.data.key });
      toast.success(t('created'));
      await loadKeys();
    } catch (error) {
      toast.error(errorMessage(error, t('createFailed')));
    } finally {
      setIsCreating(false);
    }
  };

  const handleCopy = async () => {
    if (!createdKey) return;
    try {
      await navigator.clipboard.writeText(createdKey.secret);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      toast.error(t('copyFailed'));
    }
  };

  const handleRevoke = async (id: string) => {
    setRevokingId(id);
    try {
      const result = await authClient.apiKey.delete({ keyId: id });
      if (result.error) {
        toast.error(errorMessage(result.error, t('revokeFailed')));
        return;
      }
      setKeys((current) => current.filter((row) => row.id !== id));
      toast.success(t('revoked'));
    } catch (error) {
      toast.error(errorMessage(error, t('revokeFailed')));
    } finally {
      setRevokingId(null);
      setPendingRevokeId(null);
    }
  };

  return (
    <div className="flex flex-col overflow-hidden rounded-xl border border-border bg-card">
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2 px-6 py-3">
        <div className="flex items-center gap-3">
          <Key className="h-5 w-5 shrink-0 text-muted-foreground" />
          <h3 className="text-base font-semibold">{t('title')}</h3>
        </div>
        <Dialog open={dialogOpen} onOpenChange={handleDialogChange}>
          <Button
            size="sm"
            onClick={() => setDialogOpen(true)}
          >
            <Plus className="h-4 w-4" />
            {t('createKey')}
          </Button>
          <DialogContent className="max-w-lg">
            {createdKey ? (
              <>
                <DialogHeader>
                  <DialogTitle>{t('keyCreated')}</DialogTitle>
                  <DialogDescription>
                    {t.rich('keyCreatedDescription', {
                      name: createdKey.name,
                      strong: (chunks) => <span className="font-medium text-foreground">{chunks}</span>,
                    })}
                  </DialogDescription>
                </DialogHeader>
                <div className="flex items-stretch gap-2">
                  <code
                    className="min-w-0 flex-1 select-all break-all rounded-md border border-border bg-muted px-3 py-2 font-mono text-xs leading-5"
                    data-testid="api-key-secret"
                  >
                    {createdKey.secret}
                  </code>
                  <Button type="button" variant="outline" size="sm" className="h-auto" onClick={handleCopy}>
                    {copied ? <Check className="h-4 w-4" /> : <Copy className="h-4 w-4" />}
                    {copied ? tCommon('copied') : tCommon('copy')}
                  </Button>
                </div>
                <p className="text-xs text-muted-foreground">
                  {t.rich('keyCreatedHeader', {
                    header: API_KEY_HEADER,
                    code: (chunks) => <code className="font-mono">{chunks}</code>,
                  })}
                </p>
                <DialogFooter>
                  <Button type="button" onClick={() => handleDialogChange(false)}>
                    {tCommon('done')}
                  </Button>
                </DialogFooter>
              </>
            ) : (
              <form onSubmit={handleCreate} className="flex flex-col gap-4">
                <DialogHeader>
                  <DialogTitle>{t('createTitle')}</DialogTitle>
                  <DialogDescription>{t('createDescription')}</DialogDescription>
                </DialogHeader>
                <div className="space-y-2">
                  <Label htmlFor="api-key-name">{tCommon('name')}</Label>
                  <Input
                    id="api-key-name"
                    value={name}
                    maxLength={API_KEY_NAME_MAX_LENGTH}
                    placeholder={t('namePlaceholder')}
                    autoComplete="off"
                    onChange={(event) => {
                      setName(event.target.value);
                      if (nameError) setNameError(null);
                    }}
                  />
                  {nameError ? (
                    <p className="text-xs text-destructive">
                      {nameError === 'empty'
                        ? t('nameEmpty')
                        : t('nameTooLong', { max: API_KEY_NAME_MAX_LENGTH })}
                    </p>
                  ) : (
                    <p className="text-xs text-muted-foreground">{t('nameHelp')}</p>
                  )}
                </div>
                <div className="space-y-2">
                  <Label htmlFor="api-key-expiry">{t('expires')}</Label>
                  <Select value={expiry} onValueChange={(value) => setExpiry(value as ApiKeyExpiryOption)}>
                    <SelectTrigger id="api-key-expiry" className="w-full">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {API_KEY_EXPIRY_OPTIONS.map((option) => (
                        <SelectItem key={option.value} value={option.value}>
                          {t(`expiryOption.${option.value}`)}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
                <div className="space-y-2">
                  <Label htmlFor="api-key-access">{t('access')}</Label>
                  <Select value={access} onValueChange={(value) => setAccess(value as ApiKeyAccess)}>
                    <SelectTrigger id="api-key-access" className="w-full">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {API_KEY_ACCESS_OPTIONS.map((option) => (
                        <SelectItem key={option} value={option}>
                          {t(`accessOption.${option}`)}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                  <p className="text-xs text-muted-foreground">{t(`accessDescription.${access}`)}</p>
                </div>
                <DialogFooter>
                  <Button type="button" variant="outline" onClick={() => handleDialogChange(false)} disabled={isCreating}>
                    {tCommon('cancel')}
                  </Button>
                  <Button type="submit" disabled={isCreating}>
                    {isCreating && <Loader2 className="h-4 w-4 animate-spin" />}
                    {t('createKey')}
                  </Button>
                </DialogFooter>
              </form>
            )}
          </DialogContent>
        </Dialog>
      </div>
      <div className="border-t border-border" />

      <div className="flex-1 p-6">
        {isLoading ? (
          <div className="space-y-3">
            <Skeleton className="h-10 w-full" />
            <Skeleton className="h-10 w-full" />
          </div>
        ) : loadError ? (
          <div className="flex flex-col items-start gap-3 text-sm">
            <p className="text-muted-foreground">{loadError}</p>
            <Button type="button" variant="outline" size="sm" onClick={() => void loadKeys()}>
              {t('tryAgain')}
            </Button>
          </div>
        ) : keys.length === 0 ? (
          <div className="flex flex-col items-center justify-center gap-2 py-8 text-center">
            <Key className="h-8 w-8 text-muted-foreground/40" />
            <p className="text-sm font-medium">{t('emptyTitle')}</p>
            <p className="max-w-sm text-sm text-muted-foreground">{t('emptyDescription')}</p>
          </div>
        ) : (
          <div className="divide-y divide-border">
            <div className="hidden pb-2 text-xs font-medium uppercase tracking-wider text-muted-foreground sm:grid sm:grid-cols-[minmax(0,1.6fr)_minmax(0,1fr)_minmax(0,1fr)_minmax(0,1fr)_5.5rem] sm:gap-4">
              <span>{t('columnKey')}</span>
              <span>{t('columnCreated')}</span>
              <span>{t('columnLastUsed')}</span>
              <span>{t('expires')}</span>
              <span className="sr-only">{tCommon('actions')}</span>
            </div>
            {keys.map((row) => {
              const expired = isKeyExpired(row.expiresAt);
              const inactive = expired || row.enabled === false;
              const isPending = pendingRevokeId === row.id;
              const isRevoking = revokingId === row.id;
              const readOnly = keyAccessFromMetadata(row.metadata) === 'read';
              const expiry = keyExpiry(row.expiresAt);
              // The column headings label these on wide screens; on phones each line names itself.
              const mobileLabel = (chunks: React.ReactNode) => <span className="sm:hidden">{chunks}</span>;
              return (
                <div
                  key={row.id}
                  data-testid="api-key-row"
                  className="flex flex-col gap-2 py-3 sm:grid sm:grid-cols-[minmax(0,1.6fr)_minmax(0,1fr)_minmax(0,1fr)_minmax(0,1fr)_5.5rem] sm:items-center sm:gap-4"
                >
                  <div className="min-w-0">
                    <div className="flex min-w-0 items-center gap-2">
                      <p className={cn('truncate text-sm font-medium', inactive && 'text-muted-foreground')}>
                        {row.name || t('unnamedKey')}
                      </p>
                      {readOnly && (
                        <Badge variant="outline" className="h-4 shrink-0 px-2 text-[10px]">
                          {t('accessOption.read')}
                        </Badge>
                      )}
                    </div>
                    <p className="truncate font-mono text-xs text-muted-foreground">{maskKeyStart(row.start)}</p>
                  </div>
                  <p className="text-xs text-muted-foreground sm:text-sm">
                    {t.rich('rowCreated', {
                      date: formatDateShort(row.createdAt) ?? tCommon('unknown'),
                      label: mobileLabel,
                    })}
                  </p>
                  <p className="text-xs text-muted-foreground sm:text-sm">
                    {t.rich('rowLastUsed', {
                      date: row.lastRequest ? formatLastSyncTime(row.lastRequest) : t('neverUsed'),
                      label: mobileLabel,
                    })}
                  </p>
                  <p className={cn('text-xs sm:text-sm', expired ? 'text-destructive' : 'text-muted-foreground')}>
                    {t.rich('rowExpires', {
                      expiry:
                        expiry.kind === 'inDays'
                          ? t('expiry.inDays', { days: expiry.days })
                          : t(`expiry.${expiry.kind}`),
                      label: mobileLabel,
                    })}
                  </p>
                  <div className="flex items-center justify-end gap-1">
                    {isPending ? (
                      <>
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          onClick={() => setPendingRevokeId(null)}
                          disabled={isRevoking}
                        >
                          {tCommon('cancel')}
                        </Button>
                        <Button
                          type="button"
                          variant="destructive"
                          size="sm"
                          onClick={() => void handleRevoke(row.id)}
                          disabled={isRevoking}
                        >
                          {isRevoking ? <Loader2 className="h-4 w-4 animate-spin" /> : t('revoke')}
                        </Button>
                      </>
                    ) : (
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon"
                        className="text-muted-foreground hover:text-destructive"
                        aria-label={row.name ? t('revokeNamed', { name: row.name }) : t('revokeUnnamed')}
                        onClick={() => setPendingRevokeId(row.id)}
                      >
                        <Trash2 className="h-4 w-4" />
                      </Button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      <div className="border-t border-border" />
      <div className="flex items-center gap-2 px-6 py-3.5 text-xs text-muted-foreground/70">
        <Info className="h-3.5 w-3.5" />
        <span>
          {t.rich('footer', {
            header: API_KEY_HEADER,
            code: (chunks) => <code className="font-mono">{chunks}</code>,
            link: (chunks) => (
              <a href={DOCS_URL} target="_blank" rel="noreferrer" className="underline underline-offset-2 hover:text-foreground">
                {chunks}
              </a>
            ),
          })}
        </span>
      </div>
    </div>
  );
}

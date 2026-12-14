import { useState, useEffect } from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Switch } from '@/components/ui/switch';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from '@/components/ui/dialog';
import { API_BASE, apiRequest, showErrorToast } from '@/lib/utils';
import { toast } from 'sonner';
import { useTranslations } from 'use-intl';
import { Plus, Trash2, Loader2, AlertCircle, Info, KeyRound, Shield, ShieldCheck, Edit2 } from 'lucide-react';
import { Skeleton } from '../ui/skeleton';
import { Badge } from '../ui/badge';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { Textarea } from '@/components/ui/textarea';
import { MultiSelect } from '@/components/ui/multi-select';
import { withBase } from '@/lib/base-path';
import { SwitchRow } from './settings-ui';
import { domainIsIssuerHost } from '@/lib/sso/domain-check';

function isTrustedIssuer(issuer: string, allowedHosts: string[]): boolean {
  try {
    const url = new URL(issuer);
    return allowedHosts.some(host => url.hostname === host || url.hostname.endsWith(`.${host}`));
  } catch {
    return false; // Return false if the URL is invalid
  }
}
interface SSOProvider {
  id: string;
  issuer: string;
  domain: string;
  providerId: string;
  organizationId?: string;
  oidcConfig?: {
    clientId: string;
    clientSecret: string;
    authorizationEndpoint: string;
    tokenEndpoint: string;
    jwksEndpoint?: string;
    userInfoEndpoint?: string;
    discoveryEndpoint?: string;
    scopes?: string[];
    pkce?: boolean;
  };
  samlConfig?: {
    entryPoint: string;
    cert: string;
    callbackUrl?: string;
    audience?: string;
    wantAssertionsSigned?: boolean;
    signatureAlgorithm?: string;
    digestAlgorithm?: string;
    identifierFormat?: string;
  };
  mapping?: {
    id: string;
    email: string;
    emailVerified?: string;
    name?: string;
    image?: string;
    firstName?: string;
    lastName?: string;
  };
  // False for a provider another account added before only the owner could
  // manage providers: nobody can sign in with it until the owner saves it.
  domainVerified?: boolean;
  createdAt: string;
  updatedAt: string;
}

export function SSOSettings() {
  const t = useTranslations('config.sso');
  const tCommon = useTranslations('common');
  const [providers, setProviders] = useState<SSOProvider[]>([]);
  // Only the instance owner (the first account) can see and manage
  // providers; everyone else gets a 403 from the API.
  const [canManageProviders, setCanManageProviders] = useState(true);
  const [isLoading, setIsLoading] = useState(true);
  const [showProviderDialog, setShowProviderDialog] = useState(false);
  const [addingProvider, setAddingProvider] = useState(false);
  const [isDiscovering, setIsDiscovering] = useState(false);
  const [emailPasswordEnabled, setEmailPasswordEnabled] = useState(true);
  const [passwordLoginLockoutFallback, setPasswordLoginLockoutFallback] = useState(false);
  const [headerAuthEnabled, setHeaderAuthEnabled] = useState(false);
  const [editingProvider, setEditingProvider] = useState<SSOProvider | null>(null);

  // Form states for new provider
  const [providerType, setProviderType] = useState<'oidc' | 'saml'>('oidc');
  const [providerForm, setProviderForm] = useState({
    // Common fields
    issuer: '',
    domain: '',
    providerId: '',
    organizationId: '',
    // OIDC fields
    clientId: '',
    clientSecret: '',
    authorizationEndpoint: '',
    tokenEndpoint: '',
    jwksEndpoint: '',
    userInfoEndpoint: '',
    discoveryEndpoint: '',
    scopes: ['openid', 'email', 'profile'] as string[],
    pkce: true,
    // SAML fields
    entryPoint: '',
    cert: '',
    callbackUrl: '',
    audience: '',
    wantAssertionsSigned: true,
    signatureAlgorithm: 'sha256',
    digestAlgorithm: 'sha256',
    identifierFormat: 'urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress',
  });
  const appOrigin = typeof window !== 'undefined' ? window.location.origin : '';
  const buildAbsoluteAppUrl = (path: string) =>
    appOrigin ? new URL(withBase(path), appOrigin).toString() : withBase(path);



  useEffect(() => {
    loadData();
  }, []);

  const applyAuthMethods = (methods: {
    emailPassword?: boolean;
    passwordLoginPolicy?: { keptEnabledForSafety?: boolean };
  }) => {
    setEmailPasswordEnabled(methods.emailPassword !== false);
    setPasswordLoginLockoutFallback(methods.passwordLoginPolicy?.keptEnabledForSafety === true);
  };

  const refreshAuthMethods = async () => {
    try {
      const methods = await apiRequest<{
        emailPassword?: boolean;
        passwordLoginPolicy?: { keptEnabledForSafety?: boolean };
      }>('/auth/methods');
      applyAuthMethods(methods);
    } catch {
      // Keep the last known state if the refresh fails.
    }
  };

  const loadData = async () => {
    setIsLoading(true);
    try {
      const [providersRes, headerAuthStatus, authMethods] = await Promise.all([
        fetch(`${API_BASE}/sso/providers`, { headers: { 'Content-Type': 'application/json' } }),
        apiRequest<{ enabled: boolean }>('/auth/header-status').catch(() => ({ enabled: false })),
        apiRequest<{
          emailPassword?: boolean;
          passwordLoginPolicy?: { keptEnabledForSafety?: boolean };
        }>('/auth/methods').catch(() => ({ emailPassword: true })),
      ]);

      if (providersRes.status === 403) {
        setCanManageProviders(false);
        setProviders([]);
      } else if (!providersRes.ok) {
        throw new Error(t('loadFailed', { status: String(providersRes.status) }));
      } else {
        const body = (await providersRes.json()) as SSOProvider[] | { providers: SSOProvider[] };
        setCanManageProviders(true);
        setProviders(Array.isArray(body) ? body : body?.providers || []);
      }
      setHeaderAuthEnabled(headerAuthStatus.enabled);
      applyAuthMethods(authMethods);
    } catch (error) {
      showErrorToast(error, toast);
    } finally {
      setIsLoading(false);
    }
  };

  const discoverOIDC = async () => {
    if (!providerForm.issuer) {
      toast.error(t('issuerRequired'));
      return;
    }

    setIsDiscovering(true);
    try {
      const discovered = await apiRequest<any>('/sso/discover', {
        method: 'POST',
        data: { issuer: providerForm.issuer },
      });

      setProviderForm(prev => ({
        ...prev,
        authorizationEndpoint: discovered.authorizationEndpoint || '',
        tokenEndpoint: discovered.tokenEndpoint || '',
        jwksEndpoint: discovered.jwksEndpoint || '',
        userInfoEndpoint: discovered.userInfoEndpoint || '',
        discoveryEndpoint: discovered.discoveryEndpoint || `${providerForm.issuer}/.well-known/openid-configuration`,
      }));

      toast.success(t('discovered'));
    } catch (error) {
      showErrorToast(error, toast);
    } finally {
      setIsDiscovering(false);
    }
  };

  const createProvider = async () => {
    setAddingProvider(true);
    try {
      const requestData: any = {
        providerId: providerForm.providerId,
        issuer: providerForm.issuer,
        domain: providerForm.domain,
        organizationId: providerForm.organizationId || undefined,
        providerType,
      };

      if (providerType === 'oidc') {
        requestData.clientId = providerForm.clientId;
        requestData.clientSecret = providerForm.clientSecret;
        requestData.authorizationEndpoint = providerForm.authorizationEndpoint;
        requestData.tokenEndpoint = providerForm.tokenEndpoint;
        requestData.jwksEndpoint = providerForm.jwksEndpoint;
        requestData.userInfoEndpoint = providerForm.userInfoEndpoint;
        requestData.discoveryEndpoint = providerForm.discoveryEndpoint;
        requestData.scopes = providerForm.scopes;
        requestData.pkce = providerForm.pkce;
      } else {
        requestData.entryPoint = providerForm.entryPoint;
        requestData.cert = providerForm.cert;
        requestData.callbackUrl = providerForm.callbackUrl || buildAbsoluteAppUrl(`/api/auth/sso/saml2/callback/${providerForm.providerId}`);
        requestData.audience = providerForm.audience || appOrigin;
        requestData.wantAssertionsSigned = providerForm.wantAssertionsSigned;
        requestData.signatureAlgorithm = providerForm.signatureAlgorithm;
        requestData.digestAlgorithm = providerForm.digestAlgorithm;
        requestData.identifierFormat = providerForm.identifierFormat;
      }

      if (editingProvider) {
        // Update existing provider
        const updatedProvider = await apiRequest<SSOProvider>(`/sso/providers?id=${editingProvider.id}`, {
          method: 'PUT',
          data: requestData,
        });
        setProviders(providers.map(p => p.id === editingProvider.id ? updatedProvider : p));
        toast.success(t('updated'));
      } else {
        // Create new provider
        const newProvider = await apiRequest<SSOProvider>('/sso/providers', {
          method: 'POST',
          data: requestData,
        });
        setProviders([...providers, newProvider]);
        toast.success(t('created'));
      }

      void refreshAuthMethods();

      setShowProviderDialog(false);
      setEditingProvider(null);
      setProviderForm({
        issuer: '',
        domain: '',
        providerId: '',
        organizationId: '',
        clientId: '',
        clientSecret: '',
        authorizationEndpoint: '',
        tokenEndpoint: '',
        jwksEndpoint: '',
        userInfoEndpoint: '',
        discoveryEndpoint: '',
        scopes: ['openid', 'email', 'profile'] as string[],
        pkce: true,
        entryPoint: '',
        cert: '',
        callbackUrl: '',
        audience: '',
        wantAssertionsSigned: true,
        signatureAlgorithm: 'sha256',
        digestAlgorithm: 'sha256',
        identifierFormat: 'urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress',
      });
    } catch (error) {
      showErrorToast(error, toast);
    } finally {
      setAddingProvider(false);
    }
  };

  const startEditProvider = (provider: SSOProvider) => {
    setEditingProvider(provider);
    setProviderType(provider.samlConfig ? 'saml' : 'oidc');
    
    if (provider.oidcConfig) {
      setProviderForm({
        ...providerForm,
        providerId: provider.providerId,
        issuer: provider.issuer,
        domain: provider.domain,
        organizationId: provider.organizationId || '',
        clientId: provider.oidcConfig.clientId || '',
        clientSecret: provider.oidcConfig.clientSecret || '',
        authorizationEndpoint: provider.oidcConfig.authorizationEndpoint || '',
        tokenEndpoint: provider.oidcConfig.tokenEndpoint || '',
        jwksEndpoint: provider.oidcConfig.jwksEndpoint || '',
        userInfoEndpoint: provider.oidcConfig.userInfoEndpoint || '',
        discoveryEndpoint: provider.oidcConfig.discoveryEndpoint || '',
        scopes: provider.oidcConfig.scopes || ['openid', 'email', 'profile'],
        pkce: provider.oidcConfig.pkce !== false,
      });
    }
    
    setShowProviderDialog(true);
  };

  const deleteProvider = async (id: string) => {
    try {
      await apiRequest(`/sso/providers?id=${id}`, { method: 'DELETE' });
      setProviders(providers.filter(p => p.id !== id));
      toast.success(t('deleted'));
      void refreshAuthMethods();
    } catch (error) {
      showErrorToast(error, toast);
    }
  };



  if (isLoading) {
    return (
      <div className="space-y-4">
        <Skeleton className="h-10 w-full" />
        <Skeleton className="h-64 w-full" />
      </div>
    );
  }

  return (
    <div className="grid grid-cols-1 items-stretch gap-6 lg:grid-cols-2">
      {/* Authentication Methods Overview */}
      <div className="flex flex-col overflow-hidden rounded-xl border border-border bg-card">
        <div className="flex items-center gap-3 px-6 py-4">
          <KeyRound className="h-5 w-5 text-muted-foreground" />
          <h3 className="text-base font-semibold">{t('signInMethods')}</h3>
        </div>
        <div className="border-t border-border" />
        <div className="flex-1 divide-y divide-border p-6">
          {/* These methods are not toggleable from the UI, so the switches
              reflect real state and explain where each is controlled. */}
          <SwitchRow
            className="py-4 first:pt-0 last:pb-0"
            label={t('emailPassword')}
            badge={emailPasswordEnabled ? t('defaultBadge') : undefined}
            description={
              emailPasswordEnabled
                ? t('emailPasswordDescription')
                : t('emailPasswordDisabledDescription')
            }
            info={
              !emailPasswordEnabled
                ? t('emailPasswordDisabledInfo')
                : passwordLoginLockoutFallback
                ? t('emailPasswordSafetyInfo')
                : t('emailPasswordInfo')
            }
            subContent={
              passwordLoginLockoutFallback ? (
                <p className="text-xs text-amber-600 dark:text-amber-400">
                  {t('emailPasswordSafetyNotice')}
                </p>
              ) : undefined
            }
            checked={emailPasswordEnabled}
            disabled
            onCheckedChange={() => {}}
          />
          <SwitchRow
            className="py-4 first:pt-0 last:pb-0"
            label={t('ssoOidc')}
            description={t('ssoOidcDescription')}
            info={
              !canManageProviders
                ? t('ssoOidcOwnerOnly')
                : providers.length > 0
                ? t('providersConfigured', { count: providers.length })
                : t('ssoOidcEmpty')
            }
            checked={providers.length > 0}
            disabled
            onCheckedChange={() => {}}
          />
          <SwitchRow
            className="py-4 first:pt-0 last:pb-0"
            label={t('headerAuth')}
            description={t('headerAuthDescription')}
            info={t('headerAuthInfo')}
            checked={headerAuthEnabled}
            disabled
            onCheckedChange={() => {}}
          />
        </div>
        <div className="border-t border-border" />
        <div className="flex items-center gap-2 px-6 py-3.5 text-xs text-muted-foreground/70">
          <Shield className="h-3.5 w-3.5" />
          {t('headerAuthFooter')}
        </div>
      </div>

      {/* SSO Providers */}
      <div className="flex flex-col overflow-hidden rounded-xl border border-border bg-card">
        {/* py-3 rather than py-4: the h-8 button makes this row 56px tall,
            matching the Sign-in Methods header so both dividers line up. */}
        <div className="flex items-center justify-between gap-3 px-6 py-3">
          <div className="flex items-center gap-3">
            <ShieldCheck className="h-5 w-5 text-muted-foreground" />
            <h3 className="text-base font-semibold">{t('identityProviders')}</h3>
          </div>
          <Dialog open={showProviderDialog} onOpenChange={setShowProviderDialog}>
            <DialogTrigger asChild>
              <Button
                size="sm"
                className={canManageProviders ? undefined : 'invisible'}
                disabled={!canManageProviders}
              >
                <Plus className="h-4 w-4" />
                {t('addProvider')}
              </Button>
            </DialogTrigger>
            <DialogContent className="max-w-2xl max-h-[90vh] md:max-h-[85vh] lg:max-h-[90vh] overflow-hidden flex flex-col">
              <DialogHeader className="flex-shrink-0">
                <DialogTitle>{editingProvider ? t('editTitle') : t('addTitle')}</DialogTitle>
                <DialogDescription>
                  {editingProvider 
                    ? t('editDescription')
                    : t('addDescription')}
                </DialogDescription>
              </DialogHeader>
              <div className="flex-1 overflow-y-auto px-1 -mx-1 [&_label]:text-xs [&_label]:font-medium [&_label]:text-muted-foreground">
                <Tabs value={providerType} onValueChange={(value) => setProviderType(value as 'oidc' | 'saml')}>
                  <TabsList className="sticky top-0 z-10 grid w-full grid-cols-2 gap-1 rounded-lg bg-muted p-1">
                    <TabsTrigger
                      value="oidc"
                      className="rounded-md text-xs text-muted-foreground data-[state=active]:bg-background data-[state=active]:font-medium data-[state=active]:text-foreground data-[state=active]:shadow-sm"
                    >
                      {/* i18n-ignore */}
                      OIDC / OAuth2
                    </TabsTrigger>
                    <TabsTrigger
                      value="saml"
                      className="rounded-md text-xs text-muted-foreground data-[state=active]:bg-background data-[state=active]:font-medium data-[state=active]:text-foreground data-[state=active]:shadow-sm"
                    >
                      SAML 2.0
                    </TabsTrigger>
                  </TabsList>

                  {/* Common Fields */}
                  <div className="space-y-4 mt-4">
                  <div className="grid grid-cols-2 gap-4">
                    <div className="space-y-2">
                      <Label htmlFor="providerId">{t('providerId')}</Label>
                      <Input
                        id="providerId"
                        value={providerForm.providerId}
                        onChange={e => setProviderForm(prev => ({ ...prev, providerId: e.target.value }))}
                        placeholder="google-sso"
                        disabled={!!editingProvider}
                      />
                    </div>
                    <div className="space-y-2">
                      <Label htmlFor="domain">{t('emailDomain')}</Label>
                      <Input
                        id="domain"
                        value={providerForm.domain}
                        onChange={e => setProviderForm(prev => ({ ...prev, domain: e.target.value }))}
                        placeholder="example.com"
                        aria-describedby="domain-help"
                      />
                      {domainIsIssuerHost(providerForm.domain, providerForm.issuer) ? (
                        <p id="domain-help" className="text-xs text-amber-600 dark:text-amber-400">
                          {t('issuerHostWarning')}
                        </p>
                      ) : (
                        <p id="domain-help" className="text-xs text-muted-foreground">
                          {t('emailDomainHelp')}
                        </p>
                      )}
                    </div>
                  </div>

                  <div className="space-y-2">
                    <Label htmlFor="issuer">{t('issuerUrl')}</Label>
                    <div className="flex gap-2">
                      <Input
                        id="issuer"
                        value={providerForm.issuer}
                        onChange={e => setProviderForm(prev => ({ ...prev, issuer: e.target.value }))}
                        placeholder={providerType === 'oidc' ? "https://accounts.google.com" : "https://idp.example.com"}
                      />
                      {providerType === 'oidc' && (
                        <Button
                          variant="outline"
                          onClick={discoverOIDC}
                          disabled={isDiscovering}
                        >
                          {isDiscovering ? <Loader2 className="h-4 w-4 animate-spin" /> : t('discover')}
                        </Button>
                      )}
                    </div>
                  </div>

                  <div className="space-y-2">
                    <Label htmlFor="organizationId">{t('organizationIdOptional')}</Label>
                    <Input
                      id="organizationId"
                      value={providerForm.organizationId}
                      onChange={e => setProviderForm(prev => ({ ...prev, organizationId: e.target.value }))}
                      placeholder="org_123"
                    />
                    <p className="text-xs text-muted-foreground">{t('organizationIdHelp')}</p>
                  </div>
                </div>

                <TabsContent value="oidc" className="space-y-4">
                  <div className="grid grid-cols-2 gap-4">
                    <div className="space-y-2">
                      <Label htmlFor="clientId">{t('clientId')}</Label>
                      <Input
                        id="clientId"
                        value={providerForm.clientId}
                        onChange={e => setProviderForm(prev => ({ ...prev, clientId: e.target.value }))}
                      />
                    </div>
                    <div className="space-y-2">
                      <Label htmlFor="clientSecret">{t('clientSecret')}</Label>
                      <Input
                        id="clientSecret"
                        type="password"
                        autoComplete="new-password"
                        placeholder={editingProvider ? t('clientSecretKeep') : ""}
                        value={providerForm.clientSecret}
                        onChange={e => setProviderForm(prev => ({ ...prev, clientSecret: e.target.value }))}
                      />
                    </div>
                  </div>

                  <div className="space-y-2">
                    <Label htmlFor="authEndpoint">{t('authorizationEndpoint')}</Label>
                    <Input
                      id="authEndpoint"
                      value={providerForm.authorizationEndpoint}
                      onChange={e => setProviderForm(prev => ({ ...prev, authorizationEndpoint: e.target.value }))}
                      placeholder="https://accounts.google.com/o/oauth2/auth"
                    />
                  </div>

                  <div className="space-y-2">
                    <Label htmlFor="tokenEndpoint">{t('tokenEndpoint')}</Label>
                    <Input
                      id="tokenEndpoint"
                      value={providerForm.tokenEndpoint}
                      onChange={e => setProviderForm(prev => ({ ...prev, tokenEndpoint: e.target.value }))}
                      placeholder="https://oauth2.googleapis.com/token"
                    />
                  </div>

                  <div className="space-y-2">
                    <Label htmlFor="scopes">{t('oauthScopes')}</Label>
                    <MultiSelect
                      options={[
                        { label: "OpenID", value: "openid" }, // i18n-ignore
                        { label: t('scopeEmail'), value: "email" },
                        { label: t('scopeProfile'), value: "profile" },
                        { label: t('scopeOfflineAccess'), value: "offline_access" },
                      ]}
                      selected={providerForm.scopes}
                      onChange={(scopes) => setProviderForm(prev => ({ ...prev, scopes }))}
                      placeholder={t('selectScopes')}
                    />
                    <p className="text-xs text-muted-foreground">
                      {t('scopesHelp')}
                    </p>
                  </div>

                  <div className="flex items-center space-x-2">
                    <Switch
                      id="pkce"
                      checked={providerForm.pkce}
                      onCheckedChange={(checked) => setProviderForm(prev => ({ ...prev, pkce: checked }))}
                    />
                    <Label htmlFor="pkce">{t('enablePkce')}</Label>
                  </div>

                  <Alert>
                    <AlertCircle className="h-4 w-4" />
                    <AlertDescription>
                      <div className="space-y-2">
                        <p>{t('redirectUrl', { url: buildAbsoluteAppUrl(`/api/auth/sso/callback/${providerForm.providerId || '{provider-id}'}`) })}</p>
                        {isTrustedIssuer(providerForm.issuer, ['google.com']) && (
                          <p className="text-xs text-muted-foreground">
                            {t('googleOfflineNote')}
                          </p>
                        )}
                      </div>
                    </AlertDescription>
                  </Alert>
                </TabsContent>

                <TabsContent value="saml" className="space-y-4">
                  <div className="space-y-2">
                    <Label htmlFor="entryPoint">{t('samlEntryPoint')}</Label>
                    <Input
                      id="entryPoint"
                      value={providerForm.entryPoint}
                      onChange={e => setProviderForm(prev => ({ ...prev, entryPoint: e.target.value }))}
                      placeholder="https://idp.example.com/sso"
                    />
                  </div>

                  <div className="space-y-2">
                    <Label htmlFor="cert">{t('certificate')}</Label>
                    <Textarea
                      id="cert"
                      value={providerForm.cert}
                      onChange={e => setProviderForm(prev => ({ ...prev, cert: e.target.value }))}
                      placeholder="-----BEGIN CERTIFICATE-----\n...\n-----END CERTIFICATE-----"
                      rows={6}
                    />
                  </div>

                  <div className="flex items-center space-x-2">
                    <Switch
                      id="wantAssertionsSigned"
                      checked={providerForm.wantAssertionsSigned}
                      onCheckedChange={(checked) => setProviderForm(prev => ({ ...prev, wantAssertionsSigned: checked }))}
                    />
                    <Label htmlFor="wantAssertionsSigned">{t('requireSignedAssertions')}</Label>
                  </div>

                  <Alert>
                    <AlertCircle className="h-4 w-4" />
                    <AlertDescription>
                      <div className="space-y-1">
                        <p>{t('callbackUrl', { url: buildAbsoluteAppUrl(`/api/auth/sso/saml2/callback/${providerForm.providerId || '{provider-id}'}`) })}</p>
                        <p>{t('spMetadata', { url: buildAbsoluteAppUrl(`/api/auth/sso/saml2/sp/metadata?providerId=${providerForm.providerId || '{provider-id}'}`) })}</p>
                      </div>
                    </AlertDescription>
                  </Alert>
                </TabsContent>
              </Tabs>
              </div>
              <DialogFooter className="flex-shrink-0 pt-4 border-t">
                <Button 
                  variant="outline" 
                  onClick={() => {
                    setShowProviderDialog(false);
                    setEditingProvider(null);
                    // Reset form
                    setProviderForm({
                      issuer: '',
                      domain: '',
                      providerId: '',
                      organizationId: '',
                      clientId: '',
                      clientSecret: '',
                      authorizationEndpoint: '',
                      tokenEndpoint: '',
                      jwksEndpoint: '',
                      userInfoEndpoint: '',
                      discoveryEndpoint: '',
                      scopes: ['openid', 'email', 'profile'] as string[],
                      pkce: true,
                      entryPoint: '',
                      cert: '',
                      callbackUrl: '',
                      audience: '',
                      wantAssertionsSigned: true,
                      signatureAlgorithm: 'sha256',
                      digestAlgorithm: 'sha256',
                      identifierFormat: 'urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress',
                    });
                  }}
                >
                  {tCommon('cancel')}
                </Button>
                <Button
                  onClick={createProvider}
                  disabled={addingProvider}
                >
                  {addingProvider ? (
                    <>
                      <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                      {editingProvider ? t('updating') : tCommon('creating')}
                    </>
                  ) : (
                    editingProvider ? t('updateProvider') : t('createProvider')
                  )}
                </Button>
              </DialogFooter>
            </DialogContent>
          </Dialog>
        </div>
        <div className="border-t border-border" />
        <div className="flex-1 p-6">
          {!canManageProviders ? (
            <div className="text-center py-12">
              <ShieldCheck className="mx-auto h-12 w-12 text-muted-foreground/50" />
              <h3 className="mt-4 text-lg font-medium">{t('ownerOnlyTitle')}</h3>
              <p className="mt-2 text-sm text-muted-foreground max-w-sm mx-auto">
                {t('ownerOnlyDescription')}
              </p>
            </div>
          ) : providers.length === 0 ? (
            <div className="text-center py-12">
              <div className="mx-auto h-12 w-12 text-muted-foreground/50">
                <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" strokeWidth={1.5} stroke="currentColor">
                  <path strokeLinecap="round" strokeLinejoin="round" d="M15.75 5.25a3 3 0 013 3m3 0a6 6 0 01-7.029 5.912c-.563-.097-1.159.026-1.563.43L10.5 17.25H8.25v2.25H6v2.25H2.25v-2.818c0-.597.237-1.17.659-1.591l6.499-6.499c.404-.404.527-1 .43-1.563A6 6 0 1121.75 8.25z" />
                </svg>
              </div>
              <h3 className="mt-4 text-lg font-medium">{t('emptyTitle')}</h3>
              <p className="mt-2 text-sm text-muted-foreground max-w-sm mx-auto">
                {t('emptyDescription')}
              </p>
              <div className="mt-6">
                <Button onClick={() => setShowProviderDialog(true)}>
                  <Plus className="h-4 w-4" />
                  {t('addFirstProvider')}
                </Button>
              </div>
            </div>
          ) : (
            <div className="space-y-3">
              {providers.map(provider => (
                <div key={provider.id} className="border rounded-lg p-4 hover:bg-muted/50 transition-colors">
                  <div className="flex items-start justify-between gap-4">
                    <div className="flex-1 min-w-0">
                      <div className="flex items-center gap-2 mb-2">
                        <h4 className="font-semibold text-sm">{provider.providerId}</h4>
                        <Badge variant="outline" className="text-xs">
                          {provider.samlConfig ? 'SAML' : 'OIDC'}
                        </Badge>
                      </div>
                      <p className="text-sm text-muted-foreground mb-3">{provider.domain}</p>
                      {provider.domainVerified === false && (
                        <p className="text-xs text-amber-600 dark:text-amber-400 -mt-2 mb-3">
                          {t('unverifiedProvider')}
                        </p>
                      )}
                      {domainIsIssuerHost(provider.domain, provider.issuer) && (
                        <p className="text-xs text-amber-600 dark:text-amber-400 -mt-2 mb-3">
                          {t('issuerHostWarning')}
                        </p>
                      )}

                      <div className="space-y-2">
                        <div className="flex items-start gap-2 text-sm">
                          <span className="w-24 shrink-0 font-medium text-foreground">{t('issuerLabel')}</span>
                          <span className="text-muted-foreground break-all">{provider.issuer}</span>
                        </div>

                        {provider.oidcConfig && (
                          <>
                            <div className="flex items-start gap-2 text-sm">
                              <span className="w-24 shrink-0 font-medium text-foreground">{t('clientIdLabel')}</span>
                              <span className="font-mono text-xs text-muted-foreground break-all">{provider.oidcConfig.clientId}</span>
                            </div>

                            {provider.oidcConfig.scopes && provider.oidcConfig.scopes.length > 0 && (
                              <div className="flex items-start gap-2 text-sm">
                                <span className="w-24 shrink-0 font-medium text-foreground">{t('scopesLabel')}</span>
                                <div className="flex flex-wrap gap-1">
                                  {provider.oidcConfig.scopes.map(scope => (
                                    <Badge key={scope} variant="secondary" className="text-xs">
                                      {scope}
                                    </Badge>
                                  ))}
                                </div>
                              </div>
                            )}
                          </>
                        )}

                        {provider.samlConfig && (
                          <div className="flex items-start gap-2 text-sm">
                            <span className="w-24 shrink-0 font-medium text-foreground">{t('entryPointLabel')}</span>
                            <span className="text-muted-foreground break-all">{provider.samlConfig.entryPoint}</span>
                          </div>
                        )}

                        {provider.organizationId && (
                          <div className="flex items-start gap-2 text-sm">
                            <span className="w-24 shrink-0 font-medium text-foreground">{t('organizationLabel')}</span>
                            <span className="text-muted-foreground">{provider.organizationId}</span>
                          </div>
                        )}
                      </div>
                    </div>

                    <div className="flex items-center gap-2">
                      <Button
                        variant="ghost"
                        size="icon"
                        className="text-muted-foreground hover:text-foreground"
                        onClick={() => startEditProvider(provider)}
                        aria-label={tCommon('edit')}
                        title={tCommon('edit')}
                      >
                        <Edit2 className="h-4 w-4" />
                      </Button>
                      <Button
                        variant="ghost"
                        size="icon"
                        className="text-muted-foreground hover:text-destructive"
                        onClick={() => deleteProvider(provider.id)}
                        aria-label={tCommon('delete')}
                        title={tCommon('delete')}
                      >
                        <Trash2 className="h-4 w-4" />
                      </Button>
                    </div>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
        <div className="border-t border-border" />
        <div className="flex items-center gap-2 px-6 py-3.5 text-xs text-muted-foreground/70">
          <Info className="h-3.5 w-3.5" />
          {t('footer')}
        </div>
      </div>
    </div>
  );
}

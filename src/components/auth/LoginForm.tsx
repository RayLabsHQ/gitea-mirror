'use client';

import * as React from 'react';
import { useEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardFooter, CardHeader, CardTitle } from '@/components/ui/card';
import { useAuth } from '@/hooks/useAuth';
import { useAuthMethods } from '@/hooks/useAuthMethods';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { authClient } from '@/lib/auth-client';
import { Separator } from '@/components/ui/separator';
import { toast, Toaster } from 'sonner';
import { showErrorToast } from '@/lib/utils';
import { Loader2, Mail, Globe, Eye, EyeOff } from 'lucide-react';
import { TwoFactorChallenge } from './TwoFactorChallenge';
import { withBase } from '@/lib/base-path';
import { useI18n } from '@/hooks/useI18n';
import { LanguageSwitcher } from '@/components/layout/LanguageSwitcher';
import {
  DEFAULT_AUTH_METHOD,
  getLastAuthMethod,
  resolveInitialAuthMethod,
  setLastAuthMethod,
  type AuthMethod,
} from '@/lib/utils/auth-method';


export function LoginForm() {
  const [isLoading, setIsLoading] = useState(false);
  const [showPassword, setShowPassword] = useState(false);
  const [ssoEmail, setSsoEmail] = useState('');
  // The password was accepted and the account wants a code next (#552).
  const [twoFactorPending, setTwoFactorPending] = useState(false);
  const { login } = useAuth();
  const { authMethods, isLoading: isLoadingMethods } = useAuthMethods();
  const { t } = useI18n();
  const [activeTab, setActiveTab] = useState<AuthMethod>(DEFAULT_AUTH_METHOD);
  // The tab is only resolved once, so a manual switch is not overridden.
  const hasResolvedTab = useRef(false);

  // Which tab to open on: the method this browser last used, else the server
  // default (AUTH_DEFAULT_METHOD), else whichever method is available. This
  // runs once the available methods are known, before the tabs are rendered.
  useEffect(() => {
    if (isLoadingMethods || hasResolvedTab.current) return;
    hasResolvedTab.current = true;
    setActiveTab(
      resolveInitialAuthMethod({
        remembered: getLastAuthMethod(),
        serverDefault: authMethods.defaultMethod,
        available: {
          email: authMethods.emailPassword,
          sso: authMethods.sso.enabled,
        },
      })
    );
  }, [isLoadingMethods, authMethods]);

  async function handleLogin(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setIsLoading(true);
    const form = e.currentTarget;
    const formData = new FormData(form);
    const email = formData.get('email') as string | null;
    const password = formData.get('password') as string | null;

    if (!email || !password) {
      toast.error(t('auth.missingCredentials'));
      setIsLoading(false);
      return;
    }

    try {
      const { twoFactorRequired, redirecting } = await login(email, password);
      setLastAuthMethod('email');
      if (twoFactorRequired) {
        setTwoFactorPending(true);
        return;
      }
      finishLogin(redirecting);
    } catch (error) {
      showErrorToast(error, toast);
    } finally {
      setIsLoading(false);
    }
  }

  function finishLogin(redirecting: boolean) {
    toast.success(t('auth.loginSuccess'));
    // An app signing in through Gitea Mirror (OIDC) gets the browser back:
    // Better Auth's client is already going to its callback or the consent
    // page, and a redirect to the dashboard would cut that off.
    if (redirecting) return;
    // Small delay before redirecting to see the success message
    setTimeout(() => {
      window.location.href = withBase('/');
    }, 1000);
  }

  async function handleSSOLogin(domain?: string, providerId?: string) {
    setIsLoading(true);
    try {
      if (!domain && !ssoEmail) {
        toast.error(t('auth.missingSsoEmail'));
        return;
      }

      setLastAuthMethod('sso');

      const callbackURL =
        typeof window !== 'undefined'
          ? new URL(withBase('/'), window.location.origin).toString()
          : `http://localhost:4321${withBase('/')}`;
      const result = await authClient.signIn.sso({
        email: ssoEmail || undefined,
        domain: domain,
        providerId: providerId,
        callbackURL,
        scopes: ['openid', 'email', 'profile'], // TODO: This is not being respected by the SSO plugin.
      });
      // The auth client resolves with { data, error } instead of throwing, so
      // a server-side rejection (e.g. the SSO plugin refusing an IdP whose
      // hostname resolves to a private address) never reaches the catch below.
      if (result?.error) {
        showErrorToast(
          new Error(result.error.message || `SSO sign-in failed (HTTP ${result.error.status})`),
          toast
        );
      }
    } catch (error) {
      showErrorToast(error, toast);
    } finally {
      setIsLoading(false);
    }
  }

  return (
    <>
      <Card className="w-full max-w-md relative">
        <div className="absolute right-4 top-4">
          <LanguageSwitcher size="sm" />
        </div>
        <CardHeader className="text-center">
          <div className="flex justify-center mb-4">
            <img
              src={withBase('/logo.png')}
              alt="Gitea Mirror Logo"
              className="h-8 w-10"
            />
          </div>
          <CardTitle className="text-2xl">Gitea Mirror</CardTitle>
          <CardDescription>
            {twoFactorPending
              ? t('auth.twoFactorSubtitle')
              : t('auth.loginSubtitle')}
          </CardDescription>
        </CardHeader>
        
        {twoFactorPending ? (
          <TwoFactorChallenge
            onVerified={finishLogin}
            onCancel={() => setTwoFactorPending(false)}
          />
        ) : isLoadingMethods ? (
          <CardContent>
            <div className="flex justify-center py-8">
              <Loader2 className="h-8 w-8 animate-spin text-muted-foreground" />
            </div>
          </CardContent>
        ) : (
          <>
            {/* Show tabs only if multiple auth methods are available */}
            {authMethods.sso.enabled && authMethods.emailPassword ? (
              <Tabs
                value={activeTab}
                onValueChange={(value) => setActiveTab(value as AuthMethod)}
                className="w-full"
              >
                <TabsList className="grid w-full grid-cols-2 mx-6" style={{ width: 'calc(100% - 3rem)' }}>
                  <TabsTrigger value="email">
                    <Mail className="h-4 w-4 mr-2" />
                    {t('auth.email')}
                  </TabsTrigger>
                  <TabsTrigger value="sso">
                    <Globe className="h-4 w-4 mr-2" />
                    {t('auth.sso')}
                  </TabsTrigger>
                </TabsList>

                <TabsContent value="email">
                  <CardContent>
                    <form id="login-form" onSubmit={handleLogin}>
                      <div className="space-y-4">
                        <div>
                          <label htmlFor="email" className="block text-sm font-medium mb-1">
                            {t('auth.email')}
                          </label>
                          <input
                            id="email"
                            name="email"
                            type="email"
                            required
                            className="w-full rounded-md border border-input bg-background px-3 py-2 text-sm shadow-sm transition-colors placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                            placeholder={t('auth.emailPlaceholder')}
                            disabled={isLoading}
                          />
                        </div>
                        <div>
                          <label htmlFor="password" className="block text-sm font-medium mb-1">
                            {t('auth.password')}
                          </label>
                          <div className="relative">
                            <input
                              id="password"
                              name="password"
                              type={showPassword ? "text" : "password"}
                              required
                              className="w-full rounded-md border border-input bg-background px-3 py-2 pr-10 text-sm shadow-sm transition-colors placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                              placeholder={t('auth.passwordPlaceholder')}
                              disabled={isLoading}
                            />
                            <button
                              type="button"
                              className="absolute inset-y-0 right-0 flex items-center pr-3"
                              onClick={() => setShowPassword(!showPassword)}
                              tabIndex={-1}
                            >
                              {showPassword ? (
                                <EyeOff className="h-4 w-4 text-muted-foreground hover:text-foreground transition-colors" />
                              ) : (
                                <Eye className="h-4 w-4 text-muted-foreground hover:text-foreground transition-colors" />
                              )}
                            </button>
                          </div>
                        </div>
                      </div>
                    </form>
                  </CardContent>
                  <CardFooter>
                    <Button type="submit" form="login-form" className="w-full" disabled={isLoading}>
                      {isLoading ? t('auth.loggingIn') : t('auth.logIn')}
                    </Button>
                  </CardFooter>
                </TabsContent>

                <TabsContent value="sso">
                  <CardContent>
                    <div className="space-y-4">
                      {authMethods.sso.providers.length > 0 && (
                        <>
                          <div className="space-y-2">
                            <p className="text-sm text-muted-foreground text-center">
                              {t('auth.ssoSignInOrg')}
                            </p>
                            {authMethods.sso.providers.map(provider => (
                              <Button
                                key={provider.id}
                                variant="outline"
                                className="w-full"
                                onClick={() => handleSSOLogin(provider.domain, provider.providerId)}
                                disabled={isLoading}
                              >
                                <Globe className="h-4 w-4 mr-2" />
                                {t('auth.ssoSignInWith', { domain: provider.domain })}
                              </Button>
                            ))}
                          </div>
                          
                          <div className="relative">
                            <div className="absolute inset-0 flex items-center">
                              <Separator />
                            </div>
                            <div className="relative flex justify-center text-xs uppercase">
                              <span className="bg-background px-2 text-muted-foreground">{t('common.or')}</span>
                            </div>
                          </div>
                        </>
                      )}
                      
                      <div>
                        <label htmlFor="sso-email" className="block text-sm font-medium mb-1">
                          {t('auth.workEmail')}
                        </label>
                        <input
                          id="sso-email"
                          type="email"
                          value={ssoEmail}
                          onChange={(e) => setSsoEmail(e.target.value)}
                          className="w-full rounded-md border border-input bg-background px-3 py-2 text-sm shadow-sm transition-colors placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                          placeholder={t('auth.workEmailPlaceholder')}
                          disabled={isLoading}
                        />
                        <p className="text-xs text-muted-foreground mt-1">
                          {t('auth.ssoRedirectHint')}
                        </p>
                      </div>
                    </div>
                  </CardContent>
                  <CardFooter>
                    <Button 
                      className="w-full" 
                      onClick={() => handleSSOLogin(undefined, undefined)}
                      disabled={isLoading || !ssoEmail}
                    >
                      {isLoading ? t('auth.redirecting') : t('auth.continueWithSso')}
                    </Button>
                  </CardFooter>
                </TabsContent>
              </Tabs>
            ) : (
              // Single auth method - show email/password only
              <>
                <CardContent>
                  <form id="login-form" onSubmit={handleLogin}>
                    <div className="space-y-4">
                      <div>
                        <label htmlFor="email" className="block text-sm font-medium mb-1">
                          {t('auth.email')}
                        </label>
                        <input
                          id="email"
                          name="email"
                          type="email"
                          required
                          className="w-full rounded-md border border-input bg-background px-3 py-2 text-sm shadow-sm transition-colors placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                          placeholder={t('auth.emailPlaceholder')}
                          disabled={isLoading}
                        />
                      </div>
                      <div>
                        <label htmlFor="password" className="block text-sm font-medium mb-1">
                          {t('auth.password')}
                        </label>
                        <input
                          id="password"
                          name="password"
                          type="password"
                          required
                          className="w-full rounded-md border border-input bg-background px-3 py-2 text-sm shadow-sm transition-colors placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                          placeholder={t('auth.passwordPlaceholder')}
                          disabled={isLoading}
                        />
                      </div>
                    </div>
                  </form>
                </CardContent>
                <CardFooter>
                  <Button type="submit" form="login-form" className="w-full" disabled={isLoading}>
                    {isLoading ? t('auth.loggingIn') : t('auth.logIn')}
                  </Button>
                </CardFooter>
              </>
            )}
          </>
        )}
        
        {!twoFactorPending && (
          <div className="px-6 pb-6 text-center">
            <p className="text-sm text-muted-foreground">
              {t('auth.noAccountHint')}
            </p>
          </div>
        )}
      </Card>
      <Toaster />
    </>
  );
}

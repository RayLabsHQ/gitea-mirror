import type { APIRoute } from "astro";
import { sql } from "drizzle-orm";
import { db, ssoProviders, users } from "@/lib/db";
import { createSecureErrorResponse } from "@/lib/utils";
import { parseDefaultAuthMethod } from "@/lib/utils/auth-method";
import { isHeaderAuthEnabled } from "@/lib/auth-header";
import {
  isPasswordLoginDisableRequested,
  notePasswordLoginSafetyFallback,
  resolvePasswordLoginPolicy,
} from "@/lib/auth-password-guard";

// GET /api/auth/methods - which sign-in methods this instance offers, and
// which one the login page should open on. Public: the login page calls it
// before anyone is signed in, so it only exposes what a login form needs.
export const GET: APIRoute = async ({ locals }) => {
  try {
    // Select domainVerified internally so lockout safety only counts providers
    // users can actually sign in with, without exposing it to anonymous callers.
    const providerRows = await db
      .select({
        id: ssoProviders.id,
        providerId: ssoProviders.providerId,
        domain: ssoProviders.domain,
        domainVerified: ssoProviders.domainVerified,
      })
      .from(ssoProviders);

    const headerAuthEnabled = isHeaderAuthEnabled();
    const disableRequested = isPasswordLoginDisableRequested();
    const hasVerifiedSsoProvider = providerRows.some((p) => p.domainVerified === true);

    let userCount = 0;
    if (disableRequested) {
      const [row] = await db
        .select({ count: sql<number>`count(*)` })
        .from(users);
      userCount = Number(row?.count ?? 0);
    }

    const passwordPolicy = resolvePasswordLoginPolicy({
      disableRequested,
      userCount,
      hasVerifiedSsoProvider,
      headerAuthEnabled,
    });
    notePasswordLoginSafetyFallback(passwordPolicy);

    // Same public projection as /api/sso/providers/public.
    const providers = providerRows.map(({ id, providerId, domain }) => ({
      id,
      providerId,
      domain,
    }));

    const payload: Record<string, unknown> = {
      emailPassword: passwordPolicy.enabled,
      sso: {
        enabled: providers.length > 0,
        providers,
      },
      headerAuth: {
        enabled: headerAuthEnabled,
      },
      // Registered OAuth applications are not a login method for this
      // page and are not disclosed to anonymous callers.
      oidc: {
        enabled: false,
      },
      defaultMethod: parseDefaultAuthMethod(process.env.AUTH_DEFAULT_METHOD),
    };

    // Only authenticated callers (e.g. Configuration > Access) get policy
    // details such as whether lockout safety is keeping password login active.
    if (locals?.user) {
      payload.passwordLoginPolicy = {
        disableRequested: passwordPolicy.disableRequested,
        keptEnabledForSafety: passwordPolicy.keptEnabledForSafety,
      };
    }

    return new Response(JSON.stringify(payload), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  } catch (error) {
    return createSecureErrorResponse(error, "Auth methods API");
  }
};

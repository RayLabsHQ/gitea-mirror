import type { APIRoute } from "astro";
import { db, ssoProviders } from "@/lib/db";
import { createSecureErrorResponse } from "@/lib/utils";
import { parseDefaultAuthMethod } from "@/lib/utils/auth-method";
import { isHeaderAuthEnabled } from "@/lib/auth-header";
import { getPasswordLoginPolicy } from "@/lib/auth-password-status";

// GET /api/auth/methods - which sign-in methods this instance offers, and
// which one the login page should open on. Public: the login page calls it
// before anyone is signed in, so it only exposes what a login form needs.
export const GET: APIRoute = async ({ locals }) => {
  try {
    // Same public projection as /api/sso/providers/public.
    const providers = await db
      .select({
        id: ssoProviders.id,
        providerId: ssoProviders.providerId,
        domain: ssoProviders.domain,
      })
      .from(ssoProviders);
    const passwordPolicy = await getPasswordLoginPolicy();

    const payload: Record<string, unknown> = {
      emailPassword: passwordPolicy.enabled,
      sso: {
        enabled: providers.length > 0,
        providers,
      },
      headerAuth: {
        enabled: isHeaderAuthEnabled(),
      },
      // Registered OAuth applications are not a login method for this
      // page and are not disclosed to anonymous callers.
      oidc: {
        enabled: false,
      },
      defaultMethod: parseDefaultAuthMethod(process.env.AUTH_DEFAULT_METHOD),
    };

    // Only signed-in callers (Configuration > Access) learn whether lockout
    // safety is keeping password login on.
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

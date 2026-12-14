import type { BetterAuthPlugin } from "better-auth";
import { APIError, createAuthMiddleware } from "better-auth/api";

/**
 * Disables email and password login when AUTH_DISABLE_PASSWORD_LOGIN=true.
 *
 * Lockout safety: password login stays enabled until at least one account
 * exists (so initial setup at /signup still works) and an alternative sign-in
 * method is active: either a verified SSO provider (domainVerified=true) or
 * header authentication (HEADER_AUTH_ENABLED=true). Unsetting the variable
 * and restarting always restores password login for recovery.
 *
 * Enforced server side on Better Auth's email/password endpoints so callers
 * cannot bypass the hidden form on the login page.
 */

export const PASSWORD_LOGIN_DISABLED_CODE = "PASSWORD_LOGIN_DISABLED";

/** Endpoint paths (without the auth base path) gated by password login. */
export const PASSWORD_AUTH_PATHS: ReadonlySet<string> = new Set([
  "/sign-in/email",
  "/sign-up/email",
  "/request-password-reset",
  "/reset-password",
  "/reset-password/:token",
]);

export function isPasswordAuthPath(path: string | undefined): boolean {
  if (typeof path !== "string") return false;
  return PASSWORD_AUTH_PATHS.has(path) || path.startsWith("/reset-password/");
}

/**
 * Reads AUTH_DISABLE_PASSWORD_LOGIN from the environment. Only "true"
 * (case and whitespace insensitive) requests disabling password login;
 * anything else keeps it enabled.
 */
export function isPasswordLoginDisableRequested(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const raw = env.AUTH_DISABLE_PASSWORD_LOGIN;
  return typeof raw === "string" && raw.trim().toLowerCase() === "true";
}

export interface PasswordLoginPolicyInput {
  disableRequested: boolean;
  userCount: number;
  hasVerifiedSsoProvider: boolean;
  headerAuthEnabled: boolean;
}

export interface PasswordLoginPolicy {
  /** Whether email and password login is currently allowed. */
  enabled: boolean;
  /** Whether AUTH_DISABLE_PASSWORD_LOGIN=true is set in the environment. */
  disableRequested: boolean;
  /**
   * True when AUTH_DISABLE_PASSWORD_LOGIN=true is set, but lockout safety
   * keeps email and password login enabled (no users yet, or neither a
   * verified SSO provider nor header authentication is active).
   */
  keptEnabledForSafety: boolean;
}

/**
 * Decides whether email and password login is active. Even when
 * AUTH_DISABLE_PASSWORD_LOGIN=true is set, password login stays on until at
 * least one user exists and at least one verified SSO provider or header auth
 * is active, preventing lockout during initial setup or after deleting the
 * last SSO provider.
 */
export function resolvePasswordLoginPolicy({
  disableRequested,
  userCount,
  hasVerifiedSsoProvider,
  headerAuthEnabled,
}: PasswordLoginPolicyInput): PasswordLoginPolicy {
  if (!disableRequested) {
    return {
      enabled: true,
      disableRequested: false,
      keptEnabledForSafety: false,
    };
  }

  const hasAlternative = hasVerifiedSsoProvider || headerAuthEnabled;
  if (userCount <= 0 || !hasAlternative) {
    return {
      enabled: true,
      disableRequested: true,
      keptEnabledForSafety: true,
    };
  }

  return {
    enabled: false,
    disableRequested: true,
    keptEnabledForSafety: false,
  };
}

let warnedLockoutFallback = false;

/**
 * Logs once when AUTH_DISABLE_PASSWORD_LOGIN=true is overridden by lockout
 * safety, and resets once it takes effect or is turned off so a later
 * fallback (for example deleting the last SSO provider) warns again.
 */
export function notePasswordLoginSafetyFallback(policy: PasswordLoginPolicy): void {
  if (!policy.keptEnabledForSafety) {
    warnedLockoutFallback = false;
    return;
  }
  if (warnedLockoutFallback) return;
  warnedLockoutFallback = true;
  if (process.env.NODE_ENV !== "test") {
    console.warn(
      "AUTH_DISABLE_PASSWORD_LOGIN=true is ignored until a user account exists and at least one verified SSO provider or header authentication is active; keeping email and password login enabled to prevent lockout.",
    );
  }
}

export function passwordLoginDisabledError(): APIError {
  return new APIError("FORBIDDEN", {
    message:
      "Email and password login is disabled on this instance. Sign in with SSO or header authentication, or unset AUTH_DISABLE_PASSWORD_LOGIN to re-enable it.",
    code: PASSWORD_LOGIN_DISABLED_CODE,
  });
}

export interface PasswordLoginGuardOptions {
  countUsers: () => Promise<number>;
  hasVerifiedSsoProvider: () => Promise<boolean>;
  isHeaderAuthEnabled?: () => boolean;
}

export const passwordLoginGuardPlugin = (options: PasswordLoginGuardOptions) =>
  ({
    id: "password-login-guard",
    hooks: {
      before: [
        {
          matcher: (ctx) => isPasswordAuthPath(ctx.path),
          handler: createAuthMiddleware(async () => {
            if (!isPasswordLoginDisableRequested()) return;

            const userCount = await options.countUsers();
            const headerAuthEnabled = options.isHeaderAuthEnabled?.() ?? false;
            const hasVerifiedSsoProvider =
              userCount > 0 && !headerAuthEnabled
                ? await options.hasVerifiedSsoProvider()
                : false;

            const policy = resolvePasswordLoginPolicy({
              disableRequested: true,
              userCount,
              hasVerifiedSsoProvider,
              headerAuthEnabled,
            });
            notePasswordLoginSafetyFallback(policy);

            if (!policy.enabled) {
              throw passwordLoginDisabledError();
            }
          }),
        },
      ],
    },
  }) satisfies BetterAuthPlugin;

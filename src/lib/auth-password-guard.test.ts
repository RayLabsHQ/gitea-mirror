import { describe, expect, it } from "bun:test";
import {
  isPasswordAuthPath,
  isPasswordLoginDisableRequested,
  PASSWORD_LOGIN_DISABLED_CODE,
  passwordLoginDisabledError,
  passwordLoginGuardPlugin,
  resolvePasswordLoginPolicy,
} from "./auth-password-guard";

async function withDisablePasswordLogin<T>(
  value: string | undefined,
  fn: () => Promise<T>,
): Promise<T> {
  const previous = process.env.AUTH_DISABLE_PASSWORD_LOGIN;
  if (value === undefined) delete process.env.AUTH_DISABLE_PASSWORD_LOGIN;
  else process.env.AUTH_DISABLE_PASSWORD_LOGIN = value;
  try {
    return await fn();
  } finally {
    if (previous === undefined) delete process.env.AUTH_DISABLE_PASSWORD_LOGIN;
    else process.env.AUTH_DISABLE_PASSWORD_LOGIN = previous;
  }
}

describe("password login guard", () => {
  it("reads AUTH_DISABLE_PASSWORD_LOGIN case and whitespace insensitively", () => {
    expect(
      isPasswordLoginDisableRequested({ AUTH_DISABLE_PASSWORD_LOGIN: "true" } as NodeJS.ProcessEnv),
    ).toBe(true);
    expect(
      isPasswordLoginDisableRequested({ AUTH_DISABLE_PASSWORD_LOGIN: "TRUE" } as NodeJS.ProcessEnv),
    ).toBe(true);
    expect(
      isPasswordLoginDisableRequested({ AUTH_DISABLE_PASSWORD_LOGIN: " True " } as NodeJS.ProcessEnv),
    ).toBe(true);
    expect(
      isPasswordLoginDisableRequested({ AUTH_DISABLE_PASSWORD_LOGIN: "false" } as NodeJS.ProcessEnv),
    ).toBe(false);
    expect(
      isPasswordLoginDisableRequested({ AUTH_DISABLE_PASSWORD_LOGIN: "1" } as NodeJS.ProcessEnv),
    ).toBe(false);
    expect(
      isPasswordLoginDisableRequested({ AUTH_DISABLE_PASSWORD_LOGIN: "" } as NodeJS.ProcessEnv),
    ).toBe(false);
    expect(isPasswordLoginDisableRequested({} as NodeJS.ProcessEnv)).toBe(false);
  });

  it("matches only email/password authentication endpoints", () => {
    expect(isPasswordAuthPath("/sign-in/email")).toBe(true);
    expect(isPasswordAuthPath("/sign-up/email")).toBe(true);
    expect(isPasswordAuthPath("/request-password-reset")).toBe(true);
    expect(isPasswordAuthPath("/reset-password")).toBe(true);
    expect(isPasswordAuthPath("/reset-password/:token")).toBe(true);
    expect(isPasswordAuthPath("/reset-password/abc123")).toBe(true);

    expect(isPasswordAuthPath("/sign-in/sso")).toBe(false);
    expect(isPasswordAuthPath("/sso/callback/pocketid")).toBe(false);
    expect(isPasswordAuthPath("/sign-in/header")).toBe(false);
    expect(isPasswordAuthPath("/get-session")).toBe(false);
    expect(isPasswordAuthPath("/sign-out")).toBe(false);
    expect(isPasswordAuthPath("/change-password")).toBe(false);
    expect(isPasswordAuthPath("/api-key/create")).toBe(false);
    expect(isPasswordAuthPath("/oauth2/authorize")).toBe(false);
    expect(isPasswordAuthPath(undefined)).toBe(false);
  });

  it("enforces lockout safety in resolvePasswordLoginPolicy", () => {
    // Default (not requested): always enabled, no safety fallback.
    expect(
      resolvePasswordLoginPolicy({
        disableRequested: false,
        userCount: 1,
        hasVerifiedSsoProvider: true,
        headerAuthEnabled: false,
      }),
    ).toEqual({ enabled: true, disableRequested: false, keptEnabledForSafety: false });

    // Fresh instance (0 users): kept enabled even if SSO or header auth is present.
    expect(
      resolvePasswordLoginPolicy({
        disableRequested: true,
        userCount: 0,
        hasVerifiedSsoProvider: true,
        headerAuthEnabled: true,
      }),
    ).toEqual({ enabled: true, disableRequested: true, keptEnabledForSafety: true });

    // No verified SSO provider and no header auth: kept enabled for safety.
    expect(
      resolvePasswordLoginPolicy({
        disableRequested: true,
        userCount: 1,
        hasVerifiedSsoProvider: false,
        headerAuthEnabled: false,
      }),
    ).toEqual({ enabled: true, disableRequested: true, keptEnabledForSafety: true });

    // Verified SSO provider with at least one user: disabled.
    expect(
      resolvePasswordLoginPolicy({
        disableRequested: true,
        userCount: 1,
        hasVerifiedSsoProvider: true,
        headerAuthEnabled: false,
      }),
    ).toEqual({ enabled: false, disableRequested: true, keptEnabledForSafety: false });

    // Header auth enabled with at least one user: disabled.
    expect(
      resolvePasswordLoginPolicy({
        disableRequested: true,
        userCount: 1,
        hasVerifiedSsoProvider: false,
        headerAuthEnabled: true,
      }),
    ).toEqual({ enabled: false, disableRequested: true, keptEnabledForSafety: false });
  });

  it("answers 403 with a stable code", () => {
    const error = passwordLoginDisabledError();
    expect(error.status).toBe("FORBIDDEN");
    expect(error.body?.code).toBe(PASSWORD_LOGIN_DISABLED_CODE);
  });

  it("skips database queries when AUTH_DISABLE_PASSWORD_LOGIN is not set", async () => {
    let userQueries = 0;
    let ssoQueries = 0;
    const plugin = passwordLoginGuardPlugin({
      countUsers: async () => {
        userQueries += 1;
        return 1;
      },
      hasVerifiedSsoProvider: async () => {
        ssoQueries += 1;
        return true;
      },
      isHeaderAuthEnabled: () => false,
    });
    const hook = plugin.hooks.before[0];

    expect(hook.matcher({ path: "/sign-in/email" } as any)).toBe(true);
    expect(hook.matcher({ path: "/sign-up/email" } as any)).toBe(true);
    expect(hook.matcher({ path: "/sign-in/sso" } as any)).toBe(false);

    await withDisablePasswordLogin(undefined, async () => {
      await hook.handler({ path: "/sign-in/email", context: {} } as any);
      expect(userQueries).toBe(0);
      expect(ssoQueries).toBe(0);
    });
  });

  it("refuses password auth endpoints when disabled and an alternative method is active", async () => {
    const plugin = passwordLoginGuardPlugin({
      countUsers: async () => 2,
      hasVerifiedSsoProvider: async () => true,
      isHeaderAuthEnabled: () => false,
    });
    const hook = plugin.hooks.before[0];

    await withDisablePasswordLogin("true", async () => {
      for (const path of [
        "/sign-in/email",
        "/sign-up/email",
        "/request-password-reset",
        "/reset-password",
        "/reset-password/token-1",
      ]) {
        await expect(hook.handler({ path, context: {} } as any)).rejects.toMatchObject({
          status: "FORBIDDEN",
          body: { code: PASSWORD_LOGIN_DISABLED_CODE },
        });
      }
    });
  });

  it("allows password auth when no verified SSO provider and no header auth exist", async () => {
    const plugin = passwordLoginGuardPlugin({
      countUsers: async () => 1,
      hasVerifiedSsoProvider: async () => false,
      isHeaderAuthEnabled: () => false,
    });
    const hook = plugin.hooks.before[0];

    await withDisablePasswordLogin("true", async () => {
      await hook.handler({ path: "/sign-in/email", context: {} } as any);
    });
  });

  it("allows initial sign-up when zero users exist even with header auth enabled", async () => {
    let ssoLookups = 0;
    const plugin = passwordLoginGuardPlugin({
      countUsers: async () => 0,
      hasVerifiedSsoProvider: async () => {
        ssoLookups += 1;
        return true;
      },
      isHeaderAuthEnabled: () => true,
    });
    const hook = plugin.hooks.before[0];

    await withDisablePasswordLogin("true", async () => {
      await hook.handler({ path: "/sign-up/email", context: {} } as any);
      expect(ssoLookups).toBe(0);
    });
  });

  it("refuses password auth when header auth is active without SSO providers", async () => {
    let ssoLookups = 0;
    const plugin = passwordLoginGuardPlugin({
      countUsers: async () => 1,
      hasVerifiedSsoProvider: async () => {
        ssoLookups += 1;
        return false;
      },
      isHeaderAuthEnabled: () => true,
    });
    const hook = plugin.hooks.before[0];

    await withDisablePasswordLogin("true", async () => {
      await expect(
        hook.handler({ path: "/sign-in/email", context: {} } as any),
      ).rejects.toMatchObject({
        status: "FORBIDDEN",
        body: { code: PASSWORD_LOGIN_DISABLED_CODE },
      });
      // Header auth is already an active alternative, so no SSO lookup is needed.
      expect(ssoLookups).toBe(0);
    });
  });
});

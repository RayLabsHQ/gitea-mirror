import { eq, sql } from "drizzle-orm";
import { db, ssoProviders, users } from "./db";
import { isHeaderAuthEnabled } from "./auth-header";
import {
  isPasswordLoginDisableRequested,
  notePasswordLoginSafetyFallback,
  resolvePasswordLoginPolicy,
  type PasswordLoginPolicy,
} from "./auth-password-guard";

/**
 * Evaluates the live email/password login policy against the environment and
 * database. Fast-paths without touching the database when
 * AUTH_DISABLE_PASSWORD_LOGIN is not enabled.
 */
export async function getPasswordLoginPolicy(): Promise<PasswordLoginPolicy> {
  const disableRequested = isPasswordLoginDisableRequested();
  if (!disableRequested) {
    const policy = resolvePasswordLoginPolicy({
      disableRequested: false,
      userCount: 0,
      hasVerifiedSsoProvider: false,
      headerAuthEnabled: false,
    });
    notePasswordLoginSafetyFallback(policy);
    return policy;
  }

  const [userRow] = await db
    .select({ count: sql<number>`count(*)` })
    .from(users);
  const userCount = Number(userRow?.count ?? 0);

  const headerAuthEnabled = isHeaderAuthEnabled();
  let hasVerifiedSsoProvider = false;
  if (userCount > 0 && !headerAuthEnabled) {
    const [providerRow] = await db
      .select({ id: ssoProviders.id })
      .from(ssoProviders)
      .where(eq(ssoProviders.domainVerified, true))
      .limit(1);
    hasVerifiedSsoProvider = Boolean(providerRow);
  }

  const policy = resolvePasswordLoginPolicy({
    disableRequested: true,
    userCount,
    hasVerifiedSsoProvider,
    headerAuthEnabled,
  });
  notePasswordLoginSafetyFallback(policy);
  return policy;
}

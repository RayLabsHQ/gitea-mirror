import { eq, sql } from "drizzle-orm";
import { db, ssoProviders, users } from "./db";
import { isHeaderAuthEnabled } from "./auth-header";
import {
  isPasswordLoginDisableRequested,
  notePasswordLoginSafetyFallback,
  resolvePasswordLoginPolicy,
  type PasswordLoginPolicy,
} from "./auth-password-guard";

export async function countUsers(): Promise<number> {
  const [row] = await db.select({ count: sql<number>`count(*)` }).from(users);
  return Number(row?.count ?? 0);
}

export async function hasVerifiedSsoProvider(): Promise<boolean> {
  const [row] = await db
    .select({ id: ssoProviders.id })
    .from(ssoProviders)
    .where(eq(ssoProviders.domainVerified, true))
    .limit(1);
  return Boolean(row);
}

/**
 * Evaluates the live email/password login policy against the environment and
 * database. Fast-paths without touching the database when
 * AUTH_DISABLE_PASSWORD_LOGIN is not enabled.
 */
export async function getPasswordLoginPolicy(): Promise<PasswordLoginPolicy> {
  const disableRequested = isPasswordLoginDisableRequested();
  let userCount = 0;
  let headerAuthEnabled = false;
  let verifiedSso = false;
  if (disableRequested) {
    userCount = await countUsers();
    headerAuthEnabled = isHeaderAuthEnabled();
    verifiedSso = userCount > 0 && !headerAuthEnabled && (await hasVerifiedSsoProvider());
  }

  const policy = resolvePasswordLoginPolicy({
    disableRequested,
    userCount,
    hasVerifiedSsoProvider: verifiedSso,
    headerAuthEnabled,
  });
  notePasswordLoginSafetyFallback(policy);
  return policy;
}

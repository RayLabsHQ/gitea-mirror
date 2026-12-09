/** Text helpers for the two-factor screens (#552), kept free of React for tests. */

/** The messages under `twoFactor.errors` this helper reads. */
export type TwoFactorErrorKey =
  | "wrongPassword"
  | "invalidCode"
  | "invalidBackupCode"
  | "loginTimedOut"
  | "tooManyAttempts"
  | "accountLocked"
  | "verificationFailed";

function errorKey(code: string | undefined): TwoFactorErrorKey | null {
  switch (code) {
    case "INVALID_PASSWORD":
      return "wrongPassword";
    case "INVALID_CODE":
      return "invalidCode";
    case "INVALID_BACKUP_CODE":
      return "invalidBackupCode";
    case "INVALID_TWO_FACTOR_COOKIE":
      return "loginTimedOut";
    case "TOO_MANY_ATTEMPTS_REQUEST_NEW_CODE":
      return "tooManyAttempts";
    case "ACCOUNT_TEMPORARILY_LOCKED":
      return "accountLocked";
    default:
      return null;
  }
}

/**
 * Plain words for the two-factor plugin's error codes, in the interface
 * language: `t` is `useTranslations("twoFactor.errors")`. Any other error
 * keeps its own message, else the fallback, else "Verification failed".
 */
export function twoFactorErrorText(
  error: { code?: string; message?: string } | null | undefined,
  t: (key: TwoFactorErrorKey) => string,
  fallback?: string,
): string {
  const key = errorKey(error?.code);
  if (key) return t(key);
  return error?.message || fallback || t("verificationFailed");
}

/** The secret from an otpauth:// URI, in groups of four for typing by hand. */
export function manualEntryKey(totpURI: string): string {
  try {
    const secret = new URL(totpURI).searchParams.get("secret") ?? "";
    return secret.replace(/(.{4})/g, "$1 ").trim();
  } catch {
    return "";
  }
}

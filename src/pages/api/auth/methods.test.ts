/**
 * GET /api/auth/methods and password-login disablement with lockout safety.
 *
 * Runs in an isolated child so the @/lib/db mock cannot leak into other test
 * files (see src/tests/isolated.ts).
 */
import { describe, test, expect, beforeEach, mock } from "bun:test";
import { Database } from "bun:sqlite";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import * as schema from "@/lib/db/schema";
import { runsIsolated } from "@/tests/isolated";

const isChild = runsIsolated(import.meta.path);

const sqlite = new Database(":memory:");
const db = drizzle({ client: sqlite });

function applyMigrations(): void {
  const folder = join(process.cwd(), "drizzle");
  const journal = JSON.parse(readFileSync(join(folder, "meta", "_journal.json"), "utf8")) as {
    entries: { tag: string }[];
  };
  for (const entry of journal.entries) {
    const sqlText = readFileSync(join(folder, `${entry.tag}.sql`), "utf8");
    for (const statement of sqlText.split("--> statement-breakpoint")) {
      if (statement.trim()) sqlite.run(statement);
    }
  }
}

if (isChild) {
  applyMigrations();
  sqlite.run("PRAGMA foreign_keys = OFF");
  mock.module("@/lib/db", () => ({ ...schema, db }));
}

const route = isChild ? await import("./methods") : ({} as typeof import("./methods"));

async function withEnv<T>(
  overrides: Record<string, string | undefined>,
  fn: () => Promise<T>,
): Promise<T> {
  const saved: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(overrides)) {
    saved[key] = process.env[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    return await fn();
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

function seedUser(id = "u-1", email = "admin@example.com") {
  sqlite.run(
    "INSERT INTO users (id, email, username, name, created_at) VALUES (?, ?, ?, ?, ?)",
    [id, email, "admin", "Admin", 1790000000],
  );
}

function seedProvider(id: string, providerId: string, domainVerified = 1) {
  sqlite.run(
    `INSERT INTO sso_providers (id, issuer, domain, oidc_config, domain_verified, user_id, provider_id, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      id,
      "https://idp.example.com",
      "example.com",
      JSON.stringify({ clientId: "c", clientSecret: "s" }),
      domainVerified,
      "u-1",
      providerId,
      Date.now(),
      Date.now(),
    ],
  );
}

async function callMethods(authenticated = false) {
  const res = await route.GET({
    locals: authenticated ? { user: { id: "u-1" } } : {},
  } as any);
  expect(res.status).toBe(200);
  return (await res.json()) as any;
}

describe.skipIf(!isChild)("GET /api/auth/methods", () => {
  beforeEach(() => {
    sqlite.run("DELETE FROM sso_providers");
    sqlite.run("DELETE FROM users");
  });

  test("enables email/password by default and omits policy details for anonymous callers", async () => {
    seedUser();
    seedProvider("p-1", "pocketid", 1);

    await withEnv(
      {
        AUTH_DISABLE_PASSWORD_LOGIN: undefined,
        HEADER_AUTH_ENABLED: undefined,
        AUTH_DEFAULT_METHOD: "sso",
      },
      async () => {
        const anon = await callMethods(false);
        expect(anon).toEqual({
          emailPassword: true,
          sso: {
            enabled: true,
            providers: [{ id: "p-1", providerId: "pocketid", domain: "example.com" }],
          },
          headerAuth: { enabled: false },
          oidc: { enabled: false },
          defaultMethod: "sso",
        });
        expect(anon.passwordLoginPolicy).toBeUndefined();
        expect(anon.sso.providers[0].domainVerified).toBeUndefined();

        const authed = await callMethods(true);
        expect(authed.passwordLoginPolicy).toEqual({
          disableRequested: false,
          keptEnabledForSafety: false,
        });
      },
    );
  });

  test("disables email/password when AUTH_DISABLE_PASSWORD_LOGIN=true and a verified SSO provider exists", async () => {
    seedUser();
    seedProvider("p-1", "pocketid", 1);

    await withEnv(
      {
        AUTH_DISABLE_PASSWORD_LOGIN: "true",
        HEADER_AUTH_ENABLED: undefined,
      },
      async () => {
        const body = await callMethods(true);
        expect(body.emailPassword).toBe(false);
        expect(body.sso.enabled).toBe(true);
        expect(body.passwordLoginPolicy).toEqual({
          disableRequested: true,
          keptEnabledForSafety: false,
        });
      },
    );
  });

  test("keeps email/password enabled when only an unverified SSO provider exists", async () => {
    seedUser();
    seedProvider("p-unverified", "legacy-idp", 0);

    await withEnv(
      {
        AUTH_DISABLE_PASSWORD_LOGIN: "true",
        HEADER_AUTH_ENABLED: undefined,
      },
      async () => {
        const body = await callMethods(true);
        expect(body.emailPassword).toBe(true);
        expect(body.passwordLoginPolicy).toEqual({
          disableRequested: true,
          keptEnabledForSafety: true,
        });
      },
    );
  });

  test("re-enables email/password automatically if the last SSO provider is removed", async () => {
    seedUser();
    seedProvider("p-1", "pocketid", 1);

    await withEnv(
      {
        AUTH_DISABLE_PASSWORD_LOGIN: "true",
        HEADER_AUTH_ENABLED: undefined,
      },
      async () => {
        expect((await callMethods(true)).emailPassword).toBe(false);

        sqlite.run("DELETE FROM sso_providers WHERE id = 'p-1'");
        const afterDelete = await callMethods(true);
        expect(afterDelete.emailPassword).toBe(true);
        expect(afterDelete.passwordLoginPolicy).toEqual({
          disableRequested: true,
          keptEnabledForSafety: true,
        });
      },
    );
  });

  test("disables email/password when header auth is active without SSO providers", async () => {
    seedUser();

    await withEnv(
      {
        AUTH_DISABLE_PASSWORD_LOGIN: "true",
        HEADER_AUTH_ENABLED: "true",
      },
      async () => {
        const body = await callMethods(true);
        expect(body.emailPassword).toBe(false);
        expect(body.sso.enabled).toBe(false);
        expect(body.headerAuth.enabled).toBe(true);
        expect(body.passwordLoginPolicy).toEqual({
          disableRequested: true,
          keptEnabledForSafety: false,
        });
      },
    );
  });

  test("keeps email/password enabled when zero users exist (initial setup)", async () => {
    seedProvider("p-1", "pocketid", 1);

    await withEnv(
      {
        AUTH_DISABLE_PASSWORD_LOGIN: "true",
        HEADER_AUTH_ENABLED: "true",
      },
      async () => {
        const body = await callMethods(true);
        expect(body.emailPassword).toBe(true);
        expect(body.passwordLoginPolicy).toEqual({
          disableRequested: true,
          keptEnabledForSafety: true,
        });
      },
    );
  });
});

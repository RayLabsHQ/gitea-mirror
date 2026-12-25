// First, so the console is filtered by LOG_LEVEL before anything else logs (#603).
import './lib/log-level-install';
import { defineMiddleware } from 'astro:middleware';
import { initializeRecovery, hasJobsNeedingRecovery, getRecoveryStatus, closeAbandonedJobs } from './lib/recovery';
import { startCleanupService, stopCleanupService } from './lib/cleanup-service';
import { startSchedulerService, stopSchedulerService } from './lib/scheduler-service';
import { startRepositoryCleanupService, stopRepositoryCleanupService } from './lib/repository-cleanup-service';
import { initializeShutdownManager, registerShutdownCallback } from './lib/shutdown-manager';
import { setupSignalHandlers } from './lib/signal-handlers';
import { auth } from './lib/auth';
import { isHeaderAuthEnabled } from './lib/auth-header';
import { mintSessionFromHeaders } from './lib/auth-header-bridge';
import { initializeConfigFromEnv } from './lib/env-config-loader';
import { db, users } from './lib/db';
import { asc } from 'drizzle-orm';
import { startAutoLogLevel } from './lib/log-level';
import { rememberLogAccount } from './lib/log-accounts';
import { keepServerLogOnDisk } from './lib/server-log-files';
import { getBasePath } from './lib/base-path';
import { apiNotFoundResponse, isApiNotFoundPage } from './lib/api-not-found';
import { refuseReadOnlyApiKey } from './lib/api-key-access';

const ASTRO_INTERNAL_ASSET_PATH_PATTERN = /(["'])\/(_astro\/|_server-islands\/|_image\b)/g;

function prefixAstroInternalAssetPaths(html: string, basePath: string): string {
  return html.replace(ASTRO_INTERNAL_ASSET_PATH_PATTERN, `$1${basePath}/$2`);
}

// Flag to track whether the *startup* recovery pass has run. This
// only gates the post-startup chain (cleanup service, scheduler,
// etc.) and which log line the first pass prints. It does
// NOT gate subsequent recovery attempts, see below.
let recoveryInitialized = false;
// Throttle for runtime recovery retries (separate from the
// initializeRecovery() 5-minute throttle inside recovery.ts, which is
// keyed on `lastRecoveryAttempt`). This prevents one middleware
// invocation from triggering recovery while another is in flight.
// Once a recovery run has started, the latch is held until that run
// settles, even if the request that started it stops waiting.
let recoveryInFlight = false;
// How a request that stopped waiting for recovery tells that apart from a
// recovery that failed.
const RECOVERY_WAIT_TIMEOUT = 'Middleware recovery timeout';
let cleanupServiceStarted = false;
let schedulerServiceStarted = false;
let repositoryCleanupServiceStarted = false;
let shutdownManagerInitialized = false;
let envConfigInitialized = false;
let envConfigCheckCount = 0; // Track attempts to avoid excessive checking

/** When the first account was created, for the auto log level (#603). */
async function firstAccountCreatedAt(): Promise<Date | null> {
  const [first] = await db
    .select({ createdAt: users.createdAt })
    .from(users)
    .orderBy(asc(users.createdAt))
    .limit(1);
  return first?.createdAt ?? null;
}

export const onRequest = defineMiddleware(async (context, next) => {
  const basePath = getBasePath();

  // Auto log level: full detail for the first day after setup, then info.
  // Runs once per process and does nothing when LOG_LEVEL is set.
  startAutoLogLevel(firstAccountCreatedAt);

  // The runtime server did this already; the dev server and dist/server/entry.mjs
  // started on its own do it here. Once per process.
  if (process.env.NODE_ENV !== 'test') keepServerLogOnDisk();

  // Set-Cookie headers we mint during the header-auth bridge below.
  // Forwarded onto the outbound response after `next()` so the browser
  // persists the Better Auth session cookie. Until that happens the
  // SPA's /api/auth/get-session call returns null and bounces to
  // /login — see the bridge block for the full rationale.
  let pendingSetCookies: string[] = [];

  // First, try Better Auth session (cookie-based)
  try {
    const session = await auth.api.getSession({
      headers: context.request.headers,
    });

    if (session) {
      context.locals.user = session.user;
      context.locals.session = session.session;
    } else if (isHeaderAuthEnabled()) {
      // No cookie session, but header auth is on. Call the
      // header-auth plugin endpoint to mint a real Better Auth
      // session from the trusted upstream headers, then forward the
      // Set-Cookie onto the outbound response so the SPA's next
      // /api/auth/get-session call carries the cookie. Without this
      // bridge the React app sees null on mount and redirects to
      // /login even though server-rendered code paths know the user.
      const bridge = await mintSessionFromHeaders(context.request);
      if (bridge) {
        context.locals.user = bridge.user;
        context.locals.session = bridge.session;
        pendingSetCookies = bridge.setCookies;
      } else {
        context.locals.user = null;
        context.locals.session = null;
      }
    } else {
      context.locals.user = null;
      context.locals.session = null;
    }
  } catch {
    // If there's an error getting the session, set to null
    context.locals.user = null;
    context.locals.session = null;
  }

  // New accounts and changed names, for the log (#868).
  if (context.locals.user) rememberLogAccount(context.locals.user);

  // Initialize shutdown manager and signal handlers first
  if (!shutdownManagerInitialized) {
    try {
      console.debug('🔧 Initializing shutdown manager and signal handlers...');
      initializeShutdownManager();
      setupSignalHandlers();
      shutdownManagerInitialized = true;
      console.debug('✅ Shutdown manager and signal handlers initialized');
    } catch (error) {
      console.error('❌ Failed to initialize shutdown manager:', error);
      // Continue anyway - this shouldn't block the application
    }
  }

  // Initialize configuration from environment variables
  // Optimized to minimize performance impact:
  // - Once initialized, no checks are performed (envConfigInitialized = true)
  // - Limits checks to first 100 requests to avoid DB queries on every request if no users exist
  // - After user creation, env vars load on next request and flag is set permanently
  if (!envConfigInitialized && envConfigCheckCount < 100) {
    envConfigCheckCount++;
    
    // Only check every 10th request after the first 10 to reduce DB load
    const shouldCheck = envConfigCheckCount <= 10 || envConfigCheckCount % 10 === 0;
    
    if (shouldCheck) {
      try {
        const hasUsers = await db.select().from(users).limit(1).then(u => u.length > 0);
        
        if (hasUsers) {
          // We have users now, try to initialize config
          await initializeConfigFromEnv();
          envConfigInitialized = true; // This ensures we never check again
          console.log('✅ Environment configuration loaded after user creation');
        }
      } catch (error) {
        console.error('⚠️  Failed to initialize configuration from environment:', error);
        // Continue anyway - environment config is optional
      }
    }
  }

  // Run recovery if jobs need it.
  //
  // The previous implementation used a once-per-process gate, so
  // any mid-runtime interruption (a sync that started after boot,
  // crashed mid-flight, and never got back to the resume path)
  // would sit at `in_progress=true` forever: the periodic detector
  // kept finding it, but the resumer never re-fired. This block
  // now re-evaluates on every request, gated by `recoveryInFlight`
  // (per-process) plus the 5-minute throttle inside
  // `initializeRecovery()` (which prevents thrashing if a resume
  // cycle keeps failing).
  //
  // A request only waits a bounded time for recovery, but the latch
  // stays held until the recovery promise itself settles. Releasing
  // it on the request timeout let later requests start overlapping
  // attempts against the same jobs (issue #372).
  if (!recoveryInFlight) {
    recoveryInFlight = true;
    let latchFollowsRecovery = false;

    try {
      // Jobs an older version's shutdown left stopped but unfinished (#610).
      // Recovery below only runs when there is something to resume, so this
      // runs on its own, once.
      if (!recoveryInitialized) {
        await closeAbandonedJobs().catch((error) => {
          console.warn('Could not close jobs left unfinished by a restart:', error);
        });
      }

      // Check if recovery is actually needed before attempting
      const needsRecovery = await hasJobsNeedingRecovery();

      if (needsRecovery) {
        if (!recoveryInitialized) {
          // Expected after any restart, clean or not (#620).
          console.log('Resuming jobs the previous run left unfinished');
        } else {
          console.warn('⚠️  Middleware detected jobs needing recovery mid-run (sync interrupted after startup)');
        }
        console.debug('Attempting recovery from middleware...');

        const recoveryPromise = initializeRecovery({
          skipIfRecentAttempt: true,
          maxRetries: 2,
          retryDelay: 3000,
        });
        latchFollowsRecovery = true;
        recoveryPromise
          .catch(() => false)
          .finally(() => {
            recoveryInFlight = false;
          });

        // Bound how long this request waits; the recovery keeps running.
        let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
        const timeout = new Promise<boolean>((_, reject) => {
          timeoutHandle = setTimeout(() => reject(new Error(RECOVERY_WAIT_TIMEOUT)), 15000);
        });

        try {
          const recoveryResult = await Promise.race([recoveryPromise, timeout]);

          if (recoveryResult) {
            console.log('✅ Middleware recovery completed successfully');
          } else {
            console.warn('⚠️  Middleware recovery completed with some issues');
          }
        } finally {
          clearTimeout(timeoutHandle);
        }
      } else if (!recoveryInitialized) {
        // Only log this on the first request; otherwise we'd spam
        // it on every request.
        console.log('✅ No interrupted jobs to resume');
      }

      recoveryInitialized = true;
    } catch (error) {
      if (error instanceof Error && error.message === RECOVERY_WAIT_TIMEOUT) {
        // Not a failure: the request only stops waiting. Recovery carries on
        // and logs its own result when it is done (#620).
        console.log('Resuming interrupted jobs continues in the background');
      } else {
        console.error('⚠️  Middleware recovery failed:', error);
        console.warn('Application will continue, but some jobs may remain interrupted');
      }

      // Log recovery status for debugging
      const status = getRecoveryStatus();
      console.debug('Recovery status:', status);

      recoveryInitialized = true;
    } finally {
      // Once recovery has started, the latch is released when it settles
      // (see above), not when this request stops waiting.
      if (!latchFollowsRecovery) {
        recoveryInFlight = false;
      }
    }
  }

  // Start cleanup service only once after recovery is complete
  if (recoveryInitialized && !cleanupServiceStarted) {
    try {
      console.debug('Starting automatic database cleanup service...');
      startCleanupService();

      // Register cleanup service shutdown callback
      registerShutdownCallback(async () => {
        console.debug('🛑 Shutting down cleanup service...');
        stopCleanupService();
      });

      cleanupServiceStarted = true;
    } catch (error) {
      console.error('Failed to start cleanup service:', error);
      // Don't fail the request if cleanup service fails to start
    }
  }

  // Start scheduler service only once after recovery is complete
  if (recoveryInitialized && !schedulerServiceStarted) {
    try {
      console.debug('Starting automatic mirror scheduler service...');
      // Start the scheduler service (now async)
      startSchedulerService().catch(error => {
        console.error('Error in scheduler service startup:', error);
      });

      // Register scheduler service shutdown callback
      registerShutdownCallback(async () => {
        console.debug('🛑 Shutting down scheduler service...');
        stopSchedulerService();
      });

      schedulerServiceStarted = true;
    } catch (error) {
      console.error('Failed to start scheduler service:', error);
      // Don't fail the request if scheduler service fails to start
    }
  }

  // Start repository cleanup service only once after recovery is complete
  if (recoveryInitialized && !repositoryCleanupServiceStarted) {
    try {
      console.debug('Starting repository cleanup service...');
      startRepositoryCleanupService();

      // Register repository cleanup service shutdown callback
      registerShutdownCallback(async () => {
        console.debug('🛑 Shutting down repository cleanup service...');
        stopRepositoryCleanupService();
      });

      repositoryCleanupServiceStarted = true;
    } catch (error) {
      console.error('Failed to start repository cleanup service:', error);
      // Don't fail the request if repository cleanup service fails to start
    }
  }

  // A read only API key may look but not change anything.
  const readOnlyRefusal = await refuseReadOnlyApiKey({
    request: context.request,
    pathname: context.url.pathname,
    sessionId: context.locals.session?.id,
  });
  if (readOnlyRefusal) return readOnlyRefusal;

  // Continue with the request
  let response = await next();

  if (isApiNotFoundPage(context.url.pathname, response)) {
    response = apiNotFoundResponse(context.request.method, context.url.pathname);
  }

  // Forward any Set-Cookie headers minted by the header-auth bridge
  // onto the outbound response. Done before the early returns below so
  // every return path (basePath rewrite, non-HTML responses, etc.)
  // carries the cookie. The body-rewrite branch further down clones
  // `response.headers`, so anything appended here survives the clone.
  for (const cookie of pendingSetCookies) {
    response.headers.append("set-cookie", cookie);
  }

  if (basePath === "/") {
    return response;
  }

  const contentType = response.headers.get("content-type") ?? "";
  if (!contentType.includes("text/html")) {
    return response;
  }

  const body = await response.text();
  const rewrittenBody = prefixAstroInternalAssetPaths(body, basePath);
  if (rewrittenBody === body) {
    return response;
  }

  const headers = new Headers(response.headers);
  headers.delete("content-length");

  return new Response(rewrittenBody, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
});

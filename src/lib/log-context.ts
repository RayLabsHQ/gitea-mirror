/**
 * Which repository a log line is about (#652).
 *
 * Several repositories are mirrored and synced at once, so their lines mix in
 * the log, and many messages only say "PR #18174" or a repository's short
 * name. A mirror or sync runs inside `withRepositoryLog`, and the console
 * filter in log-level.ts puts the repository after the level of every line
 * written meanwhile, unless the line names it already:
 *
 *   2026-12-02T23:27:41.521Z WARN  [bar/foo] [Pull Requests] Could not sync PR #18174 in full
 *
 * The repository follows the work through awaits and timers. It does not
 * follow work that a shared queue runs later on behalf of whoever is next:
 * Octokit's throttling queue runs one repository's request from inside
 * another's. Lines written from there would name the wrong repository, so
 * that code logs through `outsideRepositoryLog`, and its lines name the
 * request path instead.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import type { ActivityStatus } from "@/types/Repository";

interface LogContext {
  repository: string;
  /** When the work on it started. */
  startedAt: Date;
  /** What the repository showed right before that, when it is known. */
  previousStatus?: ActivityStatus;
  /** Whether the Activity Log has an entry saying it failed. */
  failureRecorded?: boolean;
}

// The server entry, the middleware and the startup scripts can each carry a
// copy of this module; they must share one store.
const STORE_KEY = Symbol.for("gitea-mirror.log-context");

function store(): AsyncLocalStorage<LogContext> {
  const holder = globalThis as unknown as Record<symbol, AsyncLocalStorage<LogContext> | undefined>;
  return (holder[STORE_KEY] ??= new AsyncLocalStorage<LogContext>());
}

/**
 * Run `work` with its log lines naming `repository`. A mirror or sync also
 * gives the status the repository had before it, for the Activity Log (#835).
 */
export function withRepositoryLog<T>(
  repository: string | null | undefined,
  work: () => T,
  previousStatus?: ActivityStatus,
): T {
  const name = repository?.trim();
  if (!name) return work();
  return store().run({ repository: name, startedAt: new Date(), previousStatus }, work);
}

/** Run `work` with no repository on its log lines. */
export function outsideRepositoryLog<T>(work: () => T): T {
  return store().exit(work);
}

/** The repository the current log lines are about, if any. */
export function currentLogRepository(): string | undefined {
  return store().getStore()?.repository;
}

/** When the work on the current repository started, for how long it took. */
export function currentRepositoryWorkStart(): Date | undefined {
  return store().getStore()?.startedAt;
}

/** What the current repository showed before the work on it started. */
export function currentRepositoryPreviousStatus(): ActivityStatus | undefined {
  return store().getStore()?.previousStatus;
}

/** Note that the Activity Log says the current repository's work failed. */
export function noteRepositoryFailureRecorded(): void {
  const context = store().getStore();
  if (context) context.failureRecorded = true;
}

export function isRepositoryFailureRecorded(): boolean {
  return store().getStore()?.failureRecorded ?? false;
}

/**
 * What goes between the level and a message: `[owner/repo] `, or nothing
 * outside a repository's work or when the message names it already.
 */
export function repositoryTag(message: string): string {
  const repository = currentLogRepository();
  if (!repository) return "";
  if (message.toLowerCase().includes(repository.toLowerCase())) return "";
  return `[${repository}] `;
}

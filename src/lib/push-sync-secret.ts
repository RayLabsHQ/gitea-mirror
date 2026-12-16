/** The GitHub webhook's signing secret, or null when sync on push is off. Read on every call, so it follows the environment. */
export function pushSyncSecret(): string | null {
  return process.env.GITHUB_WEBHOOK_SECRET?.trim() || null;
}

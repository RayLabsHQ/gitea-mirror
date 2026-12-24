/** Gitea 28 or later. Forgejo has no API for boards. */
export function supportsProjectBoards(version: string): boolean {
  if (/\+gitea-/i.test(version) || /forgejo/i.test(version)) return false;
  return Number(/^v?(\d+)\./.exec(version.trim())?.[1] ?? 0) >= 28;
}

import { eq } from "drizzle-orm";
import { db, repositories } from "@/lib/db";
import { isGitHubAppCredential } from "@/lib/github-app-credentials";
import { repositoryIdentityKey, type RepositoryIdentityFields } from "@/lib/repo-utils";
import type { SourceProvider } from "@/lib/source-providers/types";

type ListedRepository = RepositoryIdentityFields & {
  fullName: string;
  isStarred?: boolean | null;
};

type TrackedRepository = RepositoryIdentityFields & {
  id: string;
  sourceId?: string | null;
  isStarred?: boolean | null;
};

export async function clearStarsRemovedOnSource({
  sourceId,
  sourceProvider,
  listed,
  starred,
  tracked,
}: {
  sourceId: string;
  sourceProvider: SourceProvider;
  listed: ListedRepository[];
  starred: Array<{ fullName: string }>;
  tracked: TrackedRepository[];
}): Promise<void> {
  const starredNames = new Set(starred.map((repo) => repo.fullName.toLowerCase()));
  const starredRows = new Map(
    tracked
      .filter((row) => row.isStarred && row.sourceId === sourceId)
      .map((row) => [repositoryIdentityKey(row), row] as const)
  );

  for (const repo of listed) {
    if (repo.isStarred || starredNames.has(repo.fullName.toLowerCase())) continue;
    const row = starredRows.get(repositoryIdentityKey(repo));
    if (!row) continue;
    if (isGitHubAppCredential(sourceProvider.connection.token)) return;

    const slash = repo.fullName.lastIndexOf("/");
    try {
      if (await sourceProvider.isRepositoryStarred(repo.fullName.slice(0, slash), repo.fullName.slice(slash + 1))) {
        continue;
      }
    } catch (error) {
      console.warn(
        `[Stars] Could not check whether ${repo.fullName} is still starred, leaving it as starred: ${
          error instanceof Error ? error.message : String(error)
        }`
      );
      continue;
    }

    await db
      .update(repositories)
      .set({ isStarred: false, updatedAt: new Date() })
      .where(eq(repositories.id, row.id));
    console.log(`[Stars] ${repo.fullName} is no longer starred on the source`);
  }
}

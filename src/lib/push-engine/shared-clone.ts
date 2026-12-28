/**
 * Versions up to 3.99.4 kept one clone per repository for all accounts. Such a
 * clone moves to the account's own path when the app has only one account, so
 * an upgrade does not download everything again. With more accounts nobody
 * can say whose it is, so it is removed and the next sync clones afresh.
 */
import { mkdir, rename, stat } from "node:fs/promises";
import path from "node:path";
import { db, users } from "@/lib/db";
import { removeClone } from "./engine";
import { clonePathForRepository, sharedClonePathForRepository, type CloneRepositoryFields } from "./paths";

async function hasOneAccount(): Promise<boolean> {
  return (await db.select({ id: users.id }).from(users).limit(2)).length === 1;
}

const exists = (target: string) => stat(target).then(() => true, () => false);

/** Never fails the sync it comes before: without a clone, that sync makes one. */
export async function settleSharedClone(
  repository: CloneRepositoryFields,
  { root, oneAccount = hasOneAccount }: { root?: string; oneAccount?: () => Promise<boolean> } = {}
): Promise<void> {
  const shared = sharedClonePathForRepository(repository, root);
  try {
    if (!(await exists(shared))) return;
    const own = clonePathForRepository(repository, root);
    if (!(await exists(own)) && (await oneAccount())) {
      await mkdir(path.dirname(own), { recursive: true });
      await rename(shared, own);
    }
    await removeClone(shared);
  } catch (error) {
    console.warn(
      `[Push engine] Could not move the old clone at ${shared}: ${error instanceof Error ? error.message : String(error)}`
    );
  }
}

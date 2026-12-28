import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { clonePathForRepository, sharedClonePathForRepository } from "./paths";
import { settleSharedClone } from "./shared-clone";

const repo = (userId: string) => ({
  userId,
  owner: "acme",
  name: "app",
  cloneUrl: "https://git.example.com/acme/app.git",
  url: "https://git.example.com/acme/app",
  sourceProvider: "gitea" as const,
  sourceUrl: "https://git.example.com",
});
const exists = (target: string) => stat(target).then(() => true, () => false);

let root: string;
beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "shared-clone-"));
  const shared = sharedClonePathForRepository(repo("a"), root);
  await mkdir(shared, { recursive: true });
  await writeFile(path.join(shared, "HEAD"), "ref: refs/heads/main\n");
});
afterEach(() => rm(root, { recursive: true, force: true }));

describe("clones per account", () => {
  test("two accounts with the same repository have their own clone", () => {
    expect(clonePathForRepository(repo("a"), root)).not.toBe(clonePathForRepository(repo("b"), root));
    expect(clonePathForRepository(repo("a"), root)).toBe(path.join(root, "a", "git.example.com", "acme", "app.git"));
  });

  test("the only account keeps the clone an older version made", async () => {
    await settleSharedClone(repo("a"), { root, oneAccount: async () => true });
    expect(await readFile(path.join(clonePathForRepository(repo("a"), root), "HEAD"), "utf8")).toContain("main");
    expect(await exists(sharedClonePathForRepository(repo("a"), root))).toBe(false);
  });

  test("with more accounts the old clone goes to nobody", async () => {
    await settleSharedClone(repo("b"), { root, oneAccount: async () => false });
    expect(await exists(clonePathForRepository(repo("b"), root))).toBe(false);
    expect(await exists(sharedClonePathForRepository(repo("b"), root))).toBe(false);
  });
});

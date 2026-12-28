import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Config } from "@/types/config";
import { deleteSnapshots, measureSnapshots, pruneSnapshots, snapshotOwnerLookup } from "./snapshots";

let root: string;
let config: Partial<Config>;

/** A snapshot file `days` old, with an info file when `repositoryId` is given. */
function snapshot(folder: string, days: number, repositoryId?: string): string {
  const id = `${folder}/s${days}.bundle`;
  const file = path.join(root, "user-1", id);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, "0123456789");
  if (repositoryId) writeFileSync(`${file}.json`, JSON.stringify({ version: 1, repositoryId }));
  const time = new Date(Date.now() - days * 86_400_000);
  utimesSync(file, time, time);
  return id;
}
const exists = (id: string) => existsSync(path.join(root, "user-1", id));

beforeEach(() => {
  root = mkdtempSync(path.join(os.tmpdir(), "gm-snapshots-"));
  config = { userId: "user-1", giteaConfig: { backupDirectory: root } } as unknown as Partial<Config>;
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("snapshots on disk (#880)", () => {
  test("adds up the snapshots without their info files", async () => {
    snapshot("acme/api", 1, "r1");
    snapshot("acme/web", 2);
    expect(await measureSnapshots(config)).toEqual({ count: 2, size: 20 });
  });

  test("deletes a snapshot with its info file, and nothing outside the account's folder", async () => {
    const id = snapshot("acme/api", 1, "r1");
    const outside = path.join(root, "other.bundle");
    writeFileSync(outside, "x");
    const result = await deleteSnapshots(config, [id, "../../other.bundle", "../x/other.bundle", "acme/api"]);
    expect(result).toEqual({ deletedIds: [id], freed: 10, failed: 0 });
    expect(exists(id)).toBe(false);
    expect(exists(`${id}.json`)).toBe(false);
    expect(existsSync(outside)).toBe(true);
  });

  test("retention keeps the newest of each repository, and every one of a removed repository", async () => {
    const ownerOf = snapshotOwnerLookup([
      { id: "r1", location: { owner: "acme", name: "api" } },
      { id: "r2", location: { owner: "acme", name: "web" } },
    ]);
    const kept = [
      snapshot("acme/api", 1, "r1"),
      snapshot("acme/api", 2, "r1"),
      // Only old ones: the newest stays.
      snapshot("acme/web", 90),
      // Taken over folder: these belong to a repository that is gone.
      snapshot("acme/api", 200, "gone"),
      snapshot("acme/api", 201, "gone"),
      snapshot("old/place", 300),
      snapshot("old/place", 301),
    ];
    const pruned = [snapshot("acme/api", 3, "r1"), snapshot("acme/web", 91)];

    const result = await pruneSnapshots(config, ownerOf, { count: 2, days: 30 });
    expect(result.deletedIds.sort()).toEqual(pruned.sort());
    expect(kept.every(exists)).toBe(true);
  });

  test("0 days keeps snapshots of any age up to the count", async () => {
    const ownerOf = snapshotOwnerLookup([{ id: "r1", location: { owner: "acme", name: "api" } }]);
    snapshot("acme/api", 100);
    snapshot("acme/api", 400);
    expect((await pruneSnapshots(config, ownerOf, { count: 5, days: 0 })).deletedIds).toEqual([]);
  });
});

import { describe, expect, test } from "bun:test";
import {
  exceedsStarredSizeLimit,
  normalizeStarredMaxSizeMb,
  partitionStarredBySizeLimit,
  starredMaxSizeMbOf,
} from "./starred-size-limit";

describe("normalizeStarredMaxSizeMb", () => {
  test("keeps a whole number of 1 or more", () => {
    expect(normalizeStarredMaxSizeMb(500)).toBe(500);
    expect(normalizeStarredMaxSizeMb(1)).toBe(1);
    expect(normalizeStarredMaxSizeMb(" 250 ")).toBe(250);
  });

  test("drops fractions", () => {
    expect(normalizeStarredMaxSizeMb(99.9)).toBe(99);
  });

  test("reads empty, zero, negative and unusable values as no limit", () => {
    for (const value of [undefined, null, "", "  ", 0, "0", -5, 0.5, Number.NaN, Infinity, "abc", true, {}]) {
      expect(normalizeStarredMaxSizeMb(value)).toBeNull();
    }
  });

  test("starredMaxSizeMbOf reads it from a config, missing or not", () => {
    expect(starredMaxSizeMbOf({ starredMaxSizeMb: 100 })).toBe(100);
    expect(starredMaxSizeMbOf({})).toBeNull();
    expect(starredMaxSizeMbOf(undefined)).toBeNull();
  });
});

describe("exceedsStarredSizeLimit", () => {
  test("compares the source size in KB of 1024 bytes with the limit in decimal MB", () => {
    expect(exceedsStarredSizeLimit({ size: 97_656 }, 100)).toBe(false);
    expect(exceedsStarredSizeLimit({ size: 97_657 }, 100)).toBe(true);
  });

  test("never holds back without a limit", () => {
    expect(exceedsStarredSizeLimit({ size: 10_000_000 }, null)).toBe(false);
  });

  test("treats a missing or zero size as within the limit", () => {
    expect(exceedsStarredSizeLimit({}, 1)).toBe(false);
    expect(exceedsStarredSizeLimit({ size: null }, 1)).toBe(false);
    expect(exceedsStarredSizeLimit({ size: 0 }, 1)).toBe(false);
  });
});

describe("partitionStarredBySizeLimit", () => {
  const repos = [
    { fullName: "a/small", size: 512 },
    { fullName: "b/huge", size: 4 * 1024 * 1024 },
    { fullName: "c/unknown", size: 0 },
  ];

  test("splits a listing at the limit, keeping order", () => {
    const { kept, tooLarge } = partitionStarredBySizeLimit(repos, 1024);
    expect(kept.map((repo) => repo.fullName)).toEqual(["a/small", "c/unknown"]);
    expect(tooLarge.map((repo) => repo.fullName)).toEqual(["b/huge"]);
  });

  test("keeps everything without a limit", () => {
    const { kept, tooLarge } = partitionStarredBySizeLimit(repos, null);
    expect(kept).toBe(repos);
    expect(tooLarge).toEqual([]);
  });
});

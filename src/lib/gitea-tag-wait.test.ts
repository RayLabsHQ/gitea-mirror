import { describe, expect, test } from "bun:test";
import { waitForPulledTag } from "./gitea-tag-wait";

describe("waitForPulledTag (#746)", () => {
  const sleeps: number[] = [];
  const sleep = async (ms: number) => {
    sleeps.push(ms);
  };

  test("returns as soon as the tag is there", async () => {
    sleeps.length = 0;
    let checks = 0;
    const arrived = await waitForPulledTag({
      hasTag: async () => ++checks >= 3,
      mirrorUpdated: async () => "2026-12-11T10:00:00Z",
      pulledBefore: "2026-12-11T10:00:00Z",
      sleep,
    });
    expect(arrived).toBe(true);
    expect(checks).toBe(3);
    expect(sleeps).toEqual([3000, 3000]);
  });

  test("stops once the pull ran without the tag", async () => {
    sleeps.length = 0;
    let reads = 0;
    const arrived = await waitForPulledTag({
      hasTag: async () => false,
      mirrorUpdated: async () => (++reads >= 2 ? "2026-12-11T10:01:00Z" : "2026-12-11T10:00:00Z"),
      pulledBefore: "2026-12-11T10:00:00Z",
      sleep,
    });
    expect(arrived).toBe(false);
    expect(sleeps).toHaveLength(1);
  });

  test("a tag that lands with the pull counts", async () => {
    let checks = 0;
    const arrived = await waitForPulledTag({
      // Missing on the first look, there after the pull ran.
      hasTag: async () => ++checks > 1,
      mirrorUpdated: async () => "2026-12-11T10:01:00Z",
      pulledBefore: "2026-12-11T10:00:00Z",
      sleep,
    });
    expect(arrived).toBe(true);
  });

  test("gives up after its polls when the pull never runs", async () => {
    sleeps.length = 0;
    const arrived = await waitForPulledTag({
      hasTag: async () => false,
      mirrorUpdated: async () => "2026-12-11T10:00:00Z",
      pulledBefore: "2026-12-11T10:00:00Z",
      polls: 5,
      sleep,
    });
    expect(arrived).toBe(false);
    expect(sleeps).toHaveLength(4);
  });

  test("without the earlier mirror_updated it waits for the tag alone", async () => {
    let reads = 0;
    const arrived = await waitForPulledTag({
      hasTag: async () => false,
      mirrorUpdated: async () => {
        reads++;
        return "2026-12-11T10:01:00Z";
      },
      pulledBefore: undefined,
      polls: 3,
      sleep,
    });
    expect(arrived).toBe(false);
    expect(reads).toBe(0);
  });
});

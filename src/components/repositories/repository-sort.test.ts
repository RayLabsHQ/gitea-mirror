import { describe, expect, test } from "bun:test";
import { QUEUE_FILTER, repositorySort, waitingPosition } from "./repository-sort";

describe("queue filter", () => {
  test("sorts by status only by default, keeping even an explicit import date sort", () => {
    expect(repositorySort({})).toBe("imported-desc");
    expect(repositorySort({ status: QUEUE_FILTER })).toBe("status-asc");
    for (const sort of ["name-asc", "imported-desc"]) {
      expect(repositorySort({ status: QUEUE_FILTER, sort })).toBe(sort);
    }
  });

  test("running rows rank first even if a poll still lists them as waiting", () => {
    const positions = new Map([["a", 2], ["b", 1], ["c", 3]]);
    const rows = [
      { id: "a", status: "synced" },
      { id: "b", status: "imported" },
      { id: "c", status: "syncing" },
      { id: "d", status: "mirroring" },
    ];
    expect(rows.map(row => waitingPosition(row, positions) ?? 0)).toEqual([2, 1, 0, 0]);
  });
});

import { describe, expect, test } from "bun:test";
import { activityStatusEnum, repoStatusEnum } from "@/types/Repository";
import {
  ACTIVITY_STATUSES,
  REPOSITORY_FILTER_STATUSES,
  REPOSITORY_STATUSES,
  countStatuses,
  displayStatus,
  isStatusFilterActive,
  formatStatusFilter,
  matchesStatusFilter,
  parseStatusFilter,
  statusFilterSummary,
  statusLabel,
  toggleStatusFilter,
} from "./repository-status-filter";

test("the filter lists every repository status once", () => {
  expect([...REPOSITORY_STATUSES].sort()).toEqual([...repoStatusEnum.options].sort());
});

test("the Repositories filter adds queued to the repository statuses (#733)", () => {
  expect([...REPOSITORY_FILTER_STATUSES].sort()).toEqual([...repoStatusEnum.options, "queued", "warning"].sort());
  expect(parseStatusFilter("queued,failed", REPOSITORY_FILTER_STATUSES)).toEqual(["queued", "failed"]);
});

test("a waiting repository shows as queued until work on it starts (#733)", () => {
  expect(displayStatus({ status: "synced" }, true)).toBe("queued");
  expect(displayStatus({ status: "failed" }, true)).toBe("queued");
  expect(displayStatus({ status: "syncing" }, true)).toBe("syncing");
  expect(displayStatus({ status: "mirroring" }, true)).toBe("mirroring");
  expect(displayStatus({ status: "synced" }, false)).toBe("synced");
  // Parts were left out (#832).
  expect(displayStatus({ status: "synced", errorMessage: "Not copied: issues" })).toBe("warning");
  expect(displayStatus({ status: "failed", errorMessage: "Gone" })).toBe("failed");
});

describe("parseStatusFilter", () => {
  test("reads a single status, as links before #580 had it", () => {
    expect(parseStatusFilter("failed")).toEqual(["failed"]);
  });

  test("reads several, in the list's order, once each, ignoring case and spaces", () => {
    expect(parseStatusFilter(" Synced,mirrored, syncing,mirrored ")).toEqual(["mirrored", "syncing", "synced"]);
    expect(parseStatusFilter("failed,imported")).toEqual(["imported", "failed"]);
  });

  test("drops unknown values and empties", () => {
    expect(parseStatusFilter("warning,,nope,imported")).toEqual(["imported"]);
    expect(parseStatusFilter("")).toEqual([]);
    expect(parseStatusFilter(undefined)).toEqual([]);
  });
});

describe("formatStatusFilter", () => {
  test("writes known statuses in order", () => {
    expect(formatStatusFilter(new Set(["synced", "mirrored", "bogus"]))).toBe("mirrored,synced");
    expect(formatStatusFilter([])).toBe("");
  });
});

describe("statusFilterSummary", () => {
  test("none and every status both read as All statuses", () => {
    expect(statusFilterSummary("")).toBe("All statuses");
    expect(statusFilterSummary(REPOSITORY_STATUSES.join(","))).toBe("All statuses");
  });

  test("one status by name, all but one by the one left out, otherwise a count", () => {
    expect(statusFilterSummary("pending-approval")).toBe("Pending approval");
    expect(statusFilterSummary(REPOSITORY_STATUSES.filter((s) => s !== "imported").join(","))).toBe(
      "All but Imported"
    );
    expect(statusFilterSummary("mirrored,synced,syncing")).toBe("3 statuses");
  });
});

test("isStatusFilterActive: none and all hide nothing", () => {
  expect(isStatusFilterActive("")).toBe(false);
  expect(isStatusFilterActive(REPOSITORY_STATUSES.join(","))).toBe(false);
  expect(isStatusFilterActive("failed")).toBe(true);
});

describe("matchesStatusFilter", () => {
  test("an empty selection lets everything through", () => {
    expect(matchesStatusFilter("failed", [])).toBe(true);
    expect(matchesStatusFilter("failed", ["mirrored", "synced"])).toBe(false);
    expect(matchesStatusFilter("synced", ["mirrored", "synced"])).toBe(true);
  });
});

test("statusLabel", () => {
  expect(statusLabel("pending-approval")).toBe("Pending approval");
  expect(statusLabel("synced")).toBe("Synced");
});

test("countStatuses", () => {
  expect(countStatuses([{ status: "synced" }, { status: "failed" }, { status: "synced" }])).toEqual({ synced: 2, failed: 1 });
  expect(countStatuses([])).toEqual({});
});

describe("the Activity Log's list (#611)", () => {
  test("lists every activity status once, warning included", () => {
    expect([...ACTIVITY_STATUSES].sort()).toEqual([...activityStatusEnum.options].sort());
  });

  test("the helpers work on the list they are given", () => {
    expect(parseStatusFilter("warning,failed,nope", ACTIVITY_STATUSES)).toEqual(["failed", "warning"]);
    expect(formatStatusFilter(["warning", "synced"], ACTIVITY_STATUSES)).toBe("synced,warning");
    expect(statusFilterSummary("warning", ACTIVITY_STATUSES)).toBe("Warning");
    const allButSynced = ACTIVITY_STATUSES.filter((status) => status !== "synced").join(",");
    expect(statusFilterSummary(allButSynced, ACTIVITY_STATUSES)).toBe("All but Synced");
    expect(isStatusFilterActive(allButSynced, ACTIVITY_STATUSES)).toBe(true);
    expect(isStatusFilterActive(ACTIVITY_STATUSES.join(","), ACTIVITY_STATUSES)).toBe(false);
    // The repository list is still the default, and has no warning.
    expect(parseStatusFilter("warning")).toEqual([]);
  });
});

describe("toggleStatusFilter, for the Activity Log's chips", () => {
  test("from no filter, a click shows just that status", () => {
    expect(toggleStatusFilter("", "failed", ACTIVITY_STATUSES)).toBe("failed");
  });

  test("further clicks add and take away", () => {
    expect(toggleStatusFilter("failed", "warning", ACTIVITY_STATUSES)).toBe("failed,warning");
    expect(toggleStatusFilter("failed,warning", "failed", ACTIVITY_STATUSES)).toBe("warning");
    expect(toggleStatusFilter("warning", "warning", ACTIVITY_STATUSES)).toBe("");
  });

  test("every status ticked hides nothing, so it counts as no filter", () => {
    expect(toggleStatusFilter(ACTIVITY_STATUSES.join(","), "failed", ACTIVITY_STATUSES)).toBe("failed");
  });

  test("from all but one, a chip takes its status out too", () => {
    const allButSynced = ACTIVITY_STATUSES.filter((status) => status !== "synced");
    const next = toggleStatusFilter(allButSynced.join(","), "failed", ACTIVITY_STATUSES);
    expect(parseStatusFilter(next, ACTIVITY_STATUSES)).toEqual(
      allButSynced.filter((status) => status !== "failed"),
    );
  });
});

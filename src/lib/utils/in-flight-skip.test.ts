import { describe, expect, test } from "bun:test";
import { IN_FLIGHT_SKIP, wasSkippedAsInFlight } from "./in-flight-skip";

describe("wasSkippedAsInFlight (#744)", () => {
  test("recognizes the marker a skipped mirror or sync returns", () => {
    expect(wasSkippedAsInFlight(IN_FLIGHT_SKIP)).toBe(true);
    expect(wasSkippedAsInFlight({ skipped: true, reason: "already-in-progress" })).toBe(true);
  });

  test("anything else is work that was done", () => {
    for (const result of [undefined, null, {}, { skipped: false }, "skipped", { success: true }]) {
      expect(wasSkippedAsInFlight(result)).toBe(false);
    }
  });
});

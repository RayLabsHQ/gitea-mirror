/**
 * Only a job that is still running spins in the Activity Log (#610).
 */
import { describe, expect, test } from "bun:test";
import { presentationFor } from "./ActivityList";

describe("presentationFor", () => {
  test("a running job spins and says it is in progress", () => {
    const p = presentationFor({ status: "mirroring", inProgress: true });
    expect(p.spin).toBe(true);
    expect(p.label).toBe("Mirroring in progress");
  });

  test("a started event or a job a restart cut short does not spin", () => {
    const mirroring = presentationFor({ status: "mirroring", inProgress: false });
    expect(mirroring.spin).toBe(false);
    expect(mirroring.label).toBe("Mirroring started");
    // Not the loader icon, which reads as running even when still.
    expect(mirroring.Icon).not.toBe(presentationFor({ status: "mirroring", inProgress: true }).Icon);

    const syncing = presentationFor({ status: "syncing" });
    expect(syncing.spin).toBe(false);
    expect(syncing.label).toBe("Sync started");
  });

  test("finished statuses are unchanged", () => {
    expect(presentationFor({ status: "synced", inProgress: false }).label).toBe("Sync successful");
    expect(presentationFor({ status: "failed" }).label).toBe("Operation failed");
  });
});

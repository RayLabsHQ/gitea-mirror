/**
 * Only a job that is still running spins in the Activity Log (#610).
 */
import { describe, expect, test } from "bun:test";
import en from "@/i18n/messages/en.json";
import { presentationFor } from "./ActivityList";

/** The English label a row shows. */
const label = (activity: { status: string; inProgress?: boolean | null }) => {
  const key = presentationFor(activity).labelKey;
  return key ? en.activity.statusLabel[key] : undefined;
};

describe("presentationFor", () => {
  test("a running job spins and says it is in progress", () => {
    const p = presentationFor({ status: "mirroring", inProgress: true });
    expect(p.spin).toBe(true);
    expect(label({ status: "mirroring", inProgress: true })).toBe("Mirroring in progress");
  });

  test("a started event or a job a restart cut short does not spin", () => {
    const mirroring = presentationFor({ status: "mirroring", inProgress: false });
    expect(mirroring.spin).toBe(false);
    expect(label({ status: "mirroring", inProgress: false })).toBe("Mirroring started");
    // Not the loader icon, which reads as running even when still.
    expect(mirroring.Icon).not.toBe(presentationFor({ status: "mirroring", inProgress: true }).Icon);

    const syncing = presentationFor({ status: "syncing" });
    expect(syncing.spin).toBe(false);
    expect(label({ status: "syncing" })).toBe("Sync started");
  });

  test("finished statuses are unchanged", () => {
    expect(label({ status: "synced", inProgress: false })).toBe("Sync successful");
    expect(label({ status: "failed" })).toBe("Operation failed");
  });

  test("an unknown status has no label, so the message stands in", () => {
    expect(presentationFor({ status: "something-new" }).labelKey).toBeNull();
  });
});

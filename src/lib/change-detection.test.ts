import { describe, expect, test } from "bun:test";
import {
  CHANGE_DETECTION_EPOCH,
  CHANGE_SIGNAL_MARGIN_MS,
  changeDetectionOptionsKey,
  describeSyncSteps,
  enabledSyncSteps,
  fullSyncIntervalMs,
  fullSyncPhaseMs,
  GITLAB_ACTIVITY_LAG_MS,
  nextFullSyncAt,
  planScheduledSync,
  recordSyncedSteps,
  runsStep,
  signalLagMs,
  SYNC_STEPS,
  type ChangeDetectionState,
  type PlanInput,
  type SyncStep,
} from "./change-detection";
import { parseRepositoryMetadataState, serializeRepositoryMetadataState } from "./metadata-state";

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const NOW = Date.parse("2026-12-11T12:00:00Z");
const SYNCED_AT = NOW - 3 * HOUR;

function state(steps: SyncStep[], overrides: Partial<Record<SyncStep, { at?: number; signal?: string }>> = {}): ChangeDetectionState {
  return {
    options: "key-1",
    steps: Object.fromEntries(
      steps.map((step) => {
        const o = overrides[step] ?? {};
        const entry: { at: string; signal?: string } = { at: new Date(o.at ?? SYNCED_AT).toISOString() };
        if (o.signal !== undefined) entry.signal = o.signal;
        return [step, entry];
      })
    ),
  };
}

function input(overrides: Partial<PlanInput> = {}): PlanInput {
  return {
    state: state(["code", "other"]),
    optionsKey: "key-1",
    enabled: new Set<SyncStep>(["code", "other"]),
    signals: { pushedAt: SYNCED_AT - 2 * HOUR },
    wiki: false,
    lagMs: 0,
    pending: new Set(),
    awaitingPull: false,
    now: NOW,
    fullSyncEveryMs: 7 * DAY,
    // The repository's full sync slot three days after its last sync.
    fullSyncPhaseMs: (SYNCED_AT + 3 * DAY) % (7 * DAY),
    ...overrides,
  };
}

describe("planScheduledSync", () => {
  test("a repository without a push since its last sync is skipped", () => {
    const plan = planScheduledSync(input());
    expect([...plan.steps]).toEqual([]);
    expect(plan.verifyPull).toBe(false);
    expect(plan.reason).toBe("nothing changed");
  });

  test("a push after the last sync runs the code step only", () => {
    const plan = planScheduledSync(input({ signals: { pushedAt: SYNCED_AT + HOUR } }));
    expect([...plan.steps]).toEqual(["code"]);
    expect(plan.full).toBe(false);
  });

  test("a push just before the last sync started still runs, inside the margin", () => {
    const plan = planScheduledSync(input({ signals: { pushedAt: SYNCED_AT - CHANGE_SIGNAL_MARGIN_MS + 1000 } }));
    expect(plan.steps.has("code")).toBe(true);
  });

  test("an unknown last push runs the code step (stale or failed listing)", () => {
    const plan = planScheduledSync(input({ signals: {} }));
    expect([...plan.steps]).toEqual(["code"]);
    expect(plan.reason).toContain("not known");
  });

  test("no earlier record syncs everything", () => {
    const plan = planScheduledSync(input({ state: undefined }));
    expect(plan.full).toBe(true);
    expect([...plan.steps].sort()).toEqual(["code", "other"]);
  });

  test("changed options, destination or app version sync everything", () => {
    const plan = planScheduledSync(input({ optionsKey: "key-2" }));
    expect(plan.full).toBe(true);
    expect(plan.reason).toContain("options");
  });

  describe("full sync (the safety net)", () => {
    const WEEK = 7 * DAY;
    /** A phase that puts the repository's slot `offset` after SYNCED_AT. */
    const slotAfterSync = (offset: number) => (((SYNCED_AT + offset) % WEEK) + WEEK) % WEEK;

    test("every seven scheduled runs, between daily and every 30 days", () => {
      expect(fullSyncIntervalMs(DAY)).toBe(WEEK);
      expect(fullSyncIntervalMs(8 * HOUR)).toBe(56 * HOUR);
      expect(fullSyncIntervalMs(HOUR)).toBe(DAY);
      expect(fullSyncIntervalMs(2 * DAY)).toBe(14 * DAY);
      expect(fullSyncIntervalMs(WEEK)).toBe(30 * DAY);
      // A gap that is not known gives a week.
      expect(fullSyncIntervalMs(null)).toBe(WEEK);
      expect(fullSyncIntervalMs(undefined)).toBe(WEEK);
      expect(fullSyncIntervalMs(Number.NaN)).toBe(WEEK);
    });

    test("comes due at the repository's own slot after its last sync", () => {
      const due = planScheduledSync(input({ fullSyncPhaseMs: slotAfterSync(2 * HOUR) }));
      expect(due.full).toBe(true);
      expect(due.reason).toContain("full sync is due");
      const notYet = planScheduledSync(input({ fullSyncPhaseMs: slotAfterSync(4 * HOUR) }));
      expect([...notYet.steps]).toEqual([]);
    });

    test("is never more than one interval after the last sync, and exactly one once at its slot", () => {
      for (const id of ["a", "b", "c", "repo-123", "another"]) {
        const phase = fullSyncPhaseMs(id, WEEK);
        expect(phase).toBeGreaterThanOrEqual(0);
        expect(phase).toBeLessThan(WEEK);
        for (const syncedAt of [SYNCED_AT, SYNCED_AT + 1234567, NOW + 3 * DAY]) {
          const next = nextFullSyncAt(syncedAt, phase, WEEK);
          expect(next).toBeGreaterThan(syncedAt);
          expect(next - syncedAt).toBeLessThanOrEqual(WEEK);
          // Synced at the slot, a little late as a scheduled run is: the
          // next one is a week after the slot.
          expect(nextFullSyncAt(next + 20 * 60_000, phase, WEEK)).toBe(next + WEEK);
        }
      }
    });

    test("repositories synced in the same run come due spread over the next week", () => {
      const perDay = new Array(7).fill(0);
      for (let i = 0; i < 7000; i++) {
        const next = nextFullSyncAt(SYNCED_AT, fullSyncPhaseMs(`repo-${i}`, WEEK), WEEK);
        perDay[Math.floor((next - SYNCED_AT - 1) / DAY)]++;
      }
      for (const count of perDay) {
        expect(count).toBeGreaterThan(850);
        expect(count).toBeLessThan(1150);
      }
    });

    test("comes due for every step at the slot, so labels and advisories (no signal) still get synced", () => {
      // Issues synced later than the rest still come due at the same slot.
      const enabled = new Set<SyncStep>(["code", "issues", "other"]);
      const plan = planScheduledSync(
        input({
          enabled,
          state: state(["code", "issues", "other"], { issues: { at: SYNCED_AT + HOUR } }),
          signals: { pushedAt: SYNCED_AT - HOUR, issuesAt: SYNCED_AT - HOUR },
          fullSyncPhaseMs: slotAfterSync(HOUR + 30 * 60_000),
        })
      );
      expect(plan.full).toBe(true);
    });
  });

  test("a step that failed last time (no record) runs again, alone", () => {
    const enabled = new Set<SyncStep>(["code", "releases", "issues", "other"]);
    const plan = planScheduledSync(
      input({
        enabled,
        state: state(["code", "issues", "other"]),
        signals: { pushedAt: SYNCED_AT - HOUR, issuesAt: SYNCED_AT - HOUR, releases: "r1" },
      })
    );
    expect([...plan.steps]).toEqual(["releases", "code"]);
  });

  test("a step with unfinished work runs", () => {
    const enabled = new Set<SyncStep>(["code", "issues", "other"]);
    const plan = planScheduledSync(
      input({
        enabled,
        state: state(["code", "issues", "other"]),
        signals: { pushedAt: SYNCED_AT - HOUR, issuesAt: SYNCED_AT - HOUR },
        pending: new Set(["issues"]),
      })
    );
    expect([...plan.steps]).toEqual(["issues"]);
  });

  test("issues, pull requests and discussions run on their own newest update", () => {
    const enabled = new Set<SyncStep>(["code", "issues", "pullRequests", "discussions", "other"]);
    const plan = planScheduledSync(
      input({
        enabled,
        state: state(["code", "issues", "pullRequests", "discussions", "other"]),
        signals: {
          pushedAt: SYNCED_AT - HOUR,
          issuesAt: SYNCED_AT + HOUR,
          pullRequestsAt: SYNCED_AT - HOUR,
          discussionsAt: 0, // none at all
        },
      })
    );
    expect([...plan.steps]).toEqual(["issues"]);
  });

  test("an unknown issue signal runs the issues step (a GraphQL error, a Gitea source)", () => {
    const enabled = new Set<SyncStep>(["code", "issues", "other"]);
    const plan = planScheduledSync(
      input({ enabled, state: state(["code", "issues", "other"]), signals: { pushedAt: SYNCED_AT - HOUR } })
    );
    expect([...plan.steps]).toEqual(["issues"]);
  });

  test("the signal of a step that is off does not trigger a sync", () => {
    const plan = planScheduledSync(input({ signals: { pushedAt: SYNCED_AT - HOUR, issuesAt: NOW } }));
    expect([...plan.steps]).toEqual([]);
  });

  test("releases bring the code step along, so their new tags are pulled first (#746)", () => {
    const enabled = new Set<SyncStep>(["code", "releases", "other"]);
    const recorded = state(["code", "releases", "other"], { releases: { signal: "r1" } });
    const plan = planScheduledSync(
      input({ enabled, state: recorded, signals: { pushedAt: SYNCED_AT - HOUR, releases: "r2" } })
    );
    expect([...plan.steps]).toEqual(["releases", "code"]);
    expect(plan.reason).toContain("code: the releases run");
    // Nothing new: neither runs.
    const quiet = planScheduledSync(
      input({ enabled, state: recorded, signals: { pushedAt: SYNCED_AT - HOUR, releases: "r1" } })
    );
    expect([...quiet.steps]).toEqual([]);
  });

  test("releases and container images compare fingerprints", () => {
    const enabled = new Set<SyncStep>(["code", "releases", "images", "other"]);
    const recorded = state(["code", "releases", "images", "other"], {
      releases: { signal: "r1" },
      images: { signal: "i1" },
    });
    const base = { enabled, state: recorded };
    expect([...planScheduledSync(input({ ...base, signals: { pushedAt: 0, releases: "r1", images: "i1" } })).steps]).toEqual([]);
    expect([...planScheduledSync(input({ ...base, signals: { pushedAt: 0, releases: "r2", images: "i1" } })).steps]).toEqual(["releases", "code"]);
    expect([...planScheduledSync(input({ ...base, signals: { pushedAt: 0, releases: "r1", images: "i2" } })).steps]).toEqual(["images"]);
    // Not readable (fine-grained token, no packages API): runs.
    expect([...planScheduledSync(input({ ...base, signals: { pushedAt: 0, releases: "r1" } })).steps]).toEqual(["images"]);
  });

  test("with the wiki mirrored, a wiki edit without a push runs the code step", () => {
    const recorded = state(["code", "other"], { code: { signal: "w1" } });
    expect([...planScheduledSync(input({ wiki: true, state: recorded, signals: { pushedAt: 0, wiki: "w1" } })).steps]).toEqual([]);
    const edited = planScheduledSync(input({ wiki: true, state: recorded, signals: { pushedAt: 0, wiki: "w2" } }));
    expect([...edited.steps]).toEqual(["code"]);
    expect(edited.reason).toContain("wiki changed");
    expect([...planScheduledSync(input({ wiki: true, state: recorded, signals: { pushedAt: 0 } })).steps]).toEqual(["code"]);
  });

  test("GitLab's last activity lags up to an hour, so recent activity keeps the step running", () => {
    const lagMs = signalLagMs("gitlab");
    expect(lagMs).toBe(GITLAB_ACTIVITY_LAG_MS);
    expect(signalLagMs("github")).toBe(0);
    // Activity 30 minutes before the last sync: a later push may not have moved it.
    const recent = planScheduledSync(input({ lagMs, signals: { pushedAt: SYNCED_AT - 30 * 60_000 } }));
    expect(recent.steps.has("code")).toBe(true);
    // Two hours before: anything after would have moved it.
    const old = planScheduledSync(input({ lagMs, signals: { pushedAt: SYNCED_AT - 2 * HOUR } }));
    expect([...old.steps]).toEqual([]);
  });

  test("an unconfirmed pull is checked before the code counts as synced", () => {
    const plan = planScheduledSync(input({ awaitingPull: true }));
    expect([...plan.steps]).toEqual([]);
    expect(plan.verifyPull).toBe(true);
    // A push runs the code anyway; nothing to verify separately.
    const pushed = planScheduledSync(input({ awaitingPull: true, signals: { pushedAt: NOW } }));
    expect(pushed.verifyPull).toBe(false);
  });
});

describe("recordSyncedSteps", () => {
  const startedAt = new Date(NOW);

  test("succeeded steps get the start time and their fingerprint, failed ones are forgotten", () => {
    const previous = state(["code", "releases", "issues", "other"]);
    const next = recordSyncedSteps(previous, {
      optionsKey: "key-1",
      startedAt,
      succeeded: ["code", "issues"],
      failed: ["releases"],
      signals: { wiki: "w9", releases: "r9" },
    });
    expect(next.steps.code).toEqual({ at: startedAt.toISOString(), signal: "w9" });
    expect(next.steps.issues).toEqual({ at: startedAt.toISOString() });
    expect(next.steps.releases).toBeUndefined();
    // Not run this time: kept.
    expect(next.steps.other).toEqual(previous.steps.other);
  });

  test("records made under other options are dropped", () => {
    const next = recordSyncedSteps(state(["code", "other"]), {
      optionsKey: "key-2",
      startedAt,
      succeeded: ["code"],
      failed: [],
    });
    expect(Object.keys(next.steps)).toEqual(["code"]);
    expect(next.options).toBe("key-2");
  });

  test("a partial failure retries only the failed step next run", () => {
    const enabled = new Set<SyncStep>(["code", "releases", "issues", "other"]);
    const recorded = recordSyncedSteps(undefined, {
      optionsKey: "key-1",
      startedAt: new Date(SYNCED_AT),
      succeeded: ["code", "issues", "other"],
      failed: ["releases"],
      signals: { releases: "r1" },
    });
    const plan = planScheduledSync(
      input({ enabled, state: recorded, signals: { pushedAt: SYNCED_AT - HOUR, issuesAt: SYNCED_AT - HOUR, releases: "r1" } })
    );
    expect([...plan.steps]).toEqual(["releases", "code"]);
  });

  test("survives the metadata state round trip", () => {
    const metadata = parseRepositoryMetadataState(null);
    metadata.changeDetection = recordSyncedSteps(undefined, {
      optionsKey: "k",
      startedAt,
      succeeded: SYNC_STEPS,
      failed: [],
      signals: { releases: "r", images: "i", wiki: "w" },
    });
    const parsed = parseRepositoryMetadataState(serializeRepositoryMetadataState(metadata));
    expect(parsed.changeDetection).toEqual(metadata.changeDetection);
    // Garbage is dropped rather than trusted.
    const bad = parseRepositoryMetadataState(
      JSON.stringify({ changeDetection: { options: "k", steps: { code: { at: "not a date" }, nonsense: { at: startedAt.toISOString() } } } })
    );
    expect(bad.changeDetection).toEqual({ options: "k", steps: {} });
  });
});

describe("enabledSyncSteps", () => {
  const all = {
    mirrorReleases: true,
    mirrorIssues: true,
    mirrorPullRequests: true,
    mirrorDiscussions: true,
    mirrorContainerImages: true,
  };
  const none = {
    mirrorReleases: false,
    mirrorIssues: false,
    mirrorPullRequests: false,
    mirrorDiscussions: false,
    mirrorContainerImages: false,
  };

  test("follows the options and what each source can give", () => {
    expect([...enabledSyncSteps(none, "github")].sort()).toEqual(["code", "other"]);
    expect([...enabledSyncSteps(all, "github")].sort()).toEqual(
      ["code", "discussions", "images", "issues", "other", "pullRequests", "releases"]
    );
    expect([...enabledSyncSteps(all, null)].length).toBe(7);
    expect([...enabledSyncSteps(all, "gitlab")].sort()).toEqual(["code", "images", "issues", "other", "pullRequests"]);
    expect([...enabledSyncSteps(all, "gitea")].sort()).toEqual(["code", "issues", "other", "pullRequests", "releases"]);
    expect([...enabledSyncSteps(all, "gitee")].sort()).toEqual(["code", "other", "releases"]);
    expect([...enabledSyncSteps(all, "git")].sort()).toEqual(["code", "other"]);
  });
});

describe("changeDetectionOptionsKey", () => {
  test("does not depend on key order, and changes with the options, the destination and the epoch", () => {
    const a = changeDetectionOptionsKey({ options: { a: 1, b: [1, 2] }, destination: { url: "x" } });
    const b = changeDetectionOptionsKey({ options: { b: [1, 2], a: 1 }, destination: { url: "x" } });
    expect(a).toBe(b);
    expect(changeDetectionOptionsKey({ options: { a: 2, b: [1, 2] }, destination: { url: "x" } })).not.toBe(a);
    expect(changeDetectionOptionsKey({ options: { a: 1, b: [1, 2] }, destination: { url: "y" } })).not.toBe(a);
    // A release that bumps the epoch syncs everything once.
    expect(
      changeDetectionOptionsKey({ options: { a: 1, b: [1, 2] }, destination: { url: "x" }, epoch: CHANGE_DETECTION_EPOCH + 1 })
    ).not.toBe(a);
  });
});

describe("helpers", () => {
  test("runsStep runs everything without a plan", () => {
    expect(runsStep(undefined, "code")).toBe(true);
    expect(runsStep({ steps: new Set(["issues"]) }, "code")).toBe(false);
    expect(runsStep({ steps: new Set(["issues"]) }, "issues")).toBe(true);
  });

  test("describeSyncSteps", () => {
    expect(describeSyncSteps(["issues"])).toBe("issues");
    expect(describeSyncSteps(["issues", "releases"])).toBe("issues and releases");
    expect(describeSyncSteps(["issues", "pullRequests", "releases"])).toBe("issues, pull requests and releases");
  });
});

import { beforeEach, describe, expect, mock, test } from "bun:test";
import type { Octokit } from "@octokit/rest";
import {
  forgetSourceActivity,
  noteSourceActivity,
  recordSyncedSteps,
  SYNC_STEPS,
  type SyncStep,
  fullSyncPhaseMs,
} from "./change-detection";
import { syncOptionsKey } from "./change-detection-options";
import { parseRepositoryMetadataState, serializeRepositoryMetadataState } from "./metadata-state";
import { planChangedRepositories, type ChangeDetectionDeps } from "./scheduled-change-detection";
import { resolveMirrorOptions } from "./utils/mirror-overrides";
import type { SourceRecord } from "./sources";
import type { Config } from "@/types/config";

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const NOW = Date.parse("2026-12-11T12:00:00Z");
const RUN_STARTED_AT = NOW - 5 * 60_000;
const SYNCED_AT = NOW - 3 * HOUR;

const source = {
  id: "src-1",
  userId: "user-1",
  provider: "github",
  name: "GitHub",
  url: "https://github.com",
  username: "octo",
  token: "encrypted",
  enabled: true,
} as unknown as SourceRecord;

function makeConfig(gitea: Record<string, unknown> = {}, schedule: Record<string, unknown> = {}): Partial<Config> {
  return {
    userId: "user-1",
    giteaConfig: {
      provider: "gitea",
      url: "https://gitea.example.com",
      token: "t",
      defaultOwner: "mirrors",
      mirrorInterval: "8h",
      mirrorReleases: false,
      mirrorIssues: false,
      mirrorPullRequests: false,
      mirrorDiscussions: false,
      mirrorContainerImages: false,
      wiki: false,
      ...gitea,
    } as unknown as Config["giteaConfig"],
    scheduleConfig: { enabled: true, interval: "1h", ...schedule } as unknown as Config["scheduleConfig"],
  };
}

type Row = Parameters<typeof planChangedRepositories>[0]["rows"][number];

function makeRow(overrides: Partial<Row> = {}): Row {
  return {
    id: "repo-1",
    userId: "user-1",
    name: "app",
    fullName: "octo/app",
    owner: "octo",
    organization: null,
    cloneUrl: "https://github.com/octo/app.git",
    sourceProvider: "github",
    sourceUrl: "https://github.com",
    sourceId: "src-1",
    status: "synced",
    isStarred: false,
    mirrorOverrides: null,
    mirroredLocation: "mirrors/app",
    metadata: null,
    mirrorTokenSetAt: null,
    ...overrides,
  } as unknown as Row;
}

/** A row whose steps were all recorded at `at`, under the current options. */
function recorded(row: Row, config: Partial<Config>, steps: readonly SyncStep[] = SYNC_STEPS, signals = {}): Row {
  const options = resolveMirrorOptions({ config, repository: row as never });
  const state = parseRepositoryMetadataState(row.metadata);
  state.changeDetection = recordSyncedSteps(undefined, {
    optionsKey: syncOptionsKey({ config, options, location: row.mirroredLocation }),
    startedAt: new Date(SYNCED_AT),
    succeeded: steps,
    failed: [],
    signals,
  });
  return { ...row, metadata: serializeRepositoryMetadataState(state) };
}

function makeDeps(overrides: Partial<ChangeDetectionDeps> = {}) {
  const deps = {
    listSources: mock(async () => [source]),
    loadOrganizationOverrides: mock(async () => new Map()),
    sourceToken: mock(async () => "ghp_token"),
    githubClient: mock(() => ({}) as Octokit),
    readGitHubSignals: mock(async () => new Map()),
    containerImageSignal: mock(async () => undefined as string | undefined),
    gitLabImageSignal: mock(async () => undefined as string | undefined),
    probeWiki: mock(async () => ({ status: 404, info: null })),
    mirrorUpdated: mock(async () => null as string | null),
    clearPullRequest: mock(async (_id: string, metadata: string | null) => {
      const state = parseRepositoryMetadataState(metadata);
      delete state.mirrorSyncRequest;
      return serializeRepositoryMetadataState(state);
    }),
    ...overrides,
  };
  return deps;
}

async function plan(config: Partial<Config>, rows: Row[], deps = makeDeps(), scheduleGapMs?: number) {
  return planChangedRepositories({ config, rows, runStartedAt: RUN_STARTED_AT, now: NOW, deps, scheduleGapMs });
}

beforeEach(() => forgetSourceActivity());

describe("planChangedRepositories", () => {
  test("skips a repository with no push since its last sync", async () => {
    const config = makeConfig();
    const row = recorded(makeRow(), config);
    noteSourceActivity(row.id, SYNCED_AT - HOUR, NOW - 60_000);

    const { toSync, skipped } = await plan(config, [row]);
    expect(toSync).toEqual([]);
    expect(skipped.map((r) => r.id)).toEqual(["repo-1"]);
  });

  test("a push syncs the code only", async () => {
    const config = makeConfig();
    const row = recorded(makeRow(), config);
    noteSourceActivity(row.id, SYNCED_AT + HOUR, NOW - 60_000);

    const { toSync } = await plan(config, [row]);
    expect(toSync).toHaveLength(1);
    expect([...toSync[0].plan.steps]).toEqual(["code"]);
    expect(toSync[0].full).toBe(false);
  });

  test("a last push seen before this run started is not trusted", async () => {
    const config = makeConfig();
    const row = recorded(makeRow(), config);
    noteSourceActivity(row.id, SYNCED_AT - HOUR, RUN_STARTED_AT - 60_000);

    const { toSync } = await plan(config, [row]);
    expect([...toSync[0].plan.steps]).toEqual(["code"]);
  });

  test("a repository never recorded gets every step", async () => {
    const config = makeConfig();
    noteSourceActivity("repo-1", SYNCED_AT - HOUR, NOW - 60_000);
    const { toSync } = await plan(config, [makeRow()]);
    expect(toSync[0].full).toBe(true);
    expect([...toSync[0].plan.steps]).toEqual([...SYNC_STEPS]);
  });

  test("a changed setting syncs everything", async () => {
    const before = makeConfig();
    const row = recorded(makeRow(), before);
    noteSourceActivity(row.id, SYNCED_AT - HOUR, NOW - 60_000);
    const { toSync } = await plan(makeConfig({ mirrorInterval: "12h" }), [row]);
    expect(toSync[0].full).toBe(true);
  });

  test("failed and pending repositories, and mirrors holding a replaced token, sync everything", async () => {
    const config = makeConfig();
    const base = recorded(makeRow(), config);
    const rows = [
      { ...base, id: "failed", status: "failed" },
      { ...base, id: "pending", status: "pending" },
      { ...base, id: "token", mirrorTokenSetAt: new Date(NOW - 10 * HOUR) },
    ] as Row[];
    for (const row of rows) noteSourceActivity(row.id, SYNCED_AT - HOUR, NOW - 60_000);
    const replaced = { ...source, tokenChangedAt: new Date(NOW - 2 * HOUR) } as unknown as SourceRecord;

    const { toSync } = await plan(config, rows, makeDeps({ listSources: mock(async () => [replaced]) }));
    expect(toSync.map((s) => [s.repo.id, s.full])).toEqual([
      ["failed", true],
      ["pending", true],
      ["token", true],
    ]);
  });

  test("reads GitHub signals once per source, only the fields some repository uses", async () => {
    const config = makeConfig({ mirrorIssues: true, mirrorReleases: true });
    const rows = [
      recorded(makeRow({ id: "a", fullName: "octo/a", name: "a" }), config, SYNC_STEPS, { releases: "r1" }),
      recorded(makeRow({ id: "b", fullName: "octo/b", name: "b" }), config, SYNC_STEPS, { releases: "r1" }),
    ];
    const readGitHubSignals = mock(async () =>
      new Map([
        ["a", { pushedAt: SYNCED_AT - HOUR, issuesAt: SYNCED_AT - HOUR, releases: "r1" }],
        ["b", { pushedAt: SYNCED_AT - HOUR, issuesAt: SYNCED_AT + HOUR, releases: "r2" }],
      ])
    );
    const deps = makeDeps({ readGitHubSignals: readGitHubSignals as never });

    const { toSync, skipped } = await plan(config, rows, deps);
    expect(readGitHubSignals).toHaveBeenCalledTimes(1);
    const [, requests, fields] = readGitHubSignals.mock.calls[0] as unknown as [unknown, unknown, unknown];
    expect(requests).toEqual([
      { key: "a", owner: "octo", name: "a" },
      { key: "b", owner: "octo", name: "b" },
    ]);
    expect(fields).toEqual({ issues: true, pullRequests: false, discussions: false, releases: true });
    expect(skipped.map((r) => r.id)).toEqual(["a"]);
    expect([...toSync[0].plan.steps].sort()).toEqual(["code", "issues", "releases"]);
    // The new fingerprint is handed to the sync, to be recorded on success.
    expect(toSync[0].plan.signals?.releases).toBe("r2");
  });

  test("without a token no GraphQL is sent and the code step runs", async () => {
    const config = makeConfig();
    const row = recorded(makeRow(), config);
    const deps = makeDeps({ sourceToken: mock(async () => "") });
    const { toSync } = await plan(config, [row], deps);
    expect(deps.readGitHubSignals).not.toHaveBeenCalled();
    expect([...toSync[0].plan.steps]).toEqual(["code"]);
  });

  test("container images compare a fingerprint of the package listing", async () => {
    const config = makeConfig({ mirrorContainerImages: true });
    const listing = "app@2026-12-01T00:00:00Z#4";
    const deps = makeDeps({ containerImageSignal: mock(async () => listing) });
    // First run records the fingerprint the sync is given.
    noteSourceActivity("repo-1", SYNCED_AT - HOUR, NOW - 60_000);
    const first = await plan(config, [makeRow()], deps);
    const fingerprintValue = first.toSync[0].plan.signals?.images;
    expect(fingerprintValue).toBeString();

    const row = recorded(makeRow(), config, SYNC_STEPS, { images: fingerprintValue });
    expect((await plan(config, [row], deps)).skipped).toHaveLength(1);

    const moved = makeDeps({ containerImageSignal: mock(async () => "app@2026-12-11T00:00:00Z#5") });
    const { toSync } = await plan(config, [row], moved);
    expect([...toSync[0].plan.steps]).toEqual(["images"]);
  });

  test("a GitLab project's images compare a fingerprint of its tags (#749)", async () => {
    const config = makeConfig({ mirrorContainerImages: true });
    const gitlab = { ...source, id: "gl", provider: "gitlab", url: "https://gitlab.com", username: "alice" } as unknown as SourceRecord;
    const gitLabRow = (overrides: Partial<Row> = {}) =>
      makeRow({ sourceProvider: "gitlab", sourceUrl: "https://gitlab.com", sourceId: "gl", sourceRepoId: "42", ...overrides } as Partial<Row>);
    const signal = mock(async () => "acme/app#3@latest:sha256:a:2026-12-01T00:00:00Z" as string | undefined);
    const deps = makeDeps({ listSources: mock(async () => [gitlab]), sourceToken: mock(async () => "glpat"), gitLabImageSignal: signal });
    noteSourceActivity("repo-1", SYNCED_AT - HOUR, NOW - 60_000);
    const first = await plan(config, [gitLabRow()], deps);
    const fingerprintValue = first.toSync[0].plan.signals?.images;
    expect(fingerprintValue).toBeString();
    expect(signal).toHaveBeenCalledWith({ provider: "gitlab", url: "https://gitlab.com", username: "alice", token: "glpat" }, "42");
    expect(deps.readGitHubSignals).not.toHaveBeenCalled();

    const row = recorded(gitLabRow(), config, SYNC_STEPS, { images: fingerprintValue });
    // Last activity well before the sync, past GitLab's lag.
    noteSourceActivity(row.id, SYNCED_AT - 3 * HOUR, NOW - 60_000);
    expect((await plan(config, [row], deps)).skipped).toHaveLength(1);

    signal.mockImplementation(async () => "acme/app#4@v2:sha256:b:2026-12-11T00:00:00Z");
    expect([...(await plan(config, [row], deps)).toSync[0].plan.steps]).toEqual(["images"]);

    // Not known: the images step runs.
    signal.mockImplementation(async () => undefined);
    expect([...(await plan(config, [row], deps)).toSync[0].plan.steps]).toEqual(["images"]);
  });

  test("GitLab's last activity also stands for issues and merge requests", async () => {
    const config = makeConfig({ mirrorIssues: true, mirrorPullRequests: true });
    const gitlab = { ...source, id: "gl", provider: "gitlab", url: "https://gitlab.com" } as unknown as SourceRecord;
    const row = recorded(
      makeRow({ sourceProvider: "gitlab", sourceUrl: "https://gitlab.com", sourceId: "gl" }),
      config
    );
    const deps = makeDeps({ listSources: mock(async () => [gitlab]) });

    noteSourceActivity(row.id, SYNCED_AT - 3 * HOUR, NOW - 60_000);
    expect((await plan(config, [row], deps)).skipped).toHaveLength(1);

    // Within GitLab's hour of lag before the last sync: still synced.
    noteSourceActivity(row.id, SYNCED_AT - 30 * 60_000, NOW - 60_000);
    const { toSync } = await plan(config, [row], deps);
    expect([...toSync[0].plan.steps].sort()).toEqual(["code", "issues", "pullRequests"]);
  });

  test("a mirrored wiki is compared by its refs", async () => {
    const config = makeConfig({ wiki: true });
    const row = recorded(makeRow(), config, SYNC_STEPS, { wiki: "digest-1" });
    noteSourceActivity(row.id, SYNCED_AT - HOUR, NOW - 60_000);

    const probeSame = mock(async (_url: string) => ({ status: 200, info: { refsDigest: "digest-1" } }));
    expect((await plan(config, [row], makeDeps({ probeWiki: probeSame }))).skipped).toHaveLength(1);
    expect(probeSame.mock.calls[0][0]).toBe("https://github.com/octo/app.wiki.git");

    const edited = makeDeps({ probeWiki: mock(async () => ({ status: 200, info: { refsDigest: "digest-2" } })) });
    const { toSync } = await plan(config, [row], edited);
    expect([...toSync[0].plan.steps]).toEqual(["code"]);
    expect(toSync[0].plan.signals?.wiki).toBe("digest-2");

    const gone = makeDeps({ probeWiki: mock(async () => ({ status: 404, info: null })) });
    expect((await plan(config, [row], gone)).toSync[0].plan.signals?.wiki).toBe("none");

    // Without a token GitHub answers 401 for a public repository's missing
    // wiki; for a private one that says nothing.
    const anonymous = makeDeps({ sourceToken: mock(async () => ""), probeWiki: mock(async () => ({ status: 401, info: null })) });
    expect((await plan(config, [row], anonymous)).toSync[0].plan.signals?.wiki).toBe("none");
    const privateRow = { ...row, isPrivate: true } as Row;
    expect((await plan(config, [privateRow], anonymous)).toSync[0].plan.signals?.wiki).toBeUndefined();

    const failing = makeDeps({ probeWiki: mock(async () => { throw new Error("timeout"); }) });
    const unknown = await plan(config, [row], failing);
    expect([...unknown.toSync[0].plan.steps]).toEqual(["code"]);
  });

  describe("an outstanding pull request (#493)", () => {
    function awaiting(config: Partial<Config>) {
      const row = recorded(makeRow(), config);
      const state = parseRepositoryMetadataState(row.metadata);
      state.mirrorSyncRequest = {
        requestedAt: new Date(SYNCED_AT).toISOString(),
        mirrorUpdatedBefore: "2026-12-11T08:00:00Z",
      };
      noteSourceActivity(row.id, SYNCED_AT - HOUR, NOW - 60_000);
      return { ...row, metadata: serializeRepositoryMetadataState(state) };
    }

    test("is cleared once the destination has pulled, and nothing else runs", async () => {
      const config = makeConfig();
      const deps = makeDeps({ mirrorUpdated: mock(async () => "2026-12-11T09:05:00Z") });
      const { toSync, skipped } = await plan(config, [awaiting(config)], deps);
      expect(toSync).toEqual([]);
      expect(deps.mirrorUpdated).toHaveBeenCalledWith(config, "mirrors", "app");
      expect(deps.clearPullRequest).toHaveBeenCalledTimes(1);
      expect(parseRepositoryMetadataState(skipped[0].metadata).mirrorSyncRequest).toBeUndefined();
    });

    test("asks again when the destination has not pulled", async () => {
      const config = makeConfig();
      const deps = makeDeps({ mirrorUpdated: mock(async () => "2026-12-11T08:00:00Z") });
      const { toSync } = await plan(config, [awaiting(config)], deps);
      expect([...toSync[0].plan.steps]).toEqual(["code"]);
      expect(deps.clearPullRequest).not.toHaveBeenCalled();
    });

    test("asks again when the destination cannot be read", async () => {
      const config = makeConfig();
      const deps = makeDeps({ mirrorUpdated: mock(async () => { throw new Error("502"); }) });
      const { toSync } = await plan(config, [awaiting(config)], deps);
      expect([...toSync[0].plan.steps]).toEqual(["code"]);
    });
  });

  test("on a push target only the code is planned", async () => {
    const config = makeConfig({ provider: "github", mirrorIssues: true, wiki: true });
    const row = recorded(makeRow(), config);
    noteSourceActivity(row.id, SYNCED_AT - HOUR, NOW - 60_000);
    const deps = makeDeps();
    const { skipped } = await plan(config, [row], deps);
    expect(skipped).toHaveLength(1);
    expect(deps.probeWiki).not.toHaveBeenCalled();
  });

  test("the full sync comes due at the repository's own time in seven runs", async () => {
    const config = makeConfig();
    const syncedAt = (config: Partial<Config>, at: number) => {
      const row = recorded(makeRow(), config);
      const state = parseRepositoryMetadataState(row.metadata);
      for (const step of Object.values(state.changeDetection!.steps)) step!.at = new Date(at).toISOString();
      return { ...row, metadata: serializeRepositoryMetadataState(state) };
    };
    noteSourceActivity("repo-1", NOW - 40 * DAY, NOW - 60_000);

    // repo-1's slot in the week, last passed at `slot`.
    const phase = fullSyncPhaseMs("repo-1", 7 * DAY);
    const slot = phase + Math.floor((NOW - phase) / (7 * DAY)) * 7 * DAY;
    expect(NOW - slot).toBeGreaterThan(2 * 60_000);
    // Synced just before its slot: due now. Just after: not until next week.
    // Daily runs: a full sync a week. Synced just before its slot, due now;
    // just after, not until next week.
    const daily = DAY;
    expect((await plan(config, [syncedAt(config, slot - 60_000)], makeDeps(), daily)).toSync[0].full).toBe(true);
    expect((await plan(config, [syncedAt(config, slot + 60_000)], makeDeps(), daily)).skipped).toHaveLength(1);
    // Hourly runs: a full sync a day, so a sync 30 hours ago has passed its slot.
    const hourly = HOUR;
    expect((await plan(config, [syncedAt(config, NOW - 30 * HOUR)], makeDeps(), hourly)).toSync[0].full).toBe(true);
    // Weekly runs: every 30 days, so a sync 20 days ago before its slot is not due.
    const weekly = 7 * DAY;
    const phase30 = fullSyncPhaseMs("repo-1", 30 * DAY);
    const slot30 = phase30 + Math.floor((NOW - phase30) / (30 * DAY)) * 30 * DAY;
    expect((await plan(config, [syncedAt(config, slot30 + 60_000)], makeDeps(), weekly)).skipped).toHaveLength(1);
    expect((await plan(config, [syncedAt(config, slot30 - 60_000)], makeDeps(), weekly)).toSync[0].full).toBe(true);
  });
});

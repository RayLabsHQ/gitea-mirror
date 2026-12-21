/**
 * Which path a destination takes: Gitea and Forgejo through the pull
 * mirror functions, GitHub and GitLab through the push engine.
 */
import { describe, expect, mock, test } from "bun:test";
import { createMirrorDispatcher, resolveMirrorTransport, type MirrorDispatchDeps } from "./mirror-dispatch";
import { currentLogRepository, noteRepositoryFailureRecorded } from "./log-context";
import { inQueuedBatch, queueRepositories, queuedRepositories, resetRepositoryQueueForTests } from "./repository-queue";
import { ALREADY_DONE_SKIP } from "./utils/in-flight-skip";

function deps() {
  return {
    push: mock<MirrorDispatchDeps["push"]>(async () => "push"),
    giteaMirror: mock<MirrorDispatchDeps["giteaMirror"]>(async () => "gitea-mirror"),
    giteaOrgMirror: mock<MirrorDispatchDeps["giteaOrgMirror"]>(async () => "gitea-org-mirror"),
    giteaSync: mock<MirrorDispatchDeps["giteaSync"]>(async () => "gitea-sync"),
  } satisfies MirrorDispatchDeps;
}

const repository = { id: "r1", name: "tool", fullName: "acme/tool", owner: "acme" } as any;

function configFor(provider: string | undefined) {
  return { userId: "u1", giteaConfig: { provider, url: "https://example.com", token: "t", defaultOwner: "me" } } as any;
}

describe("resolveMirrorTransport", () => {
  test("pull for Gitea and Forgejo, push for GitHub and GitLab, pull when unset", () => {
    expect(resolveMirrorTransport(configFor("gitea"))).toBe("pull");
    expect(resolveMirrorTransport(configFor("forgejo"))).toBe("pull");
    expect(resolveMirrorTransport(configFor("github"))).toBe("push");
    expect(resolveMirrorTransport(configFor("gitlab"))).toBe("push");
    expect(resolveMirrorTransport(configFor(undefined))).toBe("pull");
    expect(resolveMirrorTransport(undefined)).toBe("pull");
  });
});

describe("mirror dispatcher", () => {
  test("mirror to Gitea goes to the user path without an organization", async () => {
    const d = deps();
    const dispatcher = createMirrorDispatcher(d);
    await dispatcher.mirror({ config: configFor("gitea"), octokit: null, repository });
    expect(d.giteaMirror).toHaveBeenCalledTimes(1);
    expect(d.giteaOrgMirror).not.toHaveBeenCalled();
    expect(d.push).not.toHaveBeenCalled();
  });

  test("mirror to Forgejo with an organization goes to the org path", async () => {
    const d = deps();
    const dispatcher = createMirrorDispatcher(d);
    await dispatcher.mirror({ config: configFor("forgejo"), octokit: null, repository, orgName: "acme", giteaOrgId: 3 });
    expect(d.giteaOrgMirror).toHaveBeenCalledTimes(1);
    expect(d.giteaOrgMirror.mock.calls[0][0]).toMatchObject({ orgName: "acme", giteaOrgId: 3 });
    expect(d.giteaMirror).not.toHaveBeenCalled();
  });

  test("mirror to GitHub goes to the push engine even when an organization is given", async () => {
    const d = deps();
    const dispatcher = createMirrorDispatcher(d);
    await dispatcher.mirror({ config: configFor("github"), octokit: null, repository, orgName: "acme" });
    expect(d.push).toHaveBeenCalledTimes(1);
    expect(d.push.mock.calls[0][0]).toMatchObject({ repository, mode: "mirror" });
    expect(d.giteaMirror).not.toHaveBeenCalled();
    expect(d.giteaOrgMirror).not.toHaveBeenCalled();
  });

  test("sync routes by destination too", async () => {
    const d = deps();
    const dispatcher = createMirrorDispatcher(d);
    await dispatcher.sync({ config: configFor("gitlab"), repository });
    await dispatcher.sync({ config: configFor("gitea"), repository });
    expect(d.push).toHaveBeenCalledTimes(1);
    expect(d.push.mock.calls[0][0]).toMatchObject({ mode: "sync" });
    expect(d.giteaSync).toHaveBeenCalledTimes(1);
  });
});

describe("log lines name the repository (#652)", () => {
  test("every path runs inside the repository's log context", async () => {
    const seen: Array<string | undefined> = [];
    const record = async () => {
      await new Promise((resolve) => setTimeout(resolve, 1));
      seen.push(currentLogRepository());
    };
    const dispatcher = createMirrorDispatcher({ push: record, giteaMirror: record, giteaOrgMirror: record, giteaSync: record });

    await dispatcher.mirror({ config: configFor("gitea"), octokit: null, repository });
    await dispatcher.mirror({ config: configFor("gitea"), octokit: null, repository, orgName: "org" });
    await dispatcher.sync({ config: configFor("gitea"), repository });
    await dispatcher.mirror({ config: configFor("github"), octokit: null, repository });
    await dispatcher.sync({ config: configFor("gitlab"), repository });

    expect(seen).toEqual(Array(5).fill("acme/tool"));
    expect(currentLogRepository()).toBeUndefined();
  });
});

describe("the queue (#733)", () => {
  test("starting a mirror or a sync takes the repository out of the queue", async () => {
    resetRepositoryQueueForTests();
    const dispatcher = createMirrorDispatcher(deps());
    queueRepositories("u1", ["r1", "r2"], "sync");
    await dispatcher.sync({ config: configFor("gitea"), repository });
    expect(queuedRepositories("u1")).toEqual([{ id: "r2", kind: "sync" }]);
    queueRepositories("u1", ["r1"], "mirror");
    await dispatcher.mirror({ config: configFor("github"), octokit: null, repository });
    expect(queuedRepositories("u1").map((entry) => entry.id)).toEqual(["r2"]);
    resetRepositoryQueueForTests();
  });
});

describe("repositories another run finished (#781)", () => {
  test("a failure the work did not write to the Activity Log is added, once", async () => {
    const recordFailure = mock(async () => {});
    const failing = (error: Error, recorded: boolean) =>
      createMirrorDispatcher({
        ...deps(),
        recordFailure,
        giteaSync: async () => {
          if (recorded) noteRepositoryFailureRecorded();
          throw error;
        },
      }).sync({ config: configFor("gitea"), repository });
    await expect(failing(new Error("its source was removed"), false)).rejects.toThrow("its source was removed");
    expect(recordFailure).toHaveBeenCalledTimes(1);
    await expect(failing(new Error("refused"), true)).rejects.toThrow("refused");
    expect(recordFailure).toHaveBeenCalledTimes(1);
  });

  test("a batch skips one finished in a later second than it was queued, and nothing else", async () => {
    const queuedAt = Date.UTC(2026, 11, 13, 12, 0, 0, 500);
    let lastMirrored: number | null = queuedAt + 1000;
    const d = { ...deps(), lastMirroredAt: async () => lastMirrored };
    const dispatcher = createMirrorDispatcher(d);
    const config = configFor("gitea");

    expect(await inQueuedBatch(queuedAt, () => dispatcher.sync({ config, repository }))).toBe(ALREADY_DONE_SKIP);
    expect(await inQueuedBatch(queuedAt, () => dispatcher.mirror({ config, octokit: null, repository }))).toBe(ALREADY_DONE_SKIP);
    expect(d.giteaSync).not.toHaveBeenCalled();
    expect(d.giteaMirror).not.toHaveBeenCalled();

    // Outside a batch, such as a single Retry, it always runs.
    expect(await dispatcher.sync({ config, repository })).toBe("gitea-sync");

    // The same second as the queueing, before it, or never: it runs.
    for (const at of [queuedAt + 200, queuedAt - 60_000, null]) {
      lastMirrored = at;
      expect(await inQueuedBatch(queuedAt, () => dispatcher.sync({ config, repository }))).toBe("gitea-sync");
    }
  });
});

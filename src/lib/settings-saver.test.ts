import { describe, expect, test } from "bun:test";
import { SettingsSaver, type SaveRequest } from "./settings-saver";

type Settings = { mirror: string; source: string };

function setup(answers: ("ok" | "fail")[] = []) {
  const sent: SaveRequest<Settings>[] = [];
  const failed: unknown[] = [];
  let release: (() => void) | null = null;
  let hold = false;
  const saver = new SettingsSaver<Settings>({
    // Long enough that only flush() sends in these tests.
    delayMs: 60_000,
    send: async (request) => {
      sent.push(request);
      if (hold) await new Promise<void>((resolve) => (release = resolve));
      if (answers.shift() === "fail") throw new Error("refused");
    },
    onFailed: (error) => failed.push(error),
  });
  return { saver, sent, failed, holdNext: () => (hold = true), release: () => { hold = false; release?.(); } };
}

// The test setup fires setTimeout at once, so the timer is taken out here.
const quiet = async (run: () => Promise<void>) => {
  const original = globalThis.setTimeout;
  globalThis.setTimeout = (() => 1) as unknown as typeof setTimeout;
  try {
    await run();
  } finally {
    globalThis.setTimeout = original;
  }
};

describe("SettingsSaver", () => {
  test("edits to several sections go out together", () => quiet(async () => {
    const { saver, sent } = setup();
    saver.edit({ mirror: "lfs" });
    saver.edit({ source: "starred" });
    await saver.flush();
    expect(sent.map((r) => r.edits)).toEqual([{ mirror: "lfs", source: "starred" }]);
    expect(saver.unsaved).toEqual({});
  }));

  test("a failed edit goes out again with the next one, still confirmed", () => quiet(async () => {
    const { saver, sent, failed } = setup(["fail", "ok"]);
    saver.edit({ source: "moved" }, { confirmSourceChange: true });
    await saver.flush();
    expect(failed).toHaveLength(1);
    expect(saver.unsaved).toEqual({ source: "moved" });
    saver.edit({ mirror: "lfs" });
    await saver.flush();
    expect(sent[1]).toEqual({
      edits: { source: "moved", mirror: "lfs" },
      options: { confirmSourceChange: true },
      leaving: false,
    });
  }));

  test("an edit made while a save is on its way waits for it, then goes out", () => quiet(async () => {
    const { saver, sent, holdNext, release } = setup();
    holdNext();
    saver.edit({ mirror: "one" });
    const first = saver.flush();
    await Promise.resolve();
    saver.edit({ mirror: "two" });
    const second = saver.flush();
    await Promise.resolve();
    expect(sent).toHaveLength(1);
    release();
    await Promise.all([first, second]);
    expect(sent.map((r) => r.edits.mirror)).toEqual(["one", "two"]);
    expect(saver.unsaved).toEqual({});
  }));
});

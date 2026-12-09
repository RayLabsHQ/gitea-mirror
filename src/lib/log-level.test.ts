import { afterEach, describe, expect, spyOn, test } from "bun:test";
import {
  AUTO_DETAIL_MS,
  autoLevel,
  chooseLogLevel,
  colorEnabled,
  currentLogLevel,
  filterConsole,
  linePrefix,
  logLevelStatus,
  parseLogLevel,
  resetLogLevelForTests,
  startAutoLogLevel,
  writesAt,
  type ConsoleMethod,
} from "./log-level";
import { withRepositoryLog } from "./log-context";

describe("parseLogLevel (#603)", () => {
  test("unset, empty and auto mean auto", () => {
    expect(parseLogLevel(undefined)).toEqual({ mode: "auto" });
    expect(parseLogLevel("  ")).toEqual({ mode: "auto" });
    expect(parseLogLevel("Auto")).toEqual({ mode: "auto" });
  });

  test("the four levels, any case, and warning as warn", () => {
    expect(parseLogLevel("debug").mode).toBe("debug");
    expect(parseLogLevel("INFO").mode).toBe("info");
    expect(parseLogLevel(" warn ").mode).toBe("warn");
    expect(parseLogLevel("warning").mode).toBe("warn");
    expect(parseLogLevel("error").mode).toBe("error");
  });

  test("an unknown value falls back to auto and is reported", () => {
    expect(parseLogLevel("verbose")).toEqual({ mode: "auto", invalid: "verbose" });
  });
});

describe("autoLevel", () => {
  const setupAt = new Date("2026-11-28T10:00:00Z");

  test("everything before there is an account", () => {
    expect(autoLevel(null, new Date())).toBe("debug");
  });

  test("everything for the first day after setup, info after", () => {
    expect(autoLevel(setupAt, new Date(setupAt.getTime() + AUTO_DETAIL_MS - 1))).toBe("debug");
    expect(autoLevel(setupAt, new Date(setupAt.getTime() + AUTO_DETAIL_MS))).toBe("info");
  });
});

describe("writesAt", () => {
  const table: Array<[ConsoleMethod, Record<string, boolean>]> = [
    ["debug", { debug: true, info: false, warn: false, error: false }],
    ["log", { debug: true, info: true, warn: false, error: false }],
    ["info", { debug: true, info: true, warn: false, error: false }],
    ["warn", { debug: true, info: true, warn: true, error: false }],
    ["error", { debug: true, info: true, warn: true, error: true }],
  ];
  for (const [method, byLevel] of table) {
    test(`console.${method}`, () => {
      for (const [level, expected] of Object.entries(byLevel)) {
        expect(writesAt(method, level as any)).toBe(expected);
      }
    });
  }
});

describe("filterConsole", () => {
  function fakeConsole() {
    const written: string[] = [];
    const target = {
      debug: (...args: unknown[]) => written.push(`debug ${args.join(" ")}`),
      log: (...args: unknown[]) => written.push(`log ${args.join(" ")}`),
      info: (...args: unknown[]) => written.push(`info ${args.join(" ")}`),
      warn: (...args: unknown[]) => written.push(`warn ${args.join(" ")}`),
      error: (...args: unknown[]) => written.push(`error ${args.join(" ")}`),
    } as unknown as Pick<Console, ConsoleMethod>;
    return { target, written };
  }

  test("drops what the level hides and reads the level on every call", () => {
    const { target, written } = fakeConsole();
    let level: "debug" | "info" | "warn" | "error" = "info";
    filterConsole(target, () => level);

    target.debug("a");
    target.log("b", 1);
    target.warn("c");
    level = "error";
    target.log("d");
    target.warn("e");
    target.error("f");
    level = "debug";
    target.debug("g");

    expect(written).toEqual(["log b 1", "warn c", "error f", "debug g"]);
  });
});

describe("linePrefix", () => {
  const at = new Date("2026-11-28T17:58:36.123Z");

  test("the time in UTC, then the level padded to the same width", () => {
    expect(linePrefix("debug", at, false)).toBe("2026-11-28T17:58:36.123Z DEBUG");
    expect(linePrefix("info", at, false)).toBe("2026-11-28T17:58:36.123Z INFO ");
    expect(linePrefix("warn", at, false)).toBe("2026-11-28T17:58:36.123Z WARN ");
    expect(linePrefix("error", at, false)).toBe("2026-11-28T17:58:36.123Z ERROR");
  });

  test("with color, only the level is colored", () => {
    expect(linePrefix("error", at, true)).toBe("2026-11-28T17:58:36.123Z \x1b[31mERROR\x1b[0m");
    expect(linePrefix("info", at, true)).toBe("2026-11-28T17:58:36.123Z \x1b[32mINFO \x1b[0m");
  });

  test("with TZ set, the time is local to it with the offset (#646)", () => {
    const before = process.env.TZ;
    try {
      process.env.TZ = "Europe/Berlin";
      expect(linePrefix("warn", at, false)).toBe("2026-11-28T18:58:36.123+01:00 WARN ");
    } finally {
      if (before === undefined) delete process.env.TZ;
      else process.env.TZ = before;
    }
  });
});

describe("colorEnabled", () => {
  test("follows the terminal when nothing is set", () => {
    expect(colorEnabled({}, true)).toBe(true);
    expect(colorEnabled({}, false)).toBe(false);
  });

  test("FORCE_COLOR turns it on without a terminal, 0 or false turns it off", () => {
    expect(colorEnabled({ FORCE_COLOR: "1" }, false)).toBe(true);
    expect(colorEnabled({ FORCE_COLOR: "0" }, true)).toBe(false);
    expect(colorEnabled({ FORCE_COLOR: "false" }, true)).toBe(false);
    expect(colorEnabled({ FORCE_COLOR: "" }, false)).toBe(false);
  });

  test("NO_COLOR turns it off in a terminal, unless FORCE_COLOR is set", () => {
    expect(colorEnabled({ NO_COLOR: "1" }, true)).toBe(false);
    expect(colorEnabled({ NO_COLOR: "1", FORCE_COLOR: "1" }, true)).toBe(true);
  });
});

describe("filterConsole with a prefix", () => {
  function prefixed(level: "debug" | "info" | "warn" | "error" = "debug") {
    const written: unknown[][] = [];
    const target = {
      debug: (...args: unknown[]) => written.push(args),
      log: (...args: unknown[]) => written.push(args),
      info: (...args: unknown[]) => written.push(args),
      warn: (...args: unknown[]) => written.push(args),
      error: (...args: unknown[]) => written.push(args),
    } as unknown as Pick<Console, ConsoleMethod>;
    filterConsole(target, () => level, (lineLevel) => `<${lineLevel}>`);
    return { target, written };
  }

  test("goes in front of the message and keeps the other arguments", () => {
    const { target, written } = prefixed();
    const failure = new Error("boom");
    target.log("[Scheduler] started");
    target.error("Sync failed:", failure);
    target.debug("detail");
    target.warn("careful");

    expect(written).toEqual([
      ["<info> [Scheduler] started"],
      ["<error> Sync failed:", failure],
      ["<debug> detail"],
      ["<warn> careful"],
    ]);
  });

  test("during a repository's work the repository follows the level, unless the line names it (#652)", () => {
    const { target, written } = prefixed();
    const failure = new Error("Not Found");
    withRepositoryLog("bar/foo", () => {
      target.warn("[Pull Requests] Could not sync PR #18174 in full");
      target.log("[Discussions] bar/foo: 3 listed");
      target.error(failure);
      target.debug("\n[Metadata] detail");
    });
    target.log("[Scheduler] started");

    expect(written).toEqual([
      ["<warn> [bar/foo] [Pull Requests] Could not sync PR #18174 in full"],
      ["<info> [Discussions] bar/foo: 3 listed"],
      ["<error> [bar/foo]", failure],
      ["\n<debug> [bar/foo] [Metadata] detail"],
      ["<info> [Scheduler] started"],
    ]);
  });

  test("a first argument that is not text keeps its place after the prefix", () => {
    const { target, written } = prefixed();
    const failure = new Error("boom");
    target.error(failure);
    expect(written).toEqual([["<error>", failure]]);
  });

  test("blank lines stay blank and leading ones stay above the prefix", () => {
    const { target, written } = prefixed();
    target.log();
    target.log("");
    target.log("\n\nSummary");
    expect(written).toEqual([[], [""], ["\n\n<info> Summary"]]);
  });

  test("a line that already starts with a timestamp is left as it is", () => {
    const { target, written } = prefixed();
    const plain = "2026-11-28T17:58:36.123Z ERROR [Better Auth]: Invalid origin";
    const colored = "\x1b[2m2026-11-28T17:58:36.123Z\x1b[0m \x1b[31mERROR\x1b[0m [Better Auth]: Invalid origin";
    target.error(plain);
    target.error(colored);
    expect(written).toEqual([[plain], [colored]]);
  });

  test("with restamp, such a line gets its own time rewritten and keeps the rest (#646)", () => {
    const written: unknown[][] = [];
    const target = {
      debug: (...args: unknown[]) => written.push(args),
      log: (...args: unknown[]) => written.push(args),
      info: (...args: unknown[]) => written.push(args),
      warn: (...args: unknown[]) => written.push(args),
      error: (...args: unknown[]) => written.push(args),
    } as unknown as Pick<Console, ConsoleMethod>;
    filterConsole(target, () => "debug", (lineLevel) => `<${lineLevel}>`, (stamp) => `[${stamp}]`);

    const detail = { code: 1 };
    target.error("2026-11-28T17:58:36.123Z ERROR [Better Auth]: Invalid origin", detail);
    target.warn("\x1b[2m2026-11-28T17:58:36.123Z\x1b[0m \x1b[33mWARN\x1b[0m [Better Auth]: slow");
    target.log("\n2026-11-28T17:58:36Z INFO [Other]: no millis");
    // Not a UTC stamp, so there is nothing to rewrite.
    target.log("2026-11-28T17:58:36+01:00 INFO [Other]: offset");

    expect(written).toEqual([
      ["[2026-11-28T17:58:36.123Z] ERROR [Better Auth]: Invalid origin", detail],
      ["\x1b[2m[2026-11-28T17:58:36.123Z]\x1b[0m \x1b[33mWARN\x1b[0m [Better Auth]: slow"],
      ["\n[2026-11-28T17:58:36Z] INFO [Other]: no millis"],
      ["2026-11-28T17:58:36+01:00 INFO [Other]: offset"],
    ]);
  });

  test("nothing is written, or built, for a hidden level", () => {
    let built = 0;
    const written: unknown[][] = [];
    const target = {
      debug: (...args: unknown[]) => written.push(args),
      log: (...args: unknown[]) => written.push(args),
      info: (...args: unknown[]) => written.push(args),
      warn: (...args: unknown[]) => written.push(args),
      error: (...args: unknown[]) => written.push(args),
    } as unknown as Pick<Console, ConsoleMethod>;
    filterConsole(target, () => "error", () => {
      built++;
      return "<p>";
    });
    target.log("hidden");
    target.debug("hidden");
    expect(written).toEqual([]);
    expect(built).toBe(0);
  });
});

describe("startAutoLogLevel", () => {
  afterEach(() => resetLogLevelForTests());

  function timers() {
    const scheduled: Array<{ run: () => void; ms: number }> = [];
    return { scheduled, setTimer: (run: () => void, ms: number) => void scheduled.push({ run, ms }) };
  }
  const flush = () => new Promise((resolve) => queueMicrotask(() => resolve(undefined)));

  test("an install older than a day moves to info right away", async () => {
    const { scheduled, setTimer } = timers();
    const now = new Date("2026-11-28T12:00:00Z");
    startAutoLogLevel(async () => new Date("2026-10-01T00:00:00Z"), { now: () => now, setTimer });
    await flush();

    expect(currentLogLevel()).toBe("info");
    expect(scheduled).toHaveLength(0);
  });

  test("a new install keeps everything until a day after setup, then moves to info", async () => {
    const { scheduled, setTimer } = timers();
    const setupAt = new Date("2026-11-28T10:00:00Z");
    let now = new Date("2026-11-28T12:00:00Z");
    startAutoLogLevel(async () => setupAt, { now: () => now, setTimer });
    await flush();

    expect(currentLogLevel()).toBe("debug");
    expect(scheduled).toHaveLength(1);
    expect(scheduled[0].ms).toBe(setupAt.getTime() + AUTO_DETAIL_MS - now.getTime());

    now = new Date(setupAt.getTime() + AUTO_DETAIL_MS);
    scheduled[0].run();
    await flush();
    expect(currentLogLevel()).toBe("info");
  });

  test("before there is an account it looks again later", async () => {
    const { scheduled, setTimer } = timers();
    let setupAt: Date | null = null;
    const now = new Date("2026-11-28T12:00:00Z");
    startAutoLogLevel(async () => setupAt, { now: () => now, setTimer });
    await flush();

    expect(currentLogLevel()).toBe("debug");
    expect(scheduled).toHaveLength(1);

    setupAt = new Date("2026-11-28T11:59:00Z");
    scheduled[0].run();
    await flush();
    expect(currentLogLevel()).toBe("debug");
    expect(scheduled).toHaveLength(2);
  });

  test("runs once per process", async () => {
    let calls = 0;
    const load = async () => {
      calls++;
      return null;
    };
    const { setTimer } = timers();
    startAutoLogLevel(load, { setTimer });
    startAutoLogLevel(load, { setTimer });
    await flush();
    expect(calls).toBe(1);
  });
});

describe("chooseLogLevel (#717)", () => {
  afterEach(() => resetLogLevelForTests());

  /** What the console was asked to write, by method, while `run` runs. */
  function written(run: () => void): Array<[string, string]> {
    const lines: Array<[string, string]> = [];
    const log = spyOn(console, "log").mockImplementation((text: unknown) => void lines.push(["log", String(text)]));
    const warn = spyOn(console, "warn").mockImplementation((text: unknown) => void lines.push(["warn", String(text)]));
    try {
      run();
    } finally {
      log.mockRestore();
      warn.mockRestore();
    }
    return lines;
  }
  const flush = () => new Promise((resolve) => queueMicrotask(() => resolve(undefined)));

  test("a picked level applies right away and back to LOG_LEVEL with null", () => {
    expect(logLevelStatus()).toEqual({ level: "debug", chosen: null, startup: { mode: "auto", level: "debug" } });

    written(() => chooseLogLevel("warn", "User u1"));
    expect(currentLogLevel()).toBe("warn");
    expect(logLevelStatus()).toEqual({ level: "warn", chosen: "warn", startup: { mode: "auto", level: "debug" } });

    written(() => chooseLogLevel(null, "User u1"));
    expect(currentLogLevel()).toBe("debug");
    expect(logLevelStatus().chosen).toBeNull();
  });

  test("the change is written at whichever of the two levels shows more", () => {
    // From debug to error: written before the switch, while debug still shows it.
    expect(written(() => chooseLogLevel("error", "User u1"))).toEqual([
      ["log", "[Logs] User u1 set the log level to error until the server restarts."],
    ]);
    // From error to warn: written after the switch, as a warning so warn shows it.
    expect(written(() => chooseLogLevel("warn", "User u1"))).toEqual([
      ["warn", "[Logs] User u1 set the log level to warn until the server restarts."],
    ]);
    // Back to auto, which gives debug before the first day is over.
    expect(written(() => chooseLogLevel(null, "User u1"))).toEqual([
      ["log", "[Logs] User u1 set the log level back to LOG_LEVEL (auto, debug now)."],
    ]);
  });

  test("auto mode moving to info does not undo a picked level, and null then gives info", async () => {
    written(() => chooseLogLevel("debug", "User u1"));
    startAutoLogLevel(async () => new Date("2026-10-01T00:00:00Z"), {
      now: () => new Date("2026-11-28T12:00:00Z"),
      setTimer: () => {},
    });
    await flush();

    expect(currentLogLevel()).toBe("debug");
    expect(logLevelStatus().startup).toEqual({ mode: "auto", level: "info" });

    written(() => chooseLogLevel(null, "User u1"));
    expect(currentLogLevel()).toBe("info");
  });
});

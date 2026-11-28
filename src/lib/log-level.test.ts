import { afterEach, describe, expect, test } from "bun:test";
import {
  AUTO_DETAIL_MS,
  autoLevel,
  currentLogLevel,
  filterConsole,
  parseLogLevel,
  resetLogLevelForTests,
  startAutoLogLevel,
  writesAt,
  type ConsoleMethod,
} from "./log-level";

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

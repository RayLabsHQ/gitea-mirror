import { afterEach, describe, expect, test } from "bun:test";
import { rememberLogAccount, withAccountNames } from "./log-accounts";
import { filterConsole } from "./log-level";

const ID = "WfwcecS7yeAbCdEf1234567890abcdef";

afterEach(() => rememberLogAccount({ id: ID }));

describe("account names in the log (#868)", () => {
  test("lines name the account, on the console and in the server log", () => {
    rememberLogAccount({ id: ID, name: "Robin $& Doe" });
    const written: unknown[][] = [];
    const recorded: unknown[][] = [];
    const write = (...args: unknown[]) => void written.push(args);
    const target = { debug: write, log: write, info: write, warn: write, error: write };
    filterConsole(target, () => "debug", () => "INFO ", undefined, (_level, args) => void recorded.push(args));

    target.log(`[Scheduler] Running scheduled sync for user ${ID}`, { kept: ID });

    expect(written).toEqual([["INFO  [Scheduler] Running scheduled sync for user Robin $& Doe", { kept: ID }]]);
    expect(recorded[0]![0]).toBe("[Scheduler] Running scheduled sync for user Robin $& Doe");
  });

  test("an email address is never shown; the username or the id is", () => {
    rememberLogAccount({ id: ID, name: "robin@example.com", username: "robin" });
    expect(withAccountNames(`user ${ID}`)).toBe("user robin");
    rememberLogAccount({ id: ID, name: "robin@example.com", username: null });
    expect(withAccountNames(`user ${ID}`)).toBe(`user ${ID}`);
  });

  test("a name cannot pass for another account or swallow what follows it", () => {
    rememberLogAccount({ id: ID, name: "Zz".repeat(16), username: "Ann%c" });
    expect(withAccountNames(`user ${ID}:`)).toBe("user Ann c:");
  });

  test("a name cannot start a new line or color one", () => {
    rememberLogAccount({ id: ID, name: "Robin\n2026-12-25T00:00:00Z \x1b[31mERROR fake\u2028x" });
    expect(withAccountNames(ID)).toBe("Robin 2026-12-25T00:00:00Z [31mERROR fake x");
  });
});

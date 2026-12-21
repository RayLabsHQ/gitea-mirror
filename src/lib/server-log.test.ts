import { afterEach, describe, expect, test } from "bun:test";
import { withRepositoryLog } from "./log-context";
import {
  readServerLog,
  recordServerLog,
  rememberSecret,
  resetServerLogForTests,
  SERVER_LOG_MAX_LINES,
  withoutSecrets,
} from "./server-log";

afterEach(resetServerLogForTests);

const lastText = () => readServerLog({ limit: 1 }).lines[0]?.text;

describe("withoutSecrets", () => {
  test.each([
    ["clone https://alex:hunter2@git.example.com/a/b.git", "clone https://***@git.example.com/a/b.git"],
    ["using ghp_0123456789abcdefghijABCDEFGHIJ012345 now", "using *** now"],
    ["using github_pat_11ABCDEFG0abcdefghijkl_mnop now", "using *** now"],
    ["using glpat-abcdefghij0123456789 now", "using *** now"],
    ["Authorization: Bearer 0123456789abcdef0123456789abcdef01234567", "Authorization: Bearer ***"],
    ["sent token 0123456789abcdef0123456789abcdef01234567", "sent token ***"],
    ['{"password":"x y z","name":"demo"}', '{"password":***,"name":"demo"}'],
    ["Authorization: token 0123456789abcdef", "Authorization: token ***"],
    ["Cookie: theme=dark; better-auth.session=abc.def", "Cookie: ***"],
    ["psql password=hunter2 host=db", "psql password=*** host=db"],
    [
      "Reset URL: https://mirror.example.com/api/auth/reset-password/aB3dE5fG7hJ9kL1mN3pQ5rS7?callbackURL=%2Freset",
      "Reset URL: https://mirror.example.com/api/auth/reset-password/***?callbackURL=%2Freset",
    ],
    ["GET /download?sig=abc123&page=2", "GET /download?sig=***&page=2"],
    ["key -----BEGIN RSA PRIVATE KEY-----\nMIIE\n-----END RSA PRIVATE KEY----- end", "key *** end"],
  ])("%s", (line, expected) => {
    expect(withoutSecrets(line)).toBe(expected);
  });

  test("leaves ordinary lines as they are", () => {
    for (const line of [
      "[Sync] Gitea could not pull from the source: Invalid username or token. Password authentication is not supported.",
      "[Sync] main moved from 0123456789abcdef0123456789abcdef01234567 to 89abcdef",
      "[Sources] Gave the current token of GitHub (alex) to 12 mirror(s)",
      "GET https://api.github.com/repos/acme/tool/issues?state=all&page=2 - 200 in 85ms",
      "BETTER_AUTH_SECRET: not set",
    ]) {
      expect(withoutSecrets(line)).toBe(line);
    }
  });

  test("a token the app decrypted never shows, whatever it looks like", () => {
    rememberSecret("0123456789abcdef0123456789abcdef01234567");
    expect(withoutSecrets("got 0123456789abcdef0123456789abcdef01234567 back")).toBe("got *** back");
  });
});

describe("the kept lines", () => {
  test("carry their level, the repository and the text without colors or a second stamp", () => {
    withRepositoryLog("acme/demo", () => recordServerLog("warn", ["Could not copy %d comments", 3]));
    recordServerLog("error", ["\x1b[31m2026-12-21T10:00:00.000Z ERROR\x1b[0m [Better Auth]: no session"]);
    const { lines } = readServerLog({ limit: 10 });
    expect(lines).toMatchObject([
      { seq: 1, level: "warn", repository: "acme/demo", text: "Could not copy 3 comments" },
      { seq: 2, level: "error", text: "[Better Auth]: no session" },
    ]);
    expect(lines[1]).not.toHaveProperty("repository");
  });

  test("only the newest are kept, and pages have no gaps", () => {
    for (let i = 1; i <= SERVER_LOG_MAX_LINES + 10; i++) recordServerLog("info", [`line ${i}`]);
    const newest = readServerLog({ limit: 100 });
    expect(newest.hasOlder).toBe(true);
    expect(newest.lines.at(-1)?.seq).toBe(SERVER_LOG_MAX_LINES + 10);

    const older = readServerLog({ before: newest.lines[0]!.seq, limit: SERVER_LOG_MAX_LINES });
    expect(older.lines.at(-1)?.seq).toBe(newest.lines[0]!.seq - 1);
    expect(older.lines[0]?.seq).toBe(11);
    expect(older.hasOlder).toBe(false);

    const behind = readServerLog({ after: SERVER_LOG_MAX_LINES, limit: 4 });
    expect(behind.lines.map((line) => line.seq)).toEqual([1, 2, 3, 4].map((n) => SERVER_LOG_MAX_LINES + n));
  });

  test("a huge line is cut, and a secret at the cut does not survive in part", () => {
    rememberSecret("correct horse battery staple");
    recordServerLog("info", [`${"x ".repeat(3990)}correct horse battery staple ${"y ".repeat(5000)}`]);
    expect(lastText()).toEndWith("...");
    expect(lastText()).not.toContain("correct");
    recordServerLog("info", [`${"x ".repeat(7990)}ghp_0123456789abcdefghijABCDEFGHIJ012345`]);
    expect(lastText()).not.toContain("ghp_");
  });
});

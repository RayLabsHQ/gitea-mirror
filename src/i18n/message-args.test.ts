import { describe, expect, test } from "bun:test";
import { Glob } from "bun";
import path from "node:path";
import en from "./messages/en.json";
import { findArgumentProblems } from "./message-args";

const root = path.resolve(import.meta.dir, "..", "..");

const messages = {
  page: {
    hint: "Leave empty to use {owner}.",
    count: "{count, plural, one {# repository} other {# repositories}}",
    rich: "Run <code>{command}</code> first.",
    plain: "Saved",
  },
  other: { hint: "Pick {name}." },
};

const problems = (source: string) =>
  findArgumentProblems(source, "a.tsx", messages).map((problem) => `${problem.key} ${problem.problem}`);

describe("findArgumentProblems", () => {
  test("matching calls pass", () => {
    expect(
      problems(`
        function A() {
          const t = useTranslations("page");
          t("hint", { owner });
          t("count", { count: 2 });
          t.rich("rich", { command: "x", code: (c) => c });
          t("plain");
          t(\`dynamic.\${key}\`);
          t("hint", values);
        }`)
    ).toEqual([]);
  });

  test("reports missing and unused arguments, tags and unknown keys", () => {
    expect(
      problems(`
        function A() {
          const t = useTranslations("page");
          t("hint", { default: owner });
          t.rich("rich", { command: "x" });
          t("gone");
        }`)
    ).toEqual(["page.hint missing owner", "page.hint unused default", "page.rich missing code", "page.gone no such message"]);
  });

  test("each function's translator keeps its own namespace", () => {
    expect(
      problems(`
        function A() { const t = useTranslations("page"); return t("hint", { owner }); }
        function B() { const t = useTranslations("other"); return t("hint", { name }); }`)
    ).toEqual([]);
  });
});

test("every translation call passes the arguments its message uses", async () => {
  const found = [];
  for await (const file of new Glob("src/**/*.{ts,tsx}").scan({ cwd: root })) {
    if (file.includes(".test.")) continue;
    const source = await Bun.file(path.join(root, file)).text();
    if (!source.includes("useTranslations")) continue;
    found.push(...findArgumentProblems(source, file, en));
  }
  expect(found.map((problem) => `${problem.file}:${problem.line} ${problem.key} ${problem.problem}`)).toEqual([]);
});

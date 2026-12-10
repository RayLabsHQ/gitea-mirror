/**
 * Changed files read from a pull request's diff (#727), for Forgejo, whose
 * files endpoint fails when the head repository was deleted. The diffs below
 * are what `git diff -M` writes, which is what Forgejo's .diff route returns.
 */
import { describe, expect, test } from "bun:test";
import { DiffFileCounter, gitPath, type DiffFile } from "./diff-files";

const DIFF = [
  "diff --git a/src/app.ts b/src/app.ts",
  "index 1111111..2222222 100644",
  "--- a/src/app.ts",
  "+++ b/src/app.ts",
  "@@ -1,4 +1,5 @@",
  " const a = 1;",
  "-const b = 2;",
  "+const b = 3;",
  "+const c = 4;",
  " ",
  "",
  "@@ -10 +11 @@ function tail() {",
  "--- a comment that starts with dashes",
  "+++ a comment that starts with pluses",
  "\\ No newline at end of file",
  "diff --git a/docs/new.md b/docs/new.md",
  "new file mode 100644",
  "index 0000000..3333333",
  "--- /dev/null",
  "+++ b/docs/new.md",
  "@@ -0,0 +1,2 @@",
  "+# New",
  "+text",
  "diff --git a/old.txt b/old.txt",
  "deleted file mode 100644",
  "index 4444444..0000000",
  "--- a/old.txt",
  "+++ /dev/null",
  "@@ -1,3 +0,0 @@",
  "-one",
  "-two",
  "-three",
  "diff --git a/lib/a.ts b/lib/b.ts",
  "similarity index 90%",
  "rename from lib/a.ts",
  "rename to lib/b.ts",
  "index 5555555..6666666 100644",
  "--- a/lib/a.ts",
  "+++ b/lib/b.ts",
  "@@ -1,2 +1,2 @@",
  "-export const a = 1;",
  "+export const b = 1;",
  " export {};",
  "diff --git a/same name.txt b/other name.txt",
  "similarity index 100%",
  "rename from same name.txt",
  "rename to other name.txt",
  "diff --git a/assets/logo.png b/assets/logo.png",
  "new file mode 100644",
  "index 0000000..7777777",
  "Binary files /dev/null and b/assets/logo.png differ",
  "diff --git a/run.sh b/run.sh",
  "old mode 100644",
  "new mode 100755",
  'diff --git "a/caf\\303\\251 menu.txt" "b/caf\\303\\251 menu.txt"',
  "index 8888888..9999999 100644",
  '--- "a/caf\\303\\251 menu.txt"',
  '+++ "b/caf\\303\\251 menu.txt"',
  "@@ -1 +1 @@",
  "-old",
  "+new",
  "diff --git a/with space.txt b/with space.txt",
  "index aaaaaaa..bbbbbbb 100644",
  "--- a/with space.txt\t",
  "+++ b/with space.txt\t",
  "@@ -1 +1,2 @@",
  " kept",
  "+added",
  "",
].join("\n");

const EXPECTED: DiffFile[] = [
  { filename: "src/app.ts", status: "modified", additions: 3, deletions: 2, changes: 5 },
  { filename: "docs/new.md", status: "added", additions: 2, deletions: 0, changes: 2 },
  { filename: "old.txt", status: "removed", additions: 0, deletions: 3, changes: 3 },
  { filename: "lib/b.ts", previous_filename: "lib/a.ts", status: "renamed", additions: 1, deletions: 1, changes: 2 },
  { filename: "other name.txt", previous_filename: "same name.txt", status: "renamed", additions: 0, deletions: 0, changes: 0 },
  { filename: "assets/logo.png", status: "added", additions: 0, deletions: 0, changes: 0 },
  { filename: "run.sh", status: "modified", additions: 0, deletions: 0, changes: 0 },
  { filename: "café menu.txt", status: "modified", additions: 1, deletions: 1, changes: 2 },
  { filename: "with space.txt", status: "modified", additions: 1, deletions: 0, changes: 1 },
];

function count(pieces: string[]) {
  const counter = new DiffFileCounter();
  for (const piece of pieces) counter.push(piece);
  return counter.end();
}

describe("DiffFileCounter", () => {
  test("lists each file with GitHub's status and its counts", () => {
    expect(count([DIFF])).toEqual(EXPECTED);
  });

  test("gives the same answer whatever pieces the diff arrives in", () => {
    expect(count(DIFF.split(""))).toEqual(EXPECTED);
    const pieces: string[] = [];
    for (let i = 0; i < DIFF.length; i += 7) pieces.push(DIFF.slice(i, i + 7));
    expect(count(pieces)).toEqual(EXPECTED);
  });

  test("reads Windows line endings and a diff without a final newline", () => {
    expect(count([DIFF.replace(/\n/g, "\r\n").trimEnd()])).toEqual(EXPECTED);
  });

  test("counts a line longer than it keeps", () => {
    const long = "x".repeat(50_000);
    const diff = `diff --git a/min.js b/min.js\n--- a/min.js\n+++ b/min.js\n@@ -1 +1 @@\n-${long}\n+${long}y\n`;
    const pieces: string[] = [];
    for (let i = 0; i < diff.length; i += 1000) pieces.push(diff.slice(i, i + 1000));
    const expected: DiffFile[] = [{ filename: "min.js", status: "modified", additions: 1, deletions: 1, changes: 2 }];
    expect(count(pieces)).toEqual(expected);
  });

  test("an empty diff has no files", () => {
    expect(count([""])).toEqual([]);
  });
});

describe("gitPath", () => {
  test("decodes git's quoting", () => {
    expect(gitPath("plain/path.txt")).toBe("plain/path.txt");
    expect(gitPath('"a/caf\\303\\251.txt"')).toBe("a/café.txt");
    expect(gitPath('"tab\\there \\"quoted\\" back\\\\slash"')).toBe('tab\there "quoted" back\\slash');
    expect(gitPath('"emoji \\360\\237\\230\\200 and 😀"')).toBe("emoji 😀 and 😀");
  });
});

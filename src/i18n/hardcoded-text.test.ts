import { describe, expect, test } from "bun:test";
import { Glob } from "bun";
import path from "node:path";
import { findHardcodedText, isNeutral } from "./hardcoded-text";

const root = path.resolve(import.meta.dir, "..", "..");

describe("findHardcodedText", () => {
  test("flags text a reader sees", () => {
    const source = `
      export function A() {
        toast.success("Saved the settings");
        const label = "Mirror now";
        return (
          <div title="Open the details" className="flex gap-2">
            Hello there
            <Input placeholder="Search repositories" />
            {busy ? "Working..." : t("idle")}
          </div>
        );
      }`;
    expect(findHardcodedText(source, "a.tsx").map((finding) => finding.text)).toEqual([
      "Saved the settings",
      "Mirror now",
      "Open the details",
      "Hello there",
      "Search repositories",
      "Working...",
    ]);
  });

  test("leaves code, classes, brands and ignored lines alone", () => {
    const source = `
      export function B({ status }) {
        if (status === "Mirrored") return null;
        const kind = "github";
        console.log("Loaded the page");
        return (
          <div className="flex items-center" data-state="open">
            GitHub
            <code>GITHUB_TOKEN</code>
            {/* i18n-ignore */}
            <span>Keep this one</span>
            <span>{t("ok")}</span>
          </div>
        );
      }`;
    expect(findHardcodedText(source, "b.tsx")).toEqual([]);
  });
});

describe("isNeutral", () => {
  test("brand names, variables and numbers need no translation", () => {
    expect(isNeutral("GitHub")).toBe(true);
    expect(isNeutral("GITEA_URL")).toBe(true);
    expect(isNeutral("v3.70.0")).toBe(true);
    expect(isNeutral("•••")).toBe(true);
    expect(isNeutral("Mirror options")).toBe(false);
  });
});

test("components have no hardcoded interface text", async () => {
  const files: string[] = [];
  for await (const file of new Glob("src/components/**/*.tsx").scan({ cwd: root })) {
    if (file.includes("/ui/") || file.endsWith(".test.tsx")) continue;
    files.push(file);
  }
  const findings = [];
  for (const file of files.sort()) {
    findings.push(...findHardcodedText(await Bun.file(path.join(root, file)).text(), file));
  }
  // Each finding needs a message key (see docs/TRANSLATIONS.md), or an
  // i18n-ignore comment when the text is the same in every language.
  expect(findings.map((finding) => `${finding.file}:${finding.line} ${finding.text}`)).toEqual([]);
});

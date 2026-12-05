import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { compareVersions } from "./app-version";
import { RECENT_RELEASES, loadReleases, parseInline, parseReleaseNotes, whatsNewFor } from "./release-notes";

const NOTES_DIR = join(import.meta.dir, "../../release-notes");

describe("parseInline", () => {
  test("reads bold, code, links, issue numbers and logins", () => {
    expect(parseInline("**Faster** (#665, thanks @zwimer). See `GH_API_URL` and [the docs](https://example.com/a)."))
      .toEqual([
        { type: "strong", children: [{ type: "text", text: "Faster" }] },
        { type: "text", text: " (" },
        { type: "link", href: "https://github.com/RayLabsHQ/gitea-mirror/issues/665", children: [{ type: "text", text: "#665" }] },
        { type: "text", text: ", thanks " },
        { type: "link", href: "https://github.com/zwimer", children: [{ type: "text", text: "@zwimer" }] },
        { type: "text", text: "). See " },
        { type: "code", text: "GH_API_URL" },
        { type: "text", text: " and " },
        { type: "link", href: "https://example.com/a", children: [{ type: "text", text: "the docs" }] },
        { type: "text", text: "." },
      ]);
  });

  test("reads links and code inside bold", () => {
    expect(parseInline("**`sync_organization` MCP tool** (#663)")[0]).toEqual({
      type: "strong",
      children: [
        { type: "code", text: "sync_organization" },
        { type: "text", text: " MCP tool" },
      ],
    });
  });

  test("leaves emails, anchors, code and other link schemes alone", () => {
    expect(parseInline("mail owner@example.com")).toEqual([{ type: "text", text: "mail owner@example.com" }]);
    expect(parseInline("`@types/node` and `#1`")).toEqual([
      { type: "code", text: "@types/node" },
      { type: "text", text: " and " },
      { type: "code", text: "#1" },
    ]);
    expect(parseInline("[click](javascript:alert(1))")).toEqual([{ type: "text", text: "[click](javascript:alert(1))" }]);
    expect(parseInline("page/#12 and &#12;")).toEqual([{ type: "text", text: "page/#12 and &#12;" }]);
  });
});

describe("parseReleaseNotes", () => {
  test("keeps the headed lists and leaves out the lines around them", () => {
    const release = parseReleaseNotes(
      "3.66.1",
      [
        "## Changes",
        "",
        "- **Cheaper** (#665). Less of the budget.",
        "",
        "## Notes",
        "",
        "- No database migrations.",
        "",
        "As always, back up your Gitea before upgrading.",
        "",
        "**Full changelog**: https://github.com/RayLabsHQ/gitea-mirror/compare/v3.66.0...v3.66.1",
        "",
        "## Empty",
      ].join("\n"),
    );
    expect(release.version).toBe("3.66.1");
    expect(release.url).toBe("https://github.com/RayLabsHQ/gitea-mirror/releases/tag/v3.66.1");
    expect(release.sections.map((section) => [section.title, section.items.length])).toEqual([
      ["Changes", 1],
      ["Notes", 1],
    ]);
    expect(release.sections[1].items[0]).toEqual([{ type: "text", text: "No database migrations." }]);
  });
});

describe("the release-notes files", () => {
  const files = readdirSync(NOTES_DIR);

  test("are named for their version and each have a list", () => {
    expect(files.length).toBeGreaterThan(0);
    for (const file of files) {
      expect(file).toMatch(/^v\d+\.\d+\.\d+\.md$/);
      const release = parseReleaseNotes(file.slice(1, -3), readFileSync(join(NOTES_DIR, file), "utf8"));
      expect(release.sections.length).toBeGreaterThan(0);
    }
  });

  test("include one for the version in package.json", () => {
    // The release step adds the notes file in the version bump commit, so a
    // release without one fails here instead of showing nothing.
    const { version } = JSON.parse(readFileSync(join(import.meta.dir, "../../package.json"), "utf8"));
    expect(files).toContain(`v${version}.md`);
  });
});

describe("loadReleases", () => {
  test("sorts newest first by version and skips other files", () => {
    const releases = loadReleases({
      "/release-notes/v3.9.0.md": "## Changes\n- nine",
      "/release-notes/v3.10.0.md": "## Changes\n- ten",
      "/release-notes/README.md": "## Changes\n- not a release",
    });
    expect(releases.map((release) => release.version)).toEqual(["3.10.0", "3.9.0"]);
  });
});

describe("whatsNewFor", () => {
  const releases = loadReleases(
    Object.fromEntries(
      ["3.64.0", "3.65.0", "3.66.0", "3.66.1", "3.67.0"].map((v) => [`/release-notes/v${v}.md`, `## Changes\n- ${v}`]),
    ),
  );
  const versions = (list: { version: string }[]) => list.map((release) => release.version);

  test("shows every release since the one the account last saw, newest first", () => {
    const result = whatsNewFor({ releases, current: "3.66.1", lastSeen: "3.64.0" });
    expect(versions(result.unseen)).toEqual(["3.66.1", "3.66.0", "3.65.0"]);
    expect(result.version).toBe("3.66.1");
  });

  test("shows an account from before the dialog the running version only", () => {
    expect(versions(whatsNewFor({ releases, current: "3.66.1", lastSeen: null }).unseen)).toEqual(["3.66.1"]);
  });

  test("shows nothing once seen, after a downgrade, or on an unknown version", () => {
    expect(whatsNewFor({ releases, current: "3.66.1", lastSeen: "3.66.1" }).unseen).toEqual([]);
    expect(whatsNewFor({ releases, current: "3.65.0", lastSeen: "3.66.1" }).unseen).toEqual([]);
    expect(whatsNewFor({ releases, current: "unknown", lastSeen: null })).toEqual({ version: "unknown", unseen: [], recent: [] });
  });

  test("shows nothing for a running version without notes and an account from before the dialog", () => {
    expect(whatsNewFor({ releases, current: "3.66.2", lastSeen: null }).unseen).toEqual([]);
  });

  test("lists the latest releases up to the running one for the menu entry", () => {
    expect(versions(whatsNewFor({ releases, current: "3.66.1", lastSeen: "3.66.1" }).recent)).toEqual([
      "3.66.1",
      "3.66.0",
      "3.65.0",
      "3.64.0",
    ]);
    const many = loadReleases(
      Object.fromEntries(Array.from({ length: 15 }, (_, i) => [`/release-notes/v3.${i}.0.md`, "## Changes\n- x"])),
    );
    expect(whatsNewFor({ releases: many, current: "3.14.0", lastSeen: null }).recent).toHaveLength(RECENT_RELEASES);
  });
});

describe("compareVersions", () => {
  test("compares part by part as numbers, with or without a v", () => {
    expect(compareVersions("3.66.10", "3.66.9")).toBe(1);
    expect(compareVersions("v3.66.1", "3.66.1")).toBe(0);
    expect(compareVersions("3.9.0", "3.10.0")).toBe(-1);
    expect(compareVersions("3.66", "3.66.0")).toBe(0);
  });
});

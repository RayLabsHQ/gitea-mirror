import { describe, expect, test } from "bun:test";
import { mirrorHoldsReplacedToken, mirrorNeedsCurrentToken, sourceTokenVersion } from "./mirror-token-version";

const added = new Date("2026-01-01T00:00:00Z");
const replaced = new Date("2026-11-30T10:00:00Z");

describe("which token a pull mirror holds (GHSA-xwcj-2r6m-pxrh)", () => {
  test("a token never replaced is the one the source was added with", () => {
    expect(sourceTokenVersion({ tokenChangedAt: null, createdAt: added })).toEqual(added);
    expect(sourceTokenVersion({ tokenChangedAt: replaced, createdAt: added })).toEqual(replaced);
  });

  test("nothing counts as replaced while no replacement is recorded", () => {
    expect(mirrorHoldsReplacedToken({ mirrorTokenSetAt: null }, { tokenChangedAt: null })).toBe(false);
    expect(mirrorHoldsReplacedToken({ mirrorTokenSetAt: null }, null)).toBe(false);
  });

  test("a mirror created before the replacement holds the old token", () => {
    expect(mirrorHoldsReplacedToken({ mirrorTokenSetAt: added }, { tokenChangedAt: replaced })).toBe(true);
    // Created before the version was recorded at all.
    expect(mirrorHoldsReplacedToken({ mirrorTokenSetAt: null }, { tokenChangedAt: replaced })).toBe(true);
  });

  test("a mirror given the current token holds it", () => {
    expect(mirrorHoldsReplacedToken({ mirrorTokenSetAt: replaced }, { tokenChangedAt: replaced })).toBe(false);
  });

  test("a mirror given a token from before a later replacement holds an old one again", () => {
    const again = new Date("2026-12-01T08:00:00Z");
    expect(mirrorHoldsReplacedToken({ mirrorTokenSetAt: replaced }, { tokenChangedAt: again })).toBe(true);
  });

  test("stored numbers and strings compare like dates", () => {
    expect(mirrorHoldsReplacedToken({ mirrorTokenSetAt: added.getTime() }, { tokenChangedAt: replaced.toISOString() })).toBe(true);
  });

  test("a mirror with no recorded token is given the current one, but does not count as replaced", () => {
    expect(mirrorNeedsCurrentToken({ mirrorTokenSetAt: null }, { tokenChangedAt: null })).toBe(true);
    expect(mirrorHoldsReplacedToken({ mirrorTokenSetAt: null }, { tokenChangedAt: null })).toBe(false);
    expect(mirrorNeedsCurrentToken({ mirrorTokenSetAt: added }, { tokenChangedAt: null })).toBe(false);
    expect(mirrorNeedsCurrentToken({ mirrorTokenSetAt: added }, { tokenChangedAt: replaced })).toBe(true);
    expect(mirrorNeedsCurrentToken({ mirrorTokenSetAt: replaced }, { tokenChangedAt: replaced })).toBe(false);
  });
});

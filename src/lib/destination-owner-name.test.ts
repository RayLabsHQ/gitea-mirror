import { describe, expect, test } from "bun:test";
import { OWNER_NAME_PATTERN, destinationOwnerName, toValidOwnerName } from "./destination-owner-name";

describe("owner names on Gitea and Forgejo (#771)", () => {
  test("the pattern matches what Gitea 28.4 accepts", () => {
    for (const ok of ["foo", "foo.bar", "foo-bar", "foo_bar", "Foo9", "a".repeat(40)]) {
      expect(OWNER_NAME_PATTERN.test(ok)).toBe(true);
    }
    for (const bad of ["", "_foo", "foo_", "foo__bar", "foo._bar", "~foo", "foo bar", "a".repeat(41)]) {
      expect(OWNER_NAME_PATTERN.test(bad)).toBe(false);
    }
  });

  test("a refused name becomes the closest valid one", () => {
    expect(toValidOwnerName("_foo")).toBe("foo");
    expect(toValidOwnerName("~sircmpwn")).toBe("sircmpwn");
    expect(toValidOwnerName("foo__bar")).toBe("foo_bar");
    expect(toValidOwnerName("foo._bar-")).toBe("foo.bar");
    expect(toValidOwnerName("my group")).toBe("my-group");
    expect(toValidOwnerName(`${"a".repeat(39)}_b`)).toBe("a".repeat(39));
    expect(toValidOwnerName("foo-bar")).toBe("foo-bar");
    expect(toValidOwnerName("___")).toBeNull();
  });

  test("push destinations keep the name, and nothing left falls back", () => {
    expect(destinationOwnerName("_foo", "gitlab", "me")).toBe("_foo");
    expect(destinationOwnerName("_foo", "forgejo", "me")).toBe("foo");
    expect(destinationOwnerName("___", "gitea", "me")).toBe("me");
  });
});

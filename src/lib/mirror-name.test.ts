import { describe, expect, test } from "bun:test";
import { toValidOwnerName } from "@/lib/destination-owner-name";
import { mirrorOwnerPart, ownerAddedName, shouldAddOwner } from "./mirror-name";

describe("owner in mirror names (#800)", () => {
  test("sanitizes the owner part", () => {
    expect(mirrorOwnerPart("OctoOrg/widget")).toBe("OctoOrg");
    expect(mirrorOwnerPart("acme/tools/widget")).toBe("acme");
    expect(mirrorOwnerPart("~user/repo")).toBe(toValidOwnerName("~user"));
    expect(mirrorOwnerPart("~user/repo")).toBe("user");
  });

  test("adds the owner only for other owners' repositories in another owner", () => {
    const base = { enabled: true, repositoryOwner: "OctoOrg", sourceAccount: "me", ownerPart: "OctoOrg", destinationOwner: "mirror" };
    expect(shouldAddOwner(base)).toBe(true);
    expect(shouldAddOwner({ ...base, enabled: false })).toBe(false);
    expect(shouldAddOwner({ ...base, repositoryOwner: "ME", ownerPart: "me" })).toBe(false);
    expect(shouldAddOwner({ ...base, destinationOwner: "octoorg" })).toBe(false);
    expect(shouldAddOwner({ ...base, ownerPart: null })).toBe(false);
    expect(shouldAddOwner({ ...base, sourceAccount: null })).toBe(true);
  });

  test("does not add the owner under the repository's own owner", () => {
    expect(shouldAddOwner({ enabled: true, repositoryOwner: "b", sourceAccount: "me", ownerPart: "a", destinationOwner: "b" })).toBe(false);
  });

  test("builds names like the duplicate strategy", () => {
    expect(ownerAddedName({ repoName: "widget", ownerPart: "OctoOrg", strategy: "prefix", attempt: 0 })).toBe("OctoOrg-widget");
    expect(ownerAddedName({ repoName: "widget", ownerPart: "OctoOrg", strategy: "suffix", attempt: 0 })).toBe("widget-OctoOrg");
    expect(ownerAddedName({ repoName: "widget", ownerPart: "OctoOrg", strategy: undefined, attempt: 2 })).toBe("widget-OctoOrg-2");
    expect(ownerAddedName({ repoName: "widget", ownerPart: "OctoOrg", strategy: "prefix", attempt: 1 })).toBe("OctoOrg-widget-1");
  });
});

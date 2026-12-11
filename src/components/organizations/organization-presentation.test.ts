import { describe, expect, test } from "bun:test";
import type { SourceApiRecord } from "@/types/config";
import {
  describeRepositoryBreakdown,
  getOrganizationStatusBadge,
  organizationSourceProvider,
  resolveOrganizationSource,
} from "./organization-presentation";

function source(overrides: Partial<SourceApiRecord>): SourceApiRecord {
  return {
    id: "s1",
    name: "GitHub",
    provider: "github",
    url: "",
    username: "octo",
    hasToken: false,
    authType: "pat",
    enabled: true,
    repositoryCount: 0,
    locked: false,
    ...overrides,
  };
}

describe("resolveOrganizationSource public only flag", () => {
  const resolve = (pinned: SourceApiRecord) =>
    resolveOrganizationSource({ sourceId: "s1" }, [pinned], "github", "https://github.com");

  test("a pinned source without a token is public only", () => {
    expect(resolve(source({})).isPublicOnlySource).toBe(true);
  });

  test("a pinned source with a saved token is not", () => {
    expect(resolve(source({ hasToken: true })).isPublicOnlySource).toBe(false);
  });

  test("a GitHub App source has no token but is not public only", () => {
    expect(resolve(source({ authType: "app", appId: "1", installationId: "2" })).isPublicOnlySource).toBe(false);
  });

  test("an unpinned organization is not public only", () => {
    expect(
      resolveOrganizationSource({ sourceId: null }, [], "github", "https://github.com").isPublicOnlySource
    ).toBe(false);
  });
});

describe("getOrganizationStatusBadge", () => {
  test("an imported organization reads as not mirrored", () => {
    expect(getOrganizationStatusBadge("imported")).toEqual({
      variant: "secondary",
      labelKey: "notMirrored",
      icon: null,
    });
  });

  test("an unknown status falls back to unknown", () => {
    expect(getOrganizationStatusBadge("syncing").labelKey).toBe("unknown");
    expect(getOrganizationStatusBadge(null).labelKey).toBe("unknown");
  });
});

describe("describeRepositoryBreakdown", () => {
  test("lists only the non-zero counts, in order", () => {
    expect(
      describeRepositoryBreakdown({ publicRepositoryCount: 3, privateRepositoryCount: 0, forkRepositoryCount: 1 })
    ).toEqual([
      { kind: "public", count: 3 },
      { kind: "forks", count: 1 },
    ]);
  });

  test("missing counts are empty", () => {
    expect(describeRepositoryBreakdown({})).toEqual([]);
  });
});

describe("organizationSourceProvider (#742)", () => {
  const github = source({ id: "gh", provider: "github" });
  const gitlab = source({ id: "gl", provider: "gitlab" });

  test("is the pinned source's kind", () => {
    expect(organizationSourceProvider({ sourceId: "gl" }, [github, gitlab])).toBe("gitlab");
  });

  test("is the only source's kind when the organization is not pinned", () => {
    expect(organizationSourceProvider({ sourceId: undefined }, [gitlab])).toBe("gitlab");
  });

  test("is unknown when its repositories could come from several sources", () => {
    expect(organizationSourceProvider({ sourceId: undefined }, [github, gitlab])).toBeUndefined();
    expect(organizationSourceProvider({ sourceId: "gone" }, [github, gitlab])).toBeUndefined();
    expect(organizationSourceProvider(null, [github])).toBeUndefined();
  });
});

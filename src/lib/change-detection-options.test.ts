import { describe, expect, test } from "bun:test";
import { syncOptionsKey } from "./change-detection-options";
import { resolveMirrorOptions, type ResolvedMirrorOptions } from "@/lib/utils/mirror-overrides";

describe("syncOptionsKey", () => {
  const config = { giteaConfig: { url: "https://gitea.example", provider: "gitea" } } as any;
  const options = { mirrorContainerImages: true, mirrorReleases: false } as unknown as ResolvedMirrorOptions;
  const key = (mirrorOverrides?: unknown) => syncOptionsKey({ config, options, location: "acme/tool", mirrorOverrides });

  test("a repository without Image names keeps the key it had (#743)", () => {
    expect(key({ lfs: true })).toBe(key());
    expect(key({ containerImageNamesOnly: true })).toBe(key());
  });

  test("editing Image names or Only these images changes the key, so the images are copied again (#743)", () => {
    const names = key({ containerImageNames: ["mods"] });
    expect(names).not.toBe(key());
    expect(key({ containerImageNames: ["mods", "tool"] })).not.toBe(names);
    expect(key({ containerImageNames: ["mods"], containerImageNamesOnly: true })).not.toBe(names);
  });
});

describe("Remove old tags in the resolved options (#745)", () => {
  const config = (prune?: boolean) =>
    ({ giteaConfig: { url: "https://gitea.example", provider: "gitea", ...(prune === undefined ? {} : { pruneOldContainerImageTags: prune }) } }) as any;
  const resolvedKey = (prune?: boolean) =>
    syncOptionsKey({
      config: config(prune),
      options: resolveMirrorOptions({ config: config(prune), repository: { isStarred: false, mirrorOverrides: null } }),
      location: "acme/tool",
    });

  test("is only there when on, so turning it on changes the key and leaving it off does not", () => {
    expect(resolveMirrorOptions({ config: config(true), repository: { isStarred: false, mirrorOverrides: null } }).pruneOldContainerImageTags).toBe(true);
    expect("pruneOldContainerImageTags" in resolveMirrorOptions({ config: config(false), repository: { isStarred: false, mirrorOverrides: null } })).toBe(false);
    expect(resolvedKey(false)).toBe(resolvedKey());
    expect(resolvedKey(true)).not.toBe(resolvedKey());
  });
});

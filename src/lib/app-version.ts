import { version as packageVersion } from "../../package.json";

/**
 * The running version. The Docker entrypoint and `bun run` set
 * npm_package_version; the package.json bundled at build time covers the
 * rest.
 */
export function appVersion(): string {
  return process.env.npm_package_version || packageVersion || "unknown";
}

/**
 * Compare two versions like 3.66.1: -1 when a is older, 0 when equal, 1 when
 * newer. A leading v and anything after a part's digits are ignored.
 */
export function compareVersions(a: string, b: string): number {
  const parts = (version: string) =>
    version.replace(/^v/, "").split(".").map((part) => parseInt(part, 10) || 0);
  const pa = parts(a);
  const pb = parts(b);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = pa[i] ?? 0;
    const y = pb[i] ?? 0;
    if (x !== y) return x < y ? -1 : 1;
  }
  return 0;
}

/** The running version, or null when it is not a version number. */
export function knownAppVersion(): string | null {
  const version = appVersion();
  return /^\d+\.\d+\.\d+/.test(version) ? version : null;
}

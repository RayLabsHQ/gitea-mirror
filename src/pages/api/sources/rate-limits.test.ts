/**
 * Route test for /api/sources/rate-limits: the GitHub sources' budgets for
 * the signed in user, and nothing for other source types.
 */
import { describe, expect, mock, test } from "bun:test";
import { runsIsolated } from "@/tests/isolated";

const isChild = runsIsolated(import.meta.path);

const sourceRows = [
  { id: "github-1", userId: "user-1", provider: "github", token: "ghp_one" },
  { id: "gitlab-1", userId: "user-1", provider: "gitlab", token: "glpat" },
  { id: "github-2", userId: "user-1", provider: "github", token: "" },
  { id: "github-other", userId: "user-2", provider: "github", token: "ghp_two" },
];
const readSourceRateLimits = mock(async (userId: string, source: { id: string }) => ({
  sourceId: source.id,
  state: "unlimited" as const,
  userId,
}));

if (isChild) {
  const realSources = await import("@/lib/sources");
  mock.module("@/lib/sources", () => ({
    ...realSources,
    listSources: mock(async (userId: string) => sourceRows.filter((row) => row.userId === userId)),
  }));
  mock.module("@/lib/github-rate-limits", () => ({ readSourceRateLimits }));
}

const { GET } = isChild ? await import("./rate-limits") : ({} as typeof import("./rate-limits"));

describe.skipIf(!isChild)("GET /api/sources/rate-limits", () => {
  test("answers for the user's GitHub sources only", async () => {
    const response = await GET({
      request: new Request("http://localhost/api/sources/rate-limits"),
      locals: { session: { userId: "user-1" } },
    } as any);

    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.success).toBe(true);
    expect(body.rateLimits.map((entry: { sourceId: string }) => entry.sourceId)).toEqual(["github-1", "github-2"]);
    expect(readSourceRateLimits.mock.calls.every(([userId]) => userId === "user-1")).toBe(true);
  });

  test("needs a signed in user", async () => {
    const response = await GET({
      request: new Request("http://localhost/api/sources/rate-limits"),
      locals: {},
    } as any);
    expect(response.status).toBe(401);
  });
});

import { afterEach, describe, expect, mock, test } from "bun:test";
import { queueRepositories, queuedRepositories, resetRepositoryQueueForTests } from "@/lib/repository-queue";
import { runsIsolated } from "@/tests/isolated";

const isChild = runsIsolated(import.meta.path);
let authenticated = true;
if (isChild) {
  mock.module("@/lib/auth-guards", () => ({
    requireAuthenticatedUserId: async () => authenticated
      ? { userId: "u1" }
      : { response: Response.json({ success: false }, { status: 401 }) },
  }));
}
const route = isChild ? await import("./queue") : ({} as typeof import("./queue"));

async function request(body?: string) {
  const method = body === undefined ? "GET" : "POST";
  const request = new Request("http://localhost/api/repositories/queue", {
    method, body, headers: { "Content-Type": "application/json" },
  });
  return route[method]({ request, locals: {} } as Parameters<typeof route.GET>[0]);
}

describe.skipIf(!isChild)("repository queue route", () => {
  afterEach(() => {
    authenticated = true;
    resetRepositoryQueueForTests();
  });

  test("both methods require authentication", async () => {
    authenticated = false;
    expect((await request()).status).toBe(401);
    expect((await request("bad json")).status).toBe(401);
  });

  test("rejects invalid moves without changing the queue", async () => {
    queueRepositories("u1", ["a", "b"], "sync");
    for (const body of [
      "{",
      "null",
      '{"ids":[],"position":"first"}',
      '{"ids":["b"," "],"position":"first"}',
      '{"ids":[1],"position":"last"}',
      '{"ids":["b"],"position":"front"}',
      '{"ids":["b"]}',
    ]) {
      const response = await request(body);
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ success: false });
    }
    expect(queuedRepositories("u1").map(entry => entry.id)).toEqual(["a", "b"]);
  });

  test("returns the caller's new queue and the number of waiting ids moved", async () => {
    queueRepositories("u1", ["a", "b"], "mirror");
    queueRepositories("u2", ["a", "b", "c"], "sync");
    const other = queuedRepositories("u2");
    const response = await request(JSON.stringify({ ids: ["c", "b", "b"], position: "first", userId: "u2" }));
    const expected = { success: true, queued: [{ id: "b", kind: "mirror" }, { id: "a", kind: "mirror" }] };
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(await response.json()).toEqual({ ...expected, moved: 1 });
    expect(await (await request()).json()).toEqual(expected);
    expect(queuedRepositories("u2")).toEqual(other);
  });
});

/**
 * GET and POST /api/log-level (#717): the server log's level, picked from the
 * header until the server restarts. The auth guard is mocked, so the file
 * runs in its own process.
 */
import { describe, expect, mock, spyOn, test } from "bun:test";
import { runsIsolated } from "@/tests/isolated";

const isChild = runsIsolated(import.meta.path);

if (isChild) {
  let signedIn = true;
  mock.module("@/lib/auth-guards", () => ({
    requireAuthenticatedUserId: async () =>
      signedIn
        ? { userId: "user-1" }
        : { response: new Response(JSON.stringify({ success: false, error: "Unauthorized" }), { status: 401 }) },
  }));

  let owner = true;
  mock.module("@/lib/instance-owner", () => ({
    SERVER_LOG_OWNER_MESSAGE: "owner only",
    isInstanceOwner: async () => owner,
    ownerOnlyResponse: (error: string) => new Response(JSON.stringify({ error, code: "OWNER_ONLY" }), { status: 403 }),
  }));

  const { GET, POST } = await import("./log-level");
  const { resetLogLevelForTests } = await import("@/lib/log-level");

  const get = () => GET({ request: new Request("http://localhost/api/log-level"), locals: {} } as any) as Promise<Response>;
  const post = (body: string) =>
    POST({
      request: new Request("http://localhost/api/log-level", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body,
      }),
      locals: {},
    } as any) as Promise<Response>;

  describe("/api/log-level", () => {
    test("reads the level, picks one, and goes back to LOG_LEVEL", async () => {
      resetLogLevelForTests();
      const log = spyOn(console, "log").mockImplementation(() => {});
      try {
        expect(await (await get()).json()).toEqual({
          level: "debug",
          chosen: null,
          startup: { mode: "auto", level: "debug" },
        });

        const picked = await post(JSON.stringify({ level: "info" }));
        expect(picked.status).toBe(200);
        expect(await picked.json()).toMatchObject({ level: "info", chosen: "info" });
        expect(log).toHaveBeenCalledWith("[Logs] User user-1 set the log level to info until the server restarts.");

        expect(await (await post(JSON.stringify({ level: null }))).json()).toMatchObject({ level: "debug", chosen: null });
      } finally {
        log.mockRestore();
      }
    });

    test("is for the instance owner only", async () => {
      resetLogLevelForTests();
      owner = false;
      try {
        expect((await get()).status).toBe(403);
        expect((await post(JSON.stringify({ level: "error" }))).status).toBe(403);
      } finally {
        owner = true;
      }
      expect(await (await get()).json()).toMatchObject({ chosen: null });
    });

    test("refuses an unknown level or a body that is not JSON, and changes nothing", async () => {
      resetLogLevelForTests();
      for (const body of [JSON.stringify({ level: "loud" }), JSON.stringify({}), "nope"]) {
        const response = await post(body);
        expect(response.status).toBe(400);
        expect((await response.json()).success).toBe(false);
      }
      expect((await (await get()).json()).chosen).toBeNull();
    });

    test("needs a signed in user", async () => {
      signedIn = false;
      try {
        expect((await get()).status).toBe(401);
        expect((await post(JSON.stringify({ level: "debug" }))).status).toBe(401);
      } finally {
        signedIn = true;
      }
    });
  });
}

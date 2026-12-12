import { afterAll, describe, expect, it } from "bun:test";
import { runsIsolated } from "@/tests/isolated";

// Other files mock @/lib/http-client, and those mocks leak into later files,
// so this one runs in its own process to test the real client.
const isChild = runsIsolated(import.meta.path);

const { httpGet, httpRequest, HttpError } = isChild
  ? await import("./http-client")
  : ({} as Partial<typeof import("./http-client")>);

describe.skipIf(!isChild)("httpRequest redirects", () => {
  const seen: Array<{ path: string; authorization: string | null }> = [];
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(request) {
      const path = new URL(request.url).pathname;
      seen.push({ path, authorization: request.headers.get("authorization") });
      if (path === "/to-metadata") return Response.redirect("http://169.254.169.254/latest/meta-data/", 302);
      if (path === "/moved") return Response.redirect("/api/v1/user", 301);
      return Response.json({ login: "me" });
    },
  });
  const base = `http://127.0.0.1:${server.port}`;
  afterAll(() => server.stop(true));

  it("follows a redirect on the same server, token included", async () => {
    seen.length = 0;
    const response = await httpGet!(`${base}/moved`, { Authorization: "token t" });
    expect(response.data).toEqual({ login: "me" });
    expect(seen).toEqual([
      { path: "/moved", authorization: "token t" },
      { path: "/api/v1/user", authorization: "token t" },
    ]);
  });

  it("refuses a redirect to the cloud metadata address", async () => {
    seen.length = 0;
    const error = await httpGet!(`${base}/to-metadata`, { Authorization: "token t" }).catch((e) => e);
    expect(error).toBeInstanceOf(HttpError!);
    expect(error.status).toBe(0);
    expect(error.message).toContain("link local");
    expect(seen.map((request) => request.path)).toEqual(["/to-metadata"]);
  });

  it("hands the redirect back when the caller asks for redirect manual", async () => {
    seen.length = 0;
    const error = await httpRequest!(`${base}/moved`, { method: "DELETE", redirect: "manual" }).catch((e) => e);
    expect(error).toBeInstanceOf(HttpError!);
    expect(error.status).toBe(301);
    expect(seen.map((request) => request.path)).toEqual(["/moved"]);
  });
});

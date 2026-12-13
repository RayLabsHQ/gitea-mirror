import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { logRequest, urlForLog, withRequestLog } from "./request-log";

describe("request log (#780)", () => {
  const nodeEnv = process.env.NODE_ENV;
  afterEach(() => {
    process.env.NODE_ENV = nodeEnv;
  });

  test("the URL keeps its path and paging, and nothing that could be a secret", () => {
    const plain = "https://gitea.example.com/api/v1/repos/acme/tool/issues?state=all&limit=50&page=3";
    expect(urlForLog(plain)).toBe(plain);
    expect(urlForLog("https://bot:hunter2@gitea.example.com/api/v1/user#frag")).toBe("https://gitea.example.com/api/v1/user");
    const signed = urlForLog(
      "https://release-assets.githubusercontent.com/x?sp=r&sig=abc&jwt=eyJ.x.y&X-Amz-Signature=def&dl=ghi&page=2"
    );
    expect(signed).not.toMatch(/abc|eyJ|def|ghi|=r\b/);
    expect(signed).toContain("sig=***");
    expect(signed).toContain("dl=***");
    expect(signed).toContain("page=2");
    expect(urlForLog("not a url?token=abc#x")).toBe("not a url");
  });

  test("one debug line per request, with the status or the failure and the time", async () => {
    process.env.NODE_ENV = "production";
    const debug = spyOn(console, "debug").mockImplementation(() => {});
    try {
      const ok = withRequestLog((async () => new Response("[]", { status: 200 })) as unknown as typeof fetch);
      await ok("https://gitea.example.com/api/v1/repos/acme/tool/releases/1/assets?name=a.zip", { method: "post" });
      expect(debug.mock.calls[0][0]).toMatch(
        /^POST https:\/\/gitea\.example\.com\/api\/v1\/repos\/acme\/tool\/releases\/1\/assets\?name=a\.zip - 200 in \d+ms$/
      );

      const down = withRequestLog((async () => {
        throw new Error("connection refused");
      }) as unknown as typeof fetch);
      await expect(down("https://gitea.example.com/api/v1/user")).rejects.toThrow("connection refused");
      expect(debug.mock.calls[1][0]).toMatch(
        /^GET https:\/\/gitea\.example\.com\/api\/v1\/user - failed after \d+ms: connection refused$/
      );

      process.env.NODE_ENV = "test";
      logRequest("GET", "https://gitea.example.com/", performance.now(), new Response(null, { status: 204 }));
      expect(debug).toHaveBeenCalledTimes(2);
    } finally {
      debug.mockRestore();
    }
  });
});

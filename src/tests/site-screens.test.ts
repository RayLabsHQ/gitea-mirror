import { expect, test } from "bun:test";
import path from "node:path";

// The website's home page shows cards rendered from this app's components.
test("the app cards on the website are up to date", async () => {
  const check = Bun.spawn([process.execPath, "scripts/site-screens.tsx", "--check"], {
    cwd: path.resolve(import.meta.dir, "../.."),
    stdout: "ignore",
    stderr: "pipe",
  });
  expect(await new Response(check.stderr).text()).toBe("");
  expect(await check.exited).toBe(0);
});

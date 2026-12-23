import { expect, test } from "bun:test";
import { PartProblems } from "./partial-sync";

test("names the parts that were left out, once per cause", () => {
  const problems = new PartProblems();
  expect(problems.message()).toBeNull();
  problems.add("issues", new Error("blocked"));
  problems.add("pull requests", new Error("blocked"));
  problems.add("releases", new Error("blocked"));
  problems.add("labels", "status 500");
  problems.add("labels", "status 500");
  expect(problems.message()).toBe("Not copied: issues, pull requests and releases (blocked); labels (status 500)");
});

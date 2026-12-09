import { describe, test, expect } from "bun:test";
import { buildPullRequestIssueBody } from "@/lib/gitea";

describe("buildPullRequestIssueBody", () => {
  test("writes the created and merged dates as yyyy-mm-dd in UTC, whatever the server's locale", () => {
    const { body } = buildPullRequestIssueBody({
      pr: {
        html_url: "https://github.com/acme/demo/pull/5",
        user: { login: "octo", html_url: "https://github.com/octo" },
        created_at: "2026-09-12T23:30:00Z",
        state: "closed",
        merged_at: "2026-12-09T00:15:00Z",
        base: { ref: "main" },
        head: { ref: "feature" },
        body: "Fixes it.",
      },
      detail: { merged_by: { login: "maintainer", html_url: "https://github.com/maintainer" } },
      commits: [],
      files: [],
    });

    expect(body).toContain("**Created:** 2026-09-12\n");
    expect(body).toContain("**Merged:** 2026-12-09\n");
  });
});

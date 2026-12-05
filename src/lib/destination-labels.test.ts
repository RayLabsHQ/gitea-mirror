import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { loadDestinationLabels } from "./destination-labels";
import { runsIsolated } from "@/tests/isolated";

// Other test files mock the HTTP client and the destination listing, and
// those mocks outlive them, so this file runs in a process of its own.
const isolated = runsIsolated(import.meta.path);

const BASE = "http://gitea.test/api/v1/repos/Baz/demo";
const realFetch = globalThis.fetch;

interface FakeLabel {
  id: number;
  name: string;
}
interface FakeIssue {
  number: number;
  labels: number[];
}

/**
 * A Gitea that pages labels and issues by `limit` with X-Total-Count, and
 * truncates an unpaged label list at 30 like Gitea 1.27.
 */
function fakeGitea({
  labels,
  issues = [],
  failIssueListing = false,
  failRelabel = new Set<number>(),
  failDelete = new Set<number>(),
}: {
  labels: FakeLabel[];
  issues?: FakeIssue[];
  failIssueListing?: boolean;
  failRelabel?: Set<number>;
  failDelete?: Set<number>;
}) {
  const requests: Array<{ method: string; url: string; body?: any }> = [];
  let nextLabel = Math.max(0, ...labels.map((label) => label.id)) + 1;
  globalThis.fetch = (async (input: any, init?: any) => {
    const url = new URL(String(input));
    const method = String(init?.method ?? "GET").toUpperCase();
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    requests.push({ method, url: `${url.pathname}${url.search}`, body });
    const path = url.pathname.replace("/api/v1/repos/Baz/demo", "");
    const json = (data: unknown, status = 200, total?: number) =>
      new Response(status === 204 ? null : JSON.stringify(data), {
        status,
        statusText: status >= 500 ? "Internal Server Error" : undefined,
        // Like Gitea, a 204 has no body and no content type.
        headers: {
          ...(status === 204 ? {} : { "content-type": "application/json" }),
          ...(total !== undefined ? { "x-total-count": String(total) } : {}),
        },
      });
    const page = <T>(items: T[]) => {
      const limit = Number(url.searchParams.get("limit") ?? "30");
      const number = Number(url.searchParams.get("page") ?? "1");
      return json(items.slice((number - 1) * limit, number * limit), 200, items.length);
    };

    if (method === "GET" && path === "/labels") return page(labels);
    if (method === "POST" && path === "/labels") {
      const label = { id: nextLabel++, name: body.name };
      labels.push(label);
      return json(label, 201);
    }
    if (method === "DELETE" && path.startsWith("/labels/")) {
      const id = Number(path.split("/").pop());
      if (failDelete.has(id)) return json({ message: "database is locked" }, 500);
      labels.splice(labels.findIndex((label) => label.id === id), 1);
      for (const issue of issues) issue.labels = issue.labels.filter((label) => label !== id);
      return json(null, 204);
    }
    if (method === "GET" && path === "/issues") {
      if (failIssueListing) return json({ message: "boom" }, 500);
      return page(issues.map((issue) => ({ number: issue.number, labels: issue.labels.map((id) => ({ id })) })));
    }
    const relabel = path.match(/^\/issues\/(\d+)\/labels$/);
    if (method === "POST" && relabel) {
      const issue = issues.find((candidate) => candidate.number === Number(relabel[1]))!;
      if (failRelabel.has(issue.number)) return json({ message: "database is locked" }, 500);
      issue.labels = [...new Set([...issue.labels, ...body.labels])];
      return json([]);
    }
    return json({ message: `unexpected ${method} ${path}` }, 404);
  }) as typeof fetch;
  return {
    requests,
    labels,
    issues,
    created: () => requests.filter((r) => r.method === "POST" && r.url === "/api/v1/repos/Baz/demo/labels").map((r) => r.body),
  };
}

const load = () => loadDestinationLabels({ base: BASE, token: "t", repository: "Baz/demo" });

describe.skipIf(!isolated)("loadDestinationLabels (#670)", () => {
  let info: ReturnType<typeof spyOn>;
  let warn: ReturnType<typeof spyOn>;
  const lines = (spy: ReturnType<typeof spyOn>) =>
    spy.mock.calls.map((call: unknown[]) => String(call[0])).filter((line: string) => line.startsWith("[Labels]"));

  beforeEach(() => {
    info = spyOn(console, "log").mockImplementation(() => {});
    warn = spyOn(console, "warn").mockImplementation(() => {});
  });

  afterEach(() => {
    globalThis.fetch = realFetch;
    info.mockRestore();
    warn.mockRestore();
  });

  it("sees labels past the first page, so they are not created again", async () => {
    const labels = Array.from({ length: 75 }, (_, i) => ({ id: i + 1, name: `l${String(i).padStart(2, "0")}` }));
    labels.push({ id: 76, name: "pull-request" });
    const gitea = fakeGitea({ labels });

    const destination = await load();

    expect(destination.get("pull-request")).toBe(76);
    expect(await destination.ensure("pull-request", { color: "#0366d6" })).toBe(76);
    expect(gitea.created()).toEqual([]);
  });

  it("creates a missing label once when several issues ask for it at the same time", async () => {
    const gitea = fakeGitea({ labels: [{ id: 1, name: "bug" }] });
    const destination = await load();

    const ids = await Promise.all([
      destination.ensure("question"),
      destination.ensure("question"),
      destination.ensure("question", { color: "#d876e3", description: "Further information" }),
    ]);

    expect(new Set(ids)).toEqual(new Set([2]));
    expect(gitea.created()).toEqual([{ name: "question", color: "#ededed", description: "" }]);
    expect(destination.get("question")).toBe(2);
  });

  it("returns null and logs when a label cannot be created, without asking again", async () => {
    let posts = 0;
    globalThis.fetch = (async (_input: any, init?: any) => {
      if (String(init?.method).toUpperCase() === "POST") {
        posts++;
        return new Response('{"message":"no"}', { status: 403 });
      }
      return new Response("[]", { status: 200, headers: { "content-type": "application/json", "x-total-count": "0" } });
    }) as typeof fetch;
    const destination = await load();

    expect(await destination.ensure("bug")).toBeNull();
    expect(await destination.ensure("bug")).toBeNull();
    expect(posts).toBe(1);
  });

  it("refuses to work from part of the list", async () => {
    globalThis.fetch = (async () => new Response('{"message":"boom"}', { status: 500 })) as unknown as typeof fetch;

    await expect(load()).rejects.toThrow("Could not list the labels of Baz/demo");
  });

  it("merges labels that share a name into the oldest, moving their issues first", async () => {
    const gitea = fakeGitea({
      labels: [
        { id: 10, name: "pull-request" },
        { id: 11, name: "question" },
        { id: 12, name: "pull-request" },
        { id: 13, name: "pull-request" },
        { id: 14, name: "question" },
        { id: 15, name: "bug" },
      ],
      issues: [
        { number: 1, labels: [10] },
        { number: 2, labels: [12, 15] },
        { number: 3, labels: [13, 14] },
        { number: 4, labels: [10, 12] },
        { number: 5, labels: [15] },
      ],
    });

    const destination = await load();

    expect(gitea.labels.map((label) => label.id).sort((a, b) => a - b)).toEqual([10, 11, 15]);
    expect(Object.fromEntries(gitea.issues.map((issue) => [issue.number, [...issue.labels].sort((a, b) => a - b)]))).toEqual({
      1: [10],
      2: [10, 15],
      3: [10, 11],
      4: [10],
      5: [15],
    });
    // Only the issues that lacked the kept label were touched.
    const relabeled = gitea.requests.filter((r) => r.method === "POST" && /\/issues\/\d+\/labels$/.test(r.url));
    expect(relabeled.map((r) => [r.url.match(/issues\/(\d+)/)![1], r.body.labels])).toEqual([
      ["2", [10]],
      ["3", [10, 11]],
    ]);
    expect(destination.get("pull-request")).toBe(10);
    expect(destination.get("question")).toBe(11);
    expect(lines(info)).toEqual([
      "[Labels] Removed 3 duplicate labels on Baz/demo (pull-request, question); 2 issues moved to the original label first",
    ]);
    expect(lines(warn)).toEqual([]);
  });

  it("says only what it removed when no issue needed moving (#672)", async () => {
    fakeGitea({
      labels: [
        { id: 1, name: "type/feature" },
        { id: 2, name: "type/feature" },
      ],
      issues: [{ number: 1, labels: [1, 2] }],
    });

    await load();

    expect(lines(info)).toEqual(["[Labels] Removed 1 duplicate label on Baz/demo (type/feature)"]);
    expect(lines(warn)).toEqual([]);
  });

  it("keeps only the copy an unmoved issue carries, and says why (#672)", async () => {
    const gitea = fakeGitea({
      labels: [
        { id: 1, name: "question" },
        { id: 2, name: "question" },
        { id: 3, name: "question" },
        { id: 4, name: "platform" },
        { id: 5, name: "platform" },
      ],
      issues: [
        { number: 7, labels: [3] },
        { number: 8, labels: [2] },
        { number: 9, labels: [5] },
      ],
      failRelabel: new Set([7]),
    });

    const destination = await load();

    expect(gitea.labels.map((label) => label.id).sort()).toEqual([1, 3, 4]);
    expect(gitea.issues.find((issue) => issue.number === 7)!.labels).toEqual([3]);
    expect(gitea.issues.find((issue) => issue.number === 8)!.labels).toEqual([1]);
    expect(gitea.issues.find((issue) => issue.number === 9)!.labels).toEqual([4]);
    expect(destination.get("question")).toBe(1);
    expect(lines(info)).toEqual([
      "[Labels] Removed 2 duplicate labels on Baz/demo (question, platform); 2 issues moved to the original label first",
    ]);
    expect(lines(warn)).toEqual([
      "[Labels] Kept 1 duplicate label on Baz/demo for now (question): 1 issue could not be given the original label, first issue #7: HTTP 500: Internal Server Error (database is locked). 2 other issues were moved. The next sync tries again",
    ]);
  });

  it("warns when a copy cannot be removed, without claiming it was", async () => {
    const gitea = fakeGitea({
      labels: [
        { id: 1, name: "type/feature" },
        { id: 2, name: "type/feature" },
      ],
      issues: [{ number: 4, labels: [2] }],
      failDelete: new Set([2]),
    });

    await load();

    expect(gitea.labels.map((label) => label.id)).toEqual([1, 2]);
    expect(gitea.issues[0].labels).toEqual([2, 1]);
    expect(lines(info)).toEqual([]);
    expect(lines(warn)).toEqual([
      "[Labels] Could not remove 1 duplicate label on Baz/demo (type/feature): HTTP 500: Internal Server Error (database is locked). The next sync tries again",
    ]);
  });

  it("deletes nothing when the issues cannot be listed", async () => {
    const gitea = fakeGitea({
      labels: [
        { id: 1, name: "question" },
        { id: 2, name: "question" },
      ],
      issues: [{ number: 1, labels: [2] }],
      failIssueListing: true,
    });

    const destination = await load();

    expect(gitea.labels.map((label) => label.id)).toEqual([1, 2]);
    expect(gitea.requests.some((r) => r.method === "DELETE")).toBe(false);
    expect(destination.get("question")).toBe(1);
    expect(lines(info)).toEqual([]);
    expect(lines(warn)).toEqual([
      "[Labels] Baz/demo has 1 duplicate label (question), kept for now: its issues could not be listed to move them to the original label. The next sync tries again",
    ]);
  });
});

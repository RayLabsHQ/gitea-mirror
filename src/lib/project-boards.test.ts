import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import type { Octokit } from "@octokit/rest";
import { supportsProjectBoards } from "@/lib/project-board-support";
import { readSourceBoard, writeBoard, type BoardCopy, type ResolvedCard, type SourceBoard, type SourceColumn } from "@/lib/project-boards";
import { runsIsolated } from "@/tests/isolated";

const isChild = runsIsolated(import.meta.path);

test("boards need Gitea 28, and Forgejo has none", () => {
  expect(supportsProjectBoards("28.5.0")).toBe(true);
  expect(supportsProjectBoards("29.0.0+dev-12-gabc")).toBe(true);
  expect(supportsProjectBoards("1.27.3")).toBe(false);
  expect(supportsProjectBoards("17.0.1+gitea-1.22.0")).toBe(false);
  expect(supportsProjectBoards("")).toBe(false);
});

test("reads columns and cards, and counts what has no card", async () => {
  const status = { id: 5, name: "Status", data_type: "single_select", options: [{ id: "a", name: { raw: "Todo" }, color: "BLUE" }] };
  const item = (content: object, content_type: string, value: string | null, archived_at: string | null = null) => ({
    content,
    content_type,
    archived_at,
    fields: [{ id: 5, value: value && { id: value } }],
  });
  const items = [
    item({ number: 1, repository_url: "https://api.github.com/repos/Octo/App" }, "Issue", "a"),
    item({ number: 2, base: { repo: { url: "https://api.github.com/repos/octo/app" } } }, "PullRequest", null),
    item({ title: "Idea" }, "DraftIssue", "a"),
    item({ number: 3, repository_url: "https://api.github.com/repos/octo/app" }, "Issue", "a", "2026-01-01T00:00:00Z"),
  ];
  const paginate = Object.assign(async () => [{ id: 1, name: "Title", data_type: "title" }, status], {
    iterator: async function* () {
      yield { data: items };
    },
  });
  expect(await readSourceBoard({ paginate } as unknown as Octokit, { login: "octo", kind: "org" }, 7)).toEqual({
    columns: [{ id: "a", title: "Todo", color: "#0969da" }],
    cards: [
      { repository: "octo/app", kind: "issue", number: 1, column: "a" },
      { repository: "octo/app", kind: "pull_request", number: 2, column: null },
    ],
    drafts: 1,
  });
});

describe.skipIf(!isChild)("writing a board", () => {
  // Gitea 28.5's answers, as far as boards go: the first column is the
  // default, adding a card moves it, and a deleted column's cards go to the
  // default one.
  interface Column { id: number; title: string; color: string; default: boolean; issues: number[] }
  let boards: Array<{ id: number; title: string; description: string; state: string; columns: Column[] }> = [];
  let writes: string[] = [];
  let nextId = 1;
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request) {
      const path = new URL(request.url).pathname.replace("/api/v1", "");
      if (path === "/settings/api") return Response.json({ max_response_items: 50 });
      const issue = /^\/repos\/octo\/app\/issues\/(\d+)$/.exec(path);
      if (issue) return Response.json({ id: 100 + Number(issue[1]) });
      if (request.method !== "GET") writes.push(`${request.method} ${path.replace("/orgs/octo/projects", "")}`);
      const body: any = await request.json().catch(() => null);
      const [, , , , boardId, area, a, b, c] = path.split("/");
      if (!boardId) {
        if (request.method === "GET") return Response.json(boards);
        boards.push({ id: nextId++, title: body.title, description: body.description, state: "open", columns: [] });
        return Response.json(boards.at(-1), { status: 201 });
      }
      const board = boards.find((candidate) => candidate.id === Number(boardId));
      if (!board) return Response.json({}, { status: 404 });
      if (!area) {
        if (request.method === "PATCH") Object.assign(board, body);
        return Response.json(board);
      }
      const drop = (id: number) => board.columns.forEach((column) => (column.issues = column.issues.filter((other) => other !== id)));
      if (area === "issues") {
        const column = board.columns.find(({ id }) => id === body.column_id)!;
        drop(Number(a));
        column.issues.splice(body.sorting, 0, Number(a));
        return new Response(null, { status: 204 });
      }
      if (!a) {
        if (request.method === "GET") return Response.json(board.columns);
        board.columns.push({ id: nextId++, title: body.title, color: body.color, default: board.columns.length === 0, issues: [] });
        return Response.json(board.columns.at(-1), { status: 201 });
      }
      if (a === "move") {
        board.columns.sort((x, y) => body.column_ids.indexOf(x.id) - body.column_ids.indexOf(y.id));
        return new Response(null, { status: 204 });
      }
      const column = board.columns.find(({ id }) => id === Number(a))!;
      if (b === "issues") {
        if (request.method === "POST" && refuse && Number(c) === 104) return Response.json({}, { status: refuse });
        if (request.method === "GET") return Response.json(column.issues.map((id) => ({ id })));
        drop(Number(c));
        if (request.method === "POST") column.issues.push(Number(c));
        return new Response(null, { status: 204 });
      }
      if (b === "default") board.columns.forEach((other) => (other.default = other === column));
      else if (request.method === "PATCH") Object.assign(column, body);
      else {
        board.columns = board.columns.filter((other) => other !== column);
        board.columns.find((other) => other.default)!.issues.push(...column.issues);
      }
      return new Response(null, { status: 204 });
    },
  });
  afterAll(() => void server.stop(true));

  const board: SourceBoard = {
    id: "P1", number: 7, title: "Roadmap", description: "What is next", url: "https://github.com/orgs/octo/projects/7",
    isPublic: true, closed: false, updatedAt: "2026-01-01T00:00:00Z",
  };
  const columns: SourceColumn[] = [
    { id: "a", title: "Todo", color: "#0969da" },
    { id: "b", title: "Done", color: "#8250df" },
  ];
  const card = (number: number, column: string | null): ResolvedCard => ({ key: `r|issue|${number}`, location: "octo/app", number, column });
  const unknown = (): BoardCopy => ({ projectId: null, state: { columns: {}, cards: {}, missing: [] } });
  let copy = unknown();
  let refuse = 0;
  const write = async (cards: ResolvedCard[], wanted = columns) => {
    writes = [];
    return writeBoard({
      destination: { api: `${server.url.origin}/api/v1`, token: "t", boardsPath: "/orgs/octo/projects" },
      board, columns: wanted, cards, copy,
    });
  };
  const shown = () => Object.fromEntries(boards[0].columns.map((column) => [column.title, column.issues.map((id) => id - 100)]));

  beforeEach(async () => {
    refuse = 0;
    boards = [];
    copy = unknown();
    await write([card(3, "a"), card(1, "a"), card(2, null)]);
  });

  test("creates it, then writes nothing while it matches", async () => {
    expect(shown()).toEqual({ "No status": [2], Todo: [3, 1], Done: [] });
    expect(await write([card(3, "a"), card(1, "a"), card(2, null)])).toEqual({ created: false, added: 0, moved: 0, removed: 0, refused: 0 });
    expect(writes).toEqual([]);
  });

  test("moves, orders and removes its own cards and leaves the others", async () => {
    boards[0].columns.push({ id: nextId++, title: "Mine", color: "#123456", default: false, issues: [150] });
    await write([card(1, "a"), card(3, "a"), card(4, "b")]);
    expect(shown()).toEqual({ "No status": [], Todo: [1, 3], Done: [4], Mine: [50] });
  });

  test("puts back what was moved on Gitea", async () => {
    boards[0].columns[1].issues = [101];
    boards[0].columns[2].issues = [103];
    await write([card(3, "a"), card(1, "a"), card(2, null)]);
    expect(shown()).toEqual({ "No status": [2], Todo: [3, 1], Done: [] });
  });

  test("a renamed option keeps its column and a deleted one goes", async () => {
    const id = boards[0].columns[1].id;
    await write([card(3, "a"), card(1, "a"), card(2, null)], [{ ...columns[0], title: "Next" }]);
    expect(shown()).toEqual({ "No status": [2], Next: [3, 1] });
    expect(boards[0].columns[1].id).toBe(id);
  });

  test("finds its copy again without a record of it", async () => {
    copy = unknown();
    await write([card(3, "a"), card(1, "a"), card(2, null)]);
    expect(boards).toHaveLength(1);
    expect(writes).toEqual([]);
  });

  test("a column made by hand is not taken over by an option of the same name", async () => {
    boards[0].columns.push({ id: nextId++, title: "Review", color: "#123456", default: false, issues: [150] });
    await write([card(3, "a")], [...columns, { id: "c", title: "Review", color: "#1a7f37" }]);
    expect(boards[0].columns.filter((column) => column.title === "Review").map((column) => column.issues)).toEqual([[], [150]]);
    await write([card(3, "a")]);
    expect(shown().Review).toEqual([50]);
  });

  test("a card Gitea refuses to move stays where it is", async () => {
    await write([card(4, "a")]);
    refuse = 423;
    expect((await write([card(4, "b")])).refused).toBe(1);
    expect(shown()).toEqual({ "No status": [], Todo: [4], Done: [] });
  });

  test("a pass that fails halfway still knows its cards", async () => {
    refuse = 500;
    await expect(write([card(5, "a"), card(4, "a")])).rejects.toThrow();
    refuse = 0;
    await write([card(1, "a")]);
    expect(shown()).toEqual({ "No status": [], Todo: [1], Done: [] });
  });

  test("a board that only mentions the address is not the copy", async () => {
    boards[0].description = `Copied from ${board.url}\n\nCopied from https://github.com/orgs/octo/projects/8`;
    copy = unknown();
    await write([card(1, "a")]);
    expect(boards).toHaveLength(2);
  });
});

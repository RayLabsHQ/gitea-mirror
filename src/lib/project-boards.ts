/**
 * GitHub Projects boards on Gitea (#824).
 *
 * Gitea 28 has an API for project boards. A board of the connected account,
 * or of an organization that is mirrored, becomes a board of the owner its
 * repositories are mirrored to. The options of its Status field become the
 * columns, after a No status column, and its issues and pull requests become
 * cards: the issues they were mirrored to, in the same order.
 *
 * What a Gitea board cannot hold is left out and counted: drafts, issues that
 * are not mirrored, and issues mirrored to another owner, because a board
 * only takes issues of its own owner's repositories.
 *
 * Boards span repositories, so they are not part of a repository's sync. They
 * run once after each run. GitHub moves a board's `updated_at` with every
 * change to its cards, so an unchanged board costs one entry in a listing. It
 * is read again when that moved, when an issue it was missing has been
 * mirrored since, and once a day, which also puts back what was moved by hand.
 *
 * GitHub decides about the columns and cards copied from it. Other columns
 * and cards on the same board are left alone, and nothing is ever deleted
 * with a board: one that is closed or gone on GitHub is closed on Gitea.
 *
 * GitHub shows public boards to anyone, but a token that may not read
 * projects (classic tokens need read:project) cannot list them. Then the
 * public ones are listed without the token, less often, because GitHub allows
 * few requests without one.
 */
import type { Octokit } from "@octokit/rest";
import { and, desc, eq } from "drizzle-orm";
import { v4 as uuidv4 } from "uuid";
import { db } from "@/lib/db";
import {
  configs,
  destinationIssueNumbers,
  organizations,
  projectBoards,
  repositories,
  type ProjectBoardState,
  type Repository,
} from "@/lib/db/schema";
import type { Config } from "@/types/config";
import { resolveDestinationKind, usesPushEngine } from "@/lib/destination-connection";
import { listDestinationPages } from "@/lib/destination-listing";
import { destinationVersion } from "@/lib/gitea-mirror-credentials";
import { HttpError, httpDelete, httpGet, httpPatch, httpPost } from "@/lib/http-client";
import { supportsProjectBoards } from "@/lib/project-board-support";
import { isRateLimitError } from "@/lib/rate-limit-gate";
import { decryptSourceToken, listSources, resolveGitHubApiBaseUrl, type SourceRecord } from "@/lib/sources";
import { getDecryptedGiteaToken } from "@/lib/utils/config-encryption";

const FULL_READ_INTERVAL_MS = 24 * 60 * 60 * 1000;
/** Boards listed without the token: 60 requests an hour is all GitHub allows. */
const PUBLIC_LISTING_INTERVAL_MS = 6 * 60 * 60 * 1000;
const LOOKUP_CONCURRENCY = 5;
const NO_STATUS = "none";
const NO_STATUS_TITLE = "No status";

/** GitHub names an option's color; Gitea wants it as hex. */
const OPTION_COLORS: Record<string, string> = {
  GRAY: "#6e7781",
  BLUE: "#0969da",
  GREEN: "#1a7f37",
  YELLOW: "#bf8700",
  ORANGE: "#bc4c00",
  RED: "#cf222e",
  PINK: "#bf3989",
  PURPLE: "#8250df",
};

/** Whose boards: an organization's or an account's. */
export interface BoardOwner {
  login: string;
  kind: "org" | "user";
}

export interface SourceBoard {
  id: string;
  number: number;
  title: string;
  description: string;
  url: string;
  isPublic: boolean;
  closed: boolean;
  updatedAt: string;
}

export interface SourceColumn {
  id: string;
  title: string;
  color: string;
}

export interface SourceCard {
  /** `owner/name` in lower case. */
  repository: string;
  kind: "issue" | "pull_request";
  number: number;
  /** The Status option, or null without one. */
  column: string | null;
}

export interface SourceBoardContent {
  columns: SourceColumn[];
  /** In the board's order. */
  cards: SourceCard[];
  /** Drafts, and items the token cannot see. */
  drafts: number;
}

// ─── Reading from GitHub ────────────────────────────────────────────────────

const boardsPath = (owner: BoardOwner) =>
  owner.kind === "org" ? `/orgs/${encodeURIComponent(owner.login)}/projectsV2` : `/users/${encodeURIComponent(owner.login)}/projectsV2`;

const statusOf = (error: unknown) => (error as { status?: number } | null)?.status;
const isRefused = (error: unknown) => !isRateLimitError(error) && [401, 403, 404].includes(statusOf(error) ?? 0);

function toSourceBoard(raw: any, owner: BoardOwner, webUrl: string): SourceBoard {
  return {
    // Two GitHub servers may use the same id.
    id: `${webUrl}|${raw.node_id ?? raw.id}`,
    number: raw.number,
    title: String(raw.title ?? "").trim() || `Project ${raw.number}`,
    description: String(raw.short_description ?? "").trim(),
    url: `${webUrl}/${owner.kind === "org" ? "orgs" : "users"}/${owner.login}/projects/${raw.number}`,
    isPublic: raw.public === true,
    closed: raw.state === "closed" || Boolean(raw.closed_at),
    updatedAt: String(raw.updated_at ?? ""),
  };
}

/** The open boards of an owner; templates are not boards in use. */
async function listOpenBoards(octokit: Octokit, owner: BoardOwner, webUrl: string): Promise<SourceBoard[]> {
  const raw = (await octokit.paginate(`GET ${boardsPath(owner)}`, { per_page: 100 })) as any[];
  return raw.filter((board) => board && !board.is_template).map((board) => toSourceBoard(board, owner, webUrl)).filter((board) => !board.closed);
}

/** Text that GitHub sends plain or as `{ raw, html }`. */
const plainText = (value: any): string => String((typeof value === "object" && value ? value.raw : value) ?? "").trim();

export async function readSourceBoard(octokit: Octokit, owner: BoardOwner, number: number): Promise<SourceBoardContent> {
  const path = `${boardsPath(owner)}/${number}`;
  const fields = (await octokit.paginate(`GET ${path}/fields`, { per_page: 100 })) as any[];
  const status = fields.find((field) => field?.data_type === "single_select" && String(field.name).toLowerCase() === "status");
  const columns: SourceColumn[] = (status?.options ?? []).map((option: any) => ({
    id: String(option.id),
    title: plainText(option.name) || "Untitled",
    color: OPTION_COLORS[String(option.color ?? "").toUpperCase()] ?? OPTION_COLORS.GRAY,
  }));
  const known = new Set(columns.map((column) => column.id));

  let drafts = 0;
  const cards: SourceCard[] = [];
  const query = { per_page: 100, ...(status ? { fields: String(status.id) } : {}) };
  // Each item carries its whole issue, so only one page is held at a time.
  for await (const response of octokit.paginate.iterator(`GET ${path}/items`, query)) {
    for (const item of response.data as any[]) {
      if (!item || item.archived_at) continue;
      const repository = /\/repos\/([^/]+\/[^/]+)\/?$/.exec(String(item.content?.repository_url ?? item.content?.base?.repo?.url ?? ""))?.[1];
      const kind = item.content_type === "Issue" ? "issue" : item.content_type === "PullRequest" ? "pull_request" : null;
      if (!repository || !kind || !Number.isInteger(item.content?.number)) {
        drafts += 1;
        continue;
      }
      const option = (item.fields ?? []).find((field: any) => String(field?.id) === String(status?.id))?.value?.id;
      cards.push({
        repository: repository.toLowerCase(),
        kind,
        number: item.content.number,
        column: option !== undefined && known.has(String(option)) ? String(option) : null,
      });
    }
  }
  return { columns, cards, drafts };
}

// ─── Writing to Gitea ───────────────────────────────────────────────────────

export interface BoardDestination {
  /** `https://gitea.example.com/api/v1` */
  api: string;
  token: string;
  /** Where the owner's boards are: `/orgs/{org}/projects` or `/user/projects`. */
  boardsPath: string;
}

/** A card with the issue it stands for on the destination. */
export interface ResolvedCard {
  /** Names the issue across runs. */
  key: string;
  /** `owner/name` of the mirror. */
  location: string;
  /** The issue's number on the mirror. */
  number: number;
  column: string | null;
}

export interface BoardChanges {
  created: boolean;
  added: number;
  moved: number;
  removed: number;
  /** Cards Gitea did not take, such as those of an archived mirror. */
  refused: number;
}

/** What is on record about a copy. Kept up to date while writing, so a pass that fails halfway leaves what it did. */
export interface BoardCopy {
  projectId: number | null;
  state: ProjectBoardState;
}

interface DestinationColumn {
  id: number;
  title: string;
  color?: string;
  default?: boolean;
}

const isGone = (error: unknown) => error instanceof HttpError && error.status === 404;

/**
 * Make the board on Gitea match: its title, columns, cards and their order.
 * Only differences are written, because Gitea notes every move on the issue.
 */
export async function writeBoard({
  destination,
  board,
  columns,
  cards,
  copy,
}: {
  destination: BoardDestination;
  board: SourceBoard;
  columns: SourceColumn[];
  cards: ResolvedCard[];
  copy: BoardCopy;
}): Promise<BoardChanges> {
  const { api, token } = destination;
  const auth = { Authorization: `token ${token}` };
  const boards = `${api}${destination.boardsPath}`;
  const list = async <T>(url: string, query?: Record<string, string>): Promise<T[]> => {
    const { items, complete } = await listDestinationPages<T>({ url, token, query });
    if (!complete) throw new Error(`Gitea did not list everything at ${new URL(url).pathname}`);
    return items;
  };
  const changes: BoardChanges = { created: false, added: 0, moved: 0, removed: 0, refused: 0 };
  const marker = `Copied from ${board.url}`;
  const description = board.description ? `${board.description}\n\n${marker}` : marker;

  // The board: the one on record, else one that says it is the copy, else new.
  let project: any =
    copy.projectId === null
      ? null
      : await httpGet<any>(`${boards}/${copy.projectId}`, auth).then(
          ({ data }) => data,
          (error) => {
            if (isGone(error)) return null;
            throw error;
          }
        );
  if (!project) {
    copy.state = { columns: {}, cards: {}, missing: copy.state.missing };
    project =
      (await list<any>(boards, { state: "all" })).find((candidate) =>
        String(candidate.description ?? "").trimEnd().split(/\r?\n/).at(-1) === marker
      ) ?? null;
  }
  if (!project) {
    project = (
      await httpPost<any>(boards, { title: board.title, description, template_type: "none", card_type: "text_only" }, auth)
    ).data;
    changes.created = true;
  }
  copy.projectId = project.id;
  const { state } = copy;
  const url = `${boards}/${project.id}`;
  const edits: Record<string, string> = {};
  if (project.title !== board.title) edits.title = board.title;
  if (String(project.description ?? "").replace(/\r\n/g, "\n") !== description) edits.description = description;
  // A closed board takes no cards.
  if (project.state === "closed") edits.state = "open";
  if (Object.keys(edits).length > 0) await httpPatch(url, edits, auth);

  // Columns: by the id on record. Only a board found again without a record
  // goes by title; otherwise a column of that title was made by hand.
  const byTitle = Object.keys(state.columns).length === 0;
  const wantedColumns = [{ id: NO_STATUS, title: NO_STATUS_TITLE, color: OPTION_COLORS.GRAY }, ...columns];
  let present = await list<DestinationColumn>(`${url}/columns`);
  const columnIds: Record<string, number> = {};
  const taken = new Set<number>();
  for (const wanted of wantedColumns) {
    const id = state.columns[wanted.id];
    if (id !== undefined && present.some((column) => column.id === id)) {
      columnIds[wanted.id] = id;
      taken.add(id);
    }
  }
  for (const wanted of wantedColumns) {
    let column = present.find((candidate) => candidate.id === columnIds[wanted.id]);
    if (byTitle) column ??= present.find((candidate) => !taken.has(candidate.id) && candidate.title === wanted.title);
    if (!column) {
      column = (await httpPost<DestinationColumn>(`${url}/columns`, { title: wanted.title, color: wanted.color }, auth)).data;
      present.push(column);
    } else if (column.title !== wanted.title || String(column.color ?? "").toLowerCase() !== wanted.color) {
      await httpPatch(`${url}/columns/${column.id}`, { title: wanted.title, color: wanted.color }, auth);
    }
    columnIds[wanted.id] = state.columns[wanted.id] = column.id;
    taken.add(column.id);
  }
  if (!present.find((column) => column.id === columnIds[NO_STATUS])?.default) {
    await httpPost(`${url}/columns/${columnIds[NO_STATUS]}/default`, undefined, auth);
  }
  // An option deleted on GitHub: Gitea moves what is left in its column to No status.
  for (const id of Object.values(state.columns)) {
    if (taken.has(id) || !present.some((column) => column.id === id)) continue;
    await httpDelete(`${url}/columns/${id}`, auth);
    present = present.filter((column) => column.id !== id);
  }
  state.columns = columnIds;
  // Columns added by hand stay, after the ones from GitHub.
  const ours = wantedColumns.map((column) => columnIds[column.id]);
  const order = [...ours, ...present.map((column) => column.id).filter((id) => !ours.includes(id))];
  if (order.some((id, i) => present[i]?.id !== id)) {
    await httpPost(`${url}/columns/move`, { column_ids: order }, auth);
  }

  // Cards. Gitea wants an issue's id, which only the issue itself tells.
  const issueIds: ProjectBoardState["cards"] = {};
  const lookUp = async (card: ResolvedCard, useKnown = true): Promise<number | null> => {
    const known = state.cards[card.key];
    if (useKnown && known && known.at === `${card.location}#${card.number}`) return known.id;
    return httpGet<{ id?: number }>(`${api}/repos/${card.location}/issues/${card.number}`, auth).then(
      ({ data }) => data?.id ?? null,
      (error) => {
        if (isGone(error)) return null;
        throw error;
      }
    );
  };
  const looked: Array<{ card: ResolvedCard; id: number | null }> = [];
  for (let i = 0; i < cards.length; i += LOOKUP_CONCURRENCY) {
    looked.push(...(await Promise.all(cards.slice(i, i + LOOKUP_CONCURRENCY).map(async (card) => ({ card, id: await lookUp(card) })))));
  }

  const onBoard = new Map<number, number>();
  const listed = new Map<number, number[]>();
  for (const { id } of present) {
    const issues = await list<{ id: number }>(`${url}/columns/${id}/issues`);
    listed.set(id, issues.map((issue) => issue.id));
    for (const issue of issues) onBoard.set(issue.id, id);
  }

  const placed = new Map<number, number[]>();
  const reordered = new Set<number>();
  for (const entry of looked) {
    const { card } = entry;
    let { id } = entry;
    const column = columnIds[card.column ?? NO_STATUS] ?? columnIds[NO_STATUS];
    if (id !== null && onBoard.get(id) !== column) {
      const add = (issue: number) => httpPost(`${url}/columns/${column}/issues/${issue}`, undefined, auth);
      try {
        await add(id).catch(async (error) => {
          // An id kept from before the mirror was made again.
          const current = isGone(error) ? await lookUp(card, false) : null;
          if (current === null || current === id) throw error;
          id = current;
          await add(current);
        });
      } catch (error) {
        const status = error instanceof HttpError ? error.status : 0;
        if (![403, 404, 422, 423].includes(status)) throw error;
        console.debug(`[Project boards] Gitea did not take ${card.location}#${card.number} on ${board.title} (${status})`);
        // Where it was, it stays: it is still on GitHub's board.
        if (state.cards[card.key]) issueIds[card.key] = state.cards[card.key];
        id = null;
      }
      if (id !== null) {
        if (onBoard.has(id)) changes.moved += 1;
        else changes.added += 1;
        onBoard.set(id, column);
      }
    }
    if (id === null) {
      changes.refused += 1;
      continue;
    }
    issueIds[card.key] = { id, at: `${card.location}#${card.number}` };
    state.cards[card.key] ??= issueIds[card.key];
    if (!placed.has(column)) placed.set(column, []);
    placed.get(column)!.push(id);
  }

  // The order within each column, as far as it is ours to say. New cards were
  // added at the end, one after the other.
  for (const [column, wanted] of placed) {
    const mine = new Set(wanted);
    const before = new Set((listed.get(column) ?? []).filter((id) => mine.has(id)));
    const now = [...before, ...wanted.filter((id) => !before.has(id))];
    if (now.some((id, i) => id !== wanted[i])) reordered.add(column);
  }
  for (const column of reordered) {
    for (const [sorting, id] of (placed.get(column) ?? []).entries()) {
      await httpPost(`${url}/issues/${id}/move`, { column_id: column, sorting }, auth);
    }
    changes.moved += 1;
  }

  // Cards copied before that are not on GitHub's board anymore.
  const kept = new Set(Object.values(issueIds).map((card) => card.id));
  for (const { id } of Object.values(state.cards)) {
    const column = onBoard.get(id);
    if (kept.has(id) || column === undefined) continue;
    await httpDelete(`${url}/columns/${column}/issues/${id}`, auth).catch((error) => {
      if (!isGone(error)) throw error;
    });
    changes.removed += 1;
  }

  state.cards = issueIds;
  return changes;
}

/** Close a board on Gitea; one that is gone there needs nothing. */
async function closeBoard(destination: BoardDestination, projectId: number): Promise<void> {
  await httpPatch(`${destination.api}${destination.boardsPath}/${projectId}`, { state: "closed" }, {
    Authorization: `token ${destination.token}`,
  }).catch((error) => {
    if (!isGone(error)) throw error;
  });
}

// ─── The pass ───────────────────────────────────────────────────────────────

type BoardRow = typeof projectBoards.$inferSelect;
const emptyState = (): ProjectBoardState => ({ columns: {}, cards: {}, missing: [] });
const webUrlOf = (source: SourceRecord) => (source.url || "https://github.com").replace(/\/+$/, "").toLowerCase();
const cardName = (card: Pick<SourceCard, "repository" | "kind" | "number">) => `${card.repository}|${card.kind}|${card.number}`;

/** One pass at a time, so two users who share an owner never make a board twice. */
let queue: Promise<void> = Promise.resolve();
const queued = new Set<string>();
const lastPublicListing = new Map<string, number>();
const told = new Set<string>();

/** Say something about the setup once per start, then at debug. */
function tellOnce(message: string): void {
  if (told.has(message)) console.debug(message);
  else {
    told.add(message);
    console.warn(message);
  }
}

export function resetProjectBoardsForTests(): void {
  queued.clear();
  lastPublicListing.clear();
  told.clear();
}

async function clientFor(source: SourceRecord, userId: string): Promise<{ octokit: Octokit; anonymous: () => Promise<Octokit>; hasToken: boolean }> {
  const { createGitHubClient, createPublicGitHubClient } = await import("@/lib/github");
  const { createGitHubAppClient } = await import("@/lib/github-app-client");
  const { isGitHubAppCredential } = await import("@/lib/github-app-credentials");
  const apiBaseUrl = resolveGitHubApiBaseUrl(source.url);
  const token = decryptSourceToken(source.token);
  const anonymous = async () => createPublicGitHubClient(apiBaseUrl);
  if (!token) return { octokit: await anonymous(), anonymous, hasToken: false };
  return {
    octokit: isGitHubAppCredential(token)
      ? createGitHubAppClient(token, { userId, apiBaseUrl })
      : createGitHubClient(token, userId, source.username, apiBaseUrl),
    anonymous,
    hasToken: true,
  };
}

/** Matches cards to the issues of the mirrors of these sources, all on one host, under `destinationOwner`. */
async function createCardResolver(userId: string, sourceIds: ReadonlySet<string>) {
  const rows = await db
    .select({
      id: repositories.id,
      sourceId: repositories.sourceId,
      name: repositories.normalizedFullName,
      location: repositories.mirroredLocation,
    })
    .from(repositories)
    .where(eq(repositories.userId, userId));
  const byName = new Map<string, typeof rows>();
  for (const row of rows) {
    if (!row.location || (row.sourceId && !sourceIds.has(row.sourceId))) continue;
    byName.set(row.name, [...(byName.get(row.name) ?? []), row]);
  }
  const numbers = new Map<string, Map<string, number>>();
  const numbersOf = async (repositoryId: string) => {
    let known = numbers.get(repositoryId);
    if (!known) {
      const issues = await db.select().from(destinationIssueNumbers).where(eq(destinationIssueNumbers.repositoryId, repositoryId));
      known = new Map(issues.map((issue) => [`${issue.kind}|${issue.sourceNumber}`, issue.destinationNumber]));
      numbers.set(repositoryId, known);
    }
    return known;
  };
  return async (card: Pick<SourceCard, "repository" | "kind" | "number">, destinationOwner: string) => {
    const mirrors = byName.get(card.repository) ?? [];
    const mirror = mirrors.find((row) => row.location!.split("/")[0].toLowerCase() === destinationOwner.toLowerCase());
    if (!mirror) return mirrors.length > 0 ? ("elsewhere" as const) : ("missing" as const);
    const number = (await numbersOf(mirror.id)).get(`${card.kind}|${card.number}`);
    if (number === undefined) return "missing" as const;
    return { key: `${mirror.id}|${card.kind}|${card.number}`, location: mirror.location!, number };
  };
}

interface BoardTarget {
  destination: BoardDestination;
  owner: string;
  /** Only its members, or the user, can see this owner and with it the names and texts of its boards. */
  isPrivate: boolean;
}

/** Where an owner's boards go, or null when they cannot go there now. */
async function resolveBoardDestination(
  config: Config,
  userId: string,
  source: SourceRecord,
  owner: BoardOwner
): Promise<BoardTarget | null> {
  const { getGiteaRepoOwnerAsync } = await import("@/lib/gitea");
  const token = getDecryptedGiteaToken(config);
  const api = `${config.giteaConfig!.url!.replace(/\/+$/, "")}/api/v1`;
  const auth = { Authorization: `token ${token}` };
  // The same rules a repository of this owner follows.
  const name = await getGiteaRepoOwnerAsync({
    config: { ...config, userId },
    repository: {
      name: "boards",
      fullName: `${owner.login}/boards`,
      owner: owner.login,
      organization: owner.kind === "org" ? owner.login : undefined,
      sourceId: source.id,
      sourceProvider: "github",
      isStarred: false,
    } as unknown as Repository,
    sourceUsername: source.username,
  });
  const path = encodeURIComponent(name);
  const exists = (url: string) =>
    httpGet<any>(url, auth).then(
      ({ data }) => data,
      (error) => {
        if (isGone(error)) return null;
        throw error;
      }
    );
  const org = await exists(`${api}/orgs/${path}`);
  if (org) {
    return { destination: { api, token, boardsPath: `/orgs/${path}/projects` }, owner: name, isPrivate: org.visibility === "private" };
  }
  const account = await exists(`${api}/user`);
  if (String(account?.login ?? "").toLowerCase() === name.toLowerCase()) {
    return { destination: { api, token, boardsPath: "/user/projects" }, owner: name, isPrivate: account.visibility === "private" };
  }
  if (await exists(`${api}/users/${path}`)) {
    tellOnce(`[Project boards] Boards of ${owner.login} belong under ${name} on Gitea, and Gitea only lets ${name}'s own token add boards there`);
  } else {
    // Nothing was mirrored there yet.
    console.debug(`[Project boards] ${name} does not exist on Gitea yet; boards of ${owner.login} wait`);
  }
  return null;
}

function describeChanges(changes: BoardChanges, left: { drafts: number; missing: number; elsewhere: number }) {
  const count = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
  const done = [
    changes.created && "created",
    changes.added > 0 && `${count(changes.added, "card")} added`,
    changes.moved > 0 && "cards moved",
    changes.removed > 0 && `${count(changes.removed, "card")} removed`,
  ].filter(Boolean);
  const out = [
    left.drafts > 0 && count(left.drafts, "draft"),
    left.missing > 0 && `${left.missing} not mirrored`,
    left.elsewhere > 0 && `${left.elsewhere} mirrored to another owner`,
    changes.refused > 0 && `${changes.refused} Gitea did not take`,
  ].filter(Boolean);
  return { done: done.join(", "), left: out.length > 0 ? `Left out: ${out.join(", ")}` : "" };
}

/**
 * Copy the boards of a user's GitHub sources. Never throws: boards are extra,
 * and a run that got this far is done.
 */
export function mirrorProjectBoards(userId: string): Promise<void> {
  // One that has not started yet will see what this run did, too.
  if (queued.has(userId)) return queue;
  queued.add(userId);
  queue = queue.then(() => {
    queued.delete(userId);
    return copyBoards(userId);
  });
  return queue;
}

async function copyBoards(userId: string): Promise<void> {
  try {
    const [row] = await db
      .select()
      .from(configs)
      .where(eq(configs.userId, userId))
      .orderBy(desc(configs.isActive), desc(configs.updatedAt))
      .limit(1);
    const config = row as unknown as Config | undefined;
    if (!config?.giteaConfig?.mirrorProjectBoards || !config.giteaConfig.url || usesPushEngine(config)) return;
    if (resolveDestinationKind(config) === "forgejo") {
      tellOnce("[Project boards] Forgejo has no API for project boards, so none are copied");
      return;
    }
    const version = await destinationVersion(config.giteaConfig.url.replace(/\/+$/, ""), getDecryptedGiteaToken(config));
    if (!supportsProjectBoards(version)) {
      tellOnce(`[Project boards] Copying project boards needs Gitea 28 or later; this one is ${version || "of an unknown version"}`);
      return;
    }

    const seen = new Set<string>();
    const sources = (await listSources(userId)).filter((source) => source.provider === "github");
    const followed = await db
      .select()
      .from(organizations)
      .where(and(eq(organizations.userId, userId), eq(organizations.isIncluded, true)));
    for (const source of sources) {
      const owners: BoardOwner[] = [
        ...(source.username ? [{ login: source.username, kind: "user" as const }] : []),
        ...followed
          .filter((org) => org.kind !== "user" && org.status !== "ignored" && (!org.sourceId || org.sourceId === source.id))
          .map((org) => ({ login: org.name, kind: "org" as const })),
      ];
      const client = await clientFor(source, userId);
      const resolveCard = await createCardResolver(
        userId,
        new Set(sources.filter((other) => webUrlOf(other) === webUrlOf(source)).map((other) => other.id))
      );
      for (const owner of owners) {
        try {
          await mirrorOwnerBoards({ config, userId, source, owner, client, resolveCard, seen });
        } catch (error) {
          if (isRateLimitError(error)) {
            console.log("[Project boards] GitHub's rate limit is used up; the rest waits for the next run");
            return;
          }
          console.warn(
            `[Project boards] Could not copy the boards of ${owner.login}: ${error instanceof Error ? error.message : String(error)}`
          );
        }
      }
    }
  } catch (error) {
    console.warn(`[Project boards] Could not copy project boards: ${error instanceof Error ? error.message : String(error)}`);
  }
}

async function mirrorOwnerBoards({
  config,
  userId,
  source,
  owner,
  client,
  resolveCard,
  seen,
}: {
  config: Config;
  userId: string;
  source: SourceRecord;
  owner: BoardOwner;
  client: Awaited<ReturnType<typeof clientFor>>;
  resolveCard: Awaited<ReturnType<typeof createCardResolver>>;
  seen: Set<string>;
}): Promise<void> {
  const webUrl = webUrlOf(source);
  const listingKey = `${userId}|${source.id}|${owner.kind}|${owner.login.toLowerCase()}`;

  // With the token when it may, else what everyone can see.
  let boards: SourceBoard[] | null = null;
  let reader = client.octokit;
  let withToken = client.hasToken;
  let target: BoardTarget | null = null;
  if (client.hasToken) {
    boards = await listOpenBoards(client.octokit, owner, webUrl).catch((error) => {
      if (!isRefused(error)) throw error;
      return null;
    });
  }
  if (!boards) {
    withToken = false;
    // Few requests without a token, so none before the boards have a place to go.
    target = await resolveBoardDestination(config, userId, source, owner);
    if (!target) return;
    if (Date.now() - (lastPublicListing.get(listingKey) ?? 0) < PUBLIC_LISTING_INTERVAL_MS) return;
    reader = await client.anonymous();
    boards = await listOpenBoards(reader, owner, webUrl).catch((error) => {
      if (!isRefused(error)) throw error;
      return [];
    });
    lastPublicListing.set(listingKey, Date.now());
    // A single public board can be read with any token, which has more budget.
    if (client.hasToken) {
      reader = client.octokit;
      tellOnce(
        `[Project boards] The token of ${source.name} cannot list the projects of ${owner.login}, so only public boards are copied, checked every 6 hours. Private ones need a classic token with the read:project scope`
      );
    }
  }
  boards = boards.filter((board) => !seen.has(board.id));
  for (const board of boards) seen.add(board.id);

  const saved = await db.select().from(projectBoards).where(eq(projectBoards.userId, userId));
  const left = saved.filter(
    (row) =>
      !row.closed &&
      row.sourceId === source.id &&
      row.ownerKind === owner.kind &&
      row.ownerLogin.toLowerCase() === owner.login.toLowerCase() &&
      !seen.has(row.boardId)
  );
  if (boards.length === 0 && left.length === 0) return;

  target ??= await resolveBoardDestination(config, userId, source, owner);
  if (!target) return;
  const to = target;
  const { createMirrorJob } = await import("@/lib/helpers");

  for (const board of boards) {
    const row = saved.find((candidate) => candidate.boardId === board.id);
    try {
      // A board on Gitea has no visibility of its own.
      if (!board.isPublic && !to.isPrivate) {
        if (row && !row.closed && row.projectId !== null && row.destination === destinationOf(to)) {
          // Copied while it was public, or while its owner on Gitea was private.
          // It may hold cards made by hand, so deleting it is left to the user.
          await closeBoard(to.destination, row.projectId);
          await db.update(projectBoards).set({ closed: true, sourceUpdatedAt: null, updatedAt: new Date() }).where(eq(projectBoards.id, row.id));
          const what = `It is private on GitHub, but others can see ${to.owner} and its boards on Gitea. The copy is closed and no longer updated, and can still be seen: set the visibility of ${to.owner} to Private on Gitea, or delete the board there.`;
          console.warn(`[Project boards] Closed "${row.title}" on Gitea. ${what}`);
          await createMirrorJob({
            userId,
            kind: "project-board",
            organizationName: row.title,
            message: `Closed project board ${row.title}, which others can still see`,
            details: what,
            status: "warning",
          });
          continue;
        }
        tellOnce(
          `[Project boards] ${board.url} is private, but others can see ${to.owner} and its boards on Gitea, so it is not copied. Set the visibility of ${to.owner} to Private on Gitea to copy it`
        );
        continue;
      }
      await mirrorBoard({ board, row });
    } catch (error) {
      // Public boards are not looked at for hours; one that failed gets another try sooner.
      if (!withToken) lastPublicListing.set(listingKey, Date.now() - PUBLIC_LISTING_INTERVAL_MS + 60 * 60 * 1000);
      if (isRateLimitError(error)) throw error;
      const status = error instanceof HttpError ? error.status : undefined;
      const scope =
        status === 403 && to.destination.boardsPath === "/user/projects" ? " The Gitea token needs the write:user scope for boards of your own account" : "";
      console.warn(`[Project boards] Could not copy "${board.title}" of ${owner.login}: ${error instanceof Error ? error.message : String(error)}.${scope}`);
    }
  }

  // Boards that are not listed as open anymore: closed, deleted, or hidden
  // from the token, which GitHub answers like a deleted one.
  for (const row of left) {
    const now = await reader.request(`GET ${boardsPath(owner)}/${row.number}`).then(
      ({ data }) => (toSourceBoard(data, owner, webUrl).closed ? "closed" : "open"),
      (error) => {
        if (isRefused(error)) return statusOf(error) === 404 ? "deleted" : "unknown";
        throw error;
      }
    );
    if (now !== "closed" && now !== "deleted") continue;
    // Boards elsewhere, from before the destination changed, are left alone.
    if (row.projectId !== null && row.destination === destinationOf(to)) await closeBoard(to.destination, row.projectId);
    await db.update(projectBoards).set({ closed: true, sourceUpdatedAt: null, updatedAt: new Date() }).where(eq(projectBoards.id, row.id));
    if (row.projectId === null) continue;
    // GitHub answers the same for a deleted board and one the token may not see.
    const gone = now === "closed" ? "was closed" : "is deleted, or hidden from the token,";
    console.log(`[Project boards] Closed "${row.title}" on Gitea: it ${gone} on GitHub`);
    await createMirrorJob({
      userId,
      kind: "project-board",
      organizationName: row.title,
      message: `Closed project board ${row.title}`,
      details: `The board ${gone} on GitHub, so its copy under ${to.owner} is closed. Nothing on it was removed.`,
      status: "synced",
    });
  }

  async function mirrorBoard({ board, row }: { board: SourceBoard; row: BoardRow | undefined }): Promise<void> {
    const here = destinationOf(to);
    const state: ProjectBoardState = row && row.destination === here ? (row.state ?? emptyState()) : emptyState();
    const projectId = row && row.destination === here ? row.projectId : null;

    // Nothing to do unless GitHub changed it, an issue it lacked is here now,
    // or a day has gone by.
    if (row && row.destination === here && !row.closed && row.sourceUpdatedAt === board.updatedAt) {
      const fresh = Date.now() - (row.syncedAt?.getTime() ?? 0) < FULL_READ_INTERVAL_MS;
      let arrived = false;
      for (const name of fresh ? state.missing : []) {
        const [repository, kind, number] = name.split("|");
        const found = await resolveCard({ repository, kind: kind as SourceCard["kind"], number: Number(number) }, to.owner);
        if (typeof found === "object") {
          arrived = true;
          break;
        }
      }
      if (fresh && !arrived) return;
    }

    const content = await readSourceBoard(reader, owner, board.number);
    const cards: ResolvedCard[] = [];
    const missing: string[] = [];
    let elsewhere = 0;
    for (const card of content.cards) {
      const found = await resolveCard(card, to.owner);
      if (typeof found === "object") cards.push({ ...found, column: card.column });
      else if (found === "elsewhere") elsewhere += 1;
      else missing.push(cardName(card));
    }
    const copy: BoardCopy = { projectId, state: { ...state, missing } };
    const save = (sourceUpdatedAt: string | null) => {
      const values = {
        sourceId: source.id,
        ownerLogin: owner.login,
        ownerKind: owner.kind,
        number: board.number,
        title: board.title,
        destination: here,
        projectId: copy.projectId,
        sourceUpdatedAt,
        closed: false,
        state: copy.state,
        syncedAt: new Date(),
        updatedAt: new Date(),
      };
      return db
        .insert(projectBoards)
        .values({ id: uuidv4(), userId, boardId: board.id, ...values })
        .onConflictDoUpdate({ target: [projectBoards.userId, projectBoards.boardId], set: values });
    };
    // A board none of whose issues are mirrored would only be an empty one.
    if (projectId === null && cards.length === 0) {
      await save(board.updatedAt);
      console.debug(`[Project boards] None of the issues on "${board.title}" of ${owner.login} are mirrored yet`);
      return;
    }
    const changes = await writeBoard({ destination: to.destination, board, columns: content.columns, cards, copy }).catch(async (error) => {
      // Read again next time, knowing what was written until now.
      await save(null);
      throw error;
    });
    await save(board.updatedAt);

    const { done, left: leftOut } = describeChanges(changes, { drafts: content.drafts, missing: missing.length, elsewhere });
    if (!done) {
      console.debug(`[Project boards] "${board.title}" of ${owner.login} is up to date`);
      return;
    }
    console.log(`[Project boards] "${board.title}" of ${owner.login}: ${done}${leftOut ? `. ${leftOut}` : ""}`);
    await createMirrorJob({
      userId,
      kind: "project-board",
      organizationName: board.title,
      message: `Copied project board ${board.title} to ${to.owner}`,
      details: `${done.charAt(0).toUpperCase()}${done.slice(1)}.${leftOut ? ` ${leftOut}.` : ""}`,
      status: "synced",
    });
  }
}

function destinationOf({ destination }: { destination: BoardDestination }): string {
  return `${destination.api}${destination.boardsPath}`.toLowerCase();
}

/**
 * What the Octokit stand-ins for other sources share (#720, #726). The issue,
 * pull request, label and milestone passes in gitea.ts were written for
 * GitHub and call Octokit; a stand-in answers the calls they make from
 * another source's API, in GitHub's shapes, so the passes run unchanged.
 */
import type { Octokit } from "@octokit/rest";

const SOURCE_NAME = Symbol.for("gitea-mirror.metadata-source-name");
const ISSUE_COMMENTS = Symbol.for("gitea-mirror.metadata-issue-comments");

/**
 * Where the issues a metadata client reads are kept, for the text written
 * with them: "GitHub", or the host of another source.
 */
export function metadataSourceName(client: unknown): string {
  const name = (client as { [SOURCE_NAME]?: unknown } | null | undefined)?.[SOURCE_NAME];
  return typeof name === "string" ? name : "GitHub";
}

export type Query = Record<string, string | number | boolean | undefined>;
export type Params = Record<string, any>;

export type Endpoint = ((params: Params) => Promise<{ data: any }>) & { readAll?: (params: Params) => Promise<any[]> };

/** A list endpoint: read whole by `paginate`, and by a direct call too. */
export function listEndpoint(readAll: (params: Params) => Promise<any[]>): Endpoint {
  return Object.assign(async (params: Params) => ({ data: await readAll(params) }), { readAll });
}

/** A time as GitHub writes it, in UTC without milliseconds. */
export function isoTime(value: string | null | undefined): string | null {
  if (!value) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z") : null;
}

/** Sorts by a time field, then by number or id, as GitHub's `sort` and `direction` ask. */
export function byTime(field: string, direction: unknown) {
  const sign = direction === "asc" ? 1 : -1;
  return (a: Params, b: Params) =>
    sign * ((Date.parse(a[field]) || 0) - (Date.parse(b[field]) || 0) || (a.number ?? a.id ?? 0) - (b.number ?? b.id ?? 0));
}

/** Escapes text for the inside of a Markdown link. */
export function markdownText(text: string): string {
  return text.replace(/([\\[\]])/g, "\\$1");
}

/** Comments handed out by issue number; undefined means read that issue's on its own. */
export interface IssueCommentsLoader {
  take(number: number): Promise<any[] | undefined>;
}

/**
 * Reads the comments of the issues a pass copies them for in fewer requests
 * than one per issue, or answers undefined when that would not save any.
 * `comments` is each issue's count from the issue listing.
 */
export type IssueCommentsReader = (args: {
  owner: string;
  repo: string;
  issues: Array<{ number: number; comments: number }>;
}) => Promise<IssueCommentsLoader | undefined>;

/** The source's IssueCommentsReader, if it has one, for the pass's issues. */
export async function sourceIssueComments(
  client: unknown,
  args: Parameters<IssueCommentsReader>[0]
): Promise<IssueCommentsLoader | undefined> {
  const read = (client as { [ISSUE_COMMENTS]?: unknown } | null | undefined)?.[ISSUE_COMMENTS];
  return typeof read === "function" ? (read as IssueCommentsReader)(args) : undefined;
}

/**
 * The client the passes are handed: `paginate`, the REST members given, the
 * source's name for metadataSourceName, and its IssueCommentsReader if any.
 */
export function metadataClient(
  name: string,
  rest: Record<string, Record<string, unknown>>,
  issueComments?: IssueCommentsReader
): Octokit {
  const client = {
    [SOURCE_NAME]: name,
    [ISSUE_COMMENTS]: issueComments,
    paginate: async (endpoint: Endpoint, params?: Params, map?: (response: { data: any[] }, done: () => void) => any[]) => {
      const items = endpoint.readAll ? await endpoint.readAll(params ?? {}) : (await endpoint(params ?? {})).data;
      return map ? map({ data: items }, () => {}) : items;
    },
    rest,
  };
  return client as unknown as Octokit;
}

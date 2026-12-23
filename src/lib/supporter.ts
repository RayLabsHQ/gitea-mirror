/**
 * The support banner in the sidebar. Nothing in the app depends on it: it
 * asks for a GitHub sponsorship and goes away for an account that has
 * sponsored. "I've sponsored" asks GitHub with the account's own saved
 * token, which sees that account's sponsorships, private and past ones
 * included, and falls back to GitHub's public list of the maintainer's
 * sponsors for another username or a token that cannot list its own. The
 * first time the banner is due, the app asks once on its own, so a past
 * sponsor is thanked instead of asked. It is a nudge, not a lock, so a
 * check that can be talked around is fine.
 */

/** The GitHub account sponsorships go to (.github/FUNDING.yml). */
export const SPONSORED_LOGIN = "arunavo4";
/** A new account sees no banner while it is being set up. */
export const GRACE_DAYS = 7;

const DAY = 86_400_000;
const MAX_PAGES = 10;

/** GitHub's rule for logins: letters, digits and single hyphens, up to 39. */
export const GITHUB_LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38}$/;

export interface SupporterRow {
  createdAt: Date | null;
  supporterSince: Date | null;
  /** When "Not now" was picked; up to v3.96.1, when the banner was to come back. */
  supporterSnoozedUntil: Date | null;
  supporterCheckedAt?: Date | null;
}

/** Whether the account should see the banner now. */
export function bannerVisible(row: SupporterRow, now = new Date()): boolean {
  if (row.supporterSince) return false;
  if (row.supporterSnoozedUntil) return false;
  if (row.createdAt && now.getTime() - row.createdAt.getTime() < GRACE_DAYS * DAY) return false;
  return true;
}

/**
 * Whether to ask GitHub on the account's behalf before showing the banner:
 * once, the first time it is due, and only with a token to ask with.
 */
export function quietCheckDue(row: SupporterRow, hasToken: boolean, now = new Date()): boolean {
  return hasToken && !row.supporterCheckedAt && bannerVisible(row, now);
}

/** "Not now" leaves a link in the banner's place, for good. */
export function bannerMinimized(row: SupporterRow): boolean {
  return !row.supporterSince && !!row.supporterSnoozedUntil;
}

/** Runs a GraphQL query with one saved token. */
export type GraphQL = (query: string, variables: Record<string, unknown>) => Promise<any>;

export type SponsorCheck =
  | { result: "found"; login: string }
  | { result: "not-found"; login: string | null }
  | { result: "error" };

const login = `... on User { login } ... on Organization { login }`;

const VIEWER_QUERY = `query($after: String) {
  viewer {
    login
    sponsorshipsAsSponsor(first: 100, after: $after, activeOnly: false) {
      nodes { sponsorable { ${login} } }
      pageInfo { hasNextPage endCursor }
    }
  }
}`;

const SPONSORS_QUERY = `query($login: String!, $after: String) {
  user(login: $login) {
    sponsorshipsAsMaintainer(first: 100, after: $after, activeOnly: false) {
      nodes { sponsorEntity { ${login} } }
      pageInfo { hasNextPage endCursor }
    }
  }
}`;

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

interface Viewer {
  login: string;
  sponsored: boolean;
  /** False when the token named its account but could not list its sponsorships. */
  complete: boolean;
}

async function viewerSponsorships(graphql: GraphQL): Promise<Viewer> {
  let account = "";
  let after: string | null = null;
  for (let page = 0; page < MAX_PAGES; page++) {
    let data: any;
    try {
      data = await graphql(VIEWER_QUERY, { after });
    } catch (error) {
      // A token that may not list sponsorships still names its account,
      // which the public list can answer for.
      const partial = (error as { data?: any })?.data?.viewer?.login;
      if (typeof partial === "string" && partial) return { login: partial, sponsored: false, complete: false };
      throw error;
    }
    account = data?.viewer?.login ?? account;
    const sponsorships = data?.viewer?.sponsorshipsAsSponsor;
    if (!sponsorships) return { login: account, sponsored: false, complete: false };
    for (const node of sponsorships.nodes ?? []) {
      const to = node?.sponsorable?.login;
      if (typeof to === "string" && same(to, SPONSORED_LOGIN)) return { login: account, sponsored: true, complete: true };
    }
    if (!sponsorships.pageInfo?.hasNextPage) break;
    after = sponsorships.pageInfo.endCursor;
  }
  return { login: account, sponsored: false, complete: true };
}

/** The maintainer's public sponsors, past ones included, by lowercased login. */
async function publicSponsors(graphql: GraphQL): Promise<Map<string, string>> {
  const logins = new Map<string, string>();
  let after: string | null = null;
  for (let page = 0; page < MAX_PAGES; page++) {
    const data = await graphql(SPONSORS_QUERY, { login: SPONSORED_LOGIN, after });
    const sponsorships = data?.user?.sponsorshipsAsMaintainer;
    for (const node of sponsorships?.nodes ?? []) {
      const from = node?.sponsorEntity?.login;
      if (typeof from === "string") logins.set(from.toLowerCase(), from);
    }
    if (!sponsorships?.pageInfo?.hasNextPage) break;
    after = sponsorships.pageInfo.endCursor;
  }
  return logins;
}

function reason(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Whether one of the account's GitHub tokens, or `login` when given, has
 * sponsored the maintainer. One query per token, plus one for the public
 * list when it is needed; a hundred sponsorships to a page.
 */
export async function checkSponsorship({
  clients,
  login: wanted,
}: {
  clients: GraphQL[];
  login?: string;
}): Promise<SponsorCheck> {
  const names: string[] = [];
  const unchecked: string[] = [];
  const working: GraphQL[] = [];

  if (!wanted) {
    for (const graphql of clients) {
      try {
        const viewer = await viewerSponsorships(graphql);
        if (viewer.sponsored) return { result: "found", login: viewer.login };
        if (viewer.login) names.push(viewer.login);
        if (viewer.login && !viewer.complete) unchecked.push(viewer.login);
        working.push(graphql);
      } catch (error) {
        console.warn(`[Supporter] Could not read a token's sponsorships: ${reason(error)}`);
      }
    }
    if (working.length === 0) return { result: "error" };
    if (unchecked.length === 0) return { result: "not-found", login: names[0] ?? null };
  }

  const candidates = wanted ? [wanted] : unchecked;
  for (const graphql of working.length > 0 ? working : clients) {
    try {
      const sponsors = await publicSponsors(graphql);
      const match = candidates.map((name) => sponsors.get(name.toLowerCase())).find(Boolean);
      return match ? { result: "found", login: match } : { result: "not-found", login: wanted ?? names[0] ?? null };
    } catch (error) {
      console.warn(`[Supporter] Could not read the public sponsor list: ${reason(error)}`);
    }
  }
  return { result: "error" };
}

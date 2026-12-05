/**
 * A repository's labels on a Gitea or Forgejo destination, for every pass
 * that labels issues.
 *
 * The labels are read in full, page by page: Gitea 1.27 answers an unpaged
 * `GET .../labels` with the first 30 only, so labels past them looked missing
 * and were created again on every sync (#670). A missing label is created
 * once, even when several issues ask for it at the same time. Labels that
 * already share a name are merged into the oldest one: issues carrying a copy
 * get the oldest label, then the copies are deleted.
 */

import { listDestinationPages } from "./destination-listing";
import { HttpError, httpDelete, httpPost } from "./http-client";

export const DEFAULT_LABEL_COLOR = "#ededed";

interface GiteaLabel {
  id: number;
  name: string;
}

interface GiteaIssue {
  number: number;
  labels?: Array<{ id?: number } | null> | null;
}

export interface DestinationLabels {
  /** The label's id, or undefined when the repository does not have it. */
  get(name: string): number | undefined;
  /** The label's id, created when missing; null when it could not be created. */
  ensure(name: string, create?: { color?: string; description?: string }): Promise<number | null>;
}

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** An error with the destination's own reason when it gave one, for the log. */
function reason(error: unknown): string {
  if (error instanceof HttpError && error.response) {
    try {
      const said = JSON.parse(error.response)?.message;
      if (typeof said === "string" && said) return `${error.message} (${said.slice(0, 200)})`;
    } catch {
      // Not JSON; the status is enough.
    }
  }
  return message(error);
}

const count = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/**
 * `base` is the repository's API URL, `.../api/v1/repos/{owner}/{repo}`;
 * `repository` names it in log lines.
 */
export async function loadDestinationLabels({
  base,
  token,
  repository,
}: {
  base: string;
  token: string;
  repository: string;
}): Promise<DestinationLabels> {
  const listing = await listDestinationPages<GiteaLabel>({ url: `${base}/labels`, token });
  // Creating labels from part of the list would make the duplicates this avoids.
  if (!listing.complete) throw new Error(`Could not list the labels of ${repository}`);

  // The oldest label of each name is kept; the others are copies.
  const ids = new Map<string, number>();
  const copies = new Map<number, number>();
  for (const label of [...listing.items].sort((a, b) => a.id - b.id)) {
    const kept = ids.get(label.name);
    if (kept === undefined) ids.set(label.name, label.id);
    else copies.set(label.id, kept);
  }
  if (copies.size > 0) await mergeCopies({ base, token, repository, copies, ids });

  const auth = { Authorization: `token ${token}` };
  const creating = new Map<string, Promise<number | null>>();
  return {
    get: (name) => ids.get(name),
    ensure(name, create = {}) {
      const known = ids.get(name);
      if (known !== undefined) return Promise.resolve(known);
      let pending = creating.get(name);
      if (!pending) {
        pending = httpPost<{ id: number }>(
          `${base}/labels`,
          { name, color: create.color || DEFAULT_LABEL_COLOR, description: create.description ?? "" },
          auth,
        )
          .then((response) => {
            ids.set(name, response.data.id);
            return response.data.id;
          })
          .catch((error) => {
            console.warn(`[Labels] Could not create the label "${name}" on ${repository}: ${message(error)}`);
            return null;
          });
        creating.set(name, pending);
      }
      return pending;
    },
  };
}

/**
 * Gives every issue carrying a copy the kept label, then deletes the copies.
 * Deleting a label takes it off its issues, so nothing is lost once they carry
 * the kept one. Gitea cannot list the issues of one label among several with
 * the same name (its label filter is by name and wants all of them), so every
 * issue is read once; this only runs while copies exist. A copy stays while an
 * issue carrying it could not be given the kept label, and the next sync tries
 * again; the other copies are deleted.
 */
async function mergeCopies({
  base,
  token,
  repository,
  copies,
  ids,
}: {
  base: string;
  token: string;
  repository: string;
  copies: Map<number, number>;
  ids: Map<string, number>;
}): Promise<void> {
  const auth = { Authorization: `token ${token}` };
  const nameOf = new Map([...ids].map(([name, id]) => [id, name]));
  const namesOf = (labels: Iterable<number>) =>
    [...new Set([...labels].map((copy) => nameOf.get(copies.get(copy)!)!))].join(", ");

  const issues = await listDestinationPages<GiteaIssue>({ url: `${base}/issues`, token, query: { state: "all" } });
  if (!issues.complete) {
    console.warn(
      `[Labels] ${repository} has ${count(copies.size, "duplicate label")} (${namesOf(copies.keys())}), kept for now: its issues could not be listed to move them to the original label. The next sync tries again`,
    );
    return;
  }

  // Copies still carried by an issue that could not be given the original.
  const blocked = new Set<number>();
  let moved = 0;
  let failed = 0;
  let firstFailure = "";
  for (const issue of issues.items) {
    const carried = new Set((issue.labels ?? []).map((label) => Number(label?.id)));
    const needed = [...carried].filter((id) => copies.has(id) && !carried.has(copies.get(id)!));
    if (needed.length === 0) continue;
    try {
      await httpPost(`${base}/issues/${issue.number}/labels`, { labels: [...new Set(needed.map((id) => copies.get(id)!))] }, auth);
      moved++;
    } catch (error) {
      failed++;
      firstFailure ||= `issue #${issue.number}: ${reason(error)}`;
      for (const copy of needed) blocked.add(copy);
      console.debug(`[Labels] Could not give issue #${issue.number} on ${repository} its original label: ${reason(error)}`);
    }
  }

  const removed: number[] = [];
  const notRemoved: number[] = [];
  let firstRemoveFailure = "";
  for (const copy of copies.keys()) {
    if (blocked.has(copy)) continue;
    try {
      await httpDelete(`${base}/labels/${copy}`, auth);
      removed.push(copy);
    } catch (error) {
      notRemoved.push(copy);
      firstRemoveFailure ||= reason(error);
    }
  }

  if (removed.length > 0) {
    console.log(
      `[Labels] Removed ${count(removed.length, "duplicate label")} on ${repository} (${namesOf(removed)})${
        moved > 0 ? `; ${count(moved, "issue")} moved to the original label first` : ""
      }`,
    );
  }
  if (blocked.size > 0) {
    console.warn(
      `[Labels] Kept ${count(blocked.size, "duplicate label")} on ${repository} for now (${namesOf(blocked)}): ${count(failed, "issue")} could not be given the original label, first ${firstFailure}. ${
        moved > 0 ? `${count(moved, "other issue")} ${moved === 1 ? "was" : "were"} moved. ` : ""
      }The next sync tries again`,
    );
  }
  if (notRemoved.length > 0) {
    console.warn(
      `[Labels] Could not remove ${count(notRemoved.length, "duplicate label")} on ${repository} (${namesOf(notRemoved)}): ${firstRemoveFailure}. The next sync tries again`,
    );
  }
}

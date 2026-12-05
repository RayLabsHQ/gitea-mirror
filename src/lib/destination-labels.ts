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
import { httpDelete, httpPost } from "./http-client";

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
 * issue is read once; this only runs while copies exist. A copy whose issues
 * could not all be moved stays, and the next sync tries again.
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
  const names = [...ids].filter(([, id]) => [...copies.values()].includes(id)).map(([name]) => name);
  const issues = await listDestinationPages<GiteaIssue>({ url: `${base}/issues`, token, query: { state: "all" } });
  if (!issues.complete) {
    console.warn(
      `[Labels] ${repository} has ${copies.size} duplicate labels (${names.join(", ")}) but its issues could not be listed to merge them; trying again next sync`,
    );
    return;
  }

  const unmoved = new Set<number>();
  let moved = 0;
  for (const issue of issues.items) {
    const carried = new Set((issue.labels ?? []).map((label) => Number(label?.id)));
    const wanted = new Set<number>();
    for (const id of carried) {
      const kept = copies.get(id);
      if (kept !== undefined && !carried.has(kept)) wanted.add(kept);
    }
    if (wanted.size === 0) continue;
    try {
      await httpPost(`${base}/issues/${issue.number}/labels`, { labels: [...wanted] }, auth);
      moved++;
    } catch (error) {
      for (const kept of wanted) unmoved.add(kept);
      console.warn(`[Labels] Could not relabel issue #${issue.number} on ${repository}: ${message(error)}`);
    }
  }

  let deleted = 0;
  for (const [copy, kept] of copies) {
    if (unmoved.has(kept)) continue;
    try {
      await httpDelete(`${base}/labels/${copy}`, auth);
      deleted++;
    } catch (error) {
      console.warn(`[Labels] Could not delete duplicate label ${copy} on ${repository}: ${message(error)}`);
    }
  }
  console.log(
    `[Labels] Merged ${deleted} of ${copies.size} duplicate labels on ${repository} (${names.join(", ")}); ${moved} issues moved to the kept label`,
  );
}

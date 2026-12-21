/**
 * Activity Log entries for repositories and organizations an import added.
 * One gets its own entry. Several share a run, so importing an account with
 * 300 repositories is one row in the log and not 300.
 */
import { withActivityRun } from "./activity-run";
import { createMirrorJob } from "./helpers";

export interface ImportedEntry {
  repositoryId?: string;
  repositoryName?: string;
  organizationId?: string;
  organizationName?: string;
  message: string;
  details: string;
}

export async function recordImports({
  userId,
  from,
  entries,
  skipEvents = false,
}: {
  userId: string;
  /** The source they came from, by name. */
  from: string;
  entries: ImportedEntry[];
  skipEvents?: boolean;
}): Promise<void> {
  if (entries.length === 0) return;
  const write = () =>
    Promise.all(
      entries.map((entry) =>
        createMirrorJob({ kind: "import", userId, ...entry, status: "imported", skipDuplicateEvent: skipEvents })
      )
    );
  if (entries.length === 1) {
    await write();
    return;
  }
  const runId = await createMirrorJob({
    kind: "import",
    userId,
    message: `Imported ${entries.length} from ${from}`,
    status: "imported",
    totalItems: entries.length,
    skipDuplicateEvent: skipEvents,
  });
  await withActivityRun(runId, write);
}

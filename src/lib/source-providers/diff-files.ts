/**
 * The changed files of a pull request, read from its unified diff, in the
 * shape GitHub's pulls.listFiles returns.
 *
 * Forgejo's changed files endpoint crashes for a pull request whose head
 * repository was deleted, as forks often are once merged, while its diff
 * still comes back (#727). The diff is fed in pieces as it arrives and only
 * the per-file counts are kept, so a large one costs no memory.
 */

export interface DiffFile {
  filename: string;
  previous_filename?: string;
  status: "added" | "removed" | "modified" | "renamed" | "copied";
  additions: number;
  deletions: number;
  changes: number;
}

interface Pending {
  header: string;
  oldPath?: string;
  newPath?: string;
  renamedFrom?: string;
  renamedTo?: string;
  status: DiffFile["status"];
  additions: number;
  deletions: number;
}

/** What is kept of a line: enough for any path, and a hunk line needs one character. */
const MAX_LINE = 8192;

export class DiffFileCounter {
  private readonly files: DiffFile[] = [];
  private current: Pending | null = null;
  private rest = "";
  /** Lines left in the current hunk, old side and new side. */
  private oldLeft = 0;
  private newLeft = 0;

  push(text: string): void {
    let start = 0;
    for (;;) {
      const newline = text.indexOf("\n", start);
      if (newline === -1) {
        // Only the start of a line matters, so a long one, like a minified
        // file's, is not kept whole across pieces.
        this.rest = (this.rest + text.slice(start)).slice(0, MAX_LINE);
        return;
      }
      const line = this.rest + text.slice(start, newline);
      this.rest = "";
      this.line(line.endsWith("\r") ? line.slice(0, -1) : line);
      start = newline + 1;
    }
  }

  end(): DiffFile[] {
    if (this.rest) this.line(this.rest);
    this.rest = "";
    this.finish();
    return this.files;
  }

  private line(line: string): void {
    if (this.oldLeft > 0 || this.newLeft > 0) {
      const file = this.current;
      const mark = line[0];
      if (mark === "\\") return; // "\ No newline at end of file"
      if (mark === "+") {
        this.newLeft -= 1;
        if (file) file.additions += 1;
      } else if (mark === "-") {
        this.oldLeft -= 1;
        if (file) file.deletions += 1;
      } else {
        // Context, or an empty line where a tool dropped the leading space.
        this.oldLeft -= 1;
        this.newLeft -= 1;
      }
      return;
    }

    if (line.startsWith("diff --git ")) {
      this.finish();
      this.current = { header: line.slice("diff --git ".length), status: "modified", additions: 0, deletions: 0 };
      return;
    }
    const file = this.current;
    if (!file) return;

    const hunk = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/.exec(line);
    if (hunk) {
      this.oldLeft = hunk[1] === undefined ? 1 : Number(hunk[1]);
      this.newLeft = hunk[2] === undefined ? 1 : Number(hunk[2]);
    } else if (line.startsWith("new file mode")) {
      file.status = "added";
    } else if (line.startsWith("deleted file mode")) {
      file.status = "removed";
    } else if (line.startsWith("rename from ")) {
      file.status = "renamed";
      file.renamedFrom = gitPath(line.slice("rename from ".length));
    } else if (line.startsWith("rename to ")) {
      file.renamedTo = gitPath(line.slice("rename to ".length));
    } else if (line.startsWith("copy from ")) {
      file.status = "copied";
      file.renamedFrom = gitPath(line.slice("copy from ".length));
    } else if (line.startsWith("copy to ")) {
      file.renamedTo = gitPath(line.slice("copy to ".length));
    } else if (line.startsWith("--- ")) {
      file.oldPath = sidePath(line.slice(4), "a/");
    } else if (line.startsWith("+++ ")) {
      file.newPath = sidePath(line.slice(4), "b/");
    }
  }

  private finish(): void {
    const file = this.current;
    this.current = null;
    this.oldLeft = 0;
    this.newLeft = 0;
    if (!file) return;
    const fromHeader = headerPaths(file.header);
    const filename = file.newPath ?? file.renamedTo ?? file.oldPath ?? fromHeader?.[1];
    if (!filename) return;
    const previous = file.renamedFrom ?? (file.status === "renamed" || file.status === "copied" ? fromHeader?.[0] : undefined);
    this.files.push({
      filename,
      ...(previous && previous !== filename ? { previous_filename: previous } : {}),
      status: file.status,
      additions: file.additions,
      deletions: file.deletions,
      changes: file.additions + file.deletions,
    });
  }
}

/** The path on one side of a ---/+++ line; /dev/null is no path. */
function sidePath(raw: string, prefix: string): string | undefined {
  // Git adds a tab after a path that has spaces.
  const path = gitPath(raw.replace(/\t$/, ""));
  if (path === "/dev/null") return undefined;
  return path.startsWith(prefix) ? path.slice(prefix.length) : path;
}

/**
 * Both paths of a "diff --git a/x b/y" header, for files with no ---/+++
 * lines: binary files, pure renames and mode changes. An unquoted header
 * with spaces is only split when both sides are the same path.
 */
function headerPaths(header: string): [string, string] | null {
  if (header.startsWith('"')) {
    const end = quotedEnd(header);
    const first = gitPath(header.slice(0, end));
    const second = gitPath(header.slice(end).trimStart());
    return first.startsWith("a/") && second.startsWith("b/") ? [first.slice(2), second.slice(2)] : null;
  }
  if (!header.startsWith("a/")) return null;
  const quoted = header.indexOf(' "b/');
  if (quoted > 0) return [header.slice(2, quoted), gitPath(header.slice(quoted + 1)).slice(2)];
  const length = (header.length - 5) / 2;
  if (Number.isInteger(length) && length > 0) {
    const first = header.slice(2, 2 + length);
    if (header.slice(2 + length, 5 + length) === " b/" && header.slice(5 + length) === first) return [first, first];
  }
  const split = header.indexOf(" b/");
  return split > 0 ? [header.slice(2, split), header.slice(split + 3)] : null;
}

/** Where a C-quoted string starting at 0 ends, just past its closing quote. */
function quotedEnd(text: string): number {
  for (let i = 1; i < text.length; i += 1) {
    if (text[i] === "\\") i += 1;
    else if (text[i] === '"') return i + 1;
  }
  return text.length;
}

const ESCAPES: Record<string, string> = { a: "\x07", b: "\b", t: "\t", n: "\n", v: "\v", f: "\f", r: "\r" };

/**
 * A path as git writes it: plain, or C-quoted with octal escapes for the
 * bytes of characters outside ASCII, such as "src/caf\303\251.txt".
 */
export function gitPath(raw: string): string {
  if (!(raw.length >= 2 && raw.startsWith('"') && raw.endsWith('"'))) return raw;
  const body = raw.slice(1, -1);
  let out = "";
  let bytes: number[] = [];
  const flush = () => {
    if (bytes.length === 0) return;
    out += new TextDecoder().decode(new Uint8Array(bytes));
    bytes = [];
  };
  for (let i = 0; i < body.length; i += 1) {
    if (body[i] !== "\\") {
      flush();
      out += body[i];
      continue;
    }
    const octal = /^[0-7]{3}/.exec(body.slice(i + 1, i + 4));
    if (octal) {
      bytes.push(Number.parseInt(octal[0], 8));
      i += 3;
      continue;
    }
    flush();
    const next = body[i + 1] ?? "";
    out += ESCAPES[next] ?? next;
    i += 1;
  }
  flush();
  return out;
}

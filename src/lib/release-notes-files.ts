/**
 * The release-notes/*.md files, read into the build (see release-notes.ts).
 * Kept apart so tests, which Bun runs without Vite's import.meta.glob, can
 * import the rest.
 */
export const releaseNotesFiles = import.meta.glob<string>("/release-notes/*.md", {
  query: "?raw",
  import: "default",
  eager: true,
});

import { describe, expect, mock, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nProvider } from "@/i18n/I18nProvider";
import { getMessages } from "@/i18n/messages";
import type { Repository } from "@/lib/db/schema";
import { runsIsolated } from "@/tests/isolated";

const isChild = runsIsolated(import.meta.path);
let wide = true;
if (isChild) {
  mock.module("@/hooks/useMediaQuery", () => ({ useMediaQuery: () => wide }));
  mock.module("@/hooks/useGiteaConfig", () => ({
    useGiteaConfig: () => ({ giteaConfig: null, advancedOptions: null, mirrorOptions: null, isLoading: false, error: null }),
  }));
}

const noop = () => {};
const done = async () => {};
const repositories = ["alpha", "beta"].map(
  (name) =>
    ({
      id: name,
      name,
      fullName: `acme/${name}`,
      owner: "acme",
      url: `https://github.com/acme/${name}`,
      status: "mirrored",
      sourceProvider: "github",
      sourceUrl: "https://github.com",
    }) as Repository
);

async function render(selected: string[]) {
  const { default: RepositoryTable } = await import("./RepositoryTable");
  return renderToStaticMarkup(
    <I18nProvider locale="en" messages={getMessages("en")}>
      <RepositoryTable
        repositories={repositories}
        bulkActions={[{ key: "sync", label: "Sync 1", icon: null, run: noop, primary: true }]}
        isNew={() => false}
        onMirrorNew={noop}
        onAdd={noop}
        isLoading={false}
        filter={{}}
        setFilter={noop}
        onMirror={done}
        onSync={done}
        onRetry={done}
        onSkip={done}
        loadingRepoIds={new Set()}
        selectedRepoIds={new Set(selected)}
        onSelectionChange={noop}
        queuePositions={new Map()}
        onMoveQueue={done}
      />
    </I18nProvider>
  );
}

/** The column titles that sort when clicked. */
const sortTitles = (html: string) =>
  ["Repository", "Destination", "Status", "Last Mirrored"].filter((title) =>
    new RegExp(`<button[^>]*><span class="truncate">${title}</span>`, "i").test(html)
  );

describe.skipIf(!isChild)("RepositoryTable header", () => {
  test("keeps every sortable title on a wide screen while repositories are selected", async () => {
    wide = true;
    const none = await render([]);
    const some = await render(["alpha"]);
    expect(sortTitles(none)).toHaveLength(4);
    expect(none).not.toContain("1 selected");
    expect(sortTitles(some)).toHaveLength(4);
    expect(some).toContain("1 selected");
    expect(some).toContain("Sync 1");
  });

  test("shows the selection in place of Select all on a narrow screen", async () => {
    wide = false;
    expect(await render([])).toContain("Select all</span>");
    const some = await render(["alpha"]);
    expect(some).toContain("1 selected");
    expect(some).not.toContain("Select all</span>");
  });
});

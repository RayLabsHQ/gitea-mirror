import { expect, test } from "bun:test";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nProvider } from "@/i18n/I18nProvider";
import { getMessages } from "@/i18n/messages";
import type { ActivityRow } from "@/types/activities";
import { ActivityDetails, PlainRepository, ProblemRepository } from "./ActivityDetails";

const actions = { onRetry: async () => {} };

const row = (values: Partial<ActivityRow>): ActivityRow => ({
  id: "1", userId: "u", status: "synced", kind: "sync", message: "Synced alpha", timestamp: new Date(0),
  jobType: "sync", completedItems: 0, inProgress: false, repositoryId: "alpha", repositoryName: "alpha", ...values,
});

const html = (element: ReactNode) =>
  renderToStaticMarkup(<I18nProvider locale="en" messages={getMessages("en")}>{element}</I18nProvider>);

const render = (values: Partial<ActivityRow>) => html(<ActivityDetails row={row(values)} actions={actions} />);

test("an opened entry shows the status before and after, in words for a screen reader (#835)", () => {
  const shown = render({ previousStatus: "failed" });
  expect(shown).toContain('<span class="sr-only">Status before: Failed, after: Synced</span>');
  expect(shown.match(/data-slot="badge"[^>]*>[^<]*/g)?.map((badge) => badge.split(">")[1])).toEqual(["Failed", "Synced"]);
});

test("an entry without the status before shows its text alone", () => {
  const shown = render({});
  expect(shown).toContain("Synced alpha");
  expect(shown).not.toContain('data-slot="badge"');
  // Nor does one whose status stayed the same.
  expect(render({ previousStatus: "synced" })).not.toContain('data-slot="badge"');
});

test("each repository of an opened run shows its own, with a problem or without (#835)", () => {
  const line = (values: Partial<ActivityRow>) => ({ key: "alpha", entry: row(values), also: [] });
  expect(html(<PlainRepository repository={line({ previousStatus: "failed" })} />)).toContain("Status before: Failed, after: Synced");
  expect(html(<ProblemRepository repository={line({ status: "failed", previousStatus: "synced" })} actions={actions} />)).toContain(
    "Status before: Synced, after: Failed",
  );
});

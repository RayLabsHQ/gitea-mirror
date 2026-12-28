#!/usr/bin/env bun
/**
 * Renders the app's cards that the website's home page shows, from the app's
 * own components and made-up data, in every language of the interface. They
 * land in www/src/app-screens/<card>.<locale>.html, which
 * www/src/components/AppScreen.astro puts on the page.
 *
 * The site cannot import the components itself: they reach the database and
 * the sign-in code, and the site is built by pnpm on Node.
 *
 * Run `bun run site:screens` after changing one of these cards or its texts.
 * `--check` writes nothing and exits 1 when a file is out of date; the unit
 * tests run it.
 */
import { existsSync, readdirSync, rmSync } from "node:fs";
import path from "node:path";
import type { ComponentProps, ReactElement } from "react";
import { History, X } from "lucide-react";
import { renderToStaticMarkup } from "react-dom/server";
import { useTranslations } from "use-intl";
import { AutomationSettings } from "@/components/config/AutomationSettings";
import { GitHubConfigForm } from "@/components/config/GitHubConfigForm";
import { SnapshotList } from "@/components/snapshots/SnapshotsDialog";
import { TooltipProvider } from "@/components/ui/tooltip";
import { LOCALES, type Locale } from "@/i18n/config";
import { setServerFormatLocale } from "@/i18n/format-locale";
import { I18nProvider } from "@/i18n/I18nProvider";
import { getMessages, type Messages } from "@/i18n/messages";
import type { SnapshotListItem } from "@/lib/snapshots";

// The dates in the cards are the same wherever this runs.
process.env.TZ = "UTC";

const outDir = path.resolve(import.meta.dir, "../www/src/app-screens");
const noop = () => {};

const schedule: ComponentProps<typeof AutomationSettings>["scheduleConfig"] = {
  enabled: true,
  scheduleMode: "clock",
  startTime: "22:00",
  clockFrequencyHours: 24,
  timezone: "UTC",
  interval: 86400,
  autoImport: true,
  autoMirror: true,
  lastRun: new Date("2026-12-20T22:00:00Z"),
  nextRun: new Date("2026-12-21T22:00:00Z"),
};

const snapshot = (
  createdAt: string,
  megabytes: number,
  branchCount: number,
  tagCount: number,
  reason: SnapshotListItem["reason"],
): SnapshotListItem => ({
  id: createdAt,
  createdAt,
  size: megabytes * 1_000_000,
  owner: "acme-labs",
  name: "api-gateway",
  repositoryId: "api-gateway",
  repositoryName: "acme-labs/api-gateway",
  repository: { id: "api-gateway", fullName: "acme-labs/api-gateway", location: null },
  removed: false,
  reason,
  branchCount,
  tagCount,
  defaultBranch: "main",
  defaultBranchChoices: [],
  readable: true,
});

const snapshots = [
  snapshot("2026-12-20T20:39:00Z", 50.6, 4, 12, "force-push"),
  snapshot("2026-12-16T04:39:00Z", 50.2, 3, 12, "force-push"),
  snapshot("2026-12-09T04:39:00Z", 48.4, 3, 11, "approval"),
  snapshot("2026-12-02T04:39:00Z", 47, 2, 10, "force-push"),
];

/** SnapshotsDialog's window: a dialog itself renders nothing outside a browser. */
function SnapshotsWindow() {
  const t = useTranslations("snapshots");
  return (
    <div className="relative flex flex-col gap-4 rounded-lg border bg-background p-4 sm:p-6">
      <div className="flex min-w-0 flex-col gap-2">
        <h3 className="flex min-w-0 items-center gap-2 pr-6 text-base leading-none font-semibold sm:text-lg">
          <History className="h-4 w-4 shrink-0 text-muted-foreground" />
          <span className="truncate">{t("titleFor", { name: "acme-labs/api-gateway" })}</span>
        </h3>
        <p className="text-sm text-muted-foreground">{t("descriptionFor")}</p>
      </div>
      <SnapshotList
        state={{ kind: "ready", supported: true, destination: "", snapshots }}
        grouped={false}
        large={false}
        onRestore={noop}
        onDelete={() => {}}
        onRetry={noop}
      />
      <X className="absolute top-4 right-4 size-4 opacity-70" />
    </div>
  );
}

interface Card {
  element: ReactElement;
  /** What to leave out, counted from the rendered element. */
  drop: string[];
  /** Wrappers whose content stays. */
  unwrap: string[];
}

const cards: Record<string, Card> = {
  // The first card of the Automation tab.
  schedule: {
    element: (
      <AutomationSettings
        scheduleConfig={schedule}
        cleanupConfig={{ enabled: true, retentionDays: 604800 } as never}
        onScheduleChange={noop}
        onCleanupChange={noop}
      />
    ),
    drop: ["body > div > div:nth-child(n+2)", "body > div > div > div:nth-child(n+2)"],
    unwrap: ["body > div", "body > div > div:first-child"],
  },
  // Its header and the four choices, without the settings below them.
  protection: {
    element: (
      <GitHubConfigForm
        part="protection"
        config={{ username: "", token: "", privateRepositories: true, mirrorStarred: false }}
        setConfig={noop}
        mirrorOptions={{} as never}
        setMirrorOptions={noop}
        advancedOptions={{} as never}
        setAdvancedOptions={noop}
        giteaConfig={{ provider: "gitea", backupStrategy: "on-force-push" } as never}
        setGiteaConfig={noop}
      />
    ),
    drop: ["body > div > div:nth-child(n+4)", "body > div > div:nth-child(3) > div:nth-child(n+2)"],
    unwrap: [],
  },
  snapshots: { element: <SnapshotsWindow />, drop: [], unwrap: [] },
};

function render(card: Card, locale: Locale, messages: Messages): string {
  setServerFormatLocale(locale, messages.common.never);
  const html = renderToStaticMarkup(
    <I18nProvider locale={locale} messages={messages}>
      <TooltipProvider>{card.element}</TooltipProvider>
    </I18nProvider>,
  );
  const rewriter = new HTMLRewriter();
  for (const selector of card.drop) rewriter.on(selector, { element: (el) => void el.remove() });
  for (const selector of card.unwrap) rewriter.on(selector, { element: (el) => void el.removeAndKeepContent() });
  return (
    rewriter
      // Form controls only a browser or a form submission needs.
      .on('select, input[type="checkbox"]', { element: (el) => void el.remove() })
      // Radix fills in the chosen option in the browser.
      .on('[data-slot="select-value"]', { element: (el) => void el.setInnerContent(messages.config.automation.daily) })
      // A time field shows the visitor's own clock, whatever the language of the page.
      .on('input[type="time"]', {
        element(el) {
          el.setAttribute("type", "text");
          el.setAttribute(
            "value",
            new Date(`2026-12-21T${el.getAttribute("value")}Z`).toLocaleTimeString(locale, {
              hour: "numeric",
              minute: "2-digit",
            }),
          );
        },
      })
      // Nothing here can be used, and ids must not repeat across the page.
      .on("*", {
        element(el) {
          for (const name of ["id", "for", "name", "aria-controls", "aria-labelledby", "aria-describedby"]) {
            el.removeAttribute(name);
          }
        },
      })
      .transform(`<body>${html}</body>`)
      .replace(/^<body>|<\/body>$/g, "")
      // Tailwind reads the class names from these files as they are written.
      // "&amp;" comes last, or "&amp;gt;" would be unescaped twice.
      .replace(/ class="[^"]*"/g, (attribute) =>
        attribute.replaceAll("&gt;", ">").replaceAll("&#x27;", "'").replaceAll("&amp;", "&"),
      )
      // macOS and Linux put different things between a date and its time ("at"
      // or a comma) and before "PM". Browsers have the comma.
      .replace(/(\d{4}) (?:at|à) (?=\d)/g, "$1, ")
      .replaceAll("\u202f", " ")
      // Arabic differs in the comma before the year, the word before the time
      // and the space before AM and PM.
      .replace(/، (?=\d{4}(?:،| في) \d)/g, " ")
      .replace(/(\d{4}) في (?=\d)/g, "$1، ")
      .replace(/\u00a0(?=[صم](?!\p{L}))/gu, " ") + "\n"
  );
}

const files = new Map<string, string>();
for (const locale of LOCALES) {
  const messages = getMessages(locale);
  for (const [name, card] of Object.entries(cards)) {
    files.set(`${name}.${locale}.html`, render(card, locale, messages));
  }
}

const leftOver = (existsSync(outDir) ? readdirSync(outDir) : []).filter((file) => !files.has(file));

if (process.argv.includes("--check")) {
  const stale = [...leftOver];
  for (const [file, html] of files) {
    const saved = Bun.file(path.join(outDir, file));
    if (!(await saved.exists()) || (await saved.text()) !== html) stale.push(file);
  }
  if (stale.length > 0) {
    console.error(
      `The website shows an older version of these app cards: ${stale.sort().join(", ")}.\n` +
        "Run `bun run site:screens` and commit www/src/app-screens.",
    );
    process.exit(1);
  }
  console.log(`The website's ${files.size} app cards are up to date.`);
} else {
  for (const file of leftOver) rmSync(path.join(outDir, file));
  for (const [file, html] of files) await Bun.write(path.join(outDir, file), html);
  console.log(`Wrote ${files.size} app cards to www/src/app-screens.`);
}

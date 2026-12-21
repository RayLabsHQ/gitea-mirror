# CLAUDE.md

Guidance for Claude Code when working in `www/`, the public website for Gitea Mirror at https://gitea-mirror.raylabs.io. The app itself lives in the parent directory.

## Commands

```bash
pnpm install        # pnpm-lock.yaml is the lockfile
pnpm dev            # dev server on http://localhost:4321
pnpm build          # static build into dist/
pnpm preview        # serve the build
```

From the repository root, `bun scripts/check-docs-links.ts` checks every link in the site and the repository markdown. CI runs it on every change to `www/src` or a `.md` file.

The site uses pnpm. Never commit a `bun.lock` here: Cloudflare Pages installs with Bun when it finds one, and that build fails.

pnpm 12 is pinned in `packageManager`, and its settings, the `overrides` included, live in `pnpm-workspace.yaml`. pnpm 12 refuses versions published less than a day ago, so a bump to a release from today has to wait a day.

## Stack

Astro 7 (static output) with MDX, React 19, Tailwind CSS v4 through the Vite plugin, and `@astrojs/sitemap`.

## What lives where

- `src/layouts/HomePage.astro`: the landing page, rendered in English by `src/pages/index.astro` and in the other languages by `src/pages/<prefix>/index.astro`. It is built from the components in `src/components/` (Hero with the Mascot, the ReleaseFact line and the Screens viewer, Coverage, Protection, Automation, CronCompare, AlsoIncluded, InstallSection with the Installation tabs, Problems, HomeFAQ, Closing and Footer), which take a `lang` prop.
- `src/i18n/`: the site's languages. English lives at the root, the others under a prefix (`/zh-cn/`, `/de/`, `/fr/`, `/es/`, `/ru/`, `/pt-br/`), listed in `locales.ts`. `site/<lang>.ts` holds the text of the header, the footer and the home page, with `site/en.ts` as the source: a change to the home page's text goes into every file there. `use-cases/<prefix>.ts` holds the guides index in each language. `pages.ts` knows which page exists in which language, for the language picker, the hreflang links and links inside translated pages. Only the home page and the guides are translated; the docs, the comparison pages, the Markdown copies and `llms.txt` stay English.
- `src/styles/global.css`: the color tokens for light and dark, the Geist fonts and the shared classes (`site-container`, `section-title`, `btn`, `panel`, `tabs`, `shot`, `link-label`, `link-arrow`, `rise`). Use the tokens, not raw colors.
- `src/pages/docs/*.mdx`: the user documentation. Every page uses `DocsLayout.astro`.
- `src/lib/docs-nav.ts`: the docs sidebar and the previous/next links. A new docs page needs an entry here.
- `src/pages/use-cases/*.mdx`: the use case guides, using `UseCaseLayout.astro`. Each needs a record in `src/lib/use-cases.ts` and a place in one of the groups in `src/pages/use-cases/index.mdx`. Translations live in `src/pages/<prefix>/use-cases/<slug>.mdx` with `lang` in the frontmatter; the index in each language (`src/layouts/UseCaseIndexPage.astro`) links to the English guide until its translation exists.
- `src/pages/comparison/`: comparison pages.
- `src/lib/page-markdown.ts`: the docs and guides as plain Markdown. They are served as `/docs/<page>.md` and `/use-cases/<page>.md`, copied by the button next to each page's title (`src/components/CopyMarkdown.astro`), and listed in `/llms.txt` and `/llms-full.txt` (`src/lib/llms.ts`). Light and dark screenshot pairs and figures become one Markdown image with a full URL; any other HTML in a page is copied as it is.
- `src/pages/404.astro`: the not found page.
- `src/pages/docs/faq.mdx`: the full FAQ. The homepage keeps a short version in `HomeFAQ.astro`.
- `src/app-screens/`: the app's cards on the home page (the schedule, force-push protection and a repository's snapshots), as HTML in every language. The app's own components write them: run `bun run site:screens` in the repository root after changing one of those cards or its texts, and never edit the files by hand. `AppScreen.astro` puts one on a page, as a picture that cannot be clicked. The app's unit tests fail when a file is out of date.
- `public/assets/site/screens/`: the app screenshots behind the tabs in the hero, a desktop and a full phone screen per page. `public/og-image.png` is the share image.
- The mascot: `mascot-still.webp` is what every visitor gets. `mascot-poses.webp` is a sprite of 55 head poses (11 by 5) rendered from the old 3D scene, loaded only on devices with a mouse. `mascot-blink.webp` and `mascot-blink-rest.webp` hold the closed and half closed eyes. The grid and the eye positions are in `src/lib/mascot.ts`, the behavior in `Mascot.astro`.
- `public/assets/`: older screenshots for the site. This is a separate copy from `.github/assets/` in the repository root, which the README uses.

## Design

The site looks like the app, on purpose. It uses the app's palette (white, near-black and greys from `src/styles/global.css` in the parent directory), its hairline borders, cards, tabs and buttons, and real screenshots instead of drawings. Color comes from three places only: the mascot, the screenshots, and the app's status colors used the way the app uses them (`text-success` for a check or a confirmation, `text-warn` for a caveat, `--live` for the dot on the release line). Do not add color bands, gradients, tinted sections, illustrations or diagrams; when a section needs a picture, show the app: a card from `src/app-screens/`, or a crop of a screenshot.

Motion answers the visitor: the mascot follows the cursor and blinks, the hero rises in once on load, tabs fade between screenshots, links and rows react to hover and focus. Do not add entrance animations on scroll. Everything stops under `prefers-reduced-motion`.

## Writing the docs

- The docs describe the app in the parent directory, and the code is the source of truth. Check a default, a setting name or a button label in the code before writing it down.
- `docs/` in the repository root holds maintainer notes only. User facing content belongs here.
- Link with site paths such as `/docs/sources/` or `/docs/deployment/#nix-and-nixos`. Relative `./page.md` links are not rewritten and the link checker rejects them.
- When the app gains or loses an environment variable, update `src/pages/docs/environment-variables.mdx`.
- Name buttons and pages the way the app does: the settings page is **Configuration**, not Settings.
- Keep the writing plain and short.

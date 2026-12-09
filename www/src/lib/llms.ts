import { docsNav } from './docs-nav';
import { markdownPages, SITE, type MarkdownPage } from './page-markdown';
import { useCases } from './use-cases';

/**
 * llms.txt (https://llmstxt.org): what Gitea Mirror is and a link to every
 * docs page and guide as Markdown. llms-full.txt is all of the docs in one file.
 */

const summary =
  'Gitea Mirror is a self-hosted web app that mirrors repositories from GitHub, GitLab, Gitea, Forgejo, Gitee (beta) or any git URL into your own Gitea or Forgejo, with issues, pull requests, releases, wikis and LFS. It can also push mirrors to GitHub or GitLab. Free and open source (AGPL-3.0), and runs with Docker, Helm, Nix, a Proxmox LXC container or Bun.';

const byPath = new Map(markdownPages.map((page) => [`/${page.section}/${page.slug}/`, page]));

/** The docs in reading order, grouped as in the sidebar. */
function docsSections(): { title: string; pages: { title: string; page: MarkdownPage }[] }[] {
  const listed = new Set<string>();
  const sections = docsNav.map((section) => ({
    title: section.title,
    pages: section.items.flatMap((item) => {
      const page = byPath.get(item.href);
      if (!page) return [];
      listed.add(item.href);
      return [{ title: item.title, page }];
    }),
  }));
  const rest = markdownPages.filter((page) => page.section === 'docs' && !listed.has(`/docs/${page.slug}/`));
  if (rest.length) sections.push({ title: 'More', pages: rest.map((page) => ({ title: page.title, page })) });
  return sections;
}

function guides(): { title: string; page: MarkdownPage }[] {
  const order = new Map(useCases.map((useCase, i) => [useCase.slug, i]));
  return markdownPages
    .filter((page) => page.section === 'use-cases')
    .sort((a, b) => (order.get(a.slug) ?? 999) - (order.get(b.slug) ?? 999))
    .map((page) => ({ title: useCases.find((u) => u.slug === page.slug)?.title ?? page.title, page }));
}

const line = ({ title, page }: { title: string; page: MarkdownPage }) =>
  `- [${title}](${SITE}${page.mdPath})${page.description ? `: ${page.description}` : ''}`;

export function llmsTxt(): string {
  const parts = [
    '# Gitea Mirror',
    `> ${summary}`,
    `Each link below is the page as Markdown. All of the docs in one file: ${SITE}/llms-full.txt`,
    ...docsSections().map((section) => [`## ${section.title}`, ...section.pages.map(line)].join('\n')),
    ['## Guides', ...guides().map(line)].join('\n'),
    [
      '## Optional',
      '- [Source code](https://github.com/RayLabsHQ/gitea-mirror): the app, the Docker image, the Helm chart and the Nix flake',
      '- [Releases](https://github.com/RayLabsHQ/gitea-mirror/releases): what changed in each version',
    ].join('\n'),
  ];
  return `${parts.join('\n\n')}\n`;
}

export function llmsFullTxt(): string {
  const pages = docsSections().flatMap((section) => section.pages.map(({ page }) => page.markdown.trim()));
  return `# Gitea Mirror documentation\n\n> ${summary}\n\n${pages.join('\n\n---\n\n')}\n`;
}

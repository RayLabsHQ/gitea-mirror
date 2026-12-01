import type { APIRoute, GetStaticPaths } from 'astro';
import { markdownPages, type MarkdownPage } from '../../lib/page-markdown';

// /use-cases/<page>.md: the page as plain Markdown, what its copy button copies
export const getStaticPaths = (() =>
  markdownPages
    .filter((page) => page.section === 'use-cases')
    .map((page) => ({ params: { slug: page.slug }, props: { page } }))) satisfies GetStaticPaths;

export const GET: APIRoute = ({ props }) =>
  new Response((props.page as MarkdownPage).markdown, {
    headers: { 'Content-Type': 'text/markdown; charset=utf-8' },
  });

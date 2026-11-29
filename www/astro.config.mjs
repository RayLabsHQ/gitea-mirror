// @ts-check
import { defineConfig } from 'astro/config';
import tailwindcss from '@tailwindcss/vite';
import react from '@astrojs/react';
import mdx from '@astrojs/mdx';
import sitemap from '@astrojs/sitemap';

// https://astro.build/config
export default defineConfig({
  site: 'https://gitea-mirror.raylabs.io',

  vite: {
      plugins: [tailwindcss()]
	},

  // Code blocks follow the site theme: a light palette on the light page,
  // the dark one under .dark (see the .astro-code rules in global.css).
  markdown: {
    shikiConfig: {
      themes: { light: 'github-light', dark: 'github-dark' },
    },
  },

  integrations: [react(), mdx(), sitemap()]
});

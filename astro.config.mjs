// @ts-check
import { defineConfig, passthroughImageService } from 'astro/config';
import tailwindcss from '@tailwindcss/vite';
import react from '@astrojs/react';
import node from '@astrojs/node';

// https://astro.build/config
export default defineConfig({
  output: 'server',
  adapter: node({
    mode: 'standalone',
  }),
  // No page resizes images, so the build leaves out sharp and its native library.
  image: { service: passthroughImageService() },
  vite: {
    plugins: [tailwindcss()],
    build: {
      rollupOptions: {
        external: ['bun', 'bun:*'],
      },
    },
  },
  integrations: [react()]
});

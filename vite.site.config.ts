import { resolve } from 'node:path';
import { defineConfig } from 'vite';
import tailwindcss from '@tailwindcss/vite';

const page = (path: string) => resolve(import.meta.dirname, 'site', path);

// The public pages at https://natharuc.github.io/wid/. They use the same framework as the dashboard.
export default defineConfig({
  root: 'site',
  base: './',
  plugins: [tailwindcss()],
  build: {
    outDir: '../artifacts/site',
    emptyOutDir: true,
    rollupOptions: { input: [page('index.html'), page('how-it-works/index.html')] },
  },
});

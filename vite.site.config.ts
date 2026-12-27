import { defineConfig } from 'vite';
import tailwindcss from '@tailwindcss/vite';

// The public page at https://natharuc.github.io/wid/. It uses the same framework as the dashboard.
export default defineConfig({
  root: 'site',
  base: './',
  plugins: [tailwindcss()],
  build: { outDir: '../artifacts/site', emptyOutDir: true },
});

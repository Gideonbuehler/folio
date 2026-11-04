import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

// The app fetches its fonts and pdf.js assets from public/ (BASE_URL). In Node,
// pdf.js reads them from disk, so BASE_URL becomes the folder's path.
const publicDir = fileURLToPath(new URL('./public/', import.meta.url)).replace(/\\/g, '/');

export default defineConfig({
  resolve: {
    // The legacy build of pdf.js runs in Node; the app's build needs a browser.
    alias: [{ find: /^pdfjs-dist$/, replacement: 'pdfjs-dist/legacy/build/pdf.mjs' }],
  },
  test: {
    environment: 'node',
    env: { BASE_URL: publicDir },
    include: ['test/**/*.test.ts'],
    setupFiles: ['test/setup.ts'],
    testTimeout: 60_000,
    hookTimeout: 60_000,
  },
});

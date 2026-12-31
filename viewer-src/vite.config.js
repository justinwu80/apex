import { defineConfig } from 'vite';

// The page itself is ../index.html. This only builds its script and stylesheet, keeping the
// file names that page links to. Bump the ?v= in ../index.html after a build to beat caches.
export default defineConfig({
  build: {
    outDir: '../assets',
    emptyOutDir: false,
    rollupOptions: {
      input: 'src/main.js',
      output: { entryFileNames: 'index-oRgF-m0b.js', assetFileNames: 'index-DxN6nIHo[extname]' }
    }
  }
});

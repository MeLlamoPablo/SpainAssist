import { resolve } from 'node:path';
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'electron-vite';

// Capturadora de trámite (throwaway branch): the small capture app, built next to the desktop
// app from the same sources into out-capturadora/ (electron-builder.capturadora.ts packs it).
export default defineConfig({
  main: {
    build: {
      outDir: 'out-capturadora/main',
      rollupOptions: {
        input: { index: resolve(__dirname, 'src/capturadora/main/index.ts') },
      },
    },
  },
  preload: {
    build: {
      outDir: 'out-capturadora/preload',
      rollupOptions: {
        input: { index: resolve(__dirname, 'src/capturadora/preload/index.ts') },
        // Sandboxed preloads must be CommonJS.
        output: { format: 'cjs', entryFileNames: '[name].cjs' },
      },
    },
  },
  renderer: {
    root: resolve(__dirname, 'src/capturadora/renderer'),
    // Spain Assist's components (src/renderer/src/components/ui) with ARKTK's palette.
    plugins: [react(), tailwindcss()],
    build: {
      outDir: 'out-capturadora/renderer',
      rollupOptions: {
        input: { index: resolve(__dirname, 'src/capturadora/renderer/index.html') },
      },
    },
  },
});

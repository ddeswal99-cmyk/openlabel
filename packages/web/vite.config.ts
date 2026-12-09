import { defineConfig } from 'vite';
import preact from '@preact/preset-vite';

export default defineConfig({
  plugins: [preact()],
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    target: 'es2022',
    chunkSizeWarningLimit: 1200,
    rollupOptions: {
      output: {
        // Long-lived vendor code in its own cacheable chunks: the barcode engine changes
        // rarely, and preact/zustand only change with a dependency bump — keeping them out
        // of the app chunk means a UI deploy does not re-download either on repeat visits.
        manualChunks: (id) => {
          if (id.includes('bwip-js')) return 'barcode';
          if (id.includes('node_modules/preact') || id.includes('node_modules/zustand')) return 'vendor';
          return undefined;
        },
      },
    },
  },
  server: { port: 5173, proxy: { '/api': 'http://127.0.0.1:3000', '/health': 'http://127.0.0.1:3000' } },
});

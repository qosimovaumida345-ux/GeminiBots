import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  envDir: process.env.GEMINI_BOTS_CLEAN_BUILD === '1' ? false : undefined,
  optimizeDeps: { entries: ['index.html'] },
  clearScreen: false,
  server: {
    port: 1420,
    strictPort: true,
    host: '127.0.0.1',
  },
});

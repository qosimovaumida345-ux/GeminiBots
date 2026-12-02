import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import react from '@vitejs/plugin-react';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const desktopRoot = path.resolve(__dirname, '..', '..', '..', 'apps', 'desktop');
const cacheDir = path.resolve(__dirname, '..', 'node_modules', '.vite-e2e');

const pkgPath = path.join(desktopRoot, 'package.json');
const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
const pkgDeps = Object.keys(pkg.dependencies ?? {}).filter(
  (name) => !name.startsWith('@fontsource/') && name !== '@tauri-apps/api',
);

const optimizeInclude = Array.from(
  new Set([
    ...pkgDeps,
    '@tauri-apps/api/core',
    '@tauri-apps/api/dpi',
    '@tauri-apps/api/event',
    '@tauri-apps/api/window',
    'react/jsx-runtime',
    'react/jsx-dev-runtime',
    'react-dom/client',
  ]),
);

export default {
  root: desktopRoot,
  cacheDir,
  plugins: [react()],
  clearScreen: false,
  optimizeDeps: {
    noDiscovery: true,
    include: optimizeInclude,
  },
  server: {
    host: '127.0.0.1',
    strictPort: true,
  },
};

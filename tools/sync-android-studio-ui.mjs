import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const repoRoot = path.resolve(__dirname, '..');

const distDir = path.join(repoRoot, 'apps', 'desktop', 'dist');
const androidStudioDir = path.join(
  repoRoot,
  'apps',
  'android',
  'app',
  'src',
  'main',
  'assets',
  'studio',
);

if (!fs.existsSync(distDir)) {
  console.error(`[sync-android-studio-ui] Missing build directory: ${distDir}`);
  console.error('Run "npm --prefix apps/desktop run build" first.');
  process.exit(1);
}

const indexHtml = path.join(distDir, 'index.html');
if (!fs.existsSync(indexHtml)) {
  console.error(`[sync-android-studio-ui] Missing ${indexHtml}`);
  process.exit(1);
}

const assetsDir = path.join(distDir, 'assets');
const assetFiles = fs.existsSync(assetsDir) ? fs.readdirSync(assetsDir) : [];
const hasJs = assetFiles.some((f) => f.endsWith('.js') || f.endsWith('.mjs'));
const hasCss = assetFiles.some((f) => f.endsWith('.css'));
if (!hasJs || !hasCss) {
  console.error(
    `[sync-android-studio-ui] Incomplete dist/assets in ${assetsDir} (hasJs=${hasJs}, hasCss=${hasCss})`,
  );
  process.exit(1);
}

fs.rmSync(androidStudioDir, { recursive: true, force: true });
fs.mkdirSync(androidStudioDir, { recursive: true });
fs.cpSync(distDir, androidStudioDir, { recursive: true });

let fileCount = 0;
let totalBytes = 0;
function walk(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walk(full);
    } else if (entry.isFile()) {
      fileCount += 1;
      totalBytes += fs.statSync(full).size;
    }
  }
}
walk(androidStudioDir);

console.log(
  `[sync-android-studio-ui] Synced ${fileCount} files (${(totalBytes / 1024).toFixed(1)} KB) from ${distDir} -> ${androidStudioDir}`,
);

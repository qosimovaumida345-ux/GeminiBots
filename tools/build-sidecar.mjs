import { execSync } from 'node:child_process';
import { copyFileSync, mkdirSync, existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const runtimeDir = path.join(rootDir, 'services', 'runtime');
const binariesDir = path.join(rootDir, 'apps', 'desktop', 'src-tauri', 'binaries');
const localEnvPath = path.join(rootDir, '.env.build.local');

const buildEnv = { ...process.env };
if (existsSync(localEnvPath)) {
  const lines = readFileSync(localEnvPath, 'utf8').split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim().replace(/^\uFEFF/, '');
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    const val = line.slice(eq + 1).trim().replace(/^["']|["']$/g, '');
    if (key && val && !buildEnv[key]?.trim()) {
      buildEnv[key] = val;
    }
  }
}

const embeddedSummary = [
  'GEMINI_BOTS_GOOGLE_CLIENT_ID',
  'GEMINI_BOTS_GOOGLE_CLIENT_SECRET',
  'GEMINI_BOTS_STUDIO_NIM_KEY',
  'GEMINI_BOTS_STUDIO_OPENROUTER_KEY',
]
  .map((k) => `${k}=${buildEnv[k]?.trim() ? 'EMBEDDED' : 'MISSING'}`)
  .join(' ');
console.log(`[build-sidecar] Secrets check: ${embeddedSummary}`);

console.log('[build-sidecar] Building release Rust runtime...');
execSync('cargo build --release', { cwd: runtimeDir, env: buildEnv, stdio: 'inherit' });

const builtExe = path.join(runtimeDir, 'target', 'release', 'gemini-bots-runtime.exe');
if (!existsSync(builtExe)) {
  throw new Error(`Expected runtime binary not found at ${builtExe}`);
}

mkdirSync(binariesDir, { recursive: true });
const targetExe = path.join(binariesDir, 'gemini-bots-runtime-x86_64-pc-windows-msvc.exe');
copyFileSync(builtExe, targetExe);
console.log(`[build-sidecar] Copied fresh sidecar to ${targetExe}`);

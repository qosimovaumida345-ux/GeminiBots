import { execSync } from 'node:child_process';
import { copyFileSync, mkdirSync, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const runtimeDir = path.join(rootDir, 'services', 'runtime');
const binariesDir = path.join(rootDir, 'apps', 'desktop', 'src-tauri', 'binaries');

console.log('[build-sidecar] Building release Rust runtime...');
execSync('cargo build --release', { cwd: runtimeDir, stdio: 'inherit' });

const builtExe = path.join(runtimeDir, 'target', 'release', 'gemini-bots-runtime.exe');
if (!existsSync(builtExe)) {
  throw new Error(`Expected runtime binary not found at ${builtExe}`);
}

mkdirSync(binariesDir, { recursive: true });
const targetExe = path.join(binariesDir, 'gemini-bots-runtime-x86_64-pc-windows-msvc.exe');
copyFileSync(builtExe, targetExe);
console.log(`[build-sidecar] Copied fresh sidecar to ${targetExe}`);

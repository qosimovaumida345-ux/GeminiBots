import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import type { DatabaseSync } from 'node:sqlite';

const require = createRequire(import.meta.url);
const { DatabaseSync: NodeDatabaseSync } = require('node:sqlite') as {
  DatabaseSync: typeof DatabaseSync;
};

const createdTempDirs = new Set<string>();

export interface TempWorkspace {
  dir: string;
  cleanup: () => void;
}

export interface TempGitRepo extends TempWorkspace {
  branch: string;
  headSha: string;
}

export interface ConflictingGitRepo extends TempWorkspace {
  conflictFilePath: string;
  relativePath: string;
  currentBranch: string;
  incomingBranch: string;
}

export interface SlashPromptSeed {
  slug: string;
  name?: string;
  description?: string;
  argumentHint?: string;
  body: string;
}

export interface EnvAndPackageSeed {
  env?: Record<string, string>;
  envExample?: string[];
  sourceFiles?: Record<string, string>;
  packageJson?: Record<string, unknown>;
  cargoToml?: string;
  pyprojectToml?: string;
}

export interface PngDimensions {
  width: number;
  height: number;
  byteLength: number;
}

function runGit(cwd: string, args: string[], allowFailure = false): { status: number; stdout: string; stderr: string } {
  const res = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
  });
  const status = res.status ?? -1;
  const stdout = res.stdout ?? '';
  const stderr = res.stderr ?? '';
  if (!allowFailure && status !== 0) {
    throw new Error(`git ${args.join(' ')} failed (${status}): ${stderr || stdout}`);
  }
  return { status, stdout, stderr };
}

export function createTempWorkspace(prefix = 'geminibots-e2e-ws-'): TempWorkspace {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  createdTempDirs.add(dir);
  return {
    dir,
    cleanup() {
      createdTempDirs.delete(dir);
      try {
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 });
      } catch {}
    },
  };
}

export function cleanupAllTempWorkspaces(): void {
  for (const dir of Array.from(createdTempDirs)) {
    createdTempDirs.delete(dir);
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 });
    } catch {}
  }
}

function writeWorkspaceFiles(root: string, files: Record<string, string>): void {
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, 'utf8');
  }
}

export function initTempGitRepo(
  files: Record<string, string>,
  opts: { prefix?: string; commitMessage?: string; branch?: string } = {},
): TempGitRepo {
  const ws = createTempWorkspace(opts.prefix ?? 'geminibots-e2e-git-');
  const branch = opts.branch ?? 'main';

  runGit(ws.dir, ['init', '-b', branch]);
  runGit(ws.dir, ['config', 'user.name', 'Gemini Bots E2E']);
  runGit(ws.dir, ['config', 'user.email', 'e2e@geminibots.local']);
  runGit(ws.dir, ['config', 'commit.gpgsign', 'false']);

  writeWorkspaceFiles(ws.dir, files);
  runGit(ws.dir, ['add', '-A']);
  runGit(ws.dir, ['commit', '-m', opts.commitMessage ?? 'Initial commit']);

  const headSha = runGit(ws.dir, ['rev-parse', 'HEAD']).stdout.trim();
  return {
    dir: ws.dir,
    branch,
    headSha,
    cleanup: ws.cleanup,
  };
}

export function createConflictingGitRepo(
  filePath: string,
  base: string,
  current: string,
  incoming: string,
  opts: { prefix?: string } = {},
): ConflictingGitRepo {
  const repo = initTempGitRepo(
    { [filePath]: base },
    { prefix: opts.prefix ?? 'geminibots-e2e-conflict-', commitMessage: 'Base commit', branch: 'main' },
  );

  const incomingBranch = 'feature/incoming-change';
  runGit(repo.dir, ['checkout', '-b', incomingBranch]);
  writeWorkspaceFiles(repo.dir, { [filePath]: incoming });
  runGit(repo.dir, ['add', filePath]);
  runGit(repo.dir, ['commit', '-m', 'Incoming branch edit']);

  runGit(repo.dir, ['checkout', 'main']);
  writeWorkspaceFiles(repo.dir, { [filePath]: current });
  runGit(repo.dir, ['add', filePath]);
  runGit(repo.dir, ['commit', '-m', 'Current main edit']);

  const mergeRes = runGit(repo.dir, ['merge', incomingBranch], true);
  if (mergeRes.status === 0) {
    throw new Error(`Expected git merge conflict in ${filePath}, but merge succeeded cleanly`);
  }

  const conflictFilePath = path.join(repo.dir, filePath);
  const content = fs.readFileSync(conflictFilePath, 'utf8');
  if (!content.includes('<<<<<<<') || !content.includes('=======') || !content.includes('>>>>>>>')) {
    throw new Error(`Conflict markers not found in ${conflictFilePath}`);
  }

  return {
    dir: repo.dir,
    conflictFilePath,
    relativePath: filePath.replace(/\\/g, '/'),
    currentBranch: 'main',
    incomingBranch,
    cleanup: repo.cleanup,
  };
}

export function seedSlashPrompts(
  workspaceRoot: string,
  prompts: SlashPromptSeed[],
): string[] {
  const promptsDir = path.join(workspaceRoot, '.geminibots', 'prompts');
  fs.mkdirSync(promptsDir, { recursive: true });
  const written: string[] = [];

  for (const p of prompts) {
    const slug = p.slug.replace(/[^a-zA-Z0-9_-]/g, '-');
    const target = path.join(promptsDir, `${slug}.md`);
    const lines = [
      '---',
      `name: ${p.name ?? slug}`,
      `description: ${p.description ?? `Custom command /${slug}`}`,
      ...(p.argumentHint ? [`argument-hint: ${p.argumentHint}`] : []),
      '---',
      '',
      p.body,
      '',
    ];
    fs.writeFileSync(target, lines.join('\n'), 'utf8');
    written.push(target);
  }
  return written;
}

export function seedEnvAndPackages(
  workspaceRoot: string,
  spec: EnvAndPackageSeed,
): void {
  fs.mkdirSync(workspaceRoot, { recursive: true });

  if (spec.env) {
    const envBody = Object.entries(spec.env)
      .map(([k, v]) => `${k}=${v}`)
      .join('\n')
      .concat('\n');
    fs.writeFileSync(path.join(workspaceRoot, '.env'), envBody, 'utf8');
  }

  if (spec.envExample) {
    const exBody = spec.envExample.map((k) => `${k}=`).join('\n').concat('\n');
    fs.writeFileSync(path.join(workspaceRoot, '.env.example'), exBody, 'utf8');
  }

  if (spec.sourceFiles) {
    writeWorkspaceFiles(workspaceRoot, spec.sourceFiles);
  }

  if (spec.packageJson) {
    fs.writeFileSync(
      path.join(workspaceRoot, 'package.json'),
      JSON.stringify(spec.packageJson, null, 2) + '\n',
      'utf8',
    );
  }

  if (spec.cargoToml !== undefined) {
    fs.writeFileSync(path.join(workspaceRoot, 'Cargo.toml'), spec.cargoToml, 'utf8');
  }

  if (spec.pyprojectToml !== undefined) {
    fs.writeFileSync(path.join(workspaceRoot, 'pyproject.toml'), spec.pyprojectToml, 'utf8');
  }
}

export function createSeededSqliteDb(dbPath: string, sqlStatements: string[]): string {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new NodeDatabaseSync(dbPath);
  try {
    for (const stmt of sqlStatements) {
      const trimmed = stmt.trim();
      if (trimmed) {
        db.exec(trimmed);
      }
    }
  } finally {
    db.close();
  }
  return dbPath;
}

export function openSqliteDb(dbPath: string): DatabaseSync {
  return new NodeDatabaseSync(dbPath);
}

export function parsePngDimensions(dataUrlOrBuffer: string | Buffer): PngDimensions {
  let buf: Buffer;
  if (Buffer.isBuffer(dataUrlOrBuffer)) {
    buf = dataUrlOrBuffer;
  } else {
    const trimmed = dataUrlOrBuffer.trim();
    const match = /^data:image\/png;base64,(.+)$/i.exec(trimmed);
    const b64 = match ? match[1] : trimmed;
    buf = Buffer.from(b64, 'base64');
  }

  if (buf.length < 24) {
    throw new Error(`Invalid PNG buffer length: ${buf.length} bytes`);
  }
  const pngSig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  if (!buf.subarray(0, 8).equals(pngSig)) {
    throw new Error('Invalid PNG signature');
  }
  const ihdrTag = buf.subarray(12, 16).toString('ascii');
  if (ihdrTag !== 'IHDR') {
    throw new Error(`Expected IHDR chunk, found '${ihdrTag}'`);
  }
  const width = buf.readUInt32BE(16);
  const height = buf.readUInt32BE(20);
  if (width <= 0 || height <= 0) {
    throw new Error(`Invalid PNG dimensions: ${width}x${height}`);
  }
  return {
    width,
    height,
    byteLength: buf.length,
  };
}

export function createMinimalWavBase64(durationMs = 300): string {
  const sampleRate = 16000;
  const numChannels = 1;
  const bitsPerSample = 16;
  const numSamples = Math.max(160, Math.round((sampleRate * durationMs) / 1000));
  const dataBytes = numSamples * numChannels * (bitsPerSample / 8);
  const buf = Buffer.alloc(44 + dataBytes);

  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write('WAVE', 8, 'ascii');
  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16); // PCM chunk size
  buf.writeUInt16LE(1, 20); // PCM format
  buf.writeUInt16LE(numChannels, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * numChannels * (bitsPerSample / 8), 28);
  buf.writeUInt16LE(numChannels * (bitsPerSample / 8), 32);
  buf.writeUInt16LE(bitsPerSample, 34);
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(dataBytes, 40);

  for (let i = 0; i < numSamples; i++) {
    const sample = Math.sin((2 * Math.PI * 440 * i) / sampleRate) * 0.25;
    const pcm = Math.max(-32768, Math.min(32767, Math.round(sample * 32767)));
    buf.writeInt16LE(pcm, 44 + i * 2);
  }

  return buf.toString('base64');
}

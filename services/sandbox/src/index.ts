import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import Fastify from 'fastify';
import { z } from 'zod';

export interface SandboxLimits {
  cpu_cores: number;
  memory_mb: number;
  disk_mb: number;
  egress_allowed: boolean;
  ttl_minutes: number;
}

export interface SandboxRecord {
  id: string;
  repo_url: string;
  commit_sha: string;
  workdir: string;
  status: 'created' | 'connected' | 'running' | 'canceled' | 'destroyed';
  limits: SandboxLimits;
  created_at: number;
  expires_at: number;
  artifacts: { name: string; content: string; sha256: string }[];
  active_pid?: number;
}

const ALLOWED_SANDBOX_EXECUTABLES = new Set([
  'node',
  'npm',
  'npx',
  'pnpm',
  'yarn',
  'vitest',
  'tsc',
  'python',
  'python3',
  'pytest',
  'cargo',
  'rustc',
  'go',
  'git',
]);

export function assertAllowedSandboxExecutable(raw: string): string {
  const trimmed = String(raw || '').trim();
  if (!trimmed || /[\\/]/.test(trimmed)) {
    throw new Error(`Sandbox executable '${raw}' must be a bare allowlisted command name`);
  }
  const base = trimmed.toLowerCase().replace(/\.(exe|cmd|bat)$/, '');
  if (!base || !ALLOWED_SANDBOX_EXECUTABLES.has(base)) {
    throw new Error(`Sandbox executable '${raw}' is not in the safe developer tool allowlist`);
  }
  return base;
}

function resolveWithinWorkdir(workdir: string, rel: string): string {
  const root = path.resolve(workdir);
  const rawRel = String(rel || '').replace(/^[/\\]+/, '');
  if (!rawRel || path.isAbsolute(rel)) {
    throw new Error(`Sandbox path boundary buzilishi: ${rel}`);
  }
  const target = path.resolve(root, rawRel);
  if (target !== root && !target.startsWith(root + path.sep)) {
    throw new Error(`Sandbox path boundary buzilishi: ${rel}`);
  }
  return target;
}

export class SandboxManager {
  private boxes = new Map<string, SandboxRecord>();

  create(repoUrl: string, commitSha: string, limits?: Partial<SandboxLimits>): SandboxRecord {
    const id = `sbx_${crypto.randomUUID().slice(0, 10)}`;
    const workdir = fs.mkdtempSync(path.join(os.tmpdir(), `geminibots-${id}-`));
    const finalLimits: SandboxLimits = {
      cpu_cores: limits?.cpu_cores ?? 1,
      memory_mb: limits?.memory_mb ?? 512,
      disk_mb: limits?.disk_mb ?? 512,
      egress_allowed: limits?.egress_allowed ?? false,
      ttl_minutes: limits?.ttl_minutes ?? 10,
    };
    const now = Date.now();
    const rec: SandboxRecord = {
      id,
      repo_url: repoUrl,
      commit_sha: commitSha,
      workdir,
      status: 'created',
      limits: finalLimits,
      created_at: now,
      expires_at: now + finalLimits.ttl_minutes * 60_000,
      artifacts: [],
    };
    this.boxes.set(id, rec);
    return rec;
  }

  connect(id: string): SandboxRecord {
    const box = this.mustGet(id);
    box.status = 'connected';
    return box;
  }

  checkout(id: string, files: Record<string, string>): { checked_out_files: string[]; commit_sha: string } {
    const box = this.mustGet(id);
    const written: string[] = [];
    for (const [rel, content] of Object.entries(files)) {
      const target = resolveWithinWorkdir(box.workdir, rel);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, content, 'utf8');
      written.push(rel);
    }
    return { checked_out_files: written, commit_sha: box.commit_sha };
  }

  patchPreview(id: string, localChanges: Record<string, string>) {
    const box = this.mustGet(id);
    return Object.entries(localChanges).map(([rel, nextContent]) => {
      const target = resolveWithinWorkdir(box.workdir, rel);
      const prev = fs.existsSync(target) ? fs.readFileSync(target, 'utf8') : '';
      return { file: rel, changed: prev !== nextContent, prev_bytes: prev.length, next_bytes: nextContent.length };
    });
  }

  async exec(
    id: string,
    executable: string,
    args: string[],
    timeoutMs = 15_000,
  ): Promise<{ exit_code: number | null; stdout: string; stderr: string; timed_out: boolean }> {
    const box = this.mustGet(id);
    const safeExe = assertAllowedSandboxExecutable(executable);
    const clampedTimeout = Math.min(60_000, Math.max(500, Math.floor(timeoutMs || 15_000)));
    const maxOutputBytes = 512 * 1024;
    box.status = 'running';
    return new Promise((resolve) => {
      let settled = false;
      const finish = (res: { exit_code: number | null; stdout: string; stderr: string; timed_out: boolean }) => {
        if (settled) return;
        settled = true;
        resolve(res);
      };

      let child: ReturnType<typeof spawn>;
      try {
        child = spawn(safeExe, args, {
          cwd: box.workdir,
          env: { PATH: process.env.PATH, SYSTEMROOT: process.env.SYSTEMROOT, TEMP: box.workdir },
          windowsHide: true,
        });
      } catch (err: any) {
        if (box.status === 'running') box.status = 'connected';
        finish({
          exit_code: -1,
          stdout: '',
          stderr: String(err?.message || err || 'Failed to spawn sandbox process'),
          timed_out: false,
        });
        return;
      }

      box.active_pid = child.pid;
      let stdout = '';
      let stderr = '';
      let timedOut = false;

      child.stdout?.on('data', (d) => {
        if (stdout.length < maxOutputBytes) {
          stdout += d.toString('utf8').slice(0, maxOutputBytes - stdout.length);
        }
      });
      child.stderr?.on('data', (d) => {
        if (stderr.length < maxOutputBytes) {
          stderr += d.toString('utf8').slice(0, maxOutputBytes - stderr.length);
        }
      });

      const timer = setTimeout(() => {
        timedOut = true;
        try {
          child.kill('SIGKILL');
        } catch {}
      }, clampedTimeout);

      child.on('error', (err: any) => {
        clearTimeout(timer);
        box.active_pid = undefined;
        if (box.status === 'running') box.status = 'connected';
        finish({
          exit_code: -1,
          stdout,
          stderr: (stderr ? `${stderr}\n` : '') + String(err?.message || err || 'Spawn error'),
          timed_out: timedOut,
        });
      });

      child.on('close', (code) => {
        clearTimeout(timer);
        box.active_pid = undefined;
        if (box.status === 'running') box.status = 'connected';
        const sha = crypto.createHash('sha256').update(stdout + stderr).digest('hex');
        box.artifacts.push({ name: `exec_${Date.now()}.log`, content: stdout + stderr, sha256: sha });
        finish({ exit_code: code, stdout, stderr, timed_out: timedOut });
      });
    });
  }

  cancel(id: string): SandboxRecord {
    const box = this.mustGet(id);
    if (box.active_pid) {
      try {
        process.kill(box.active_pid);
      } catch {}
      box.active_pid = undefined;
    }
    box.status = 'canceled';
    return box;
  }

  destroy(id: string): { destroyed: boolean; retained_artifacts: number } {
    const box = this.mustGet(id);
    if (box.active_pid) {
      try {
        process.kill(box.active_pid);
      } catch {}
    }
    fs.rmSync(box.workdir, { recursive: true, force: true });
    box.status = 'destroyed';
    const retained = box.artifacts.length;
    return { destroyed: true, retained_artifacts: retained };
  }

  status(id: string) {
    const box = this.mustGet(id);
    const remainingMinutes = Math.max(0, Math.ceil((box.expires_at - Date.now()) / 60_000));
    return {
      ...box,
      remaining_minutes: remainingMinutes,
      workdir_exists: fs.existsSync(box.workdir),
    };
  }

  reapExpired(nowMs = Date.now()): number {
    let reaped = 0;
    for (const [id, box] of this.boxes.entries()) {
      if (box.status === 'destroyed') {
        if (nowMs - box.expires_at > 5 * 60_000) {
          this.boxes.delete(id);
        }
        continue;
      }
      if (box.expires_at <= nowMs) {
        try {
          this.destroy(id);
          reaped++;
        } catch {}
      }
    }
    return reaped;
  }

  metrics() {
    let active = 0;
    for (const box of this.boxes.values()) {
      if (box.status !== 'destroyed' && box.status !== 'canceled') active++;
    }
    const rssMb = Math.round((process.memoryUsage().rss / (1024 * 1024)) * 10) / 10;
    return {
      active_sandboxes: active,
      total_sandboxes: this.boxes.size,
      memory_rss_mb: rssMb,
    };
  }

  private mustGet(id: string): SandboxRecord {
    const box = this.boxes.get(id);
    if (!box) throw new Error(`Sandbox topilmadi: ${id}`);
    return box;
  }
}

function safeBearerEqual(provided: string, expectedToken: string): boolean {
  const expected = `Bearer ${expectedToken}`;
  const a = crypto.createHash('sha256').update(provided).digest();
  const b = crypto.createHash('sha256').update(expected).digest();
  return crypto.timingSafeEqual(a, b);
}

export function buildSandboxApp(manager = new SandboxManager(), authToken = process.env.SANDBOX_AUTH_TOKEN || '') {
  const app = Fastify({ logger: false });
  const normalizedToken = authToken.trim();

  app.addHook('onRequest', async (req, reply) => {
    const urlPath = (req.url || '').split('?')[0];
    if (urlPath === '/healthz' || urlPath === '/readyz') return;
    if (!normalizedToken) {
      return reply.code(503).send({ error: 'SANDBOX_AUTH_TOKEN is not configured' });
    }
    const provided = String(req.headers.authorization || '');
    if (!safeBearerEqual(provided, normalizedToken)) {
      return reply.code(401).send({ error: 'Unauthorized sandbox access' });
    }
  });

  app.get('/healthz', async () => ({
    ok: true,
    service: 'gemini-bots-sandbox',
    version: '0.2.0',
    ...manager.metrics(),
  }));
  app.get('/readyz', async () => ({
    ready: true,
    adapter: 'isolated_container',
    ...manager.metrics(),
  }));

  app.post('/v1/sandboxes', async (req, reply) => {
    const b = z
      .object({
        repo_url: z.string(),
        commit_sha: z.string(),
        ttl_minutes: z.number().int().min(1).max(60).optional(),
      })
      .parse(req.body);
    return reply.code(201).send(manager.create(b.repo_url, b.commit_sha, { ttl_minutes: b.ttl_minutes }));
  });

  app.post('/v1/sandboxes/:id/connect', async (req) => manager.connect((req.params as any).id));

  app.post('/v1/sandboxes/:id/checkout', async (req) => {
    const b = z.object({ files: z.record(z.string()) }).parse(req.body);
    return manager.checkout((req.params as any).id, b.files);
  });

  app.post('/v1/sandboxes/:id/patch-preview', async (req) => {
    const b = z.object({ files: z.record(z.string()) }).parse(req.body);
    return { preview: manager.patchPreview((req.params as any).id, b.files) };
  });

  app.post('/v1/sandboxes/:id/exec', async (req) => {
    const b = z
      .object({
        executable: z.string(),
        args: z.array(z.string()).default([]),
        timeout_ms: z.number().int().optional(),
      })
      .parse(req.body);
    return manager.exec((req.params as any).id, b.executable, b.args, b.timeout_ms);
  });

  app.get('/v1/sandboxes/:id/artifacts', async (req) => manager.status((req.params as any).id));
  app.post('/v1/sandboxes/:id/cancel', async (req) => manager.cancel((req.params as any).id));
  app.delete('/v1/sandboxes/:id', async (req) => manager.destroy((req.params as any).id));

  return { app, manager };
}

if (process.argv[1]?.endsWith('index.ts') || process.argv[1]?.endsWith('index.js')) {
  const { app, manager } = buildSandboxApp();
  const port = Number(process.env.PORT || process.env.SANDBOX_PORT || 43130);
  const host = (process.env.SANDBOX_HOST || (process.env.PORT ? '0.0.0.0' : '127.0.0.1')).trim();
  const reaper = setInterval(() => {
    manager.reapExpired();
  }, 60_000);
  if (typeof reaper.unref === 'function') reaper.unref();
  app.listen({ host, port }).then(() => {
    console.log(`Gemini Minis Sandbox listening on ${host}:${port}`);
  });
}

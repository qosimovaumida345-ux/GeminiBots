import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import dns from 'node:dns/promises';
import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { type DbAdapter } from './db.js';
import { getAccountQuotaStatus, recordDailyImages, recordDailyTokens } from './billing.js';
import {
  DEFAULT_IMAGE_MODEL,
  ImageGenApiError,
  generateImagesViaApi,
} from './imageGen.js';
import {
  measureInputChars,
  normalizeCloudReasoningEffort,
} from './nim.js';
import { recordCloudChatAudit } from './chatAudit.js';
import {
  AdminRoutingStore,
  dispatchMultiProviderChat,
  ProviderCircuitBreaker,
  sanitizeProviderErrorText,
} from './upstreamRouter.js';

export type CloudRunStatus = 'running' | 'completed' | 'failed' | 'canceled';

export interface CloudRunEventRecord {
  run_id: string;
  seq: number;
  kind: string;
  summary: string;
  payload_json: any;
  created_at: string;
}

export interface CloudPendingPatch {
  id: string;
  path: string;
  action: 'upsert' | 'delete';
  content?: string;
  unified_diff: string;
  summary: string;
  status: 'pending' | 'applied' | 'rejected';
  created_at: string;
}

export interface CloudGeneratedImageRecord {
  id: string;
  prompt: string;
  model: string;
  mime_type: string;
  b64_json?: string;
  url?: string;
}

export interface CloudCitationRecord {
  title: string;
  canonical_url: string;
  snippet?: string;
}

export interface WorkspaceContextFileInput {
  path: string;
  content: string;
}

export interface WorkspaceContextInput {
  workspace_name?: string;
  tree_lines?: string[];
  files?: WorkspaceContextFileInput[];
  total_files_scanned?: number;
  total_files_loaded?: number;
  total_bytes_loaded?: number;
  truncated?: boolean;
}

export interface StartCloudRunInput {
  userId: string;
  userEmail?: string;
  deviceId?: string;
  clientApp?: string;
  conversationId?: string;
  title?: string;
  idempotencyKey: string;
  modelId: string;
  botId?: string;
  executionMode?: 'execute' | 'plan_only';
  reasoningEffort?: string;
  userPrompt: string;
  systemPrompt?: string;
  imageMode?: boolean;
  goalMode?: boolean;
  boostMode?: boolean;
  teamworkMode?: boolean;
  swarmMode?: boolean;
  councilMode?: boolean;
  history?: Array<{ role: 'user' | 'assistant' | 'system'; content: string }>;
  workspaceContext?: WorkspaceContextInput;
}

export interface StartCloudRunResult {
  idempotent_replay: boolean;
  run: Record<string, any>;
  conversation_id: string;
  user_message_id: string | null;
}

interface ActiveRunControl {
  abortController: AbortController;
  emitter: EventEmitter;
  nextSeq: number;
  writeChain: Promise<void>;
  terminal: boolean;
}

function parseJsonColumn<T>(raw: unknown, fallback: T): T {
  if (raw === null || raw === undefined) return fallback;
  if (typeof raw === 'string') {
    try {
      return JSON.parse(raw) as T;
    } catch {
      return fallback;
    }
  }
  return raw as T;
}

export function isTerminalRunStatus(status?: string | null): boolean {
  const s = String(status || '').toLowerCase();
  return s === 'completed' || s === 'failed' || s === 'canceled';
}

export function sanitizeCloudRelativePath(rawPath: string): string | null {
  const cleaned = String(rawPath || '')
    .trim()
    .replace(/\\/g, '/')
    .replace(/^\.\//, '');
  if (!cleaned || cleaned.includes('\0')) return null;
  if (cleaned.startsWith('/') || /^[a-zA-Z]:/.test(cleaned)) return null;
  const rawParts = cleaned.split('/').filter(Boolean);
  const parts: string[] = [];
  for (const part of rawParts) {
    if (part === '..') return null;
    if (part === '.') continue;
    parts.push(part);
  }
  if (parts.length === 0) return null;
  return parts.join('/');
}

function buildCompactDiff(relPath: string, nextContent: string, action: 'upsert' | 'delete'): string {
  if (action === 'delete') {
    return `--- a/${relPath}\n+++ /dev/null\n@@ -1 +0,0 @@\n-(file deleted)`;
  }
  const lines = nextContent.split('\n');
  const preview = lines.slice(0, 60).map((l) => `+${l}`);
  const suffix = lines.length > 60 ? `\n+... (${lines.length - 60} more lines)` : '';
  return `--- a/${relPath}\n+++ b/${relPath}\n@@ -0,0 +1,${lines.length} @@\n${preview.join('\n')}${suffix}`;
}

export function isBlockedIpAddress(ip: string): boolean {
  const normalized = ip.trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!normalized) return true;
  if (net.isIPv4(normalized)) {
    const parts = normalized.split('.').map(Number);
    if (parts.length !== 4 || parts.some((n) => Number.isNaN(n))) return true;
    const [a, b] = parts;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
    if (a >= 224) return true; // multicast/reserved
    return false;
  }
  if (net.isIPv6(normalized)) {
    if (normalized === '::' || normalized === '::1') return true;
    if (normalized.startsWith('::ffff:')) {
      return isBlockedIpAddress(normalized.slice('::ffff:'.length));
    }
    if (normalized.startsWith('fc') || normalized.startsWith('fd')) return true; // ULA
    if (normalized.startsWith('fe8') || normalized.startsWith('fe9') || normalized.startsWith('fea') || normalized.startsWith('feb')) {
      return true; // link-local
    }
    return false;
  }
  return true;
}

export async function assertSafePublicUrl(rawUrl: string, skipDnsCheck: boolean): Promise<URL> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error('Invalid URL format');
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error('Only http/https URLs are allowed');
  }
  if (parsed.username || parsed.password) {
    throw new Error('Embedded URL credentials are not allowed');
  }
  const host = parsed.hostname.trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (
    !host ||
    host === 'localhost' ||
    host.endsWith('.local') ||
    host.endsWith('.localhost') ||
    host.endsWith('.internal')
  ) {
    throw new Error('Local or internal hostnames are blocked');
  }
  if (net.isIP(host) && isBlockedIpAddress(host)) {
    throw new Error('Private or loopback IP addresses are blocked');
  }
  if (!skipDnsCheck && !net.isIP(host)) {
    const resolved = await dns.lookup(host, { all: true }).catch(() => []);
    if (resolved.length === 0) {
      throw new Error(`DNS lookup failed for ${host}`);
    }
    for (const addr of resolved) {
      if (isBlockedIpAddress(addr.address)) {
        throw new Error('Resolved private/loopback IP address is blocked');
      }
    }
  }
  return parsed;
}

const CLOUD_AGENT_TOOLS = [
  {
    type: 'function',
    function: {
      name: 'list_workspace_files',
      description:
        'List files in the uploaded workspace (filtered by optional path prefix or filename substring). Use this to discover every source file.',
      parameters: {
        type: 'object',
        properties: {
          prefix: { type: 'string', description: 'Optional relative folder prefix (e.g. "src/components")' },
          pattern: { type: 'string', description: 'Optional case-insensitive path substring filter' },
          limit: { type: 'integer', minimum: 1, maximum: 500, description: 'Maximum paths to return (default 200)' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'read_workspace_file',
      description:
        'Read line-numbered source code from any uploaded file in the workspace. Always read relevant files before proposing edits.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Relative workspace file path (e.g. "src/App.tsx")' },
          start_line: { type: 'integer', minimum: 1, description: '1-based start line (default 1)' },
          end_line: { type: 'integer', minimum: 1, description: '1-based end line (default start_line + 299)' },
        },
        required: ['path'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'grep_workspace',
      description:
        'Search across all uploaded workspace source files for a string or regex pattern and return matching lines.',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Substring or regex pattern to search for' },
          is_regex: { type: 'boolean', description: 'Treat query as regular expression when true' },
          path_prefix: { type: 'string', description: 'Optional folder/file prefix filter' },
          max_matches: { type: 'integer', minimum: 1, maximum: 120, description: 'Max matches (default 40)' },
        },
        required: ['query'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'web_fetch',
      description: 'Fetch readable text from a public HTTP/HTTPS documentation or web URL.',
      parameters: {
        type: 'object',
        properties: {
          url: { type: 'string', description: 'Public http:// or https:// URL to read' },
        },
        required: ['url'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'generate_image',
      description: 'Generate an image from a visual prompt using Cloudflare Workers AI FLUX.1 Schnell.',
      parameters: {
        type: 'object',
        properties: {
          prompt: { type: 'string', description: 'Detailed visual description of the image' },
          n: { type: 'integer', minimum: 1, maximum: 2, description: 'Number of images (default 1)' },
        },
        required: ['prompt'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'propose_file_patch',
      description:
        'Propose a workspace file edit or creation for the desktop app to apply automatically or after review on reconnect.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Relative workspace path (no leading slash or ..)' },
          action: { type: 'string', enum: ['upsert', 'delete'], description: 'upsert or delete' },
          content: { type: 'string', description: 'Full new file content when action is upsert' },
          summary: { type: 'string', description: 'Short explanation of the change' },
        },
        required: ['path', 'summary'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'verify_cloud_workspace',
      description:
        'Run fast non-network sandbox verification (syntax check via node --check / JSON.parse / py_compile / structural bracket & conflict-marker audit) against workspace files and proposed patches inside an ephemeral temp directory.',
      parameters: {
        type: 'object',
        properties: {
          paths: {
            type: 'array',
            items: { type: 'string' },
            description: 'Optional subset of relative workspace paths to verify (defaults to loaded/patched code files)',
          },
          checks: {
            type: 'array',
            items: { type: 'string' },
            description: 'Optional checks filter, e.g. ["syntax", "json", "conflicts"]',
          },
        },
      },
    },
  },
];

const execFileAsync = promisify(execFile);

function checkDelimiterBalance(content: string, ext: string): string | null {
  const stack: Array<{ ch: string; line: number }> = [];
  const pairs: Record<string, string> = { '(': ')', '[': ']', '{': '}' };
  const closers: Record<string, string> = { ')': '(', ']': '[', '}': '{' };
  const allowSingleQuoteString = ext !== '.rs';
  const allowBacktickString = ['.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx'].includes(ext);

  let line = 1;
  let inLineComment = false;
  let inBlockComment = false;
  let quote: string | null = null;
  let escaped = false;

  for (let i = 0; i < content.length; i++) {
    const ch = content[i];
    const next = content[i + 1] ?? '';
    if (ch === '\n') {
      line += 1;
      inLineComment = false;
      escaped = false;
      continue;
    }
    if (inLineComment) continue;
    if (inBlockComment) {
      if (ch === '*' && next === '/') {
        inBlockComment = false;
        i += 1;
      }
      continue;
    }
    if (quote) {
      if (escaped) {
        escaped = false;
        continue;
      }
      if (ch === '\\') {
        escaped = true;
        continue;
      }
      if (ch === quote) {
        quote = null;
      }
      continue;
    }

    if (ch === '/' && next === '/') {
      inLineComment = true;
      i += 1;
      continue;
    }
    if (ch === '/' && next === '*') {
      inBlockComment = true;
      i += 1;
      continue;
    }
    if (ch === '"' || (allowSingleQuoteString && ch === "'") || (allowBacktickString && ch === '`')) {
      quote = ch;
      continue;
    }
    if (ch in pairs) {
      stack.push({ ch, line });
    } else if (ch in closers) {
      const top = stack.pop();
      if (!top || top.ch !== closers[ch]) {
        return `Unexpected '${ch}' at line ${line}`;
      }
    }
  }

  if (inBlockComment) return 'Unclosed block comment /* ... */';
  if (stack.length > 0) {
    const unclosed = stack[stack.length - 1];
    return `Unclosed '${unclosed.ch}' opened at line ${unclosed.line}`;
  }
  return null;
}

export async function runCloudWorkspaceVerify(
  workspaceFiles: Map<string, string>,
  opts?: { paths?: string[]; checks?: string[] },
): Promise<{
  ok: boolean;
  checked_files: string[];
  errors: Array<{ path: string; check: string; message: string }>;
  warnings: string[];
}> {
  const verifyExts = new Set([
    '.js',
    '.mjs',
    '.cjs',
    '.ts',
    '.tsx',
    '.jsx',
    '.json',
    '.rs',
    '.py',
    '.css',
  ]);
  const filterPaths = Array.isArray(opts?.paths)
    ? opts!.paths
        .map((p) => sanitizeCloudRelativePath(String(p || '')))
        .filter((p): p is string => Boolean(p))
    : [];
  const candidates: Array<[string, string]> = [];
  let totalBytes = 0;

  if (filterPaths.length > 0) {
    for (const rel of filterPaths) {
      const body = workspaceFiles.get(rel);
      if (body === undefined) continue;
      if (totalBytes + body.length > 4 * 1024 * 1024) break;
      totalBytes += body.length;
      candidates.push([rel, body]);
      if (candidates.length >= 120) break;
    }
  } else {
    for (const [rel, body] of workspaceFiles.entries()) {
      const ext = path.extname(rel).toLowerCase();
      if (!verifyExts.has(ext)) continue;
      if (totalBytes + body.length > 4 * 1024 * 1024) break;
      totalBytes += body.length;
      candidates.push([rel, body]);
      if (candidates.length >= 120) break;
    }
  }

  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gb-cloud-verify-'));
  const resolvedRoot = path.resolve(tmpDir);
  const errors: Array<{ path: string; check: string; message: string }> = [];
  const warnings: string[] = [];
  const checked_files: string[] = [];

  try {
    if (candidates.length === 0) {
      warnings.push('No verifiable source or JSON files matched selection.');
    }
    for (const [rel, body] of candidates) {
      const safeRel = sanitizeCloudRelativePath(rel);
      if (!safeRel) continue;
      const absTarget = path.resolve(resolvedRoot, safeRel);
      if (!absTarget.startsWith(resolvedRoot + path.sep)) continue;
      await fs.mkdir(path.dirname(absTarget), { recursive: true });
      await fs.writeFile(absTarget, body, 'utf8');
      checked_files.push(safeRel);

      if (/^(?:<<<<<<<|=======|>>>>>>>)/m.test(body)) {
        errors.push({
          path: safeRel,
          check: 'conflicts',
          message: 'Unresolved git conflict markers detected',
        });
      }

      const ext = path.extname(safeRel).toLowerCase();
      if (ext === '.json') {
        try {
          JSON.parse(body);
        } catch (e: any) {
          errors.push({
            path: safeRel,
            check: 'json',
            message: String(e?.message || e || 'Invalid JSON'),
          });
        }
      } else if (ext === '.js' || ext === '.mjs' || ext === '.cjs') {
        try {
          await execFileAsync(process.execPath, ['--check', absTarget], {
            cwd: resolvedRoot,
            timeout: 5000,
            maxBuffer: 256 * 1024,
          });
        } catch (e: any) {
          const msg = String(e?.stderr || e?.message || 'node --check failed')
            .trim()
            .slice(0, 600);
          errors.push({ path: safeRel, check: 'node --check', message: msg });
        }
      } else if (ext === '.py') {
        let ranPy = false;
        for (const pyCmd of ['python3', 'python']) {
          try {
            await execFileAsync(pyCmd, ['-m', 'py_compile', absTarget], {
              cwd: resolvedRoot,
              timeout: 5000,
              maxBuffer: 256 * 1024,
            });
            ranPy = true;
            break;
          } catch (e: any) {
            if (e?.code === 'ENOENT') continue;
            ranPy = true;
            const msg = String(e?.stderr || e?.message || 'py_compile failed')
              .trim()
              .slice(0, 600);
            errors.push({ path: safeRel, check: 'py_compile', message: msg });
            break;
          }
        }
        if (!ranPy) {
          warnings.push(`Python runtime unavailable for ${safeRel}; skipped py_compile.`);
        }
      } else if (ext === '.ts' || ext === '.rs' || ext === '.css') {
        const balanceErr = checkDelimiterBalance(body, ext);
        if (balanceErr) {
          errors.push({ path: safeRel, check: 'structure', message: balanceErr });
        }
      }
    }
    return {
      ok: errors.length === 0,
      checked_files,
      errors,
      warnings,
    };
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}

function detectCloudModeFlags(input: StartCloudRunInput) {
  const prompt = input.userPrompt || '';
  return {
    goalActive: Boolean(input.goalMode) || /(?:^|\s)\/goal(?:\s|$)/i.test(prompt),
    boostActive: Boolean(input.boostMode) || /(?:^|\s)\/boost(?:\s|$)/i.test(prompt),
    teamworkActive: Boolean(input.teamworkMode) || /(?:^|\s)\/teamwork(?:\s|$)/i.test(prompt),
    swarmActive: Boolean(input.swarmMode) || /(?:^|\s)\/swarm(?:\s|$)/i.test(prompt),
    councilActive: Boolean(input.councilMode) || /(?:^|\s)\/council(?:\s|$)/i.test(prompt),
  };
}

export class CloudRunManager {
  private activeRuns = new Map<string, ActiveRunControl>();
  private completedEmitters = new Map<string, EventEmitter>();
  private readonly customFetchUsed: boolean;

  constructor(
    private readonly db: DbAdapter,
    private readonly fetchFn: typeof fetch = fetch,
    customFetchUsed = false,
    private readonly circuitBreaker: ProviderCircuitBreaker = new ProviderCircuitBreaker(),
    private readonly routingStore?: AdminRoutingStore,
  ) {
    this.customFetchUsed = customFetchUsed;
  }

  private getOrCreateEmitter(runId: string): EventEmitter {
    const active = this.activeRuns.get(runId);
    if (active) return active.emitter;
    let emitter = this.completedEmitters.get(runId);
    if (!emitter) {
      emitter = new EventEmitter();
      emitter.setMaxListeners(50);
      this.completedEmitters.set(runId, emitter);
      setTimeout(() => this.completedEmitters.delete(runId), 60_000).unref();
    }
    return emitter;
  }

  async recoverStaleRunsOnBoot(): Promise<number> {
    const stale = await this.db.query<{ id: string; last_seq: number }>(
      `SELECT id, last_seq FROM runs WHERE status = 'running' AND ended_at IS NULL`,
    );
    let count = 0;
    for (const row of stale.rows) {
      const nextSeq = Number(row.last_seq || 0) + 1;
      await this.db.withTransaction(async (tx) => {
        await tx.query(
          `INSERT INTO run_events(run_id, seq, kind, summary, payload_json)
           VALUES ($1, $2, 'run_failed', 'Cloud server restarted while run was active', $3)`,
          [row.id, nextSeq, JSON.stringify({ error: 'Cloud server restarted before run completed' })],
        );
        await tx.query(
          `UPDATE runs
           SET status = 'failed',
               error_message = 'Cloud server restarted before run completed',
               last_seq = $2,
               ended_at = NOW(),
               updated_at = NOW()
           WHERE id = $1 AND status = 'running'`,
          [row.id, nextSeq],
        );
      });
      count++;
    }
    return count;
  }

  async appendEvent(
    runId: string,
    kind: string,
    summary: string,
    payload: Record<string, any> = {},
  ): Promise<CloudRunEventRecord> {
    const ctrl = this.activeRuns.get(runId);
    if (!ctrl) {
      return this.appendEventDirect(runId, kind, summary, payload);
    }

    let result!: CloudRunEventRecord;
    const job = ctrl.writeChain.then(async () => {
      ctrl.nextSeq += 1;
      const seq = ctrl.nextSeq;
      const createdAt = new Date().toISOString();
      await this.db.query(
        `INSERT INTO run_events(run_id, seq, kind, summary, payload_json)
         VALUES ($1, $2, $3, $4, $5)`,
        [runId, seq, kind, summary, JSON.stringify(payload)],
      );
      await this.db.query(
        `UPDATE runs SET last_seq = $2, updated_at = NOW() WHERE id = $1`,
        [runId, seq],
      );
      result = {
        run_id: runId,
        seq,
        kind,
        summary,
        payload_json: payload,
        created_at: createdAt,
      };
      ctrl.emitter.emit('event', result);
    });
    ctrl.writeChain = job.catch(() => {});
    await job;
    return result;
  }

  private async appendEventDirect(
    runId: string,
    kind: string,
    summary: string,
    payload: Record<string, any> = {},
  ): Promise<CloudRunEventRecord> {
    const inserted = await this.db.withTransaction(async (tx) => {
      const r = await tx.query<{ last_seq: number }>(
        `SELECT last_seq FROM runs WHERE id = $1`,
        [runId],
      );
      const nextSeq = Number(r.rows[0]?.last_seq || 0) + 1;
      await tx.query(
        `INSERT INTO run_events(run_id, seq, kind, summary, payload_json)
         VALUES ($1, $2, $3, $4, $5)`,
        [runId, nextSeq, kind, summary, JSON.stringify(payload)],
      );
      await tx.query(`UPDATE runs SET last_seq = $2, updated_at = NOW() WHERE id = $1`, [
        runId,
        nextSeq,
      ]);
      return {
        run_id: runId,
        seq: nextSeq,
        kind,
        summary,
        payload_json: payload,
        created_at: new Date().toISOString(),
      };
    });
    this.getOrCreateEmitter(runId).emit('event', inserted);
    return inserted;
  }

  async startRun(input: StartCloudRunInput): Promise<StartCloudRunResult> {
    const existing = await this.db.query<any>(
      `SELECT * FROM runs WHERE user_id = $1 AND idempotency_key = $2 LIMIT 1`,
      [input.userId, input.idempotencyKey],
    );
    if (existing.rows.length > 0) {
      const r = existing.rows[0];
      return {
        idempotent_replay: true,
        run: this.formatRunRow(r),
        conversation_id: r.conversation_id || '',
        user_message_id: null,
      };
    }

    const account = await getAccountQuotaStatus(this.db, input.userId);
    if (
      !account.is_unlimited &&
      account.daily_token_limit !== null &&
      account.tokens_used_today >= account.daily_token_limit
    ) {
      throw Object.assign(
        new Error('Daily token quota exceeded. Upgrade your plan or wait until tomorrow UTC.'),
        { statusCode: 429, code: 'quota_exceeded' },
      );
    }
    if (
      input.imageMode &&
      !account.is_unlimited &&
      account.daily_image_limit !== null &&
      account.images_used_today >= account.daily_image_limit
    ) {
      throw Object.assign(
        new Error(
          `Daily image generation limit reached (${account.images_used_today}/${account.daily_image_limit} images used today).`,
        ),
        { statusCode: 429, code: 'image_quota_exceeded' },
      );
    }

    const convId = input.conversationId?.trim() || `cconv_${crypto.randomUUID()}`;
    const runId = `crun_${crypto.randomUUID()}`;
    const userMsgId = `cmsg_${crypto.randomUUID()}`;
    const title = (input.title || input.userPrompt || 'Cloud Run').replace(/\s+/g, ' ').trim().slice(0, 60) || 'Cloud Run';
    const effort = normalizeCloudReasoningEffort(input.reasoningEffort);
    const executionMode = input.executionMode === 'plan_only' ? 'plan_only' : 'execute';

    const created = await this.db.withTransaction(async (tx) => {
      const existingConv = await tx.query<{ id: string }>(
        `SELECT id FROM conversations WHERE id = $1 AND user_id = $2 LIMIT 1`,
        [convId, input.userId],
      );
      if (existingConv.rows.length === 0) {
        // Guard against another tenant owning the same supplied ID
        const ownerCollision = await tx.query<{ id: string }>(
          `SELECT id FROM conversations WHERE id = $1 LIMIT 1`,
          [convId],
        );
        const safeConvId = ownerCollision.rows.length > 0 ? `cconv_${crypto.randomUUID()}` : convId;
        await tx.query(
          `INSERT INTO conversations(id, user_id, title, bot_id, model_id)
           VALUES ($1, $2, $3, $4, $5)`,
          [safeConvId, input.userId, title, input.botId || null, input.modelId],
        );
        return this.insertRunAndFirstEvent(tx, {
          runId,
          convId: safeConvId,
          userMsgId,
          input,
          effort,
          executionMode,
        });
      }

      await tx.query(
        `UPDATE conversations SET model_id = $2, bot_id = COALESCE($3, bot_id), updated_at = NOW() WHERE id = $1`,
        [convId, input.modelId, input.botId || null],
      );
      return this.insertRunAndFirstEvent(tx, {
        runId,
        convId,
        userMsgId,
        input,
        effort,
        executionMode,
      });
    });

    const emitter = new EventEmitter();
    emitter.setMaxListeners(50);
    const ctrl: ActiveRunControl = {
      abortController: new AbortController(),
      emitter,
      nextSeq: 1,
      writeChain: Promise.resolve(),
      terminal: false,
    };
    this.activeRuns.set(runId, ctrl);

    // Execute strictly in the background, detached from the HTTP connection lifecycle.
    void this.executeRunBackground(runId, created.conversation_id, input, effort, executionMode, ctrl);

    return {
      idempotent_replay: false,
      run: this.formatRunRow(created),
      conversation_id: created.conversation_id,
      user_message_id: userMsgId,
    };
  }

  private async insertRunAndFirstEvent(
    tx: DbAdapter,
    args: {
      runId: string;
      convId: string;
      userMsgId: string;
      input: StartCloudRunInput;
      effort: string;
      executionMode: string;
    },
  ): Promise<Record<string, any>> {
    await tx.query(
      `INSERT INTO messages(id, conversation_id, user_id, role, content, run_id, model_id)
       VALUES ($1, $2, $3, 'user', $4, $5, $6)`,
      [args.userMsgId, args.convId, args.input.userId, args.input.userPrompt, args.runId, args.input.modelId],
    );
    const modes = detectCloudModeFlags(args.input);
    const activeModes = [
      modes.goalActive ? 'goal' : null,
      modes.boostActive ? 'boost' : null,
      modes.teamworkActive ? 'teamwork' : null,
      modes.swarmActive ? 'swarm' : null,
      modes.councilActive ? 'council' : null,
    ].filter(Boolean) as string[];
    const wsCtx = args.input.workspaceContext || null;
    const rawWsJson = JSON.stringify(wsCtx);
    const storedWsJson =
      rawWsJson.length > 262_144 && wsCtx
        ? JSON.stringify({
            workspace_name: wsCtx.workspace_name,
            total_files_scanned: wsCtx.total_files_scanned,
            total_files_loaded: wsCtx.total_files_loaded ?? wsCtx.files?.length ?? 0,
            total_bytes_loaded: wsCtx.total_bytes_loaded,
            truncated: wsCtx.truncated,
            tree_lines: (wsCtx.tree_lines || []).slice(0, 400),
          })
        : rawWsJson;

    await tx.query(
      `INSERT INTO runs(
         id, user_id, conversation_id, idempotency_key, model_id, status,
         reserved_credits_cents, last_seq, bot_id, execution_mode, reasoning_effort,
         user_prompt, system_prompt, image_mode, workspace_context_json
       )
       VALUES ($1,$2,$3,$4,$5,'running',0,1,$6,$7,$8,$9,$10,$11,$12)`,
      [
        args.runId,
        args.input.userId,
        args.convId,
        args.input.idempotencyKey,
        args.input.modelId,
        args.input.botId || null,
        args.executionMode,
        args.effort,
        args.input.userPrompt,
        args.input.systemPrompt || null,
        Boolean(args.input.imageMode),
        storedWsJson,
      ],
    );
    await tx.query(
      `INSERT INTO run_events(run_id, seq, kind, summary, payload_json)
       VALUES ($1, 1, 'run_started', 'Cloud background run started', $2)`,
      [
        args.runId,
        JSON.stringify({
          model_id: args.input.modelId,
          reasoning_effort: args.effort,
          execution_mode: args.executionMode,
          conversation_id: args.convId,
          cloud_run: true,
          active_modes: activeModes,
          workspace_files_loaded: wsCtx?.files?.length ?? 0,
        }),
      ],
    );
    const res = await tx.query<any>(`SELECT * FROM runs WHERE id = $1`, [args.runId]);
    return res.rows[0];
  }

  private async executeRunBackground(
    runId: string,
    convId: string,
    input: StartCloudRunInput,
    effort: string,
    executionMode: string,
    ctrl: ActiveRunControl,
  ): Promise<void> {
    const startedAtMs = Date.now();
    const pendingPatches: CloudPendingPatch[] = [];
    const generatedImages: CloudGeneratedImageRecord[] = [];
    const citations: CloudCitationRecord[] = [];
    let fullText = '';
    let reasoningText = '';
    let totalUsage: Record<string, any> | null = null;

    try {
      if (input.imageMode) {
        const imgs = await this.runCloudImageGeneration({
          runId,
          userId: input.userId,
          prompt: input.userPrompt,
          n: 1,
          startedAtMs,
          generatedImages,
          signal: ctrl.abortController.signal,
        });
        fullText = `Generated ${imgs.length} image(s) for: ${input.userPrompt}`;
        await this.appendEvent(runId, 'token_delta', 'Image summary', { delta: fullText });
      } else {
        const workspaceFiles = new Map<string, string>();
        if (Array.isArray(input.workspaceContext?.files)) {
          for (const f of input.workspaceContext.files) {
            const safe = sanitizeCloudRelativePath(f.path);
            if (safe && typeof f.content === 'string') {
              workspaceFiles.set(safe, f.content);
            }
          }
        }
        const workspaceTreeLines = Array.isArray(input.workspaceContext?.tree_lines)
          ? input.workspaceContext.tree_lines
          : Array.from(workspaceFiles.keys());

        const modes = detectCloudModeFlags(input);
        const goalActive = modes.goalActive;
        const effectiveCloudEffort = normalizeCloudReasoningEffort(
          modes.boostActive && (effort === 'off' || effort === 'low' || effort === 'medium')
            ? 'high'
            : effort,
        );
        const messages = this.buildCloudConversationMessages(
          input,
          executionMode,
          modes,
          workspaceFiles.size,
        );
        const maxSteps =
          executionMode === 'plan_only'
            ? 1
            : goalActive
              ? 20
              : modes.boostActive || modes.teamworkActive || modes.swarmActive || modes.councilActive
                ? 16
                : 12;
        let goalNudges = 0;
        let lengthContinues = 0;
        let transientRetries = 0;
        let lastProviderTier = 'tier3-core';
        let totalRunTokens = 0;

        for (let step = 0; step < maxSteps; step++) {
          if (ctrl.abortController.signal.aborted) {
            throw Object.assign(new Error('Cloud run canceled by operator'), { isCanceled: true });
          }

          await this.appendEvent(
            runId,
            'step_started',
            step === 0 ? 'Thinking & executing on Cloud...' : `Running Cloud step ${step + 1}...`,
            { step: step + 1 },
          );

          const bodyPayload: Record<string, unknown> = {
            model: input.modelId,
            messages,
            reasoning_effort: effectiveCloudEffort,
            stream: true,
          };
          if (executionMode !== 'plan_only') {
            bodyPayload.tools = CLOUD_AGENT_TOOLS;
            bodyPayload.tool_choice = 'auto';
          }

          let turnResult: {
            content: string;
            reasoning: string;
            toolCalls: Array<{ id: string; type: 'function'; function: { name: string; arguments: string } }>;
            usage: Record<string, any> | null;
            finishReason: string;
          };
          try {
            const dispatch = await dispatchMultiProviderChat({
              fetchFn: this.fetchFn,
              body: bodyPayload,
              requestedModel: input.modelId,
              effectiveEffort: effectiveCloudEffort,
              hasImages: false,
              breaker: this.circuitBreaker,
              routingConfig: this.routingStore?.get(),
              signal: ctrl.abortController.signal,
            });
            if (dispatch.providerTier !== 'none') {
              lastProviderTier = dispatch.providerTier;
            }
            if (dispatch.noProvidersConfigured) {
              throw new Error('No Cloud AI upstream providers are configured on cloud backend');
            }
            if (!dispatch.upstreamResp) {
              throw new Error(
                `Cloud upstream AI failed: ${sanitizeProviderErrorText(String(dispatch.lastNetworkErr?.message || dispatch.lastNetworkErr || 'network error'))}`,
              );
            }
            if (!dispatch.upstreamResp.ok) {
              const errTxt = await dispatch.upstreamResp.text().catch(() => '');
              throw new Error(
                `Cloud AI error (${dispatch.upstreamResp.status}): ${sanitizeProviderErrorText(errTxt.slice(0, 400))}`,
              );
            }

            turnResult = await this.consumeModelTurn(runId, dispatch.upstreamResp, ctrl);
          } catch (stepErr: any) {
            const msg = String(stepErr?.message || stepErr || '');
            const isTransient = /(?:429|502|503|504|timeout|timed out|network|econnreset|socket|terminated)/i.test(msg);
            if (isTransient && transientRetries < 2 && step + 1 < maxSteps && !ctrl.abortController.signal.aborted) {
              transientRetries += 1;
              await this.appendEvent(runId, 'step_started', `Transient Cloud error, retrying (${transientRetries}/2)...`, { step: step + 1 });
              await new Promise((r) => setTimeout(r, transientRetries * 1500));
              continue;
            }
            throw stepErr;
          }
          if (turnResult.reasoning) {
            reasoningText = reasoningText ? `${reasoningText}\n${turnResult.reasoning}` : turnResult.reasoning;
          }
          if (turnResult.usage) {
            totalUsage = turnResult.usage;
          }

          const explicitTokens = Number(
            turnResult.usage?.total_tokens ??
              (Number(turnResult.usage?.prompt_tokens ?? 0) + Number(turnResult.usage?.completion_tokens ?? 0)),
          );
          const estTokens =
            explicitTokens > 0
              ? explicitTokens
              : Math.max(
                  1,
                  Math.ceil(
                    (measureInputChars(messages) +
                      turnResult.content.length +
                      turnResult.reasoning.length +
                      JSON.stringify(turnResult.toolCalls).length) /
                      4,
                  ),
                );
          totalRunTokens += estTokens;
          await recordDailyTokens(this.db, input.userId, estTokens);

          if (turnResult.toolCalls.length === 0 || executionMode === 'plan_only') {
            fullText += turnResult.content;
            if (
              executionMode !== 'plan_only' &&
              turnResult.finishReason === 'length' &&
              lengthContinues < 2 &&
              step + 1 < maxSteps
            ) {
              lengthContinues += 1;
              messages.push({ role: 'assistant', content: turnResult.content || '' });
              messages.push({
                role: 'user',
                content: 'Your output reached max tokens (`length`). Continue cleanly from the exact point you stopped.',
              });
              continue;
            }
            if (
              goalActive &&
              executionMode !== 'plan_only' &&
              goalNudges < 3 &&
              step + 1 < maxSteps &&
              !turnResult.content.includes('<!-- GOAL_COMPLETE -->') &&
              !turnResult.content.includes('<!-- GOAL_CANCELLED -->')
            ) {
              goalNudges += 1;
              await this.appendEvent(runId, 'goal_continuation_enforced', 'Goal Mode: continuing unfinished work on Cloud...', { step: step + 1, nudge: goalNudges });
              messages.push({ role: 'assistant', content: turnResult.content || '' });
              messages.push({
                role: 'user',
                content: 'GOAL MODE CONTINUATION: Do NOT stop halfway. Finish all remaining steps, verify everything, and end your final complete summary with <!-- GOAL_COMPLETE -->.',
              });
              continue;
            }
            break;
          }

          messages.push({
            role: 'assistant',
            content: turnResult.content || null,
            tool_calls: turnResult.toolCalls,
          });

          for (const tc of turnResult.toolCalls) {
            if (ctrl.abortController.signal.aborted) {
              throw Object.assign(new Error('Cloud run canceled by operator'), { isCanceled: true });
            }
            const toolOutput = await this.executeCloudToolCall({
              runId,
              userId: input.userId,
              toolCall: tc,
              workspaceFiles,
              workspaceTreeLines,
              pendingPatches,
              generatedImages,
              citations,
              signal: ctrl.abortController.signal,
            });
            messages.push({
              role: 'tool',
              tool_call_id: tc.id,
              content: toolOutput,
            });
          }
        }
        (ctrl as any).lastProviderTier = lastProviderTier;
        (ctrl as any).totalRunTokens = totalRunTokens;
      }

      if (ctrl.abortController.signal.aborted) {
        throw Object.assign(new Error('Cloud run canceled by operator'), { isCanceled: true });
      }
      fullText = fullText.replace(/<!--\s*GOAL_COMPLETE\s*-->/g, '').trim();

      const assistantMsgId = `cmsg_${crypto.randomUUID()}`;
      const finalPayload = {
        message_id: assistantMsgId,
        content: fullText,
        reasoning_summary: reasoningText || null,
        citations,
        generated_images: generatedImages,
        pending_patches: pendingPatches,
        model_id: input.modelId,
        reasoning_effort: effort,
        total_ms: Date.now() - startedAtMs,
        usage: totalUsage,
        cloud_run: true,
      };

      await this.appendEvent(runId, 'run_completed', 'Cloud task completed', finalPayload);

      await this.db.withTransaction(async (tx) => {
        await tx.query(
          `INSERT INTO messages(
             id, conversation_id, user_id, role, content, run_id, model_id,
             reasoning_summary, generated_images_json, citations_json
           )
           VALUES ($1,$2,$3,'assistant',$4,$5,$6,$7,$8,$9)`,
          [
            assistantMsgId,
            convId,
            input.userId,
            fullText,
            runId,
            input.modelId,
            reasoningText || null,
            JSON.stringify(generatedImages),
            JSON.stringify(citations),
          ],
        );
        await tx.query(
          `UPDATE runs
           SET status = 'completed',
               final_text = $2,
               reasoning_summary = $3,
               pending_patches_json = $4,
               generated_images_json = $5,
               citations_json = $6,
               ended_at = NOW(),
               updated_at = NOW()
           WHERE id = $1`,
          [
            runId,
            fullText,
            reasoningText || null,
            JSON.stringify(pendingPatches),
            JSON.stringify(generatedImages),
            JSON.stringify(citations),
          ],
        );
        await tx.query(`UPDATE conversations SET updated_at = NOW() WHERE id = $1`, [convId]);
      });

      const resolvedEmail =
        input.userEmail ||
        (await this.db.query<{ email: string }>('SELECT email FROM users WHERE id = $1 LIMIT 1', [input.userId]))
          .rows[0]?.email ||
        'unknown@local';
      await recordCloudChatAudit(this.db, {
        userId: input.userId,
        userEmail: resolvedEmail,
        conversationId: convId,
        deviceId: input.deviceId ?? null,
        clientApp: input.clientApp ?? null,
        modelId: input.modelId,
        providerTier: ((ctrl as any).lastProviderTier as string) || 'tier3-core',
        userMessage: input.userPrompt,
        assistantResponse: fullText,
        reasoningSummary: reasoningText || null,
        totalTokens: ((ctrl as any).totalRunTokens as number) || 0,
        latencyMs: Date.now() - startedAtMs,
        status: 'completed',
      });

      ctrl.terminal = true;
    } catch (err: any) {
      const canceled = Boolean(err?.isCanceled) || ctrl.abortController.signal.aborted;
      const errMsg = canceled
        ? 'Cloud run canceled'
        : err instanceof ImageGenApiError
          ? err.message
          : String(err?.message || err || 'Cloud run failed');

      if (!ctrl.terminal) {
        const eventKind = canceled ? 'run_canceled' : 'run_failed';
        await this.appendEvent(runId, eventKind, errMsg, {
          error: errMsg,
          partial_content: fullText,
          pending_patches: pendingPatches,
          generated_images: generatedImages,
          citations,
          cloud_run: true,
        }).catch(() => {});

        await this.db
          .query(
            `UPDATE runs
             SET status = $2,
                 final_text = COALESCE($3, final_text),
                 reasoning_summary = COALESCE($4, reasoning_summary),
                 pending_patches_json = $5,
                 generated_images_json = $6,
                 citations_json = $7,
                 error_message = $8,
                 ended_at = NOW(),
                 updated_at = NOW()
             WHERE id = $1`,
            [
              runId,
              canceled ? 'canceled' : 'failed',
              fullText || null,
              reasoningText || null,
              JSON.stringify(pendingPatches),
              JSON.stringify(generatedImages),
              JSON.stringify(citations),
              errMsg,
            ],
          )
          .catch(() => {});

        ctrl.terminal = true;
      }
    } finally {
      await ctrl.writeChain.catch(() => {});
      ctrl.emitter.emit('close');
      this.completedEmitters.set(runId, ctrl.emitter);
      this.activeRuns.delete(runId);
      setTimeout(() => this.completedEmitters.delete(runId), 60_000).unref();
    }
  }

  private async runCloudImageGeneration(params: {
    runId: string;
    userId: string;
    prompt: string;
    n: number;
    startedAtMs?: number;
    generatedImages: CloudGeneratedImageRecord[];
    signal: AbortSignal;
  }): Promise<CloudGeneratedImageRecord[]> {
    const jobId = `img_${crypto.randomUUID()}`;
    await this.appendEvent(params.runId, 'image_generation_started', 'Generating image in Cloud Mode...', {
      id: jobId,
      prompt: params.prompt,
      n: params.n,
      model: DEFAULT_IMAGE_MODEL,
    });

    const rawProv = (process.env.CLOUD_IMAGE_PROVIDER || '').trim().toLowerCase();
    const provider: 'cloudflare' | 'web' | 'mock' | undefined =
      rawProv === 'cloudflare' || rawProv === 'web' || rawProv === 'mock' ? rawProv : undefined;

    const imgRes = await generateImagesViaApi(
      {
        prompt: params.prompt,
        n: params.n,
        model: DEFAULT_IMAGE_MODEL,
        response_format: 'b64_json',
        provider,
      },
      { fetchFn: this.fetchFn, signal: params.signal },
    );
    await recordDailyImages(this.db, params.userId, Math.max(1, imgRes.data.length));

    const imgs: CloudGeneratedImageRecord[] = imgRes.data.map((d, idx) => ({
      id: `${jobId}_${idx + 1}`,
      prompt: params.prompt,
      model: imgRes.model || DEFAULT_IMAGE_MODEL,
      mime_type: 'image/png',
      b64_json: d.b64_json ?? undefined,
      url: d.url ?? undefined,
    }));
    params.generatedImages.push(...imgs);

    await this.appendEvent(params.runId, 'image_generation_completed', `Generated ${imgs.length} image(s)`, {
      id: jobId,
      prompt: params.prompt,
      model: imgRes.model || DEFAULT_IMAGE_MODEL,
      duration_ms: params.startedAtMs ? Date.now() - params.startedAtMs : undefined,
      images: imgs,
    });
    return imgs;
  }

  private buildCloudConversationMessages(
    input: StartCloudRunInput,
    executionMode: string,
    modes = detectCloudModeFlags(input),
    loadedFileCount = input.workspaceContext?.files?.length ?? 0,
  ): Array<Record<string, any>> {
    const systemParts: string[] = [];
    if (input.systemPrompt?.trim()) {
      systemParts.push(input.systemPrompt.trim());
    } else {
      systemParts.push(
        'You are Gemini Bots running in Durable Cloud Background Mode. Complete the task thoroughly and clearly even if the user disconnects.',
      );
    }

    if (executionMode === 'plan_only') {
      systemParts.push(
        'Execution mode is plan_only: analyze cleanly using read_workspace_file / grep_workspace and output an actionable plan without proposing destructive edits.',
      );
    } else if (input.workspaceContext) {
      systemParts.push(
        `Full workspace source code (${loadedFileCount} source files, excluding dependencies/libraries) is loaded in your Cloud workspace. Always inspect relevant files with list_workspace_files, read_workspace_file, and grep_workspace before editing, and call propose_file_patch with clean complete file contents and relative paths so the desktop client applies them seamlessly.`,
      );
    }
    if (modes.goalActive) {
      systemParts.push(
        'Goal Mode (/goal) is ACTIVE: complete EVERY requirement end-to-end before stopping, never stop after partial progress, and end your final verified response with <!-- GOAL_COMPLETE -->.',
      );
    }
    if (modes.boostActive) {
      systemParts.push(
        'Boost Mode (/boost) is ACTIVE: apply deeper architectural verification, inspect edge cases and callers across files, double-check every type/import, and verify nothing breaks.',
      );
    }
    if (modes.teamworkActive || modes.swarmActive) {
      systemParts.push(
        `${modes.swarmActive ? 'Swarm Parallel (/swarm)' : 'Teamwork (/teamwork)'} is ACTIVE alongside Cloud Run: structure your execution cleanly across research -> implementation -> adversarial self-review phases, reading every affected module before patching and summarizing each role outcome clearly.`,
      );
    }
    if (modes.councilActive) {
      systemParts.push(
        'Council Debate (/council) is ACTIVE: evaluate architectural tradeoffs from multiple perspectives (correctness, security, performance, UX) before committing to edits or final recommendations.',
      );
    }

    if (input.workspaceContext) {
      const ctxLines: string[] = [];
      if (input.workspaceContext.workspace_name) {
        ctxLines.push(
          `Workspace: ${input.workspaceContext.workspace_name} (loaded source files: ${loadedFileCount}${typeof input.workspaceContext.total_files_scanned === 'number' ? ` / scanned: ${input.workspaceContext.total_files_scanned}` : ''})`,
        );
      }
      if (Array.isArray(input.workspaceContext.tree_lines) && input.workspaceContext.tree_lines.length > 0) {
        const previewTree = input.workspaceContext.tree_lines.slice(0, 500);
        const moreNote =
          input.workspaceContext.tree_lines.length > previewTree.length
            ? `\n... (${input.workspaceContext.tree_lines.length - previewTree.length} more paths available via list_workspace_files)`
            : '';
        ctxLines.push('Workspace files:\n' + previewTree.join('\n') + moreNote);
      }
      if (Array.isArray(input.workspaceContext.files) && input.workspaceContext.files.length > 0) {
        let inlineBudget = 60_000;
        const snippets: string[] = [];
        for (const f of input.workspaceContext.files.slice(0, 16)) {
          if (inlineBudget <= 0) break;
          const safePath = sanitizeCloudRelativePath(f.path) || f.path;
          const body = String(f.content || '').slice(0, Math.min(10_000, inlineBudget));
          inlineBudget -= body.length;
          snippets.push(`--- ${safePath} ---\n${body}`);
        }
        if (snippets.length > 0) {
          ctxLines.push('Key preloaded files (use read_workspace_file / grep_workspace for all other files):\n' + snippets.join('\n\n'));
        }
      }
      if (ctxLines.length > 0) {
        systemParts.push(ctxLines.join('\n\n'));
      }
    }

    const out: Array<Record<string, any>> = [{ role: 'system', content: systemParts.join('\n\n') }];
    if (Array.isArray(input.history)) {
      for (const h of input.history.slice(-16)) {
        if ((h.role === 'user' || h.role === 'assistant') && typeof h.content === 'string') {
          out.push({ role: h.role, content: h.content });
        }
      }
    }
    const last = out[out.length - 1];
    if (!last || last.role !== 'user' || last.content !== input.userPrompt) {
      out.push({ role: 'user', content: input.userPrompt });
    }
    return out;
  }

  private async consumeModelTurn(
    runId: string,
    upstreamResp: Response,
    ctrl: ActiveRunControl,
  ): Promise<{
    content: string;
    reasoning: string;
    toolCalls: Array<{ id: string; type: 'function'; function: { name: string; arguments: string } }>;
    usage: Record<string, any> | null;
    finishReason: string;
  }> {
    const contentType = (upstreamResp.headers.get('content-type') || '').toLowerCase();
    if (!upstreamResp.body || contentType.includes('application/json')) {
      const json = (await upstreamResp.json().catch(() => ({}))) as any;
      const choice0 = json?.choices?.[0] || {};
      const msg = choice0.message || {};
      const finishReason = typeof choice0.finish_reason === 'string' ? choice0.finish_reason : 'stop';
      const content = typeof msg.content === 'string' ? msg.content : '';
      const reasoning =
        typeof msg.reasoning_content === 'string'
          ? msg.reasoning_content
          : typeof msg.reasoning === 'string'
            ? msg.reasoning
            : '';
      if (reasoning) {
        await this.appendEvent(runId, 'reasoning_delta', 'Reasoning', { delta: reasoning });
      }
      if (content) {
        await this.appendEvent(runId, 'token_delta', 'Response chunk', { delta: content });
      }
      const toolCalls = Array.isArray(msg.tool_calls)
        ? msg.tool_calls.map((tc: any, i: number) => ({
            id: String(tc.id || `tc_${crypto.randomUUID()}_${i}`),
            type: 'function' as const,
            function: {
              name: String(tc.function?.name || ''),
              arguments:
                typeof tc.function?.arguments === 'string'
                  ? tc.function.arguments
                  : JSON.stringify(tc.function?.arguments || {}),
            },
          }))
        : [];
      return { content, reasoning, toolCalls, usage: json?.usage || null, finishReason };
    }

    const reader = upstreamResp.body.getReader();
    const decoder = new TextDecoder('utf-8');
    let lineBuf = '';
    let contentAll = '';
    let reasonAll = '';
    let contentPending = '';
    let reasonPending = '';
    let usage: Record<string, any> | null = null;
    let finishReason = 'stop';
    const toolMap = new Map<number, { id: string; name: string; args: string }>();

      const flushBuffers = async (force: boolean) => {
        if (reasonPending && (force || reasonPending.length >= 64)) {
          const chunk = reasonPending;
          reasonPending = '';
          await this.appendEvent(runId, 'reasoning_delta', 'Reasoning', { delta: chunk });
        }
        if (contentPending && (force || contentPending.length >= 48)) {
          let chunk = contentPending;
          if (!force) {
            // Avoid flushing incomplete opening tool or sentinel tag across chunk boundaries
            const partialIdx = Math.max(
              chunk.lastIndexOf('<tool_call'),
              chunk.lastIndexOf('<minimax:tool_call'),
              chunk.lastIndexOf('<invoke'),
              chunk.lastIndexOf('<function'),
              chunk.lastIndexOf('[TOOL_CALL'),
              chunk.lastIndexOf('<!--'),
            );
            if (partialIdx > 0) {
              contentPending = chunk.slice(partialIdx);
              chunk = chunk.slice(0, partialIdx);
            } else {
              contentPending = '';
            }
          } else {
            contentPending = '';
          }
          const sanitizedDelta = chunk
            .replace(/<(?:tool_call|minimax:tool_call|function_calls|function_call|tool_calls)\b[^>]*>[\s\S]*?<\/(?:tool_call|minimax:tool_call|function_calls|function_call|tool_calls)>/gi, '')
            .replace(/<invoke\b[^>]*>[\s\S]*?<\/invoke>/gi, '')
            .replace(/<function=[^>]+>[\s\S]*?<\/function>/gi, '')
            .replace(/\[TOOL_CALLS?\][\s\S]*?\[\/TOOL_CALLS?\]/gi, '')
            .replace(/<｜tool▁calls?▁begin｜>[\s\S]*?<｜tool▁calls?▁end｜>/g, '')
            .replace(/<!--\s*GOAL_(?:COMPLETE|CANCELLED)\s*-->/g, '');
          if (sanitizedDelta) {
            await this.appendEvent(runId, 'token_delta', 'Response', { delta: sanitizedDelta });
          }
        }
      };

    const handleLine = async (raw: string) => {
      const trimmed = raw.trim();
      if (!trimmed.startsWith('data:')) return;
      const dataStr = trimmed.slice(5).trim();
      if (!dataStr || dataStr === '[DONE]') return;
      let parsed: any;
      try {
        parsed = JSON.parse(dataStr);
      } catch {
        return;
      }
      if (parsed?.usage) {
        usage = parsed.usage;
      }
      const fr = parsed?.choices?.[0]?.finish_reason;
      if (typeof fr === 'string' && fr.length > 0) {
        finishReason = fr;
      }
      const delta = parsed?.choices?.[0]?.delta;
      if (!delta || typeof delta !== 'object') return;
      const rDelta =
        typeof delta.reasoning_content === 'string'
          ? delta.reasoning_content
          : typeof delta.reasoning === 'string'
            ? delta.reasoning
            : '';
      if (rDelta) {
        reasonAll += rDelta;
        reasonPending += rDelta;
      }
      if (typeof delta.content === 'string' && delta.content.length > 0) {
        contentAll += delta.content;
        contentPending += delta.content;
      }
      if (Array.isArray(delta.tool_calls)) {
        for (const tc of delta.tool_calls) {
          const idx = typeof tc.index === 'number' ? tc.index : 0;
          const entry = toolMap.get(idx) || {
            id: String(tc.id || `tc_${idx}_${crypto.randomUUID().slice(0, 8)}`),
            name: '',
            args: '',
          };
          if (tc.id) entry.id = String(tc.id);
          if (tc.function?.name) entry.name += String(tc.function.name);
          if (tc.function?.arguments) entry.args += String(tc.function.arguments);
          toolMap.set(idx, entry);
        }
      }
      await flushBuffers(false);
    };

    while (true) {
      if (ctrl.abortController.signal.aborted) break;
      const { done, value } = await reader.read();
      if (done) break;
      lineBuf += decoder.decode(value, { stream: true });
      let nlIdx = lineBuf.indexOf('\n');
      while (nlIdx !== -1) {
        const line = lineBuf.slice(0, nlIdx);
        lineBuf = lineBuf.slice(nlIdx + 1);
        await handleLine(line);
        nlIdx = lineBuf.indexOf('\n');
      }
    }
    lineBuf += decoder.decode();
    if (lineBuf.trim()) {
      await handleLine(lineBuf);
    }
    await flushBuffers(true);

    const toolCalls = Array.from(toolMap.entries())
      .sort((a, b) => a[0] - b[0])
      .map(([, entry]) => ({
        id: entry.id,
        type: 'function' as const,
        function: { name: entry.name, arguments: entry.args || '{}' },
      }));

    return { content: contentAll, reasoning: reasonAll, toolCalls, usage, finishReason };
  }

  private async executeCloudToolCall(params: {
    runId: string;
    userId: string;
    toolCall: { id: string; function: { name: string; arguments: string } };
    workspaceFiles: Map<string, string>;
    workspaceTreeLines: string[];
    pendingPatches: CloudPendingPatch[];
    generatedImages: CloudGeneratedImageRecord[];
    citations: CloudCitationRecord[];
    signal: AbortSignal;
  }): Promise<string> {
    const name = params.toolCall.function.name;
    let args: Record<string, any> = {};
    try {
      args = JSON.parse(params.toolCall.function.arguments || '{}');
    } catch {
      args = {};
    }

    await this.appendEvent(params.runId, 'tool_call_started', `Cloud tool: ${name}`, {
      tool_call_id: params.toolCall.id,
      tool: name,
      args,
    });

    try {
      if (name === 'list_workspace_files') {
        const prefix = String(args.prefix || '')
          .trim()
          .replace(/\\/g, '/')
          .replace(/^\.\//, '')
          .toLowerCase();
        const pattern = String(args.pattern || '').trim().toLowerCase();
        const limit = Math.min(500, Math.max(1, Number(args.limit || 200)));

        const allPaths = Array.from(
          new Set([...params.workspaceFiles.keys(), ...params.workspaceTreeLines]),
        ).sort((a, b) => a.localeCompare(b));
        const matched = allPaths.filter((p) => {
          const lower = p.toLowerCase();
          if (prefix && !lower.startsWith(prefix)) return false;
          if (pattern && !lower.includes(pattern)) return false;
          return true;
        });
        return JSON.stringify({
          ok: true,
          total_loaded_files: params.workspaceFiles.size,
          total_matched: matched.length,
          files: matched.slice(0, limit).map((p) => ({
            path: p,
            loaded: params.workspaceFiles.has(p),
            chars: params.workspaceFiles.get(p)?.length ?? 0,
          })),
        });
      }

      if (name === 'read_workspace_file') {
        const safePath = sanitizeCloudRelativePath(String(args.path || ''));
        if (!safePath) {
          throw new Error('Invalid relative file path');
        }
        let resolvedPath = safePath;
        let content = params.workspaceFiles.get(safePath);
        if (content === undefined) {
          const lowerTarget = safePath.toLowerCase();
          for (const [k, v] of params.workspaceFiles.entries()) {
            if (k.toLowerCase() === lowerTarget || k.toLowerCase().endsWith(`/${lowerTarget}`)) {
              resolvedPath = k;
              content = v;
              break;
            }
          }
        }
        if (content === undefined) {
          throw new Error(`File "${safePath}" is not loaded in workspace context`);
        }
        const lines = content.split(/\r?\n/);
        const startLine = Math.max(1, Number(args.start_line || 1));
        const requestedEnd = Number(args.end_line || startLine + 299);
        const endLine = Math.min(lines.length, Math.max(startLine, Math.min(startLine + 399, requestedEnd)));
        const slice = lines.slice(startLine - 1, endLine);
        const formatted = slice
          .map((line, i) => `${startLine + i} | ${line}`)
          .join('\n')
          .slice(0, 28_000);
        return JSON.stringify({
          ok: true,
          path: resolvedPath,
          total_lines: lines.length,
          start_line: startLine,
          end_line: endLine,
          has_more: endLine < lines.length,
          content: formatted,
        });
      }

      if (name === 'grep_workspace') {
        const query = String(args.query || '').trim();
        if (!query) throw new Error('query is required');
        const isRegex = Boolean(args.is_regex);
        const pathPrefix = String(args.path_prefix || '')
          .trim()
          .replace(/\\/g, '/')
          .replace(/^\.\//, '')
          .toLowerCase();
        const maxMatches = Math.min(120, Math.max(1, Number(args.max_matches || 40)));
        const matcher = isRegex ? new RegExp(query, 'i') : null;
        const lowerQ = query.toLowerCase();
        const matches: Array<{ path: string; line: number; text: string }> = [];

        for (const [filePath, body] of params.workspaceFiles.entries()) {
          if (pathPrefix && !filePath.toLowerCase().startsWith(pathPrefix)) continue;
          const lines = body.split(/\r?\n/);
          for (let i = 0; i < lines.length; i++) {
            const lineText = lines[i];
            const hit = matcher ? matcher.test(lineText) : lineText.toLowerCase().includes(lowerQ);
            if (hit) {
              matches.push({
                path: filePath,
                line: i + 1,
                text: lineText.trim().slice(0, 240),
              });
              if (matches.length >= maxMatches) break;
            }
          }
          if (matches.length >= maxMatches) break;
        }
        return JSON.stringify({
          ok: true,
          query,
          searched_files: params.workspaceFiles.size,
          match_count: matches.length,
          matches,
        });
      }

      if (name === 'propose_file_patch') {
        const safePath = sanitizeCloudRelativePath(String(args.path || ''));
        if (!safePath) {
          throw new Error('Invalid relative file path');
        }
        const action = args.action === 'delete' ? 'delete' : 'upsert';
        const content = action === 'upsert' ? String(args.content ?? '') : undefined;
        const summary = String(args.summary || `Update ${safePath}`);
        if (action === 'delete') {
          params.workspaceFiles.delete(safePath);
        } else {
          params.workspaceFiles.set(safePath, content ?? '');
        }
        const patch: CloudPendingPatch = {
          id: `cpatch_${crypto.randomUUID().slice(0, 12)}`,
          path: safePath,
          action,
          content,
          unified_diff: buildCompactDiff(safePath, content || '', action),
          summary,
          status: 'pending',
          created_at: new Date().toISOString(),
        };
        params.pendingPatches.push(patch);
        await this.appendEvent(params.runId, 'file_patch', `Proposed cloud patch: ${safePath}`, {
          patch,
        });
        await this.db.query(
          `UPDATE runs SET pending_patches_json = $2, updated_at = NOW() WHERE id = $1`,
          [params.runId, JSON.stringify(params.pendingPatches)],
        );
        return JSON.stringify({ ok: true, queued_patch_id: patch.id, path: safePath });
      }

      if (name === 'generate_image') {
        const prompt = String(args.prompt || '').trim();
        if (!prompt) throw new Error('Image prompt is required');
        const account = await getAccountQuotaStatus(this.db, params.userId);
        const n = Math.min(2, Math.max(1, Number(args.n || 1)));
        if (
          !account.is_unlimited &&
          account.daily_image_limit !== null &&
          account.images_used_today + n > account.daily_image_limit
        ) {
          throw new Error('Daily image generation quota reached');
        }
        const imgs = await this.runCloudImageGeneration({
          runId: params.runId,
          userId: params.userId,
          prompt,
          n,
          generatedImages: params.generatedImages,
          signal: params.signal,
        });
        return JSON.stringify({ ok: true, count: imgs.length, model: imgs[0]?.model || DEFAULT_IMAGE_MODEL });
      }

      if (name === 'web_fetch') {
        const url = await assertSafePublicUrl(String(args.url || ''), this.customFetchUsed);
        const resp = await this.fetchFn(url.toString(), {
          method: 'GET',
          headers: { 'User-Agent': 'GeminiBotsCloud/1.0.7' },
          signal: params.signal,
        });
        const raw = await resp.text();
        const plain = raw
          .replace(/<script[\s\S]*?<\/script>/gi, ' ')
          .replace(/<style[\s\S]*?<\/style>/gi, ' ')
          .replace(/<[^>]+>/g, ' ')
          .replace(/\s+/g, ' ')
          .trim()
          .slice(0, 6000);
        const cit: CloudCitationRecord = {
          title: url.hostname,
          canonical_url: url.toString(),
          snippet: plain.slice(0, 220),
        };
        params.citations.push(cit);
        await this.appendEvent(params.runId, 'web_search_results', `Fetched ${url.hostname}`, {
          citations: [cit],
        });
        return JSON.stringify({ ok: resp.ok, status: resp.status, url: url.toString(), excerpt: plain });
      }

      if (name === 'verify_cloud_workspace') {
        const paths = Array.isArray(args.paths) ? args.paths.map((v: any) => String(v)) : undefined;
        const checks = Array.isArray(args.checks) ? args.checks.map((v: any) => String(v)) : undefined;
        const result = await runCloudWorkspaceVerify(params.workspaceFiles, { paths, checks });
        await this.appendEvent(
          params.runId,
          'cloud_workspace_verified',
          `Verified ${result.checked_files.length} file(s): ${result.ok ? 'passed' : `${result.errors.length} error(s)`}`,
          result,
        );
        return JSON.stringify(result);
      }

      return JSON.stringify({ error: `Unsupported cloud tool: ${name}` });
    } catch (err: any) {
      const msg = String(err?.message || err || 'Tool execution failed');
      await this.appendEvent(params.runId, 'tool_call_failed', `${name}: ${msg}`, {
        tool_call_id: params.toolCall.id,
        tool: name,
        error: msg,
      });
      return JSON.stringify({ ok: false, error: msg });
    }
  }

  async cancelRun(userId: string, runId: string): Promise<{ ok: boolean; status: string } | null> {
    const res = await this.db.query<{ id: string; status: string }>(
      `SELECT id, status FROM runs WHERE id = $1 AND user_id = $2 LIMIT 1`,
      [runId, userId],
    );
    if (res.rows.length === 0) return null;
    const row = res.rows[0];
    if (isTerminalRunStatus(row.status)) {
      return { ok: true, status: row.status };
    }
    const active = this.activeRuns.get(runId);
    if (active) {
      active.abortController.abort();
    } else {
      await this.appendEventDirect(runId, 'run_canceled', 'Cloud run canceled by operator', {
        cloud_run: true,
      });
      await this.db.query(
        `UPDATE runs SET status = 'canceled', ended_at = NOW(), updated_at = NOW() WHERE id = $1`,
        [runId],
      );
    }
    return { ok: true, status: 'canceled' };
  }

  async listRuns(userId: string, conversationId?: string): Promise<Array<Record<string, any>>> {
    const res = conversationId
      ? await this.db.query<any>(
          `SELECT * FROM runs WHERE user_id = $1 AND conversation_id = $2 ORDER BY created_at DESC LIMIT 50`,
          [userId, conversationId],
        )
      : await this.db.query<any>(
          `SELECT * FROM runs WHERE user_id = $1 ORDER BY created_at DESC LIMIT 50`,
          [userId],
        );
    return res.rows.map((r) => this.formatRunRow(r));
  }

  async getRunDetail(userId: string, runId: string): Promise<Record<string, any> | null> {
    const res = await this.db.query<any>(
      `SELECT * FROM runs WHERE id = $1 AND user_id = $2 LIMIT 1`,
      [runId, userId],
    );
    if (res.rows.length === 0) return null;
    return this.formatRunRow(res.rows[0]);
  }

  async syncRuns(params: {
    userId: string;
    runId?: string;
    conversationId?: string;
    afterSeq?: number;
  }): Promise<Record<string, any>> {
    const afterSeq = Math.max(0, Number(params.afterSeq || 0));
    if (params.runId) {
      const runRes = await this.db.query<any>(
        `SELECT * FROM runs WHERE id = $1 AND user_id = $2 LIMIT 1`,
        [params.runId, params.userId],
      );
      if (runRes.rows.length === 0) {
        return { found: false, run: null, events: [], messages: [] };
      }
      const run = this.formatRunRow(runRes.rows[0]);
      const evRes = await this.db.query<any>(
        `SELECT run_id, seq, kind, summary, payload_json, created_at
         FROM run_events WHERE run_id = $1 AND seq > $2 ORDER BY seq ASC`,
        [params.runId, afterSeq],
      );
      const msgRes = run.conversation_id
        ? await this.db.query<any>(
            `SELECT * FROM messages WHERE conversation_id = $1 AND user_id = $2 ORDER BY created_at ASC`,
            [run.conversation_id, params.userId],
          )
        : { rows: [] };
      return {
        found: true,
        run,
        events: evRes.rows.map((e) => this.formatEventRow(e)),
        messages: msgRes.rows.map((m) => this.formatMessageRow(m)),
      };
    }

    if (params.conversationId) {
      const runsRes = await this.db.query<any>(
        `SELECT * FROM runs WHERE user_id = $1 AND conversation_id = $2 ORDER BY created_at DESC LIMIT 20`,
        [params.userId, params.conversationId],
      );
      const msgRes = await this.db.query<any>(
        `SELECT * FROM messages WHERE conversation_id = $1 AND user_id = $2 ORDER BY created_at ASC`,
        [params.conversationId, params.userId],
      );
      const latestRun = runsRes.rows[0] ? this.formatRunRow(runsRes.rows[0]) : null;
      const latestEvents = latestRun
        ? (
            await this.db.query<any>(
              `SELECT run_id, seq, kind, summary, payload_json, created_at
               FROM run_events WHERE run_id = $1 AND seq > $2 ORDER BY seq ASC`,
              [latestRun.id, afterSeq],
            )
          ).rows.map((e) => this.formatEventRow(e))
        : [];
      return {
        conversation_id: params.conversationId,
        runs: runsRes.rows.map((r) => this.formatRunRow(r)),
        latest_run: latestRun,
        events: latestEvents,
        messages: msgRes.rows.map((m) => this.formatMessageRow(m)),
      };
    }

    const runsRes = await this.db.query<any>(
      `SELECT * FROM runs WHERE user_id = $1 ORDER BY updated_at DESC LIMIT 30`,
      [params.userId],
    );
    return {
      runs: runsRes.rows.map((r) => this.formatRunRow(r)),
    };
  }

  async ackPatch(
    userId: string,
    runId: string,
    patchId: string,
    status: 'applied' | 'rejected',
  ): Promise<CloudPendingPatch[] | null> {
    const res = await this.db.query<{ pending_patches_json: any }>(
      `SELECT pending_patches_json FROM runs WHERE id = $1 AND user_id = $2 LIMIT 1`,
      [runId, userId],
    );
    if (res.rows.length === 0) return null;
    const patches = parseJsonColumn<CloudPendingPatch[]>(res.rows[0].pending_patches_json, []);
    let updated = false;
    const next = patches.map((p) => {
      if (p.id === patchId) {
        updated = true;
        return { ...p, status };
      }
      return p;
    });
    if (updated) {
      await this.db.query(
        `UPDATE runs SET pending_patches_json = $2, updated_at = NOW() WHERE id = $1`,
        [runId, JSON.stringify(next)],
      );
    }
    return next;
  }

  /**
   * Streams missed events (`seq > afterSeq`) from Postgres followed seamlessly
   * by live background events without gaps or duplicates. Closing the client
   * HTTP response only removes this SSE listener and NEVER cancels the cloud run.
   */
  async subscribeSse(params: {
    userId: string;
    runId: string;
    afterSeq: number;
    writeChunk: (chunk: string) => void;
    endResponse: () => void;
    onCloseRegister: (cb: () => void) => void;
  }): Promise<boolean> {
    const runRes = await this.db.query<{ id: string; status: string }>(
      `SELECT id, status FROM runs WHERE id = $1 AND user_id = $2 LIMIT 1`,
      [params.runId, params.userId],
    );
    if (runRes.rows.length === 0) {
      return false;
    }

    const emitter = this.getOrCreateEmitter(params.runId);
    let closed = false;
    let highestSentSeq = Math.max(0, params.afterSeq);
    let dbReplayFinished = false;
    const preReplayBuffer: CloudRunEventRecord[] = [];
    let keepaliveTimer: ReturnType<typeof setInterval> | null = null;

    const cleanup = () => {
      if (closed) return;
      closed = true;
      emitter.off('event', onLiveEvent);
      emitter.off('close', onEmitterClose);
      if (keepaliveTimer) {
        clearInterval(keepaliveTimer);
        keepaliveTimer = null;
      }
    };

    const sendEvent = (ev: CloudRunEventRecord) => {
      if (closed || ev.seq <= highestSentSeq) return;
      highestSentSeq = ev.seq;
      const wire = {
        run_id: ev.run_id,
        seq: ev.seq,
        kind: ev.kind,
        summary: ev.summary,
        payload: parseJsonColumn(ev.payload_json, {}),
        timestamp: ev.created_at,
      };
      params.writeChunk(`id: ${ev.seq}\ndata: ${JSON.stringify(wire)}\n\n`);
      if (ev.kind === 'run_completed' || ev.kind === 'run_failed' || ev.kind === 'run_canceled') {
        cleanup();
        params.endResponse();
      }
    };

    const onLiveEvent = (ev: CloudRunEventRecord) => {
      if (closed) return;
      if (!dbReplayFinished) {
        preReplayBuffer.push(ev);
        return;
      }
      sendEvent(ev);
    };

    const onEmitterClose = () => {
      if (!closed && dbReplayFinished) {
        cleanup();
        params.endResponse();
      }
    };

    params.onCloseRegister(cleanup);
    emitter.on('event', onLiveEvent);
    emitter.on('close', onEmitterClose);

    const dbEvents = await this.db.query<any>(
      `SELECT run_id, seq, kind, summary, payload_json, created_at
       FROM run_events WHERE run_id = $1 AND seq > $2 ORDER BY seq ASC`,
      [params.runId, params.afterSeq],
    );

    for (const row of dbEvents.rows) {
      sendEvent(this.formatEventRow(row));
      if (closed) return true;
    }

    dbReplayFinished = true;
    for (const buffered of preReplayBuffer) {
      sendEvent(buffered);
      if (closed) return true;
    }

    const latestRun = await this.db.query<{ status: string }>(
      `SELECT status FROM runs WHERE id = $1 LIMIT 1`,
      [params.runId],
    );
    const stillActive =
      this.activeRuns.has(params.runId) ||
      (latestRun.rows[0] && !isTerminalRunStatus(latestRun.rows[0].status));
    if (!stillActive) {
      cleanup();
      params.endResponse();
      return true;
    }

    keepaliveTimer = setInterval(() => {
      if (!closed) {
        params.writeChunk(': keepalive\n\n');
      }
    }, 15_000);
    if (typeof keepaliveTimer.unref === 'function') {
      keepaliveTimer.unref();
    }

    return true;
  }

  private formatEventRow(row: any): CloudRunEventRecord {
    return {
      run_id: String(row.run_id),
      seq: Number(row.seq),
      kind: String(row.kind),
      summary: String(row.summary || ''),
      payload_json: parseJsonColumn(row.payload_json, {}),
      created_at:
        row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at || ''),
    };
  }

  private formatMessageRow(row: any): Record<string, any> {
    return {
      id: String(row.id),
      conversation_id: String(row.conversation_id),
      role: String(row.role),
      content: String(row.content || ''),
      run_id: row.run_id ? String(row.run_id) : null,
      model_id: row.model_id ? String(row.model_id) : null,
      reasoning_summary: row.reasoning_summary ? String(row.reasoning_summary) : null,
      generated_images: parseJsonColumn(row.generated_images_json, []),
      citations: parseJsonColumn(row.citations_json, []),
      created_at:
        row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at || ''),
    };
  }

  private formatRunRow(row: any): Record<string, any> {
    return {
      id: String(row.id),
      user_id: String(row.user_id),
      conversation_id: row.conversation_id ? String(row.conversation_id) : null,
      idempotency_key: String(row.idempotency_key || ''),
      model_id: String(row.model_id || ''),
      bot_id: row.bot_id ? String(row.bot_id) : null,
      execution_mode: String(row.execution_mode || 'execute'),
      reasoning_effort: String(row.reasoning_effort || 'low'),
      status: String(row.status || 'running'),
      last_seq: Number(row.last_seq || 0),
      final_text: row.final_text ? String(row.final_text) : null,
      reasoning_summary: row.reasoning_summary ? String(row.reasoning_summary) : null,
      pending_patches: parseJsonColumn<CloudPendingPatch[]>(row.pending_patches_json, []),
      generated_images: parseJsonColumn<CloudGeneratedImageRecord[]>(row.generated_images_json, []),
      citations: parseJsonColumn<CloudCitationRecord[]>(row.citations_json, []),
      error_message: row.error_message ? String(row.error_message) : null,
      created_at:
        row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at || ''),
      updated_at:
        row.updated_at instanceof Date ? row.updated_at.toISOString() : String(row.updated_at || ''),
      ended_at: row.ended_at
        ? row.ended_at instanceof Date
          ? row.ended_at.toISOString()
          : String(row.ended_at)
        : null,
    };
  }
}

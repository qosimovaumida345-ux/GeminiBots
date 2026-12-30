import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright';
import { getFreePort } from './ports.ts';
import { installTauriAndAudioMock } from './tauri-mock.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const MONOREPO_ROOT = path.resolve(__dirname, '..', '..', '..');

export function findBrowserExe(): string | undefined {
  const candidates = [
    process.env.GEMINI_BOTS_E2E_BROWSER_EXE,
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  ].filter((p): p is string => Boolean(p));
  return candidates.find((p) => fs.existsSync(p));
}

export function selectRuntimeExe(rootDir = MONOREPO_ROOT): string {
  const releaseExe = path.join(rootDir, 'services', 'runtime', 'target', 'release', 'gemini-bots-runtime.exe');
  const debugExe = path.join(rootDir, 'services', 'runtime', 'target', 'debug', 'gemini-bots-runtime.exe');
  const hasRelease = fs.existsSync(releaseExe);
  const hasDebug = fs.existsSync(debugExe);

  if (hasRelease && hasDebug) {
    return fs.statSync(releaseExe).mtimeMs >= fs.statSync(debugExe).mtimeMs ? releaseExe : debugExe;
  }
  if (hasRelease) return releaseExe;
  if (hasDebug) return debugExe;
  throw new Error('Runtime binary not found; compile services/runtime first.');
}

function resolveViteCli(rootDir = MONOREPO_ROOT): string {
  const desktopVite = path.join(rootDir, 'apps', 'desktop', 'node_modules', 'vite', 'bin', 'vite.js');
  if (fs.existsSync(desktopVite)) return desktopVite;
  const rootVite = path.join(rootDir, 'node_modules', 'vite', 'bin', 'vite.js');
  if (fs.existsSync(rootVite)) return rootVite;
  const req = createRequire(import.meta.url);
  return req.resolve('vite/bin/vite.js');
}

function killProcessTree(proc: ChildProcess | undefined): void {
  if (!proc || !proc.pid) return;
  const pid = proc.pid;
  if (process.platform === 'win32') {
    try {
      spawnSync('taskkill', ['/F', '/T', '/PID', String(pid)], {
        windowsHide: true,
        stdio: 'ignore',
      });
    } catch {}
  }
  try {
    proc.kill('SIGKILL');
  } catch {}
}

async function waitForHealth(
  url: string,
  timeoutMs = 25000,
  proc?: ChildProcess,
  procLogs?: () => string,
): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (proc && proc.exitCode !== null) {
      const logs = procLogs ? procLogs() : '';
      throw new Error(`Process exited prematurely (${proc.exitCode}) before ${url} was ready.\n${logs}`);
    }
    try {
      const r = await fetch(url);
      if (r.ok) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 200));
  }
  const logs = procLogs ? procLogs() : '';
  throw new Error(`Health timeout (${timeoutMs}ms): ${url}${logs ? `\nLogs:\n${logs}` : ''}`);
}

export interface ApiResponse<T = any> {
  status: number;
  ok: boolean;
  json: T;
  text: string;
}

export interface SseEventRecord {
  event: string;
  data: any;
  raw: string;
}

export interface SseHandle {
  events: SseEventRecord[];
  waitFor: (predicate: (ev: SseEventRecord) => boolean, timeoutMs?: number) => Promise<SseEventRecord>;
  close: () => void;
}

export interface WsMessageRecord {
  raw: string;
  json: any;
  timestamp: number;
}

export interface WsHandle {
  ws: WebSocket;
  messages: WsMessageRecord[];
  send: (data: string) => void;
  sendJson: (payload: unknown) => void;
  waitForMessage: (
    predicate: (msg: WsMessageRecord) => boolean,
    timeoutMs?: number,
  ) => Promise<WsMessageRecord>;
  close: () => Promise<void>;
}

export interface OpenPageOptions {
  urlPath?: string;
  viewport?: { width: number; height: number };
  deviceScaleFactor?: number;
  navigate?: boolean;
  waitForSelector?: string | false;
  dismissOnboarding?: boolean;
  tauriMock?: boolean | { customCaptureDataUrl?: string };
}

export interface ManagedPage {
  page: Page;
  context: BrowserContext;
  consoleErrors: string[];
  pageErrors: string[];
  assertNoBrowserErrors: () => void;
  assertNoNativeSelect: () => Promise<void>;
  close: () => Promise<void>;
}

export interface RegisterMockLlmOptions {
  id?: string;
  name?: string;
  defaultModel?: string;
  apiKey?: string;
}

export interface StartIsolatedStackOptions {
  needVite?: boolean;
  runtimeToken?: string;
  initialCloudEmail?: string;
  isolateBrowserProfiles?: boolean;
}

export interface IsolatedStack {
  rootDir: string;
  runtimeExe: string;
  runtimePid?: number;
  runtimePort: number;
  runtimeUrl: string;
  runtimeToken: string;
  vitePort: number | null;
  viteUrl: string | null;
  cloudPort: number;
  cloudUrl: string;
  dataDir: string;
  api: <T = any>(reqPath: string, init?: RequestInit) => Promise<ApiResponse<T>>;
  openSse: (reqPath: string, opts?: { queryToken?: boolean }) => Promise<SseHandle>;
  openWs: (reqPath: string, opts?: { attachToken?: boolean }) => Promise<WsHandle>;
  openPage: (options?: OpenPageOptions) => Promise<ManagedPage>;
  registerMockLlm: (mockUrl: string, options?: RegisterMockLlmOptions) => Promise<ApiResponse<any>>;
  stop: () => Promise<void>;
}

export async function startIsolatedStack(
  options: StartIsolatedStackOptions = {},
): Promise<IsolatedStack> {
  const rootDir = MONOREPO_ROOT;
  const needVite = options.needVite ?? false;
  const runtimeToken = options.runtimeToken ?? `e2e-token-${crypto.randomBytes(6).toString('hex')}`;
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'geminibots-e2e-data-'));

  const CLOUD_PLANS = [
    { code: 'basic', name: 'Basic', price_label: 'Tekin', price_uzs: 0, daily_token_limit: 5_000_000, multiplier_label: '5M tokens/day' },
    { code: 'pro', name: 'Pro', price_label: '20k UZS / mo', price_uzs: 20_000, daily_token_limit: 25_000_000, multiplier_label: '25M tokens/day (1x)' },
    { code: 'max', name: 'Max', price_label: '100k UZS / mo', price_uzs: 100_000, daily_token_limit: 125_000_000, multiplier_label: '125M tokens/day (5x Pro)' },
    { code: 'ultra', name: 'Ultra', price_label: '200k UZS / mo', price_uzs: 200_000, daily_token_limit: 500_000_000, multiplier_label: '500M tokens/day (20x Pro)' },
  ];

  const cloudState = {
    currentEmail: options.initialCloudEmail ?? 'user@gmail.com',
    accounts: new Map<string, {
      signed_in: boolean;
      email: string;
      display_name: string;
      is_admin: boolean;
      is_unlimited: boolean;
      plan_code: string;
      tokens_used_today: number;
      plan_expires_at: string | null;
    }>([
      ['user@gmail.com', {
        signed_in: true,
        email: 'user@gmail.com',
        display_name: 'Regular Tester',
        is_admin: false,
        is_unlimited: false,
        plan_code: 'basic',
        tokens_used_today: 1_200_000,
        plan_expires_at: null,
      }],
      ['admin@gmail.com', {
        signed_in: true,
        email: 'admin@gmail.com',
        display_name: 'Studio Admin',
        is_admin: true,
        is_unlimited: true,
        plan_code: 'ultra',
        tokens_used_today: 42_000,
        plan_expires_at: null,
      }],
    ]),
    codes: [] as Array<{
      id: string;
      code: string;
      code_preview: string;
      plan_code: string;
      duration_days: number;
      target_email: string | null;
      redeemed_by_email: string | null;
      redeemed_at: string | null;
      created_at: string;
    }>,
  };

  let cloudUrl = '';
  const buildAccountPayload = (email = cloudState.currentEmail) => {
    const acc = cloudState.accounts.get(email) ?? {
      signed_in: true,
      email,
      display_name: email.split('@')[0],
      is_admin: false,
      is_unlimited: false,
      plan_code: 'basic',
      tokens_used_today: 0,
      plan_expires_at: null,
    };
    const plan = CLOUD_PLANS.find((p) => p.code === acc.plan_code) ?? CLOUD_PLANS[0];
    const limit = acc.is_unlimited ? null : plan.daily_token_limit;
    const percent_used = limit && limit > 0 ? Number(((acc.tokens_used_today / limit) * 100).toFixed(2)) : 0;
    return {
      signed_in: acc.signed_in,
      email: acc.email,
      display_name: acc.display_name,
      is_admin: acc.is_admin,
      is_unlimited: acc.is_unlimited,
      plan_code: plan.code,
      plan_name: plan.name,
      price_uzs: plan.price_uzs,
      tokens_used_today: acc.tokens_used_today,
      daily_token_limit: limit,
      percent_used,
      plan_expires_at: acc.plan_expires_at,
      cloud_url: cloudUrl,
      plans: CLOUD_PLANS,
    };
  };

  const handleCloudAction = (method: string, urlPath: string, body: any): { status: number; json: any } => {
    const cleanPath = urlPath.split('?')[0];
    if (method === 'GET' && (cleanPath === '/healthz' || cleanPath === '/readyz')) {
      return { status: 200, json: { ok: true, ready: true } };
    }
    if (method === 'GET' && (cleanPath === '/api/cloud/account' || cleanPath === '/v1/account' || cleanPath === '/v1/billing/account')) {
      return { status: 200, json: buildAccountPayload(cloudState.currentEmail) };
    }
    if (method === 'POST' && (cleanPath === '/api/cloud/redeem' || cleanPath === '/v1/billing/redeem' || cleanPath === '/v1/redeem')) {
      const code = String(body?.code || '').trim();
      const entry = cloudState.codes.find((c) => c.code === code);
      if (!entry) return { status: 404, json: { error: 'Activation code not found.' } };
      if (entry.redeemed_by_email) return { status: 409, json: { error: 'Activation code was already redeemed.' } };
      if (entry.target_email && entry.target_email.toLowerCase() !== cloudState.currentEmail.toLowerCase()) {
        return { status: 403, json: { error: 'This activation code is locked to another Gmail.' } };
      }
      entry.redeemed_by_email = cloudState.currentEmail;
      entry.redeemed_at = new Date().toISOString();
      const acc = cloudState.accounts.get(cloudState.currentEmail);
      if (acc) {
        acc.plan_code = entry.plan_code;
        acc.plan_expires_at = new Date(Date.now() + entry.duration_days * 86400_000).toISOString();
      }
      return { status: 200, json: { ok: true, account: buildAccountPayload(cloudState.currentEmail) } };
    }
    if (method === 'POST' && (cleanPath === '/api/cloud/admin/grant-plan' || cleanPath === '/v1/admin/grant-plan')) {
      const curr = cloudState.accounts.get(cloudState.currentEmail);
      if (!curr?.is_admin) return { status: 403, json: { error: 'Admin role required.' } };
      const email = String(body?.email || '').trim().toLowerCase();
      const planCode = String(body?.plan_code || 'pro');
      const days = Number(body?.duration_days || 30);
      if (!email) return { status: 400, json: { error: 'Email required' } };
      const existing = cloudState.accounts.get(email) ?? {
        signed_in: true,
        email,
        display_name: email.split('@')[0],
        is_admin: false,
        is_unlimited: false,
        plan_code: planCode,
        tokens_used_today: 0,
        plan_expires_at: null,
      };
      existing.plan_code = planCode;
      existing.plan_expires_at = new Date(Date.now() + days * 86400_000).toISOString();
      cloudState.accounts.set(email, existing);
      return { status: 200, json: { ok: true, email, plan_code: planCode, status: 'granted' } };
    }
    if (method === 'POST' && (cleanPath === '/api/cloud/admin/codes' || cleanPath === '/v1/admin/codes')) {
      const curr = cloudState.accounts.get(cloudState.currentEmail);
      if (!curr?.is_admin) return { status: 403, json: { error: 'Admin role required.' } };
      const planCode = String(body?.plan_code || 'pro');
      const days = Number(body?.duration_days || 30);
      const targetEmail = body?.target_email ? String(body.target_email).trim() : null;
      const rawCode = `GB-${planCode.toUpperCase()}-${crypto.randomBytes(4).toString('hex').toUpperCase()}`;
      const record = {
        id: `code_${crypto.randomUUID()}`,
        code: rawCode,
        code_preview: `${rawCode.slice(0, 10)}...${rawCode.slice(-3)}`,
        plan_code: planCode,
        duration_days: days,
        target_email: targetEmail || null,
        redeemed_by_email: null,
        redeemed_at: null,
        created_at: new Date().toISOString(),
      };
      cloudState.codes.unshift(record);
      return {
        status: 200,
        json: {
          ok: true,
          code: record.code,
          code_preview: record.code_preview,
          plan_code: record.plan_code,
          duration_days: record.duration_days,
          target_email: record.target_email,
        },
      };
    }
    if (method === 'GET' && (cleanPath === '/api/cloud/admin/codes' || cleanPath === '/v1/admin/codes')) {
      const curr = cloudState.accounts.get(cloudState.currentEmail);
      if (!curr?.is_admin) return { status: 403, json: { error: 'Admin role required.' } };
      return {
        status: 200,
        json: {
          codes: cloudState.codes.map(({ code: _secret, ...rest }) => rest),
        },
      };
    }
    return { status: 404, json: { error: `Unknown mock cloud endpoint: ${method} ${cleanPath}` } };
  };

  const cloudMockServer = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
    req.on('end', () => {
      let parsed: any = {};
      const raw = Buffer.concat(chunks).toString('utf8');
      if (raw) {
        try {
          parsed = JSON.parse(raw);
        } catch {}
      }
      const out = handleCloudAction(req.method || 'GET', req.url || '/', parsed);
      res.writeHead(out.status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(out.json));
    });
  });

  await new Promise<void>((resolve) => {
    cloudMockServer.listen(0, '127.0.0.1', () => resolve());
  });
  const cloudAddr = cloudMockServer.address();
  if (!cloudAddr || typeof cloudAddr === 'string') {
    throw new Error('Failed to bind cloudMockServer');
  }
  const cloudPort = cloudAddr.port;
  cloudUrl = `http://127.0.0.1:${cloudPort}`;

  const runtimeExe = selectRuntimeExe(rootDir);
  const runtimePort = await getFreePort('127.0.0.1');
  const runtimeUrl = `http://127.0.0.1:${runtimePort}`;

  const runtimeLogs: string[] = [];
  const runtimeProc = spawn(runtimeExe, [], {
    env: {
      ...process.env,
      GEMINI_BOTS_RUNTIME_PORT: String(runtimePort),
      GEMINI_BOTS_RUNTIME_TOKEN: runtimeToken,
      GEMINI_BOTS_DATA_DIR: dataDir,
      GEMINI_BOTS_RUNTIME_DIR: path.join(rootDir, 'services', 'runtime'),
      GEMINI_BOTS_CLOUD_URL: cloudUrl,
      GEMINI_BOTS_PARENT_PID: String(process.pid),
      ...(options.isolateBrowserProfiles
        ? { GEMINI_BOTS_CHROME_USER_DATA_DIRS: `chrome=${path.join(dataDir, 'isolated-browser-profile')}` }
        : {}),
    },
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  runtimeProc.stdout?.on('data', (d) => {
    if (runtimeLogs.length < 200) runtimeLogs.push(String(d));
  });
  runtimeProc.stderr?.on('data', (d) => {
    if (runtimeLogs.length < 200) runtimeLogs.push(String(d));
  });

  let vitePort: number | null = null;
  let viteUrl: string | null = null;
  let viteProc: ChildProcess | undefined;
  let staticDistServer: http.Server | undefined;
  const viteLogs: string[] = [];

  const newestMtimeMs = (targetPath: string): number => {
    if (!fs.existsSync(targetPath)) return 0;
    const st = fs.statSync(targetPath);
    if (!st.isDirectory()) return st.mtimeMs;
    let latest = st.mtimeMs;
    for (const entry of fs.readdirSync(targetPath, { withFileTypes: true })) {
      if (entry.name === 'node_modules' || entry.name === 'dist') continue;
      const child = newestMtimeMs(path.join(targetPath, entry.name));
      if (child > latest) latest = child;
    }
    return latest;
  };

  const isDesktopDistFresh = (): string | null => {
    if (process.env.E2E_FORCE_VITE === '1') return null;
    const desktopDir = path.join(rootDir, 'apps', 'desktop');
    const distDir = path.join(desktopDir, 'dist');
    const distIndex = path.join(distDir, 'index.html');
    if (!fs.existsSync(distIndex)) return null;
    const distMtime = fs.statSync(distIndex).mtimeMs;
    const newestSrc = Math.max(
      newestMtimeMs(path.join(desktopDir, 'src')),
      newestMtimeMs(path.join(desktopDir, 'index.html')),
      newestMtimeMs(path.join(desktopDir, 'vite.config.ts')),
      newestMtimeMs(path.join(desktopDir, 'package.json')),
    );
    return distMtime >= newestSrc ? distDir : null;
  };

  const MIME_TYPES: Record<string, string> = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'application/javascript; charset=utf-8',
    '.mjs': 'application/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.webp': 'image/webp',
    '.ico': 'image/x-icon',
    '.woff': 'font/woff',
    '.woff2': 'font/woff2',
    '.ttf': 'font/ttf',
    '.wasm': 'application/wasm',
  };

  let browser: Browser | null = null;
  const openContexts = new Set<BrowserContext>();
  const openAbortControllers = new Set<AbortController>();
  const openSockets = new Set<WebSocket>();

  const stop = async () => {
    for (const ac of Array.from(openAbortControllers)) {
      try {
        ac.abort();
      } catch {}
    }
    openAbortControllers.clear();

    for (const ws of Array.from(openSockets)) {
      try {
        ws.close();
      } catch {}
    }
    openSockets.clear();

    for (const ctx of Array.from(openContexts)) {
      try {
        await ctx.close();
      } catch {}
    }
    openContexts.clear();

    if (browser) {
      try {
        await browser.close();
      } catch {}
      browser = null;
    }

    killProcessTree(viteProc);
    if (staticDistServer) {
      await new Promise<void>((resolve) => {
        try {
          staticDistServer?.close(() => resolve());
        } catch {
          resolve();
        }
      });
      staticDistServer = undefined;
    }
    killProcessTree(runtimeProc);

    await new Promise<void>((resolve) => {
      try {
        cloudMockServer.close(() => resolve());
      } catch {
        resolve();
      }
    });

    await new Promise((r) => setTimeout(r, 250));
    try {
      fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch {}
  };

  try {
    await waitForHealth(`${runtimeUrl}/healthz`, 25000, runtimeProc, () => runtimeLogs.join(''));

    if (needVite) {
      vitePort = await getFreePort('127.0.0.1');
      viteUrl = `http://127.0.0.1:${vitePort}`;
      const freshDistDir = isDesktopDistFresh();
      if (freshDistDir) {
        const distRootResolved = path.resolve(freshDistDir);
        const runtimeBootstrapScript = `<script>window.__GEMINI_BOTS_RUNTIME__=${JSON.stringify({ baseUrl: runtimeUrl, token: runtimeToken })};</script>`;
        staticDistServer = http.createServer((req, res) => {
          const urlPath = (req.url || '/').split('?')[0] || '/';
          let relPath = decodeURIComponent(urlPath).replace(/^\/+/, '');
          if (!relPath) relPath = 'index.html';
          let candidate = path.resolve(distRootResolved, relPath);
          if (!candidate.startsWith(distRootResolved) || !fs.existsSync(candidate) || fs.statSync(candidate).isDirectory()) {
            candidate = path.join(distRootResolved, 'index.html');
          }
          const ext = path.extname(candidate).toLowerCase();
          if (ext === '.html') {
            let html = fs.readFileSync(candidate, 'utf8');
            if (/<head>/i.test(html)) {
              html = html.replace(/<head>/i, (m) => `${m}\n    ${runtimeBootstrapScript}`);
            } else {
              html = `${runtimeBootstrapScript}\n${html}`;
            }
            res.writeHead(200, {
              'Content-Type': 'text/html; charset=utf-8',
              'Cache-Control': 'no-store',
            });
            res.end(html);
            return;
          }
          res.writeHead(200, {
            'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
            'Cache-Control': 'public, max-age=60',
          });
          fs.createReadStream(candidate).pipe(res);
        });
        await new Promise<void>((resolve, reject) => {
          staticDistServer!.once('error', reject);
          staticDistServer!.listen(vitePort!, '127.0.0.1', () => resolve());
        });
      } else {
        const viteCli = resolveViteCli(rootDir);
        const viteConfigPath = path.join(__dirname, 'vite.e2e.config.mjs');

        viteProc = spawn(
          process.execPath,
          [viteCli, '--config', viteConfigPath, '--host', '127.0.0.1', '--port', String(vitePort), '--strictPort'],
          {
            cwd: path.join(rootDir, 'apps', 'desktop'),
            env: {
              ...process.env,
              VITE_RUNTIME_URL: runtimeUrl,
              VITE_RUNTIME_TOKEN: runtimeToken,
            },
            windowsHide: true,
            stdio: ['ignore', 'pipe', 'pipe'],
          },
        );
        viteProc.stdout?.on('data', (d) => {
          if (viteLogs.length < 200) viteLogs.push(String(d));
        });
        viteProc.stderr?.on('data', (d) => {
          if (viteLogs.length < 200) viteLogs.push(String(d));
        });

        await waitForHealth(viteUrl, 45000, viteProc, () => viteLogs.join(''));
        // Pre-warm Vite bundle compilation so first Playwright page.goto does not absorb cold transform latency
        await Promise.all([
          fetch(`${viteUrl}/`).catch(() => {}),
          fetch(`${viteUrl}/src/main.tsx`).catch(() => {}),
          fetch(`${viteUrl}/src/App.tsx`).catch(() => {}),
          fetch(`${viteUrl}/src/lib/runtime.ts`).catch(() => {}),
          fetch(`${viteUrl}/src/components/PetCompanion.tsx`).catch(() => {}),
        ]);
      }
    }
  } catch (err) {
    await stop();
    throw err;
  }

  const api = async <T = any>(reqPath: string, init: RequestInit = {}): Promise<ApiResponse<T>> => {
    const isFormData = typeof FormData !== 'undefined' && init.body instanceof FormData;
    const headers: Record<string, string> = {
      ...(isFormData ? {} : { 'Content-Type': 'application/json' }),
      Authorization: `Bearer ${runtimeToken}`,
      ...((init.headers as Record<string, string> | undefined) ?? {}),
    };
    const r = await fetch(`${runtimeUrl}${reqPath}`, { ...init, headers });
    const text = await r.text();
    let json: any = {};
    if (text) {
      try {
        json = JSON.parse(text);
      } catch {
        json = { raw: text };
      }
    }
    return { status: r.status, ok: r.ok, json: json as T, text };
  };

  const openSse = async (
    reqPath: string,
    opts: { queryToken?: boolean } = {},
  ): Promise<SseHandle> => {
    const ac = new AbortController();
    openAbortControllers.add(ac);

    let fullUrl = `${runtimeUrl}${reqPath}`;
    const headers: Record<string, string> = {};
    if (opts.queryToken) {
      const sep = fullUrl.includes('?') ? '&' : '?';
      fullUrl = `${fullUrl}${sep}token=${encodeURIComponent(runtimeToken)}`;
    } else {
      headers.Authorization = `Bearer ${runtimeToken}`;
    }

    const resp = await fetch(fullUrl, { headers, signal: ac.signal });
    if (!resp.ok || !resp.body) {
      openAbortControllers.delete(ac);
      throw new Error(`Failed to open SSE ${reqPath}: HTTP ${resp.status}`);
    }

    const events: SseEventRecord[] = [];
    const waiters: Array<{
      predicate: (ev: SseEventRecord) => boolean;
      resolve: (ev: SseEventRecord) => void;
    }> = [];

    const reader = resp.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';

    const dispatchBlock = (block: string) => {
      const lines = block.split(/\r?\n/);
      let eventName = 'message';
      const dataLines: string[] = [];
      for (const line of lines) {
        if (line.startsWith('event:')) {
          eventName = line.slice(6).trim();
        } else if (line.startsWith('data:')) {
          dataLines.push(line.slice(5).trimStart());
        }
      }
      if (dataLines.length === 0) return;
      const raw = dataLines.join('\n');
      let parsed: any = raw;
      try {
        parsed = JSON.parse(raw);
      } catch {}
      const rec: SseEventRecord = { event: eventName, data: parsed, raw };
      events.push(rec);
      for (let i = waiters.length - 1; i >= 0; i--) {
        if (waiters[i].predicate(rec)) {
          const [w] = waiters.splice(i, 1);
          w.resolve(rec);
        }
      }
    };

    (async () => {
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) {
            buffer += decoder.decode();
            if (buffer.trim()) {
              for (const part of buffer.split(/\r?\n\r?\n/)) {
                if (part.trim()) dispatchBlock(part);
              }
              buffer = '';
            }
            break;
          }
          buffer += decoder.decode(value, { stream: true });
          const parts = buffer.split(/\r?\n\r?\n/);
          buffer = parts.pop() ?? '';
          for (const part of parts) {
            if (part.trim()) dispatchBlock(part);
          }
        }
      } catch {}
    })();

    return {
      events,
      waitFor(predicate, timeoutMs = 15000) {
        const existing = events.find(predicate);
        if (existing) return Promise.resolve(existing);
        return new Promise<SseEventRecord>((resolve, reject) => {
          const entry = {
            predicate,
            resolve: (ev: SseEventRecord) => {
              clearTimeout(timer);
              resolve(ev);
            },
          };
          const timer = setTimeout(() => {
            const idx = waiters.indexOf(entry);
            if (idx >= 0) waiters.splice(idx, 1);
            reject(new Error(`SSE waitFor timed out after ${timeoutMs}ms (${reqPath})`));
          }, timeoutMs);
          waiters.push(entry);
        });
      },
      close() {
        openAbortControllers.delete(ac);
        try {
          ac.abort();
        } catch {}
      },
    };
  };

  const openWs = async (
    reqPath: string,
    opts: { attachToken?: boolean } = {},
  ): Promise<WsHandle> => {
    let fullUrl = `ws://127.0.0.1:${runtimePort}${reqPath}`;
    if (opts.attachToken !== false && !fullUrl.includes('token=')) {
      const sep = fullUrl.includes('?') ? '&' : '?';
      fullUrl = `${fullUrl}${sep}token=${encodeURIComponent(runtimeToken)}`;
    }

    const ws = new WebSocket(fullUrl);
    openSockets.add(ws);

    const messages: WsMessageRecord[] = [];
    const waiters: Array<{
      predicate: (msg: WsMessageRecord) => boolean;
      resolve: (msg: WsMessageRecord) => void;
    }> = [];

    ws.addEventListener('message', (event) => {
      const raw = typeof event.data === 'string' ? event.data : String(event.data);
      let json: any = raw;
      try {
        json = JSON.parse(raw);
      } catch {}
      const rec: WsMessageRecord = { raw, json, timestamp: Date.now() };
      messages.push(rec);
      for (let i = waiters.length - 1; i >= 0; i--) {
        if (waiters[i].predicate(rec)) {
          const [w] = waiters.splice(i, 1);
          w.resolve(rec);
        }
      }
    });

    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(`WebSocket open timeout: ${fullUrl}`));
      }, 10000);
      ws.addEventListener('open', () => {
        clearTimeout(timer);
        resolve();
      });
      ws.addEventListener('error', () => {
        clearTimeout(timer);
        reject(new Error(`WebSocket connection failed: ${fullUrl}`));
      });
    });

    return {
      ws,
      messages,
      send(data: string) {
        ws.send(data);
      },
      sendJson(payload: unknown) {
        ws.send(JSON.stringify(payload));
      },
      waitForMessage(predicate, timeoutMs = 15000) {
        const existing = messages.find(predicate);
        if (existing) return Promise.resolve(existing);
        return new Promise<WsMessageRecord>((resolve, reject) => {
          const entry = {
            predicate,
            resolve: (msg: WsMessageRecord) => {
              clearTimeout(timer);
              resolve(msg);
            },
          };
          const timer = setTimeout(() => {
            const idx = waiters.indexOf(entry);
            if (idx >= 0) waiters.splice(idx, 1);
            reject(new Error(`WebSocket waitForMessage timed out after ${timeoutMs}ms (${reqPath})`));
          }, timeoutMs);
          waiters.push(entry);
        });
      },
      async close() {
        openSockets.delete(ws);
        if (ws.readyState === WebSocket.CLOSED || ws.readyState === WebSocket.CLOSING) {
          return;
        }
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 1000);
          ws.addEventListener('close', () => {
            clearTimeout(timer);
            resolve();
          });
          ws.close();
        });
      },
    };
  };

  const openPage = async (pageOpts: OpenPageOptions = {}): Promise<ManagedPage> => {
    if (!browser) {
      const executablePath = findBrowserExe();
      browser = await chromium.launch({
        headless: true,
        ...(executablePath ? { executablePath } : {}),
      });
    }

    const context = await browser.newContext({
      viewport: pageOpts.viewport ?? { width: 1280, height: 800 },
      ...(pageOpts.deviceScaleFactor !== undefined
        ? { deviceScaleFactor: pageOpts.deviceScaleFactor }
        : {}),
    });
    openContexts.add(context);

    const page = await context.newPage();
    const consoleErrors: string[] = [];
    const pageErrors: string[] = [];

    page.on('console', (msg) => {
      if (msg.type() === 'error') {
        consoleErrors.push(msg.text());
      }
    });
    page.on('pageerror', (err) => {
      pageErrors.push(err?.message ?? String(err));
    });

    if (pageOpts.tauriMock) {
      const customCaptureDataUrl =
        typeof pageOpts.tauriMock === 'object'
          ? pageOpts.tauriMock.customCaptureDataUrl
          : undefined;
      await installTauriAndAudioMock(page, {
        runtimeUrl,
        runtimeToken,
        customCaptureDataUrl,
      });
    }

    if (pageOpts.navigate !== false && viteUrl) {
      const targetUrl = `${viteUrl}${pageOpts.urlPath ?? '/'}`;
      await page.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: 45000 });
      if (pageOpts.waitForSelector !== false) {
        const selector =
          typeof pageOpts.waitForSelector === 'string'
            ? pageOpts.waitForSelector
            : pageOpts.urlPath?.includes('window=pet')
              ? '[data-testid="pet-companion-stage"]'
              : '[data-testid="composer-input"]';
        await page.waitForSelector(selector, { timeout: 30000 });
      }
      if (pageOpts.dismissOnboarding !== false && !pageOpts.urlPath?.includes('window=')) {
        const offlineBtn = page.getByRole('button', { name: /Continue|Offline|Skip/i });
        await offlineBtn.waitFor({ state: 'visible', timeout: 2500 }).catch(() => {});
        if (await offlineBtn.isVisible().catch(() => false)) {
          await offlineBtn.click();
        }
      }
    }

    const assertNoBrowserErrors = () => {
      if (consoleErrors.length > 0 || pageErrors.length > 0) {
        throw new Error(
          `Browser errors detected:\nconsoleErrors=${JSON.stringify(consoleErrors)}\npageErrors=${JSON.stringify(pageErrors)}`,
        );
      }
    };

    const assertNoNativeSelect = async () => {
      const selectCount = await page.locator('select').count();
      if (selectCount !== 0) {
        throw new Error(`Expected 0 native <select> elements in DOM, found ${selectCount}`);
      }
    };

    const close = async () => {
      openContexts.delete(context);
      await context.close();
    };

    return {
      page,
      context,
      consoleErrors,
      pageErrors,
      assertNoBrowserErrors,
      assertNoNativeSelect,
      close,
    };
  };

  const registerMockLlm = async (
    mockUrl: string,
    llmOpts: RegisterMockLlmOptions = {},
  ): Promise<ApiResponse<any>> => {
    const cleanBase = mockUrl.replace(/\/+$/, '');
    const baseUrl = cleanBase.endsWith('/v1') ? cleanBase : `${cleanBase}/v1`;
    return api('/api/providers', {
      method: 'POST',
      body: JSON.stringify({
        id: llmOpts.id ?? 'mock_oai',
        name: llmOpts.name ?? 'Mock OpenAI',
        kind: 'openai_compat',
        base_url: baseUrl,
        default_model: llmOpts.defaultModel ?? 'mock-coder',
        api_key: llmOpts.apiKey ?? 'sk-mock-local-123',
      }),
    });
  };

  return {
    rootDir,
    runtimeExe,
    runtimePid: runtimeProc.pid,
    runtimePort,
    runtimeUrl,
    runtimeToken,
    vitePort,
    viteUrl,
    cloudPort,
    cloudUrl,
    dataDir,
    api,
    openSse,
    openWs,
    openPage,
    registerMockLlm,
    stop,
  };
}

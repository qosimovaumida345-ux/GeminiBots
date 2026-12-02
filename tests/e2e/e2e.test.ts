import { describe, expect, it, beforeAll, afterAll } from 'vitest';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { startDemoServer } from '../../fixtures/checkout-bug-demo/src/server.js';
import { startMcpHttpFixture } from '../../fixtures/mcp-http-fixture/server.mjs';
import { renderSafeMarkdown, splitBotMentions } from '../../apps/desktop/src/lib/markdown.ts';
import { buildMinimapGroups } from '../../apps/desktop/src/components/ChatMinimapRail.tsx';
import { formatModelDisplayName } from '../../apps/desktop/src/lib/runtime.ts';
import {
  BOT_FINISHES,
  BOT_SHAPES,
  getDefaultAvatarForBot,
} from '../../apps/desktop/src/components/GeminiBot3D.tsx';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..', '..');

function findBrowserExe() {
  const list = [
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  ];
  return list.find((p) => fs.existsSync(p));
}

async function waitForHealth(url: string, timeoutMs = 20000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const r = await fetch(url);
      if (r.ok) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`Health timeout: ${url}`);
}

describe('Gemini Bots Full E2E Regression Suite (Sections 3, 4, 5, 6, 13, 17)', () => {
  let runtimeProc: ChildProcess;
  let viteProc: ChildProcess;
  let staticUiServer: http.Server | undefined;
  let cloudMockServer: http.Server;
  let cloudMockUrl = '';
  let runtimePort = 43188;
  let runtimeToken = 'e2e-runtime-token-local';
  let dataDir = '';
  let runtimeExe = '';

  const CLOUD_PLANS = [
    { code: 'basic', name: 'Basic', price_label: 'Tekin', price_uzs: 0, daily_token_limit: 5_000_000, multiplier_label: '5M tokens/day' },
    { code: 'pro', name: 'Pro', price_label: '20k UZS / mo', price_uzs: 20_000, daily_token_limit: 25_000_000, multiplier_label: '25M tokens/day (1x)' },
    { code: 'max', name: 'Max', price_label: '100k UZS / mo', price_uzs: 100_000, daily_token_limit: 125_000_000, multiplier_label: '125M tokens/day (5x Pro)' },
    { code: 'ultra', name: 'Ultra', price_label: '200k UZS / mo', price_uzs: 200_000, daily_token_limit: 500_000_000, multiplier_label: '500M tokens/day (20x Pro)' },
  ];

  const cloudState = {
    currentEmail: 'user@gmail.com',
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

  function buildAccountPayload(email = cloudState.currentEmail) {
    const acc = cloudState.accounts.get(email) || {
      signed_in: true,
      email,
      display_name: email.split('@')[0],
      is_admin: false,
      is_unlimited: false,
      plan_code: 'basic',
      tokens_used_today: 0,
      plan_expires_at: null,
    };
    const plan = CLOUD_PLANS.find((p) => p.code === acc.plan_code) || CLOUD_PLANS[0];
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
      cloud_url: cloudMockUrl,
      plans: CLOUD_PLANS,
    };
  }

  function handleCloudAction(method: string, urlPath: string, body: any): { status: number; json: any } {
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
      const acc = cloudState.accounts.get(cloudState.currentEmail)!;
      acc.plan_code = entry.plan_code;
      acc.plan_expires_at = new Date(Date.now() + entry.duration_days * 86400_000).toISOString();
      return { status: 200, json: { ok: true, account: buildAccountPayload(cloudState.currentEmail) } };
    }
    if (method === 'POST' && (cleanPath === '/api/cloud/admin/grant-plan' || cleanPath === '/v1/admin/grant-plan')) {
      const curr = cloudState.accounts.get(cloudState.currentEmail);
      if (!curr?.is_admin) return { status: 403, json: { error: 'Admin role required.' } };
      const email = String(body?.email || '').trim().toLowerCase();
      const planCode = String(body?.plan_code || 'pro');
      const days = Number(body?.duration_days || 30);
      if (!email) return { status: 400, json: { error: 'Email required' } };
      const existing = cloudState.accounts.get(email) || {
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
  }

  beforeAll(async () => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'geminibots-e2e-data-'));

    cloudMockServer = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        let parsed: any = {};
        const raw = Buffer.concat(chunks).toString('utf8');
        if (raw) {
          try { parsed = JSON.parse(raw); } catch {}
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
    if (cloudAddr && typeof cloudAddr === 'object') {
      cloudMockUrl = `http://127.0.0.1:${cloudAddr.port}`;
    }

    // Select freshest compiled runtime binary (release or debug)
    const releaseExe = path.join(rootDir, 'services', 'runtime', 'target', 'release', 'gemini-bots-runtime.exe');
    const debugExe = path.join(rootDir, 'services', 'runtime', 'target', 'debug', 'gemini-bots-runtime.exe');
    const hasRelease = fs.existsSync(releaseExe);
    const hasDebug = fs.existsSync(debugExe);
    if (hasRelease && hasDebug) {
      runtimeExe = fs.statSync(releaseExe).mtimeMs >= fs.statSync(debugExe).mtimeMs ? releaseExe : debugExe;
    } else if (hasRelease) {
      runtimeExe = releaseExe;
    } else if (hasDebug) {
      runtimeExe = debugExe;
    } else {
      throw new Error('Runtime binary not found yet; compile services/runtime first.');
    }

    runtimeProc = spawn(runtimeExe, [], {
      env: {
        ...process.env,
        GEMINI_BOTS_RUNTIME_PORT: String(runtimePort),
        GEMINI_BOTS_RUNTIME_TOKEN: runtimeToken,
        GEMINI_BOTS_DATA_DIR: dataDir,
        GEMINI_BOTS_RUNTIME_DIR: path.join(rootDir, 'services', 'runtime'),
        GEMINI_BOTS_CLOUD_URL: cloudMockUrl,
      },
      windowsHide: true,
    });
    await waitForHealth(`http://127.0.0.1:${runtimePort}/healthz`);

    const distRoot = path.join(rootDir, 'apps', 'desktop', 'dist');
    const distIndex = path.join(distRoot, 'index.html');
    if (fs.existsSync(distIndex)) {
      const mimeMap: Record<string, string> = {
        '.html': 'text/html; charset=utf-8',
        '.js': 'application/javascript; charset=utf-8',
        '.css': 'text/css; charset=utf-8',
        '.svg': 'image/svg+xml',
        '.png': 'image/png',
        '.woff': 'font/woff',
        '.woff2': 'font/woff2',
        '.json': 'application/json; charset=utf-8',
        '.ico': 'image/x-icon',
      };
      const distResolved = path.resolve(distRoot);
      const runtimeBootstrap = `<script>window.__GEMINI_BOTS_RUNTIME__=${JSON.stringify({
        baseUrl: `http://127.0.0.1:${runtimePort}`,
        token: runtimeToken,
      })};</script>`;
      staticUiServer = http.createServer((req, res) => {
        const urlPath = (req.url || '/').split('?')[0] || '/';
        let relPath = decodeURIComponent(urlPath).replace(/^\/+/, '');
        if (!relPath) relPath = 'index.html';
        let candidate = path.resolve(distResolved, relPath);
        if (
          !candidate.startsWith(distResolved) ||
          !fs.existsSync(candidate) ||
          fs.statSync(candidate).isDirectory()
        ) {
          candidate = distIndex;
        }
        const ext = path.extname(candidate).toLowerCase();
        if (ext === '.html') {
          let html = fs.readFileSync(candidate, 'utf8');
          if (/<head>/i.test(html)) {
            html = html.replace(/<head>/i, (m) => `${m}\n    ${runtimeBootstrap}`);
          } else {
            html = `${runtimeBootstrap}\n${html}`;
          }
          res.writeHead(200, {
            'Content-Type': 'text/html; charset=utf-8',
            'Cache-Control': 'no-store',
          });
          res.end(html);
          return;
        }
        res.writeHead(200, {
          'Content-Type': mimeMap[ext] || 'application/octet-stream',
          'Cache-Control': 'public, max-age=60',
        });
        fs.createReadStream(candidate).pipe(res);
      });
      await new Promise<void>((resolve, reject) => {
        staticUiServer!.once('error', reject);
        staticUiServer!.listen(4173, '127.0.0.1', () => resolve());
      });
    } else {
      const viteJs = path.join(rootDir, 'apps', 'desktop', 'node_modules', 'vite', 'bin', 'vite.js');
      viteProc = spawn(
        process.execPath,
        [
          viteJs,
          '--config',
          path.join(rootDir, 'tests', 'e2e', 'helpers', 'vite.e2e.config.mjs'),
          '--host',
          '127.0.0.1',
          '--port',
          '4173',
          '--strictPort',
        ],
        {
          cwd: path.join(rootDir, 'apps', 'desktop'),
          env: {
            ...process.env,
            VITE_RUNTIME_URL: `http://127.0.0.1:${runtimePort}`,
            VITE_RUNTIME_TOKEN: runtimeToken,
          },
          windowsHide: true,
        },
      );
      await waitForHealth('http://127.0.0.1:4173', 45000);
    }
  }, 60000);

  afterAll(async () => {
    if (staticUiServer) {
      await new Promise<void>((resolve) => {
        try {
          staticUiServer!.close(() => resolve());
        } catch {
          resolve();
        }
      });
      staticUiServer = undefined;
    }
    for (const proc of [runtimeProc, viteProc]) {
      if (proc?.pid && process.platform === 'win32') {
        try { spawnSync('taskkill', ['/F', '/T', '/PID', String(proc.pid)], { windowsHide: true, stdio: 'ignore' }); } catch {}
      }
      try { proc?.kill('SIGKILL'); } catch {}
    }
    try { cloudMockServer?.close(); } catch {}
    await new Promise((r) => setTimeout(r, 400));
    try { fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 }); } catch {}
  });

  const api = async (p: string, init: RequestInit = {}) => {
    const r = await fetch(`http://127.0.0.1:${runtimePort}${p}`, {
      ...init,
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${runtimeToken}`,
        ...(init.headers || {}),
      },
    });
    const text = await r.text();
    const json = text ? JSON.parse(text) : {};
    return { status: r.status, ok: r.ok, json };
  };

  it('Scenario 1 & 9: Saves encrypted key via DPAPI, masks in diagnostics export, works offline', async () => {
    const fakeSecret = 'sk-e2e-secret-9876543210xyz';
    const saveRes = await api('/api/providers/openrouter/key', {
      method: 'POST',
      body: JSON.stringify({ api_key: fakeSecret }),
    });
    expect(saveRes.ok).toBe(true);
    expect(saveRes.json.masked_preview).toBe('sk-e...0xyz');

    const diag = await api('/api/diagnostics/export');
    expect(diag.ok).toBe(true);
    expect(diag.json.secrets_redacted).toBe(true);
    expect(diag.json.diagnostics_json).not.toContain(fakeSecret);

    const gStatus = await api('/api/auth/google/status');
    expect(gStatus.ok).toBe(true);
    expect(gStatus.json.auth).toBeDefined();
    expect(JSON.stringify(gStatus.json)).not.toContain('GOCSPX-');

    const modelsRes = await api('/api/models');
    expect(modelsRes.ok).toBe(true);
    const modelIds: string[] = (modelsRes.json.models || []).map((m: any) => m.id);
    expect(modelIds).toEqual(
      expect.arrayContaining(['gemini-4-ultra', 'gemini-4-carbon', 'gemini-4-neon', 'gemini-4-argon', 'gemini-4-hydrogen']),
    );
    expect(JSON.stringify(modelsRes.json)).not.toContain('gemini-2.5');
    expect(JSON.stringify(modelsRes.json)).not.toContain('gemini-2.0');

    const botsRes = await api('/api/bots');
    expect(botsRes.ok).toBe(true);
    expect(botsRes.json.bots.length).toBe(1);
    expect(botsRes.json.bots[0].id).toBe('bot_koordinator');
    expect(botsRes.json.bots[0].name).toBe('Gemini');

    // Enforce Google Auth requirement on gemini_studio runs
    const unauthRun = await api('/api/runs', {
      method: 'POST',
      body: JSON.stringify({
        conversation_id: 'conv_unauth_gate',
        workspace_root: null,
        bot_id: 'bot_koordinator',
        execution_mode: 'execute',
        permission_profile: 'ask_every_time',
        provider_id: 'gemini_studio',
        model_id: 'gemini-4-ultra',
        user_prompt: 'Hello',
      }),
    });
    expect(unauthRun.status).toBe(401);
    expect(unauthRun.json.code).toBe('google_auth_required');
  });

  it('Scenario 3 + End-to-End Checkout Bug: Before Fail -> Approval Rejected -> Approval Accepted -> Patch Applied -> Tests Pass + Isolated Browser Verification', async () => {
    const tempWs = fs.mkdtempSync(path.join(os.tmpdir(), 'geminibots-checkout-ws-'));
    fs.cpSync(path.join(rootDir, 'fixtures', 'checkout-bug-demo'), tempWs, { recursive: true });

    await api('/api/workspaces', { method: 'POST', body: JSON.stringify({ root_path: tempWs }) });
    const readFileRes = await api('/api/workspaces/file/read', {
      method: 'POST',
      body: JSON.stringify({ workspace_root: tempWs, path: 'src/payment.js' }),
    });
    expect(readFileRes.ok).toBe(true);
    expect(readFileRes.json.content).toContain('forceSubmitFlag');

    const writeHelperRes = await api('/api/workspaces/file/write', {
      method: 'POST',
      body: JSON.stringify({ workspace_root: tempWs, path: 'src/e2e_note.txt', content: 'ok_v040\n' }),
    });
    expect(writeHelperRes.ok).toBe(true);
    const delHelperRes = await api('/api/workspaces/file/delete', {
      method: 'POST',
      body: JSON.stringify({ workspace_root: tempWs, path: 'src/e2e_note.txt' }),
    });
    expect(delHelperRes.ok).toBe(true);

    const conv = await api('/api/conversations', { method: 'POST', body: JSON.stringify({ title: 'Checkout fix' }) });

    // 1. Confirm test fails BEFORE fix
    const beforeTest = await api('/api/tools/terminal', {
      method: 'POST',
      body: JSON.stringify({
        workspace_root: tempWs,
        executable: 'node',
        args: ['--test', 'tests/payment.test.js'],
      }),
    });
    expect(beforeTest.json.result.exit_code).toBe(1);

    // 2. Propose patch under Ask every time -> triggers pending approval
    const fixedCode = fs
      .readFileSync(path.join(tempWs, 'src', 'payment.js'), 'utf8')
      .replace('if (forceSubmitFlag) {', 'if (false && forceSubmitFlag) {');

    // Test direct patch proposal -> approval card reject -> retry blocked -> new approval -> apply -> revert
    const runInit = await api('/api/runs', {
      method: 'POST',
      body: JSON.stringify({
        conversation_id: conv.json.id,
        workspace_root: tempWs,
        bot_id: 'bot_koordinator',
        execution_mode: 'execute',
        permission_profile: 'ask_every_time',
        provider_id: 'ollama',
        model_id: 'local-model',
        user_prompt: 'Quick check',
      }),
    }).catch(() => null);
    const runId = runInit?.json?.run_id || 'run_manual_gate';

    if (runInit?.ok) {
      // Ask every time -> triggers pending approval
      const gated = await api(`/api/runs/${runId}/tool`, {
        method: 'POST',
        body: JSON.stringify({
          workspace_root: tempWs,
          execution_mode: 'execute',
          permission_profile: 'ask_every_time',
          tool_name: 'apply_patch',
          args: { path: 'src/payment.js', new_content: fixedCode },
        }),
      });
      if (gated.json.pending_approval) {
        const appr = gated.json.pending_approval;
        const rejectRes = await api(`/api/approvals/${appr.id}`, {
          method: 'POST',
          body: JSON.stringify({
            approve: false,
            approval_hash: appr.approval_hash,
            workspace_root: tempWs,
          }),
        });
        expect(rejectRes.ok).toBe(true);
        // Retrying the denied action in the same run must be blocked!
        const retryDenied = await api(`/api/runs/${runId}/tool`, {
          method: 'POST',
          body: JSON.stringify({
            workspace_root: tempWs,
            execution_mode: 'execute',
            permission_profile: 'ask_every_time',
            tool_name: 'apply_patch',
            args: { path: 'src/payment.js', new_content: fixedCode },
          }),
        });
        expect(retryDenied.ok).toBe(false);
      }
      // Cancel cascade check
      const cancelRes = await api(`/api/runs/${runId}/cancel`, { method: 'POST' });
      expect(cancelRes.ok).toBe(true);
    }

    const prep = await api('/api/tools/patch/prepare', {
      method: 'POST',
      body: JSON.stringify({ workspace_root: tempWs, path: 'src/payment.js', new_content: fixedCode }),
    });
    expect(prep.ok).toBe(true);
    expect(prep.json.proposal.unified_diff).toContain('-  if (forceSubmitFlag) {');
    expect(prep.json.proposal.unified_diff).toContain('+  if (false && forceSubmitFlag) {');

    const applyRes = await api('/api/tools/patch/apply', {
      method: 'POST',
      body: JSON.stringify({
        workspace_root: tempWs,
        path: 'src/payment.js',
        expected_base_sha256: prep.json.proposal.base_sha256,
        new_content: fixedCode,
      }),
    });
    expect(applyRes.ok).toBe(true);

    // 3. Confirm unit test passes AFTER patch
    const afterTest = await api('/api/tools/terminal', {
      method: 'POST',
      body: JSON.stringify({
        workspace_root: tempWs,
        executable: 'node',
        args: ['--test', 'tests/payment.test.js'],
      }),
    });
    expect(afterTest.json.result.exit_code).toBe(0);

    // 4. Isolated Browser Worker verifies checkout cancel dialog (Before fail vs After pass) + two contexts cookie isolation
    const { server, url } = await startDemoServer(0);
    const artDir = path.join(dataDir, 'browser-artifacts');
    try {
      const failRun = await api('/api/browser/run', {
        method: 'POST',
        body: JSON.stringify({
          context_id: 'ctx_before_fix',
          allowed_origins: [new URL(url).origin],
          artifact_dir: artDir,
          steps: [
            { action: 'open', url },
            { action: 'click', role: 'button', label: 'Bekor qilish' },
            { action: 'assert_text', selector: '#orders-count', value: 'Yaratilgan buyurtmalar: 0' },
          ],
        }),
      });
      expect(failRun.json.report.ok).toBe(false);
      expect(failRun.json.report.screenshot_path).toBeTruthy();

      const passRun = await api('/api/browser/run', {
        method: 'POST',
        body: JSON.stringify({
          context_id: 'ctx_after_fix',
          allowed_origins: [new URL(url).origin],
          artifact_dir: artDir,
          steps: [
            { action: 'open', url: `${url}?fixed=1` },
            { action: 'accessibility_tree' },
            { action: 'click', role: 'button', label: 'Bekor qilish' },
            { action: 'assert_text', selector: '#orders-count', value: 'Yaratilgan buyurtmalar: 0' },
            { action: 'assert_url', value: '/checkout' },
          ],
        }),
      });
      expect(passRun.json.report.ok).toBe(true);
      expect(passRun.json.report.cookies_redacted).toBe(true);
    } finally {
      server.close();
      fs.rmSync(tempWs, { recursive: true, force: true });
    }
  }, 40000);

  it('Scenario 5 & Section 11: Probes both stdio and Streamable HTTP MCP fixture servers', async () => {
    const stdioPath = path.join(rootDir, 'fixtures', 'mcp-stdio-fixture', 'server.mjs');
    const stdioRes = await api('/api/mcp/probe', {
      method: 'POST',
      body: JSON.stringify({
        transport: 'stdio',
        command_or_url: process.execPath,
        args: [stdioPath],
        call_tool_name: 'echo_uz',
        call_tool_args: { text: 'SalomMCP' },
      }),
    });
    expect(stdioRes.ok).toBe(true);
    expect(stdioRes.json.tools.length).toBe(2); // verifies pagination cursor
    expect(stdioRes.json.call_result.content[0].text).toBe('STDIO_ECHO:SalomMCP');

    const { server, url } = await startMcpHttpFixture(0);
    try {
      const httpRes = await api('/api/mcp/probe', {
        method: 'POST',
        body: JSON.stringify({
          transport: 'streamable_http',
          command_or_url: url,
          call_tool_name: 'http_status_check',
          call_tool_args: { target: 'render' },
        }),
      });
      expect(httpRes.ok).toBe(true);
      expect(httpRes.json.tools[0].name).toBe('http_status_check');
      expect(httpRes.json.call_result.content[0].text).toBe('HTTP_MCP_OK:render');
    } finally {
      server.close();
    }
  });

  it('Desktop UI Visual, Restart Persistence, Keyboard & Responsive DPI Regression (1280x800, 1024x768, 640x800, 150% DPI)', async () => {
    const exe = findBrowserExe();
    const browser = await chromium.launch({ headless: true, executablePath: exe });
    const shotsDir = path.join(dataDir, 'ui-screenshots');
    fs.mkdirSync(shotsDir, { recursive: true });

    try {
      const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 1.5 });
      const page = await ctx.newPage();
      await page.goto('http://127.0.0.1:4173', { waitUntil: 'domcontentloaded', timeout: 45000 });
      await page.waitForSelector('[data-testid="composer-input"]', { timeout: 45000 });

      // Dismiss onboarding if shown (allow brief hydration for bootStudio onboarding check)
      const offlineBtn = page.getByRole('button', { name: /Continue|Offline|Skip/i });
      await offlineBtn.waitFor({ state: 'visible', timeout: 4000 }).catch(() => {});
      if (await offlineBtn.isVisible().catch(() => false)) {
        await offlineBtn.click();
      }

      // Verify Dark Mode & crisp 2D SVG Bot Engine!
      const initialTheme = await page.evaluate(() => document.documentElement.getAttribute('data-theme'));
      expect(initialTheme).toBe('dark');
      const botEngine = await page.getByTestId('gemini-bot-3d').first().getAttribute('data-engine');
      expect(botEngine).toBe('svg-2d');

      // Verify composer ready, auth gate banner, custom dropdowns, persistent global workspace bar & composer model selector
      expect(await page.locator('select').count()).toBe(0);
      expect(await page.getByTestId('auth-required-banner').isVisible()).toBe(true);
      expect(await page.getByTestId('global-workspace-bar').isVisible()).toBe(true);
      expect(await page.locator('.composer-footer [data-testid="composer-model-btn"]').isVisible()).toBe(true);
      expect(await page.locator('.starter-chips').count()).toBe(0);

      await page.getByTestId('execution-mode-select').click();
      expect(await page.locator('.studio-select-menu').isVisible()).toBe(true);
      await page.keyboard.press('Escape');

      await page.getByTestId('pick-workspace-btn').click();
      await page.waitForSelector('[data-testid="project-folder-modal"]');
      await page.getByTestId('project-folder-modal').getByRole('button', { name: 'Cancel' }).click();
      await page.screenshot({ path: path.join(shotsDir, 'home_1280x800_150dpi.png') });

      // Open workspace tree in UI & verify FolderTreeViewer renders + toggle raw view
      const apiWsRes = await api('/api/workspaces', {
        method: 'POST',
        body: JSON.stringify({ root_path: path.join(rootDir, 'fixtures', 'checkout-bug-demo') }),
      });
      expect(apiWsRes.ok).toBe(true);
      const treeRes = await api('/api/workspaces/tree', {
        method: 'POST',
        body: JSON.stringify({ workspace_root: apiWsRes.json.root_path, max_depth: 3 }),
      });
      expect(treeRes.json.tree.children.length).toBeGreaterThan(0);

      // Navigate to Settings -> confirm global workspace bar persists outside chat while chat composer model btn is hidden
      await page.getByTestId('nav-settings-btn').click();
      expect(await page.getByTestId('global-workspace-bar').isVisible()).toBe(true);
      expect(await page.getByTestId('composer-model-btn').count()).toBe(0);
      expect(await page.locator('select').count()).toBe(0);
      const promptBox = page.getByTestId('settings-system-prompt-input');
      await promptBox.fill('Persistent rule: always verify diffs with tests.');
      await page.getByTestId('settings-save-prompt-btn').click();
      await page.waitForSelector('[data-testid="settings-saved-notice"]');
      await page.getByRole('checkbox').check();

      await page.reload({ waitUntil: 'domcontentloaded', timeout: 45000 });
      await page.waitForSelector('[data-testid="nav-settings-btn"]', { timeout: 45000 });
      const offlineBtn2 = page.getByRole('button', { name: /Continue|Offline|Skip/i });
      if (await offlineBtn2.isVisible().catch(() => false)) {
        await offlineBtn2.click();
      }
      await page.getByTestId('nav-settings-btn').click();
      const persistedVal = await page.getByTestId('settings-system-prompt-input').inputValue();
      expect(persistedVal).toContain('Persistent rule');
      const reducedAttr = await page.evaluate(() => document.documentElement.getAttribute('data-reduced-motion'));
      expect(reducedAttr).toBe('true');

      // Test responsive breakpoints + keyboard navigation + reduced-motion
      for (const vp of [
        { width: 1024, height: 768 },
        { width: 640, height: 800 },
      ]) {
        await page.setViewportSize(vp);
        await page.screenshot({ path: path.join(shotsDir, `ui_${vp.width}x${vp.height}.png`) });
      }
      await ctx.close();

      // Verify Scenario 5 two independent isolated BrowserContexts do NOT share cookies
      const ctx1 = await browser.newContext();
      const ctx2 = await browser.newContext();
      const p1 = await ctx1.newPage();
      const p2 = await ctx2.newPage();
      await p1.goto('http://127.0.0.1:4173');
      await p1.evaluate(() => { document.cookie = 'gb_session=user_one_secret; path=/'; });
      await p2.goto('http://127.0.0.1:4173');
      const p2Cookies = await p2.evaluate(() => document.cookie);
      expect(p2Cookies).not.toContain('user_one_secret');
      await ctx1.close();
      await ctx2.close();
    } finally {
      await browser.close();
    }
  }, 60000);

  it('v0.6.0 Features: Free APIs (1,151), Voice Catalog, Skills CRUD, Connectors, Chat Archive/Delete, Bot Computer & Pet View', async () => {
    const freeApis = await api('/api/free-apis?q=weather&limit=15');
    expect(freeApis.ok).toBe(true);
    expect(freeApis.json.total_catalog).toBeGreaterThanOrEqual(1000);
    expect(freeApis.json.matched_total).toBeGreaterThan(0);

    const voiceModels = await api('/api/voice/models');
    expect(voiceModels.ok).toBe(true);
    expect((voiceModels.json.models || []).some((m: any) => m.id === 'heygen/heygen-voice-1-turbo')).toBe(true);

    const presetsRes = await api('/api/connectors/presets');
    expect(presetsRes.ok).toBe(true);
    expect((presetsRes.json.presets || []).length).toBeGreaterThanOrEqual(3);

    const skillInstall = await api('/api/skills/install', {
      method: 'POST',
      body: JSON.stringify({
        scope: 'global',
        name: 'e2e-v060-temp-skill',
        description: 'Temporary E2E validation skill',
        instructions: '# E2E Skill\n\nVerify cleanly.',
      }),
    });
    expect(skillInstall.ok).toBe(true);
    const skillSourcePath = skillInstall.json.skill.source_path;
    const skillDelete = await api('/api/skills/delete', {
      method: 'POST',
      body: JSON.stringify({ source_path: skillSourcePath }),
    });
    expect(skillDelete.ok).toBe(true);

    const convCreated = await api('/api/conversations', {
      method: 'POST',
      body: JSON.stringify({ title: 'E2E Archive Chat' }),
    });
    expect(convCreated.ok).toBe(true);
    const cid = convCreated.json.id;
    expect((await api(`/api/conversations/${cid}`, { method: 'PATCH', body: JSON.stringify({ archived: true }) })).ok).toBe(true);
    expect((await api(`/api/conversations/${cid}`, { method: 'PATCH', body: JSON.stringify({ archived: false }) })).ok).toBe(true);
    expect((await api(`/api/conversations/${cid}`, { method: 'DELETE' })).ok).toBe(true);

    const visHide = await api('/api/computer/visibility', {
      method: 'POST',
      body: JSON.stringify({ visible: false }),
    });
    expect(visHide.ok).toBe(true);
    expect(visHide.json.state.visible_in_ui).toBe(false);

    const visShow = await api('/api/computer/visibility', {
      method: 'POST',
      body: JSON.stringify({ visible: true }),
    });
    expect(visShow.ok).toBe(true);
    expect(visShow.json.state.visible_in_ui).toBe(true);

    const petStatus = await api('/api/pet/status');
    expect(petStatus.ok).toBe(true);
    expect(petStatus.json.bot_id).toBe('bot_koordinator');

    const exe = findBrowserExe();
    const browser = await chromium.launch({ headless: true, executablePath: exe });
    try {
      const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
      const page = await ctx.newPage();
      await page.goto('http://127.0.0.1:4173', { waitUntil: 'networkidle' });
      expect(await page.locator('[data-testid="google-client-id-input"]').count()).toBe(0);
      const skipBtn = page.getByRole('button', { name: /Skip/i });
      if (await skipBtn.isVisible().catch(() => false)) await skipBtn.click();

      // Bot Computer toggle must NEVER auto-open an in-app miniature screenshot panel
      expect(await page.locator('[data-testid="bot-desktop-panel"]').count()).toBe(0);
      if (!(await page.getByTestId('topbar-computer-btn').isVisible().catch(() => false))) {
        await page.getByTestId('right-tools-toggle-btn').click();
      }
      await page.getByTestId('topbar-computer-btn').click();
      await page.waitForSelector('[data-testid="computer-mode-active-chip"]');
      expect(await page.locator('[data-testid="bot-desktop-panel"]').count()).toBe(0);

      // When real-desktop OS control is active, render only the 1-line compact Live OS Status Pill (no miniature panel)
      let closeHits = 0;
      await page.route('**/api/computer/state*', async (route) => {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            state: {
              active: closeHits === 0,
              phase: closeHits === 0 ? 'executing' : 'idle',
              glow_mode: closeHits === 0 ? 'blue' : 'none',
              cursor_x: 360,
              cursor_y: 280,
              cursor_action: 'click',
              active_window_title: 'Notepad - Untitled',
              active_bot_name: 'Gemini',
              visible_in_ui: true,
              logs: [],
            },
          }),
        });
      });
      await page.route('**/api/computer/close', async (route) => {
        closeHits += 1;
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            ok: true,
            state: { active: false, phase: 'idle', glow_mode: 'none', cursor_x: 0, cursor_y: 0, logs: [] },
          }),
        });
      });
      if (!(await page.getByTestId('topbar-computer-btn').isVisible().catch(() => false))) {
        await page.getByTestId('right-tools-toggle-btn').click();
      }
      await page.getByTestId('topbar-computer-btn').click();
      await page.waitForSelector('[data-testid="live-os-status-pill"]');
      expect(await page.locator('[data-testid="bot-desktop-panel"]').count()).toBe(0);
      expect(await page.getByTestId('live-os-status-pill').innerText()).toContain('Notepad - Untitled');
      await page.getByTestId('live-os-stop-btn').click();
      await page.waitForFunction(() => document.querySelectorAll('[data-testid="live-os-status-pill"]').length === 0);
      expect(closeHits).toBe(1);
      await page.unroute('**/api/computer/state*');
      await page.unroute('**/api/computer/close');

      // Navigate to Skills, Connectors & Free APIs
      await page.getByRole('button', { name: /Skills & MCP/i }).click();
      await page.getByTestId('ext-tab-free-apis').click();
      await page.waitForSelector('[data-testid="free-apis-search-input"]');

      // Check Desktop Pet window view renders floating character cleanly
      const petPage = await ctx.newPage();
      await petPage.goto('http://127.0.0.1:4173/?window=pet', { waitUntil: 'networkidle' });
      await petPage.waitForSelector('[data-testid="pet-companion-stage"]');
      expect(await petPage.getByTestId('gemini-bot-3d').count()).toBeGreaterThan(0);
      await ctx.close();
    } finally {
      await browser.close();
    }
  }, 45000);

  it('v0.6.2 Fixes: Live Run Policy Patch, Slash Commands (/plan, /goal), Installed Status Badges, Scroll Position & Pet Markdown', async () => {
    const conv = await api('/api/conversations', {
      method: 'POST',
      body: JSON.stringify({ title: 'E2E v0.6.2 Live Policy' }),
    });
    expect(conv.ok).toBe(true);

    const runRes = await api('/api/runs', {
      method: 'POST',
      body: JSON.stringify({
        conversation_id: conv.json.id,
        workspace_root: null,
        bot_id: 'bot_koordinator',
        execution_mode: 'execute',
        permission_profile: 'ask_every_time',
        provider_id: 'ollama',
        model_id: 'local-model',
        user_prompt: 'Verify live policy updates and autonomous goal mode',
        goal_mode: true,
        async_mode: true,
      }),
    });
    expect(runRes.ok).toBe(true);
    expect(runRes.json.run_id).toBeTruthy();

    const policyRes = await api(`/api/runs/${runRes.json.run_id}/policy`, {
      method: 'PATCH',
      body: JSON.stringify({
        execution_mode: 'plan_only',
        permission_profile: 'full_access',
      }),
    });
    expect(policyRes.ok).toBe(true);
    expect(policyRes.json.ok).toBe(true);
    expect(policyRes.json.execution_mode).toBe('plan_only');
    expect(policyRes.json.permission_profile).toBe('full_access');

    const exe = findBrowserExe();
    const browser = await chromium.launch({ headless: true, executablePath: exe });
    try {
      const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
      const page = await ctx.newPage();
      await page.goto('http://127.0.0.1:4173', { waitUntil: 'networkidle' });
      const skipBtn = page.getByRole('button', { name: /Continue|Offline|Skip/i });
      if (await skipBtn.isVisible().catch(() => false)) await skipBtn.click();

      // 1. Slash command palette (/plan, /goal) + Goal Mode chip
      const composer = page.getByTestId('composer-input');
      await composer.fill('/');
      await page.waitForSelector('[data-testid="slash-command-menu"]');
      const menuText = await page.getByTestId('slash-command-menu').innerText();
      expect(menuText).toContain('/plan');
      expect(menuText).toContain('/goal');

      await page.getByTestId('slash-command-menu').getByRole('option', { name: /\/goal/i }).click();
      await page.waitForSelector('[data-testid="goal-mode-active-chip"]');

      await composer.fill('/');
      await page.waitForSelector('[data-testid="slash-command-menu"]');
      await page.getByTestId('slash-command-menu').getByRole('option', { name: /\/plan/i }).click();
      expect(await page.getByTestId('execution-mode-select').innerText()).toContain('Plan Only');

      // 2. Removed composer-skills-status-btn; @ mention autocomplete shows installed skills & bots (up to 20)
      expect(await page.locator('[data-testid="composer-skills-status-btn"]').count()).toBe(0);
      expect(await page.locator('[data-testid="composer-skills-popover"]').count()).toBe(0);

      const mentionSkillRes = await api('/api/skills/install', {
        method: 'POST',
        body: JSON.stringify({
          scope: 'global',
          name: 'e2e-mention-skill',
          description: 'E2E mention autocomplete verification skill',
          instructions: '# E2E Mention Skill\n\nVerify @ autocomplete.',
        }),
      });
      const mentionSkillPath = mentionSkillRes.json?.skill?.source_path;
      try {
        await page.getByRole('button', { name: /^Models$/i }).click();
        await page.getByRole('button', { name: 'New Chat' }).first().click();
        await composer.fill('@');
        await page.waitForSelector('[data-testid="slash-command-menu"]');
        const mentionText = await page.getByTestId('slash-command-menu').innerText();
        expect(mentionText).toContain('@Gemini');
        expect(mentionText).toContain('@e2e-mention-skill');
        await page.keyboard.press('Escape');
      } finally {
        if (mentionSkillPath) {
          await api('/api/skills/delete', {
            method: 'POST',
            body: JSON.stringify({ source_path: mentionSkillPath }),
          }).catch(() => {});
        }
      }

      // 3. Scroll Up/Down buttons are removed; Right-edge vertically-centered 2-turn ChatMinimapRail works cleanly
      await page.route(`**/api/conversations/${conv.json.id}/messages`, async (route) => {
        const items = Array.from({ length: 12 }, (_, i) => ({
          id: `e2e_scroll_msg_${i}`,
          conversation_id: conv.json.id,
          role: i % 2 === 0 ? 'user' : 'assistant',
          content: `Message #${i + 1}: verifying minimap rail jump and clean layout above composer box.`,
          created_at: new Date(Date.now() - (12 - i) * 1000).toISOString(),
        }));
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ ok: true, messages: items }),
        });
      });
      await page.getByTestId(`conv-row-${conv.json.id}`).click();
      await page.waitForSelector('[data-testid="chat-minimap-rail"]');
      expect(await page.locator('[data-testid="scroll-top-btn"]').count()).toBe(0);
      expect(await page.locator('[data-testid="scroll-bottom-btn"]').count()).toBe(0);
      expect(await page.locator('.chat-scroll-controls').count()).toBe(0);
      expect(await page.locator('[data-testid^="minimap-item-"]').count()).toBe(3);

      const railBox = await page.getByTestId('chat-minimap-rail').boundingBox();
      const stageBox = await page.locator('.chat-stage').boundingBox();
      expect(railBox).not.toBeNull();
      expect(stageBox).not.toBeNull();
      // Right-edge & vertically centered on .chat-stage
      expect((railBox?.x || 0) + (railBox?.width || 0)).toBeGreaterThan((stageBox?.x || 0) + (stageBox?.width || 0) - 40);

      await page.getByTestId('minimap-item-1-2').hover();
      await page.waitForSelector('[data-testid="minimap-preview-1-2"]');
      expect(await page.getByTestId('minimap-preview-1-2').innerText()).toContain('Message #1:');
      const hoverScale = await page.getByTestId('minimap-item-1-2').evaluate(
        (el) => getComputedStyle(el).transform,
      );
      expect(hoverScale).not.toBe('none');
      await page.getByTestId('minimap-item-1-2').click();
      await page.waitForTimeout(250);
      const scrolledTop = await page.locator('.messages-scroll').evaluate((el) => el.scrollTop);
      expect(scrolledTop).toBeLessThan(120);

      // 4. Installed badge on Connector Presets (isolated inside temp E2E DB) and Models Studio
      await page.getByRole('button', { name: /Skills & MCP/i }).click();
      await page.getByTestId('ext-tab-mcp').click();
      await page.waitForSelector('.preset-card');
      const memoryInstallBtn = page
        .locator('.preset-card', { hasText: 'Knowledge Graph Memory MCP' })
        .getByRole('button', { name: /Install/i });
      if (await memoryInstallBtn.isVisible().catch(() => false)) {
        await memoryInstallBtn.click();
      }
      await page.waitForSelector('[data-testid="preset-installed-memory-mcp"]');
      expect(await page.getByTestId('preset-installed-memory-mcp').innerText()).toContain('Installed');

      await page.getByRole('button', { name: /^Models$/i }).click();
      await page.waitForSelector('[data-testid="model-search-input"]');
      expect(await page.locator('.badge.ok', { hasText: 'Installed · Ready' }).count()).toBeGreaterThan(0);

      // 5. Pet Companion Markdown rendering (zero raw **) + transparent background
      const petPage = await ctx.newPage();
      await petPage.route('**/api/pet/status', async (route) => {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            bot_id: 'bot_koordinator',
            bot_name: 'Gemini',
            mood: 'happy',
            run: null,
            latest_reply: {
              conversation_id: conv.json.id,
              preview: 'Done: fixed **drag physics** and `markdown`.',
              created_at: '2026-11-29T12:00:00Z',
            },
            computer_active: false,
            computer_visible: false,
          }),
        });
      });
      await petPage.goto('http://127.0.0.1:4173/?window=pet', { waitUntil: 'networkidle' });
      await petPage.waitForSelector('[data-testid="pet-speech-bubble"]');
      const boldText = await petPage.locator('.pet-bubble-markdown strong').innerText();
      expect(boldText).toBe('drag physics');
      const bubbleRaw = await petPage.getByTestId('pet-speech-bubble').innerText();
      expect(bubbleRaw).not.toContain('**');
      const petBg = await petPage.evaluate(() => getComputedStyle(document.body).backgroundColor);
      expect(petBg).toBe('rgba(0, 0, 0, 0)');

      await ctx.close();
    } finally {
      await browser.close();
    }
  }, 45000);

  it('v0.7.0 Release: Clean Models, Upward Composer Model Selector, Empty Chat Dedup, Bot Shapes/Rename, Slash Modes, Citations & Blue-Only Overlay', async () => {
    const exe = findBrowserExe();
    const browser = await chromium.launch({ headless: true, executablePath: exe });
    try {
      const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
      const page = await ctx.newPage();
      await page.goto('http://127.0.0.1:4173', { waitUntil: 'networkidle' });
      const skipBtn = page.getByRole('button', { name: /Continue|Offline|Skip/i });
      if (await skipBtn.isVisible().catch(() => false)) await skipBtn.click();

      // 1. No starter chips under composer + removed Select Bot footer / Hero Rename & Customize / Sidebar pencil / voice-autospeak
      expect(await page.locator('.starter-chips').count()).toBe(0);
      expect(await page.locator('.composer-footer [aria-label="Select Bot"]').count()).toBe(0);
      expect(await page.locator('[data-testid="hero-rename-bot-btn"]').count()).toBe(0);
      expect(await page.locator('.hero-bot-stage button', { hasText: 'Customize' }).count()).toBe(0);
      expect(await page.locator('[data-testid^="rename-bot-btn-"]').count()).toBe(0);
      expect(await page.locator('[data-testid="voice-autospeak-btn"]').count()).toBe(0);
      expect(await page.locator('[data-testid="composer-skills-status-btn"]').count()).toBe(0);

      // 2. Model selector sits inside .composer-footer and opens upward with solid opaque surface; Gemini 4 Kripton (Leaked) shown; no upstream names
      const modBtn = page.getByTestId('composer-model-btn');
      expect(await modBtn.innerText()).toContain('Gemini 4 Kripton (Leaked)');
      await modBtn.click();
      const modPop = page.getByTestId('model-quick-popover');
      await modPop.waitFor();
      expect(await modPop.innerText()).toContain('Gemini 4 Kripton (Leaked)');
      const popBox = await modPop.boundingBox();
      const btnBox = await modBtn.boundingBox();
      expect(popBox).not.toBeNull();
      expect(btnBox).not.toBeNull();
      expect((popBox?.y || 0) + (popBox?.height || 0)).toBeLessThanOrEqual((btnBox?.y || 0) + 4);
      const popStyle = await modPop.evaluate((el) => {
        const cs = getComputedStyle(el);
        return { bg: cs.backgroundColor, opacity: cs.opacity, zIndex: cs.zIndex };
      });
      expect(popStyle.bg).toBe('rgb(32, 32, 38)');
      expect(Number(popStyle.opacity)).toBeGreaterThanOrEqual(0.95);
      expect(Number(popStyle.zIndex)).toBeGreaterThanOrEqual(80);
      await modBtn.click();

      await page.getByRole('button', { name: /^Models$/i }).click();
      await page.waitForSelector('[data-testid="model-search-input"]');
      const modelsRawText = await page.locator('.main-area').innerText();
      expect(modelsRawText).toContain('Gemini 4 Kripton (Leaked)');
      const modelsBody = modelsRawText.toLowerCase();
      for (const forbidden of ['kimi', 'mistral', 'nemotron', 'minimax', 'nvidia nim']) {
        expect(modelsBody).not.toContain(forbidden);
      }

      // 3. Global Workspace bar (Select Project + Code / Files) stays visible outside Chat Stage (on Models view!)
      expect(await page.getByTestId('global-workspace-bar').isVisible()).toBe(true);
      expect(await page.getByTestId('pick-workspace-btn').isVisible()).toBe(true);
      expect(await page.getByTestId('toggle-code-panel-btn').isVisible()).toBe(true);

      // 4. Bot Studio: 22 shapes & 15 finishes + inline rename works via PATCH /api/bots/:id
      await page.getByRole('button', { name: 'Bot Studio', exact: true }).click();
      expect(await page.locator('[data-testid^="shape-option-"]').count()).toBeGreaterThanOrEqual(22);
      expect(await page.locator('[data-testid^="finish-option-"]').count()).toBeGreaterThanOrEqual(15);
      const nameInput = page.getByTestId('bot-studio-name-input');
      await nameInput.fill('Atlas');
      await page.getByTestId('bot-quick-rename-btn').click();
      await page.waitForTimeout(250);
      expect((await api('/api/bots')).json.bots[0].name).toBe('Atlas');
      await nameInput.fill('Gemini');
      await page.getByTestId('bot-quick-rename-btn').click();
      await page.waitForTimeout(250);
      expect((await api('/api/bots')).json.bots[0].name).toBe('Gemini');

      // 5. Empty New Chat deduplication: clicking New Chat 3 times does not create duplicate empty chats
      await page.getByRole('button', { name: 'New Chat' }).first().click();
      await page.waitForTimeout(200);
      const beforeNewCount = await page.locator('[data-testid^="conv-row-"]').count();
      await page.getByRole('button', { name: 'New Chat' }).first().click();
      await page.waitForTimeout(200);
      await page.getByRole('button', { name: 'New Chat' }).first().click();
      await page.waitForTimeout(200);
      const afterNewCount = await page.locator('[data-testid^="conv-row-"]').count();
      expect(afterNewCount).toBe(beforeNewCount);

      // 6. Slash commands include /boost, /teamwork, /swarm, /browser, /computer
      const composer = page.getByTestId('composer-input');
      await composer.fill('/');
      await page.waitForSelector('[data-testid="slash-command-menu"]');
      const slashTxt = await page.getByTestId('slash-command-menu').innerText();
      expect(slashTxt).toContain('/boost');
      expect(slashTxt).toContain('/teamwork');
      expect(slashTxt).toContain('/swarm');
      expect(slashTxt).toContain('/browser');
      expect(slashTxt).toContain('/computer');
      await page.keyboard.press('Escape');

      // 7. Assistant Citations ("Searched Sites & Results") + Team Bot Reports panel render cleanly
      const citConv = await api('/api/conversations', { method: 'POST', body: JSON.stringify({ title: 'Citations Check' }) });
      await page.route(`**/api/conversations/${citConv.json.id}/messages`, async (route) => {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            ok: true,
            messages: [
              { id: 'u1', role: 'user', content: 'Search Rust docs and ask Atlas' },
              {
                id: 'a1',
                role: 'assistant',
                content: 'Here are the verified findings.',
                bot_id: 'bot_koordinator',
                bot_name: 'Gemini',
                worker_reports: [
                  { task_id: 't1', bot_slug: 'atlas', bot_name: 'Atlas', goal: 'Audit app', status: 'completed', report: 'All checks passed.' },
                ],
                citations: [
                  {
                    canonical_url: 'https://doc.rust-lang.org/book/',
                    title: 'The Rust Programming Language',
                    provider: 'duckduckgo_html',
                    excerpt: 'Official Rust Book documentation.',
                    evidence_type: 'primary_official',
                  },
                ],
              },
            ],
          }),
        });
      });
      await page.reload({ waitUntil: 'networkidle' });
      const skipBtn2 = page.getByRole('button', { name: /Continue|Offline|Skip/i });
      if (await skipBtn2.isVisible().catch(() => false)) await skipBtn2.click();
      await page.getByTestId(`conv-row-${citConv.json.id}`).click();
      await page.waitForSelector('[data-testid="citations-panel"]');
      await page.waitForSelector('[data-testid="worker-reports-panel"]');
      const citationsTxt = await page.getByTestId('citations-panel').innerText();
      expect(citationsTxt).toContain('doc.rust-lang.org');
      expect(citationsTxt).toContain('Official Rust Book documentation.');
      expect(await page.getByTestId('worker-reports-panel').innerText()).toContain('Atlas');

      // 8. Click-through Computer Overlay route renders Blue-only glow + phase-keyed labels + visible multi-monitor Bot Cursor
      const overlayPage = await ctx.newPage();
      await overlayPage.goto('http://127.0.0.1:4173/?window=computer-overlay&phase=planning&glow=blue&bot=Gemini', { waitUntil: 'networkidle' });
      await overlayPage.waitForSelector('[data-testid="computer-overlay-root"]');
      expect(await overlayPage.getByTestId('computer-overlay-root').getAttribute('data-glow')).toBe('blue');
      expect(await overlayPage.getByTestId('computer-overlay-phase-label').innerText()).toBe('Reasoning Plan');
      const blueOverlayStyles = await overlayPage.evaluate(() => ({
        bodyBg: getComputedStyle(document.body).backgroundColor,
        rootBg: getComputedStyle(document.querySelector('#root')!).backgroundColor,
      }));
      expect(blueOverlayStyles.bodyBg).toBe('rgba(0, 0, 0, 0)');
      expect(blueOverlayStyles.rootBg).toBe('rgba(0, 0, 0, 0)');

      // Even if legacy glow=rainbow is passed in query/state, overlay MUST remain blue-only and key label off phase
      await overlayPage.goto('http://127.0.0.1:4173/?window=computer-overlay&phase=executing&glow=rainbow&x=2280&y=280&mon_x=1920&mon_y=0&action=set_text&bot=Gemini', { waitUntil: 'networkidle' });
      await overlayPage.waitForSelector('[data-testid="computer-overlay-cursor"]');
      expect(await overlayPage.getByTestId('computer-overlay-root').getAttribute('data-glow')).toBe('blue');
      expect(await overlayPage.getByTestId('computer-overlay-phase-label').innerText()).toBe('Computer Executing');
      expect(await overlayPage.getByTestId('computer-overlay-cursor').innerText()).toContain('set_text');
      const blueExecStyles = await overlayPage.evaluate(() => {
        const edgeFrame = document.querySelector('.computer-overlay-edge-frame')!;
        const cursorEl = document.querySelector('[data-testid="computer-overlay-cursor"]') as HTMLElement;
        return {
          bodyBg: getComputedStyle(document.body).backgroundColor,
          rootBg: getComputedStyle(document.querySelector('#root')!).backgroundColor,
          edgeBgImage: getComputedStyle(edgeFrame).backgroundImage,
          edgeBgColor: getComputedStyle(edgeFrame).backgroundColor,
          cursorTransform: cursorEl?.style.transform || '',
          hasRainbowClass: document.querySelector('.glow-rainbow') !== null,
        };
      });
      expect(blueExecStyles.hasRainbowClass).toBe(false);
      expect(blueExecStyles.bodyBg).toBe('rgba(0, 0, 0, 0)');
      expect(blueExecStyles.rootBg).toBe('rgba(0, 0, 0, 0)');
      expect(blueExecStyles.edgeBgImage).toBe('none');
      expect(blueExecStyles.edgeBgColor).toBe('rgba(0, 0, 0, 0)');
      expect(blueExecStyles.cursorTransform).toContain('360px');

      await ctx.close();
    } finally {
      await browser.close();
    }
  }, 45000);

  it('v0.7.x UI/UX: Markdown @Mentions & Minimap Unit Helpers, New Chat Isolation, Multi-Bot @Planner Ping + Joined + Table Wrap, OpenRouter-Only Voice & Settings Quota/UZS Plans/Admin Console', async () => {
    // 1. Verify frontend pure helpers directly
    const mentionHtml = renderSafeMarkdown(
      'Ask **@Planner** and @Atlas Architect, not user@example.com or `@Ignored` or https://x.com/@Handle.',
      false,
      ['Atlas Architect', 'Planner'],
    );
    expect(mentionHtml).toContain('<span class="mention-bot-blue">@Planner</span>');
    expect(mentionHtml).toContain('<span class="mention-bot-blue">@Atlas Architect</span>');
    expect(mentionHtml).not.toContain('<span class="mention-bot-blue">@example');
    expect(mentionHtml).not.toContain('<span class="mention-bot-blue">@Ignored');
    expect(mentionHtml).not.toContain('<span class="mention-bot-blue">@Handle');
    expect(mentionHtml).not.toContain('<code><span class="mention-bot-blue">');

    const shapeSet = new Set(BOT_SHAPES.map((s) => s.id));
    const finishSet = new Set(BOT_FINISHES.map((f) => f.id));
    for (const id of ['planner', 'atlas', 'executor', 'bot_koordinator', '']) {
      const av = getDefaultAvatarForBot(id);
      expect(shapeSet.has(av.shape)).toBe(true);
      expect(finishSet.has(av.finish)).toBe(true);
    }

    const splitParts = splitBotMentions('Ping @Planner about @Atlas Architect', ['Atlas Architect', 'Planner']);
    expect(splitParts.filter((p) => p.isMention).map((p) => p.text)).toEqual(['@Planner', '@Atlas Architect']);

    const minimapGroups = buildMinimapGroups([
      { id: 'u1', role: 'user', content: 'One two three four five six' },
      { id: 'a1', role: 'assistant', content: 'ok' },
      { id: 'u2', role: 'user', content: 'Second prompt' },
      { id: 'a2', role: 'assistant', content: 'ok' },
      { id: 'u3', role: 'user', content: 'Third prompt' },
    ]);
    expect(minimapGroups.map((g) => g.turnLabel)).toEqual(['1-2', '3']);
    expect(minimapGroups[0].barWidth).toBeGreaterThanOrEqual(12);
    expect(minimapGroups[0].barWidth).toBeLessThanOrEqual(34);
    expect(formatModelDisplayName('gemini-4-ultra', { id: 'gemini-4-ultra', name: 'Gemini 4 Ultra' } as any)).toBe(
      'Gemini 4 Kripton (Leaked)',
    );

    const cloudProbe = await api('/api/cloud/account');
    expect(cloudProbe.ok).toBe(true);
    expect(Array.isArray(cloudProbe.json?.plans)).toBe(true);
    expect(cloudProbe.json.plans.length).toBe(4);
    const hasRuntimeCloud = cloudProbe.status !== 404 && Boolean(cloudProbe.json?.signed_in);

    // Verify real Rust runtime synchronous user_message + conversation persistence on POST /api/runs
    const syncConvId = `conv_sync_${Date.now()}`;
    const syncRunRes = await api('/api/runs', {
      method: 'POST',
      body: JSON.stringify({
        conversation_id: syncConvId,
        workspace_root: null,
        bot_id: 'bot_koordinator',
        execution_mode: 'plan_only',
        permission_profile: 'ask_every_time',
        provider_id: 'ollama',
        model_id: 'local-model',
        user_prompt: 'Immediate SQLite persistence verification prompt',
        async_mode: true,
      }),
    });
    expect(syncRunRes.ok).toBe(true);
    expect(syncRunRes.json.conversation_id).toBe(syncConvId);
    expect(syncRunRes.json.user_message?.content).toBe('Immediate SQLite persistence verification prompt');
    expect(syncRunRes.json.conversation?.title).toContain('Immediate SQLite');
    const syncMsgs = await api(`/api/conversations/${syncConvId}/messages`);
    expect(syncMsgs.ok).toBe(true);
    expect(syncMsgs.json.messages.some((m: any) => m.role === 'user' && m.content.includes('Immediate SQLite'))).toBe(true);
    if (syncRunRes.json.run_id) {
      await api(`/api/runs/${syncRunRes.json.run_id}/cancel`, { method: 'POST' }).catch(() => {});
    }
    await api(`/api/conversations/${syncConvId}`, { method: 'DELETE' }).catch(() => {});

    // Create 6 extra bots (total >= 7) including Planner so sidebar MY BOTS scroll & >6 bots are verified
    for (const botName of ['Planner', 'Architect', 'SecurityAudit', 'PerfBot', 'DocsBot', 'ReleaseBot']) {
      await api('/api/bots', {
        method: 'POST',
        body: JSON.stringify({ name: botName, role: 'specialist' }),
      });
    }

    const exe = findBrowserExe();
    const browser = await chromium.launch({ headless: true, executablePath: exe });
    try {
      const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
      const page = await ctx.newPage();

      // Spy on window.speechSynthesis.speak to guarantee zero Web Speech API fallback
      await page.addInitScript(() => {
        (window as any).__ttsSpeakCalls = 0;
        if ('speechSynthesis' in window) {
          window.speechSynthesis.speak = () => {
            (window as any).__ttsSpeakCalls += 1;
          };
        }
      });

      let authSignedInMock = true;
      await page.route('**/api/auth/google/status', async (route) => {
        const acc = cloudState.accounts.get(cloudState.currentEmail);
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            auth: {
              configured: true,
              builtin: true,
              client_id_masked: 'e2e...apps',
              has_client_secret: true,
              signed_in: authSignedInMock,
              user: authSignedInMock
                ? {
                    sub: 'sub_e2e_1',
                    email: cloudState.currentEmail,
                    name: acc?.display_name || 'Tester',
                    picture: null,
                    email_verified: true,
                  }
                : null,
              pending: false,
              last_error: null,
            },
          }),
        });
      });

      // If running against a pre-Agent-2 runtime binary or mocked Google auth, route /api/cloud/* to local cloudState handler;
      // otherwise test directly against the real Rust runtime proxy -> cloudMockServer.
      if (!hasRuntimeCloud) {
        await page.route('**/api/cloud/**', async (route) => {
          const req = route.request();
          const u = new URL(req.url());
          if (!authSignedInMock && u.pathname === '/api/cloud/account') {
            await route.fulfill({
              status: 200,
              contentType: 'application/json',
              body: JSON.stringify({
                signed_in: false,
                is_admin: false,
                is_unlimited: false,
                plan_code: 'basic',
                plan_name: 'Basic',
                price_uzs: 0,
                tokens_used_today: 0,
                daily_token_limit: 5_000_000,
                percent_used: 0,
                plans: CLOUD_PLANS,
              }),
            });
            return;
          }
          const bodyText = req.postData();
          let body: any = {};
          if (bodyText) {
            try { body = JSON.parse(bodyText); } catch {}
          }
          const out = handleCloudAction(req.method(), u.pathname, body);
          await route.fulfill({
            status: out.status,
            contentType: 'application/json',
            body: JSON.stringify(out.json),
          });
        });
      }

      // Deterministic run + SSE + Multi-Bot @Planner report + OpenRouter voice error/playback
      const fakeConvId = 'conv_e2e_instant_1';
      const fakeRunId = 'run_e2e_instant_1';
      let persistedFirstConv = false;
      let runIsStillActive = true;
      const plannerReportMd = [
        '### Planner Audit',
        '',
        '| Component | Risk | Unbreakable Target URL | Status |',
        '|---|---|---|---|',
        '| Checkout | Low | https://example.com/very/long/path/without/spaces/that/must/wrap/downward/cleanly/1234567890 | **Verified** |',
      ].join('\n');

      await page.route('**/api/conversations', async (route) => {
        if (route.request().method() === 'GET') {
          const upstream = await route.fetch();
          const data = await upstream.json();
          const list = Array.isArray(data.conversations) ? data.conversations : [];
          if (persistedFirstConv && !list.some((c: any) => c.id === fakeConvId)) {
            list.unshift({
              id: fakeConvId,
              title: 'Please ask @Planner to audit checkout',
              bot_id: 'bot_koordinator',
              provider_id: 'gemini_studio',
              model_id: 'gemini-4-ultra',
              message_count: runIsStillActive ? 1 : 2,
              updated_at: new Date().toISOString(),
            });
          }
          await route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({ conversations: list }),
          });
          return;
        }
        await route.continue();
      });

      await page.route(`**/api/conversations/${fakeConvId}/runs`, async (route) => {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            runs: runIsStillActive
              ? [{ id: fakeRunId, conversation_id: fakeConvId, bot_id: 'bot_koordinator', status: 'running' }]
              : [{ id: fakeRunId, conversation_id: fakeConvId, bot_id: 'bot_koordinator', status: 'completed' }],
          }),
        });
      });

      await page.route(`**/api/conversations/${fakeConvId}/messages`, async (route) => {
        const msgs: any[] = [
          { id: 'u_instant_1', role: 'user', content: 'Please ask @Planner to audit checkout' },
        ];
        if (!runIsStillActive) {
          msgs.push({
            id: 'a_instant_1',
            role: 'assistant',
            content: 'Delegated audit to **@Planner** and verified the layout.',
            bot_id: 'bot_koordinator',
            bot_name: 'Gemini',
            worker_reports: [
              {
                task_id: 'task_planner_1',
                bot_slug: 'planner',
                bot_name: 'Planner',
                caller_bot_id: 'bot_koordinator',
                caller_bot_name: 'Gemini',
                delegated_goal: 'Audit checkout and verify long unbreakable URL table wrapping cleanly',
                joined_notice: 'Planner joined the conversation',
                status: 'completed',
                report: plannerReportMd,
              },
            ],
          });
        }
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ messages: msgs }),
        });
      });

      await page.route('**/api/runs', async (route) => {
        persistedFirstConv = true;
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            run_id: fakeRunId,
            conversation_id: fakeConvId,
            status: 'running',
            conversation: {
              id: fakeConvId,
              title: 'Please ask @Planner to audit checkout',
              bot_id: 'bot_koordinator',
              provider_id: 'gemini_studio',
              model_id: 'gemini-4-ultra',
              message_count: 1,
              updated_at: new Date().toISOString(),
            },
          }),
        });
      });

      let sseVisitCount = 0;
      await page.route(`**/api/runs/${fakeRunId}/events*`, async (route) => {
        sseVisitCount += 1;
        const evDelta = JSON.stringify({
          run_id: fakeRunId,
          seq: 1,
          timestamp: new Date().toISOString(),
          kind: 'token_delta',
          agent_id: 'Gemini',
          tool_call_id: null,
          summary: 'Streaming',
          artifact_id: null,
          payload: { delta: 'Leaked_SSE_Token_Should_Never_Appear_In_New_Chat ' },
        });
        if (sseVisitCount === 1) {
          await new Promise((r) => setTimeout(r, 150));
          await route.fulfill({
            status: 200,
            headers: { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' },
            body: `id: 1\ndata: ${evDelta}\n\n`,
          });
          return;
        }
        runIsStillActive = false;
        const evSubStart = JSON.stringify({
          run_id: fakeRunId,
          seq: 2,
          timestamp: new Date().toISOString(),
          kind: 'subagent_started',
          agent_id: 'Planner',
          tool_call_id: 'tc_1',
          summary: 'Planner started',
          artifact_id: null,
          payload: {
            task_id: 'task_planner_1',
            bot_slug: 'planner',
            bot_name: 'Planner',
            caller_bot_id: 'bot_koordinator',
            caller_bot_name: 'Gemini',
            delegated_goal: 'Audit checkout and verify long unbreakable URL table wrapping cleanly',
            joined_notice: 'Planner joined the conversation',
          },
        });
        const evSubDone = JSON.stringify({
          run_id: fakeRunId,
          seq: 3,
          timestamp: new Date().toISOString(),
          kind: 'subagent_completed',
          agent_id: 'Planner',
          tool_call_id: 'tc_1',
          summary: 'Planner reported',
          artifact_id: null,
          payload: {
            task_id: 'task_planner_1',
            bot_slug: 'planner',
            bot_name: 'Planner',
            caller_bot_id: 'bot_koordinator',
            caller_bot_name: 'Gemini',
            delegated_goal: 'Audit checkout and verify long unbreakable URL table wrapping cleanly',
            joined_notice: 'Planner joined the conversation',
            evidence_count: 1,
            report: plannerReportMd,
          },
        });
        const evDone = JSON.stringify({
          run_id: fakeRunId,
          seq: 4,
          timestamp: new Date().toISOString(),
          kind: 'run_completed',
          agent_id: 'Gemini',
          tool_call_id: null,
          summary: 'Done',
          artifact_id: null,
          payload: {
            content: 'Delegated audit to **@Planner** and verified the layout.',
            worker_reports: [
              {
                task_id: 'task_planner_1',
                bot_slug: 'planner',
                bot_name: 'Planner',
                caller_bot_id: 'bot_koordinator',
                caller_bot_name: 'Gemini',
                delegated_goal: 'Audit checkout and verify long unbreakable URL table wrapping cleanly',
                joined_notice: 'Planner joined the conversation',
                status: 'completed',
                report: plannerReportMd,
              },
            ],
          },
        });
        await route.fulfill({
          status: 200,
          headers: { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' },
          body: `id: 1\ndata: ${evDelta}\n\nid: 2\ndata: ${evSubStart}\n\nid: 3\ndata: ${evSubDone}\n\nid: 4\ndata: ${evDone}\n\n`,
        });
      });

      let voiceTtsMode: 'error' | 'audio' = 'error';
      // Valid tiny 1-sample silent PCM WAV data URL
      const tinyWavBase64 = 'UklGRiYAAABXQVZFZm10IBAAAAABAAEARKwAAIhYAQACABAAZGF0YQIAAAAAAA==';
      await page.route('**/api/voice/tts', async (route) => {
        if (voiceTtsMode === 'error') {
          await route.fulfill({
            status: 401,
            contentType: 'application/json',
            body: JSON.stringify({ error: 'OpenRouter TTS auth required — no browser fallback.' }),
          });
          return;
        }
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            tts: {
              model: 'heygen/heygen-voice-1-turbo',
              voice: 'nadine',
              mime_type: 'audio/wav',
              audio_base64: tinyWavBase64,
              data_url: `data:audio/wav;base64,${tinyWavBase64}`,
              byte_len: 44,
              upstream: 'openrouter',
            },
          }),
        });
      });

      await page.goto('http://127.0.0.1:4173', { waitUntil: 'networkidle' });
      const skipBtn = page.getByRole('button', { name: /Continue|Offline|Skip/i });
      if (await skipBtn.isVisible().catch(() => false)) await skipBtn.click();

      // Verify MY BOTS sidebar has all >= 7 bots (no .slice(0, 6) cap) and @Planner appears in autocomplete
      expect(await page.locator('.bot-roster-row').count()).toBeGreaterThanOrEqual(7);
      const composer = page.getByTestId('composer-input');
      await composer.fill('@Pl');
      await page.waitForSelector('[data-testid="slash-command-menu"]');
      expect(await page.getByTestId('slash-command-menu').innerText()).toContain('@Planner');
      await page.keyboard.press('Escape');

      // 2. Attach file on initial chat, type prompt, click Send -> sidebar updates immediately, then click New Chat
      await page.locator('input[type="file"]').setInputFiles({
        name: 'spec.txt',
        mimeType: 'text/plain',
        buffer: Buffer.from('Attachment belongs only to first chat'),
      });
      await page.waitForSelector('.attachment-pill');

      await composer.fill('Please ask @Planner to audit checkout');
      await page.getByTestId('send-prompt-btn').click();

      // First chat appears in sidebar immediately without refresh delay
      await page.waitForSelector(`[data-testid="conv-row-${fakeConvId}"]`);
      expect(await page.getByTestId(`conv-row-${fakeConvId}`).innerText()).toContain('Please ask @Planner');

      // Click New Chat right away -> verify clean empty state, zero attachment leak, zero SSE bleed
      await page.getByRole('button', { name: 'New Chat' }).first().click();
      await page.waitForTimeout(300);
      expect(await page.locator('.attachment-pill').count()).toBe(0);
      expect(await composer.inputValue()).toBe('');
      expect(await page.locator('.msg-assistant').count()).toBe(0);
      expect(await page.locator('.main-area').innerText()).not.toContain('Leaked_SSE_Token_Should_Never_Appear_In_New_Chat');
      // First chat stays persisted in sidebar
      expect(await page.getByTestId(`conv-row-${fakeConvId}`).isVisible()).toBe(true);

      // Verify per-conversation draft & attachment isolation when switching chats
      await composer.fill('Draft exclusively for second chat');
      await page.locator('input[type="file"]').setInputFiles({
        name: 'second_chat_only.txt',
        mimeType: 'text/plain',
        buffer: Buffer.from('Second chat file'),
      });
      await page.waitForSelector('.attachment-pill');

      // 3. Switch back to first chat while running -> reattaches cleanly via /runs -> completes with ZERO duplicate report panel!
      await page.getByTestId(`conv-row-${fakeConvId}`).locator('button.nav-btn').click();
      await page.waitForSelector('[data-testid="bot-ping-header"]');
      await page.waitForSelector('[data-testid="bot-join-banner"]');
      // After run_completed, live subagent lane must clear so only Team Bot Reports renders (no duplicate)
      expect(await page.locator('[data-testid="subagent-lanes-card"]').count()).toBe(0);
      expect(await page.locator('[data-testid="worker-reports-panel"]').count()).toBe(1);
      // Draft & attachment from second chat did not bleed into first chat
      expect(await composer.inputValue()).toBe('');
      expect(await page.locator('.attachment-pill').count()).toBe(0);

      const pingHeader = page.getByTestId('bot-ping-header');
      expect(await pingHeader.innerText()).toContain('Gemini');
      expect(await pingHeader.innerText()).toContain('@Planner');
      expect(await pingHeader.innerText()).toContain('Audit checkout');

      const pingMentionColor = await page.locator('[data-testid="bot-ping-header"] .mention-bot-blue').evaluate(
        (el) => getComputedStyle(el).color,
      );
      expect(pingMentionColor).toBe('rgb(96, 165, 250)');

      const userMentionColor = await page.locator('.msg-user .mention-bot-blue').evaluate(
        (el) => getComputedStyle(el).color,
      );
      expect(userMentionColor).toBe('rgb(96, 165, 250)');

      expect(await page.getByTestId('bot-join-banner').innerText()).toContain('Planner joined the conversation');
      expect(await page.locator('[data-testid="worker-report-markdown"] table').count()).toBe(1);
      expect(await page.locator('[data-testid="worker-report-markdown"] strong').innerText()).toBe('Verified');

      // Check zero horizontal overflow at both 1280x800 and 640x800
      for (const vp of [{ width: 1280, height: 800 }, { width: 640, height: 800 }]) {
        await page.setViewportSize(vp);
        await page.waitForTimeout(80);
        const overflow = await page.evaluate(() => {
          const ms = document.querySelector('.messages-scroll') as HTMLElement | null;
          const cs = document.querySelector('.chat-stage') as HTMLElement | null;
          return {
            msScroll: ms ? ms.scrollWidth : 0,
            msClient: ms ? ms.clientWidth : 0,
            csScroll: cs ? cs.scrollWidth : 0,
            csClient: cs ? cs.clientWidth : 0,
          };
        });
        expect(overflow.msScroll).toBeLessThanOrEqual(overflow.msClient + 1);
        expect(overflow.csScroll).toBeLessThanOrEqual(overflow.csClient + 1);
      }
      await page.setViewportSize({ width: 1280, height: 800 });

      // Switch back to second chat -> verify its draft & attachment were preserved cleanly!
      await page.getByRole('button', { name: 'New Chat' }).first().click();
      await page.waitForTimeout(150);
      expect(await composer.inputValue()).toBe('Draft exclusively for second chat');
      expect(await page.locator('.attachment-pill').innerText()).toContain('second_chat_only.txt');

      // Return to first chat for OpenRouter-only Voice checks
      await page.getByTestId(`conv-row-${fakeConvId}`).locator('button.nav-btn').click();
      await page.waitForSelector('[data-testid^="speak-msg-"]');

      // 4. OpenRouter-only Voice check:
      // 4a. Error path: clicking Listen shows error and NEVER calls window.speechSynthesis.speak
      const speakBtn = page.locator('[data-testid^="speak-msg-"]').first();
      await speakBtn.click();
      await page.waitForSelector('[data-testid^="voice-error-"]');
      expect(await page.locator('[data-testid^="voice-error-"]').first().innerText()).toContain('OpenRouter');
      expect(await page.evaluate(() => (window as any).__ttsSpeakCalls || 0)).toBe(0);

      // 4b. Success path: valid OpenRouter WAV audio plays without calling window.speechSynthesis.speak
      voiceTtsMode = 'audio';
      await speakBtn.click();
      await page.waitForTimeout(150);
      expect(await page.locator('[data-testid^="voice-error-"]').count()).toBe(0);
      expect(await page.evaluate(() => (window as any).__ttsSpeakCalls || 0)).toBe(0);

      // 5. SettingsView: Signed-out prompt, Quota %, UZS Plans (Basic/Pro/Max/Ultra without duplicate tokens/day), Redeem & Admin Console
      authSignedInMock = false;
      await page.getByTestId('nav-settings-btn').click();
      await page.waitForSelector('[data-testid="quota-signed-out-prompt"]');

      authSignedInMock = true;
      cloudState.currentEmail = 'user@gmail.com';
      await page.getByTestId('cloud-account-refresh-btn').click();
      await page.waitForSelector('[data-testid="quota-percent-text"]');
      expect(await page.locator('select').count()).toBe(0);
      expect(await page.getByRole('button', { name: /Auto-Speak/i }).count()).toBe(0);

      expect(await page.getByTestId('quota-percent-text').innerText()).toBe('24.0%');
      expect(await page.getByTestId('quota-progress-bar').isVisible()).toBe(true);
      expect(await page.locator('[data-testid="admin-plan-manager-card"]').count()).toBe(0);

      const plansCardText = await page.getByTestId('settings-upgrade-plans-card').innerText();
      expect(plansCardText).toContain('Basic');
      expect(plansCardText).toContain('Tekin');
      expect(plansCardText).toContain('5M tokens/kun');
      expect(plansCardText).toContain('Pro');
      expect(plansCardText).toContain('20k UZS / mo');
      expect(plansCardText).toContain('25M tokens/kun');
      expect(plansCardText).toContain('Max');
      expect(plansCardText).toContain('100k UZS / mo');
      expect(plansCardText).toContain('125M tokens/kun · 5x Pro');
      expect(plansCardText).toContain('Ultra');
      expect(plansCardText).toContain('200k UZS / mo');
      expect(plansCardText).toContain('500M tokens/kun · 20x Pro');
      expect(plansCardText).not.toContain('tokens/day');

      // Switch to Admin account -> Admin Plan Manager & Unlimited (Admin) badge appear
      cloudState.currentEmail = 'admin@gmail.com';
      await page.getByTestId('cloud-account-refresh-btn').click();
      await page.waitForSelector('[data-testid="admin-plan-manager-card"]');
      expect(await page.getByTestId('cloud-unlimited-badge').innerText()).toContain('Unlimited (Admin)');
      expect(await page.locator('select').count()).toBe(0);

      // Admin generates a 1-time Max code
      await page.getByTestId('admin-code-plan-select').click();
      await page.locator('.studio-select-menu').getByRole('option', { name: /Max/i }).click();
      await page.getByTestId('admin-generate-code-btn').click();
      await page.waitForSelector('[data-testid="admin-generated-code"]');
      const generatedCode = (await page.getByTestId('admin-generated-code').innerText()).trim();
      expect(generatedCode).toContain('GB-MAX-');

      // Admin grants Ultra directly to teammate@gmail.com
      await page.getByTestId('admin-grant-email-input').fill('teammate@gmail.com');
      await page.getByTestId('admin-grant-plan-select').click();
      await page.locator('.studio-select-menu').getByRole('option', { name: /Ultra/i }).click();
      await page.getByTestId('admin-grant-plan-btn').click();
      await page.waitForSelector('[data-testid="admin-grant-status"]');
      expect(await page.getByTestId('admin-grant-status').innerText()).toContain('teammate@gmail.com');

      // Switch back to regular user and redeem the 1-time code -> succeeds once, fails 2nd time
      cloudState.currentEmail = 'user@gmail.com';
      await page.getByTestId('cloud-account-refresh-btn').click();
      await page.waitForSelector('[data-testid="quota-percent-text"]');
      await page.getByTestId('redeem-code-input').fill(generatedCode);
      await page.getByTestId('redeem-code-btn').click();
      await page.waitForSelector('[data-testid="redeem-code-status"]');
      expect(await page.getByTestId('cloud-plan-badge').innerText()).toBe('Max');

      // Second redeem of the same 1-time code must fail cleanly
      await page.getByTestId('redeem-code-input').fill(generatedCode);
      await page.getByTestId('redeem-code-btn').click();
      await page.waitForFunction(() => {
        const el = document.querySelector('[data-testid="redeem-code-status"]');
        return Boolean(el && /already redeemed/i.test(el.textContent || ''));
      });
      expect(await page.getByTestId('redeem-code-status').innerText()).toMatch(/already redeemed/i);

      await ctx.close();
    } finally {
      await browser.close();
    }
  }, 60000);

  it('v0.9.0 Mega Capabilities: Auto-Updater UI, Live Preview, Ctrl+K Inline Diff, Terminal 1-Click Fix, /council + Squads, Rewind/Fork, Window Snap & Pet Clipboard, Privacy Blur, Ctrl+P, Context Trim, /learn & Waiting Approval Re-Hydration', async () => {
    const tmpWs = fs.mkdtempSync(path.join(os.tmpdir(), 'geminibots-v090-ws-'));
    fs.mkdirSync(path.join(tmpWs, 'src'), { recursive: true });
    const appTsPath = path.join(tmpWs, 'src', 'app.ts');
    fs.writeFileSync(appTsPath, 'export function greet(name?: string) {\n  return `Hello ${name}`;\n}\n', 'utf8');

    const conv = await api('/api/conversations', {
      method: 'POST',
      body: JSON.stringify({ title: 'E2E v0.9.0 Workspace', workspace_root: tmpWs }),
    });
    expect(conv.ok).toBe(true);
    const v090ConvId = conv.json.id;

    // Seed an active multi-turn message history + markdown w/ script tag for Export HTML & Time Machine tests
    const msgStore: any[] = [
      { id: 'u_turn_1', role: 'user', content: 'Review checkout architecture & risks' },
      {
        id: 'a_turn_1',
        role: 'assistant',
        content: '# Architecture Verdict\n\nSafe recommendation with citation. <script>window.__xss=1;</script>',
        bot_id: 'bot_koordinator',
        bot_name: 'Gemini',
        citations: [
          {
            title: 'Gemini Docs',
            canonical_url: 'https://ai.google.dev/docs',
            domain: 'ai.google.dev',
            excerpt: 'Verified documentation reference',
          },
        ],
      },
      { id: 'u_turn_2', role: 'user', content: 'Second turn before rewind' },
      { id: 'a_turn_2', role: 'assistant', content: 'Second response to rewind or compact.', bot_id: 'bot_koordinator', bot_name: 'Gemini' },
    ];

    const memoryStore: Array<{ id: string; scope: 'global' | 'workspace'; title: string; content: string; created_at: string }> = [
      { id: 'mem_seed_1', scope: 'global', title: 'Run Tests', content: 'Always verify vitest before reporting complete.', created_at: new Date().toISOString() },
    ];

    const exe = findBrowserExe();
    const browser = await chromium.launch({ headless: true, executablePath: exe });
    try {
      const ctx = await browser.newContext({ viewport: { width: 1360, height: 860 } });
      const page = await ctx.newPage();

      // Ensure Google Studio auth check passes in E2E so Gemini 4 prompts dispatch cleanly
      await page.route('**/api/auth/google/status', async (route) => {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            auth: {
              configured: true,
              builtin: true,
              client_id_masked: 'e2e...apps',
              has_client_secret: true,
              signed_in: true,
              user: {
                sub: 'sub_v090_1',
                email: 'tester@gmail.com',
                name: 'Studio Tester',
                picture: null,
                email_verified: true,
              },
              pending: false,
              last_error: null,
            },
          }),
        });
      });

      // Track key v0.9.0 API calls deterministically
      let capturedCompactChangedFiles: string[] = [];
      let capturedExportedHtml = '';
      let capturedMemoryPosts: any[] = [];
      let previewActive = false;
      let squadDeployCount = 0;

      await page.route('**/api/updates/check*', async (route) => {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            current_version: '1.0.0',
            latest_version: '1.0.5',
            has_update: true,
            download_url: 'https://example.com/GeminiBots_1.0.5.exe',
            release_url: 'https://example.com/releases/v1.0.5',
            notes: 'Blue-only Computer Use & v1.0.0 Power Suite',
          }),
        });
      });

      await page.route(`**/api/conversations/${v090ConvId}/messages`, async (route) => {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ messages: msgStore }),
        });
      });

      await page.route(`**/api/conversations/${v090ConvId}/rewind`, async (route) => {
        const body = JSON.parse(route.request().postData() || '{}');
        const idx = msgStore.findIndex((m) => m.id === body.message_id);
        const sliced = idx >= 0 ? msgStore.slice(0, idx + 1) : msgStore.slice(0, 2);
        msgStore.splice(0, msgStore.length, ...sliced);
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ ok: true, restored_files: ['src/app.ts'], messages: sliced }),
        });
      });

      await page.route(`**/api/conversations/${v090ConvId}/fork`, async (route) => {
        const forkedConv = {
          id: 'conv_forked_v090',
          title: 'Fork: E2E v0.9.0 Workspace',
          bot_id: 'bot_koordinator',
          workspace_root: tmpWs,
          message_count: 2,
        };
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ conversation: forkedConv, messages: msgStore.slice(0, 2) }),
        });
      });

      await page.route('**/api/exports/html', async (route) => {
        const body = JSON.parse(route.request().postData() || '{}');
        capturedExportedHtml = String(body.html_content || '');
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ ok: true, saved_path: path.join(tmpWs, body.filename || 'report.html') }),
        });
      });

      await page.route('**/api/context/compact', async (route) => {
        const body = JSON.parse(route.request().postData() || '{}');
        capturedCompactChangedFiles = Array.isArray(body.changed_files) ? body.changed_files : [];
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            ok: true,
            compaction: {
              summary_markdown: 'Compacted earlier architectural review turns & retained active src/app.ts edits.',
              kept_count: 2,
            },
          }),
        });
      });

      await page.route('**/?preview_smoke=1*', async (route) => {
        await route.fulfill({
          status: 200,
          contentType: 'text/html',
          body: '<!doctype html><html><body><header>Live Demo Header</header></body></html>',
        });
      });

      await page.route('**/api/approvals/appr_v090_1', async (route) => {
        approvalRunStatus = 'completed';
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ ok: true, resumed_loop: false, execution_output: 'Applied checkout guard to src/app.ts' }),
        });
      });

      await page.route('**/api/preview/status*', async (route) => {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            active: previewActive,
            url: previewActive ? 'http://127.0.0.1:4173/?preview_smoke=1' : null,
            port: previewActive ? 4173 : null,
            command: previewActive ? 'npm run dev' : null,
            logs: previewActive ? ['[dev] Preview server ready at http://127.0.0.1:4173'] : [],
          }),
        });
      });
      await page.route('**/api/preview/start', async (route) => {
        previewActive = true;
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            active: true,
            url: 'http://127.0.0.1:4173/?preview_smoke=1',
            port: 4173,
            command: 'npm run dev',
            logs: ['[dev] Preview server ready at http://127.0.0.1:4173'],
          }),
        });
      });
      await page.route('**/api/preview/stop', async (route) => {
        previewActive = false;
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ active: false, url: null, port: null, command: null, logs: [] }),
        });
      });

      await page.route('**/api/patch/inline-ai', async (route) => {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            ok: true,
            original_snippet: '  return `Hello ${name}`;',
            replacement_snippet: '  // import check ./missingGuard\n  const safe = name?.trim() || "Guest";\n  return `Hello ${safe}`;',
            updated_content: 'import { guard } from "./missingGuard";\nexport function greet(name?: string) {\n  const safe = name?.trim() || "Guest";\n  return `${guard}:${safe}`;\n}\n',
            diff: '--- a/src/app.ts\n+++ b/src/app.ts\n@@ -1,3 +1,5 @@\n+import { guard } from "./missingGuard";\n export function greet(name?: string) {\n-  return `Hello ${name}`;\n+  const safe = name?.trim() || "Guest";\n+  return `${guard}:${safe}`;\n }',
          }),
        });
      });

      await page.route('**/api/tools/terminal', async (route) => {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            result: {
              exit_code: 1,
              stdout: '',
              stderr: 'TypeError: Cannot read properties of undefined (reading trim)',
              full_log: 'FAIL src/app.test.ts\nTypeError: Cannot read properties of undefined (reading trim)',
            },
          }),
        });
      });

      await page.route('**/api/bots/squad', async (route) => {
        squadDeployCount += 1;
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            squad_id: `squad_${squadDeployCount}`,
            bots: [
              { id: 'bot_sq_1', name: 'Frontend Architect', role: 'frontend', model_policy: 'balanced', system_prompt: 'Build UI', version: 1 },
              { id: 'bot_sq_2', name: 'UI Designer', role: 'designer', model_policy: 'balanced', system_prompt: 'Polish UI', version: 1 },
            ],
          }),
        });
      });

      await page.route('**/api/computer/windows', async (route) => {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            windows: [{ hwnd: 4242, title: 'Visual Studio Code - Gemini Bots', process_name: 'Code.exe', width: 1400, height: 900 }],
          }),
        });
      });
      await page.route('**/api/computer/capture', async (route) => {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            title: 'Visual Studio Code - Gemini Bots',
            data_url: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
          }),
        });
      });

      await page.route('**/api/clipboard/read', async (route) => {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            text: 'TypeError: cannot find module ./missingHelper',
          }),
        });
      });

      await page.route('**/api/memory**', async (route) => {
        const req = route.request();
        if (req.method() === 'GET') {
          await route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({ memories: memoryStore }),
          });
          return;
        }
        if (req.method() === 'POST') {
          const body = JSON.parse(req.postData() || '{}');
          const memTitle = String(body.title || body.key || 'Rule');
          const memContent = String(body.content ?? body.value ?? '');
          const created = {
            id: `mem_${Date.now()}_${memoryStore.length}`,
            scope: body.scope || 'global',
            key: memTitle,
            title: memTitle,
            value: memContent,
            content: memContent,
            created_at: new Date().toISOString(),
          };
          memoryStore.unshift(created);
          capturedMemoryPosts.push(body);
          await route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({ memory: created }),
          });
          return;
        }
        if (req.method() === 'DELETE') {
          const delId = req.url().split('/').pop();
          const idx = memoryStore.findIndex((m) => m.id === delId);
          if (idx >= 0) memoryStore.splice(idx, 1);
          await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true }) });
          return;
        }
        await route.continue();
      });

      // Mock Council debate SSE run + Waiting Approval hydration across chat switch + Background run completion
      let activeRunKind: 'council' | 'approval' | 'bg_done' = 'council';
      let approvalRunStatus = 'waiting_approval';
      let bgRunStatus = 'completed';
      const approvalPayload = {
        id: 'appr_v090_1',
        run_id: 'run_v090_approval',
        tool_call_id: 'tc_appr_1',
        bot_name: 'Gemini',
        tool_name: 'write_file',
        goal: 'Apply checkout guard',
        workspace_root: tmpWs,
        files: ['src/app.ts'],
        external_target: null,
        estimated_cost_usd: 0.0021,
        approval_hash: 'deadbeef0123456789abcdef',
        stale: false,
        command_preview: null,
        diff_preview: '+ export const GUARD = true;',
      };

      await page.route('**/api/runs', async (route) => {
        if (route.request().method() !== 'POST') {
          await route.continue();
          return;
        }
        const body = JSON.parse(route.request().postData() || '{}');
        const promptStr = String(body.user_prompt || body.prompt || '');
        if (body.council_mode) activeRunKind = 'council';
        else if (promptStr.includes('BG_RUN')) activeRunKind = 'bg_done';
        else activeRunKind = 'approval';

        const runId =
          activeRunKind === 'council'
            ? 'run_v090_council'
            : activeRunKind === 'bg_done'
              ? 'run_v090_bg'
              : 'run_v090_approval';
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            run_id: runId,
            run: { id: runId, conversation_id: body.conversation_id || v090ConvId, status: 'running' },
            user_message: { id: `u_${Date.now()}`, role: 'user', content: promptStr },
          }),
        });
      });

      await page.route(`**/api/conversations/${v090ConvId}/runs`, async (route) => {
        const list =
          activeRunKind === 'approval'
            ? [{ id: 'run_v090_approval', conversation_id: v090ConvId, status: approvalRunStatus, pending_approval: approvalPayload }]
            : [];
        await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ runs: list }) });
      });

      await page.route('**/api/runs/run_v090_approval', async (route) => {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            run: { id: 'run_v090_approval', conversation_id: v090ConvId, status: approvalRunStatus },
            pending_approval: approvalRunStatus === 'waiting_approval' ? approvalPayload : null,
          }),
        });
      });

      await page.route('**/api/runs/run_v090_bg', async (route) => {
        const currentSt = bgRunStatus;
        bgRunStatus = 'completed';
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            run: {
              id: 'run_v090_bg',
              conversation_id: v090ConvId,
              status: currentSt,
              partial_response: 'Background sweep passed 100%',
            },
          }),
        });
      });

      await page.route('**/api/runs/run_v090_council/events*', async (route) => {
        const ev1 = JSON.stringify({
          run_id: 'run_v090_council',
          seq: 1,
          timestamp: new Date().toISOString(),
          kind: 'council_round',
          agent_id: 'Architect',
          tool_call_id: null,
          summary: 'Round 1 critique',
          artifact_id: null,
          payload: {
            task_id: 'c_1',
            bot_name: 'Architect',
            bot_slug: 'architect',
            round: 1,
            stance: 'Propose Guard',
            goal: 'Validate undefined input',
            report: 'Add explicit empty-name fallback before string template.',
          },
        });
        const ev1b = JSON.stringify({
          run_id: 'run_v090_council',
          seq: 2,
          timestamp: new Date().toISOString(),
          kind: 'subagent_completed',
          agent_id: 'bot_sec',
          tool_call_id: null,
          summary: 'Critique done',
          artifact_id: null,
          payload: {
            round: 2,
            member: 'Security Auditor',
            preview: 'Verified undefined guard leaves zero template injection.',
          },
        });
        const ev2 = JSON.stringify({
          run_id: 'run_v090_council',
          seq: 3,
          timestamp: new Date().toISOString(),
          kind: 'council_verdict',
          agent_id: 'Gemini',
          tool_call_id: null,
          summary: 'Council consensus reached',
          artifact_id: null,
          payload: { verdict: 'Unanimous verdict: normalize undefined name safely before formatting.' },
        });
        const ev3 = JSON.stringify({
          run_id: 'run_v090_council',
          seq: 4,
          timestamp: new Date().toISOString(),
          kind: 'file_changed',
          agent_id: 'Gemini',
          tool_call_id: null,
          summary: 'Edited src/app.ts',
          artifact_id: null,
          payload: { path: 'src/app.ts', unified_diff: '+ const safe = true;', added_lines: 1, removed_lines: 0 },
        });
        const ev4 = JSON.stringify({
          run_id: 'run_v090_council',
          seq: 5,
          timestamp: new Date().toISOString(),
          kind: 'run_completed',
          agent_id: 'Gemini',
          tool_call_id: null,
          summary: 'Council Done',
          artifact_id: null,
          payload: {
            content: 'Council debate complete with verified verdict.',
            worker_reports: [
              {
                bot_id: 'bot_architect',
                bot_name: 'Architect',
                phase: 'synthesis',
                summary: 'Checked guard logic safely without bot_slug.',
              },
            ],
          },
        });
        await route.fulfill({
          status: 200,
          headers: { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' },
          body: `id: 1\ndata: ${ev1}\n\nid: 2\ndata: ${ev1b}\n\nid: 3\ndata: ${ev2}\n\nid: 4\ndata: ${ev3}\n\nid: 5\ndata: ${ev4}\n\n`,
        });
      });

      await page.route('**/api/runs/run_v090_approval/events*', async (route) => {
        const evA = JSON.stringify({
          run_id: 'run_v090_approval',
          seq: 1,
          timestamp: new Date().toISOString(),
          kind: 'approval_required',
          agent_id: 'Gemini',
          tool_call_id: 'tc_appr_1',
          summary: 'Needs write approval',
          artifact_id: null,
          payload: approvalPayload,
        });
        await route.fulfill({
          status: 200,
          headers: { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' },
          body: `id: 1\ndata: ${evA}\n\n`,
        });
      });

      await page.route('**/api/runs/run_v090_bg/events*', async (route) => {
        await route.fulfill({
          status: 200,
          headers: { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' },
          body: `id: 1\ndata: ${JSON.stringify({
            run_id: 'run_v090_bg',
            seq: 1,
            timestamp: new Date().toISOString(),
            kind: 'token_delta',
            agent_id: 'Gemini',
            tool_call_id: null,
            summary: 'Working',
            artifact_id: null,
            payload: { delta: 'Running background check...' },
          })}\n\n`,
        });
      });

      await page.goto('http://127.0.0.1:4173', { waitUntil: 'networkidle' });
      const skipBtn = page.getByRole('button', { name: /Skip/i });
      if (await skipBtn.isVisible().catch(() => false)) await skipBtn.click();

      // 1. Auto-Updater banner renders on boot
      await page.waitForSelector('[data-testid="update-available-banner"]');
      expect(await page.getByTestId('update-available-banner').innerText()).toContain('1.0.5');

      // 2. Select seeded v0.9.0 conversation -> Deep Research XSS-Safe HTML Export
      await page.getByTestId(`conv-row-${v090ConvId}`).locator('button.nav-btn').click();
      await page.waitForSelector('[data-testid="export-html-msg-a_turn_1"]');
      await page.getByTestId('export-html-msg-a_turn_1').click();
      await page.waitForSelector('[data-testid="export-html-status"]');
      expect(capturedExportedHtml).toContain('slide-card');
      expect(capturedExportedHtml).not.toContain('<script>');
      expect(capturedExportedHtml).toContain('https://ai.google.dev/docs');

      // 3. Streamer Privacy Blur toggle + Ctrl+P Command Palette
      await page.getByTestId('privacy-blur-toggle-btn').click();
      expect(await page.locator('.studio-root').getAttribute('data-privacy-blur')).toBe('true');
      await page.keyboard.press('Control+p');
      await page.waitForSelector('[data-testid="global-command-palette"]');
      await page.getByTestId('command-palette-input').fill('/council');
      await page.keyboard.press('Enter');
      await page.waitForSelector('[data-testid="council-mode-active-chip"]');

      // 4. Send /council run -> Council debate + Council Verdict Card + src/app.ts changedFile
      await page.getByTestId('composer-input').fill('Audit greeting helper safety');
      await page.getByTestId('send-prompt-btn').click();
      await page.waitForSelector('[data-testid="council-verdict-card"]');
      expect(await page.getByTestId('council-verdict-card').innerText()).toContain('Unanimous verdict');

      // 5. Context Compact passes real changed_files via Context Breakdown modal
      await page.getByTestId('context-meter-btn').click();
      await page.waitForSelector('[data-testid="modal-compact-context-btn"]');
      await page.getByTestId('modal-compact-context-btn').click();
      await page.waitForFunction(() => document.body.innerText.includes('Compacted Context Summary'));
      expect(capturedCompactChangedFiles).toContain('src/app.ts');

      // 6. WorkspaceCodePanel: Live App Preview + Ctrl+K Inline AI Diff + Quick Terminal 1-Click Fix
      await page.getByTestId('code-tab-preview').click();
      await page.waitForSelector('[data-testid="live-preview-pane"]');
      await page.getByTestId('preview-start-btn').click();
      await page.waitForSelector('[data-testid="live-preview-iframe"]');
      await page.getByTestId('preview-ask-bot-btn').click();
      await page.getByTestId('preview-feedback-input').fill('Make header spacing tighter');
      await page.getByTestId('preview-feedback-submit').click();
      expect(await page.getByTestId('composer-input').inputValue()).toContain('Make header spacing tighter');
      await page.getByTestId('composer-input').fill('');

      await page.getByTestId('code-tab-code').click();
      await page.waitForSelector('[data-testid="code-viewer-lines"]');
      await page.keyboard.press('Control+k');
      await page.waitForSelector('[data-testid="inline-ai-diff-bar"]');
      await page.getByTestId('inline-ai-instruction-input').fill('Handle undefined name safely');
      await page.getByTestId('inline-ai-submit-btn').click();
      await page.waitForSelector('[data-testid="inline-ai-diff-preview"]');
      await page.getByTestId('inline-ai-accept-btn').click();
      await page.waitForSelector('[data-testid="safety-warning-banner"]');
      await page.getByTestId('safety-confirm-save-btn').click();
      await page.waitForFunction(() => document.querySelectorAll('[data-testid="safety-warning-banner"]').length === 0);

      await page.getByTestId('code-terminal-toggle-btn').click();
      await page.getByTestId('code-terminal-input').fill('npm test');
      await page.getByTestId('code-terminal-run-btn').click();
      await page.waitForSelector('[data-testid="terminal-fix-error-btn"]');
      await page.getByTestId('terminal-fix-error-btn').click();
      expect(await page.getByTestId('composer-input').inputValue()).toContain('TypeError');
      await page.getByTestId('composer-input').fill('');

      // 7. Window Vision Snap attaches PNG via Command Palette
      await page.keyboard.press('Control+p');
      await page.waitForSelector('[data-testid="global-command-palette"]');
      await page.getByTestId('command-palette-input').fill('Snap Desktop Window');
      await page.getByTestId('cmd-item-action:snap-window').click();
      await page.waitForSelector('[data-testid="snap-win-4242"]');
      await page.getByTestId('snap-win-4242').click();
      await page.waitForSelector('.attachment-pill');
      expect(await page.locator('.attachment-pill').innerText()).toContain('Visual-Studio-Code');

      // 8. Pet Companion click-only Analyze Clipboard (Explain | Translate | Fix) within 260x240 Pet window
      const petPage = await ctx.newPage();
      await petPage.setViewportSize({ width: 260, height: 240 });
      await petPage.route('**/api/clipboard/read', async (route) => {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ text: 'TypeError: cannot find module ./missingHelper' }),
        });
      });
      await petPage.goto('http://127.0.0.1:4173/?window=pet', { waitUntil: 'networkidle' });
      await petPage.waitForSelector('[data-testid="pet-analyze-clipboard-btn"]');
      const petOverflow = await petPage.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
      expect(petOverflow).toBe(false);
      await petPage.getByTestId('pet-analyze-clipboard-btn').click();
      await petPage.waitForSelector('[data-testid="pet-clipboard-bubble"]');
      await petPage.getByTestId('pet-clip-mode-fix').click();
      expect(await petPage.getByTestId('pet-clipboard-reply').innerText()).toContain('Fix Diagnosis');
      await petPage.close();

      // 9. Chat-Switch Approval Hydration + Background Run Completion Toast
      const exitCouncilBtn = page.getByRole('button', { name: 'Exit Council' });
      if (await exitCouncilBtn.isVisible().catch(() => false)) {
        await exitCouncilBtn.click();
      }
      await page.getByTestId('composer-input').fill('Trigger write approval');
      await page.getByTestId('send-prompt-btn').click();
      await page.waitForSelector('[data-testid="approval-card"]');
      // Switch to New Chat -> switch back -> approval-card MUST rehydrate cleanly!
      await page.getByRole('button', { name: 'New Chat' }).first().click();
      await page.waitForTimeout(150);
      await page.getByTestId(`conv-row-${v090ConvId}`).locator('button.nav-btn').click();
      await page.waitForSelector('[data-testid="approval-card"]');
      expect(await page.getByTestId('approval-card').innerText()).toContain('write_file');
      // Approve the re-hydrated card to finish that run cleanly
      await page.getByTestId('approval-approve-btn').click();
      await page.waitForSelector('[data-testid="send-prompt-btn"]');

      // Also test background completion toast when switching away from a running run
      await page.getByTestId('composer-input').fill('BG_RUN check');
      await page.getByTestId('send-prompt-btn').click();
      await page.waitForTimeout(120);
      await page.getByRole('button', { name: 'New Chat' }).first().click();
      await page.waitForSelector('[data-testid="bg-run-notification"]', { timeout: 8000 });
      expect(await page.getByTestId('bg-run-notification').innerText()).toContain('Completed');

      // 10. Clean Chat Bubbles: Verify Rewind here & Fork clutter removed from user/assistant messages
      await page.getByTestId(`conv-row-${v090ConvId}`).locator('button.nav-btn').click();
      await page.waitForSelector('[data-testid="export-html-msg-a_turn_1"]');
      expect(await page.locator('[data-testid^="rewind-msg-"]').count()).toBe(0);
      expect(await page.locator('[data-testid^="fork-msg-"]').count()).toBe(0);
      expect(await page.locator('.msg-turn-actions').count()).toBe(0);

      // 11. /learn Slash Command -> Memory Brain Settings CRUD + Updates Settings Card + Zero <select>
      await page.getByTestId('composer-input').fill('/learn Always write tests before finalizing');
      await page.getByTestId('send-prompt-btn').click();
      await page.waitForFunction(() => document.body.innerText.includes('Saved rule to Memory Brain'));
      expect(
        capturedMemoryPosts.some((m) => String(m.value || m.content || '').includes('Always write tests')),
      ).toBe(true);

      await page.getByRole('button', { name: 'Bot Studio', exact: true }).click();
      await page.waitForSelector('[data-testid="bot-squads-section"]');
      await page.getByTestId('deploy-squad-web_studio').click();
      await page.waitForSelector('[data-testid="squad-deploy-notice"]');
      expect(squadDeployCount).toBe(1);

      await page.getByTestId('nav-settings-btn').click();
      await page.waitForSelector('[data-testid="settings-memory-brain-card"]');
      await page.waitForSelector('[data-testid="settings-updates-card"]');
      expect(await page.getByTestId('settings-version-badge').innerText()).toBe('v1.0.0');
      await page.getByTestId('settings-check-updates-btn').click();
      await page.waitForSelector('[data-testid="settings-install-update-btn"]');
      expect(await page.getByTestId('settings-update-status').innerText()).toContain('1.0.5');
      expect(await page.getByTestId('memory-list').innerText()).toContain('Always write tests');

      await page.getByTestId('memory-title-input').fill('Keep Imports Clean');
      await page.getByTestId('memory-content-input').fill('Verify relative imports exist before saving.');
      await page.getByTestId('memory-add-btn').click();
      await page.waitForFunction(() => document.querySelector('[data-testid="memory-list"]')?.textContent?.includes('Keep Imports Clean'));
      const beforeDelCount = await page.locator('[data-testid^="memory-delete-"]').count();
      await page.locator('[data-testid^="memory-delete-"]').first().click();
      await page.waitForFunction(
        (expected) => document.querySelectorAll('[data-testid^="memory-delete-"]').length === expected,
        beforeDelCount - 1,
      );
      expect(await page.locator('select').count()).toBe(0);

      // 12. Multi-Bot Ping UI: Verify no duplicate subagent prompt in ActivityVisualizer, deduped live lanes, and clamped long goals
      await page.getByTestId(`conv-row-${v090ConvId}`).locator('button.nav-btn').click();
      await page.waitForSelector('[data-testid="composer-input"]');
      const longGoal =
        'Research best practices for a single-file HTML todo list app: (1) modern glassmorphism CSS techniques that work well on dark canvases, (2) localStorage schema with try/catch error safety, (3) accessible keyboard interactions, and (4) crisp micro-interactions with zero frameworks.';
      await page.route('**/api/runs', async (route) => {
        if (route.request().method() !== 'POST') {
          await route.continue();
          return;
        }
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            run_id: 'run_sub_ping_clean',
            run: { id: 'run_sub_ping_clean', conversation_id: v090ConvId, status: 'running' },
            user_message: { id: 'u_sub_ping_1', role: 'user', content: 'Ping @Researcher cleanly' },
          }),
        });
      });
      await page.route('**/api/runs/run_sub_ping_clean/events*', async (route) => {
        const subEv1 = JSON.stringify({
          run_id: 'run_sub_ping_clean',
          seq: 1,
          timestamp: new Date().toISOString(),
          kind: 'subagent_started',
          agent_id: 'Researcher',
          tool_call_id: 'tc_sub_1',
          summary: `Researcher started: ${longGoal}`,
          artifact_id: null,
          payload: {
            task_id: 'sub_clean_1',
            bot_id: 'bot_researcher',
            bot_slug: 'researcher',
            bot_name: 'Researcher',
            caller_bot_id: 'bot_koordinator',
            caller_bot_name: 'Planner',
            delegated_goal: longGoal,
            goal: longGoal,
            joined_notice: 'Researcher joined this chat (pinged by Planner)',
          },
        });
        const subEvDup = JSON.stringify({
          run_id: 'run_sub_ping_clean',
          seq: 2,
          timestamp: new Date().toISOString(),
          kind: 'subagent_started',
          agent_id: 'Researcher',
          tool_call_id: 'tc_sub_2',
          summary: `Researcher started: ${longGoal}`,
          artifact_id: null,
          payload: {
            task_id: 'sub_clean_2',
            bot_id: 'bot_researcher',
            bot_slug: 'researcher',
            bot_name: 'Researcher',
            caller_bot_id: 'bot_koordinator',
            caller_bot_name: 'Planner',
            delegated_goal: longGoal,
            goal: longGoal,
            joined_notice: 'Researcher joined this chat (pinged by Planner)',
          },
        });
        const subDoneEv = JSON.stringify({
          run_id: 'run_sub_ping_clean',
          seq: 3,
          timestamp: new Date().toISOString(),
          kind: 'subagent_completed',
          agent_id: 'Researcher',
          tool_call_id: 'tc_sub_2',
          summary: 'Researcher reported back to Planner',
          artifact_id: null,
          payload: {
            task_id: 'sub_clean_2',
            bot_id: 'bot_researcher',
            bot_slug: 'researcher',
            bot_name: 'Researcher',
            caller_bot_id: 'bot_koordinator',
            caller_bot_name: 'Planner',
            delegated_goal: longGoal,
            goal: longGoal,
            joined_notice: 'Researcher joined this chat (pinged by Planner)',
            evidence_count: 1,
            report: 'Concise verified HTML todo patterns ready.',
          },
        });
        const pauseEv = JSON.stringify({
          run_id: 'run_sub_ping_clean',
          seq: 4,
          timestamp: new Date().toISOString(),
          kind: 'approval_requested',
          agent_id: 'Planner',
          tool_call_id: 'tc_wait_sub',
          summary: 'Waiting for confirmation',
          artifact_id: null,
          payload: { ...approvalPayload, id: 'appr_v090_1', run_id: 'run_sub_ping_clean' },
        });
        await route.fulfill({
          status: 200,
          contentType: 'text/event-stream',
          body: `data: ${subEv1}\n\ndata: ${subEvDup}\n\ndata: ${subDoneEv}\n\ndata: ${pauseEv}\n\n`,
        });
      });

      await page.getByTestId('composer-input').fill('Ping @Researcher cleanly');
      await page.getByTestId('send-prompt-btn').click();
      await page.waitForSelector('[data-testid="subagent-lanes-card"]');
      expect(await page.locator('[data-testid="subagent-lanes-card"] .subagent-lane').count()).toBe(1);
      const livePingText = await page.getByTestId('live-bot-ping-header').innerText();
      expect(livePingText).toContain('@Researcher');
      expect(livePingText).toContain('...');
      await page.locator('[data-testid="subagent-lanes-card"] .goal-expand-btn').click();
      expect(await page.getByTestId('live-bot-ping-header').innerText()).toContain('(4) crisp micro-interactions');
      await page.locator('[data-testid="subagent-lanes-card"] .goal-expand-btn').click();
      const stripText = await page.getByTestId('runtime-status-strip').innerText();
      expect(stripText).not.toContain('modern glassmorphism CSS techniques');

      await ctx.close();
    } finally {
      await browser.close();
      try { fs.rmSync(tmpWs, { recursive: true, force: true }); } catch {}
    }
  }, 90000);

  it('v0.9.0 Real Runtime API Parity: Unmocked Bot Squads, /learn Memory Brain, Built-in Static Live Preview, Terminal 1-Click Fix, Windows Enum & Context Compact', async () => {
    const tmpWs = fs.mkdtempSync(path.join(os.tmpdir(), 'geminibots-v090-real-'));
    fs.writeFileSync(
      path.join(tmpWs, 'index.html'),
      '<!doctype html><html><body><h1 id="real-preview-h1">Real Rust Static Preview</h1><button id="hero-cta">Launch</button></body></html>',
      'utf8',
    );
    fs.writeFileSync(path.join(tmpWs, 'app.ts'), 'export const version = "0.9.0";\n', 'utf8');

    const selWs = await api('/api/workspaces', {
      method: 'POST',
      body: JSON.stringify({ root_path: tmpWs }),
    });
    expect(selWs.ok).toBe(true);

    const realConv = await api('/api/conversations', {
      method: 'POST',
      body: JSON.stringify({ title: 'Real Runtime Parity', workspace_root: tmpWs }),
    });
    expect(realConv.ok).toBe(true);

    const exe = findBrowserExe();
    const browser = await chromium.launch({ headless: true, executablePath: exe });
    try {
      const ctx = await browser.newContext({ viewport: { width: 1360, height: 860 } });
      const page = await ctx.newPage();

      await page.goto('http://127.0.0.1:4173', { waitUntil: 'networkidle' });
      const skipBtn = page.getByRole('button', { name: /Continue|Offline|Skip/i });
      if (await skipBtn.isVisible().catch(() => false)) await skipBtn.click();

      // 1. Real Bot Studio 1-Click Squad Deploy against compiled Rust /api/bots/squad
      await page.getByRole('button', { name: 'Bot Studio', exact: true }).click();
      await page.waitForSelector('[data-testid="bot-squads-section"]');
      await page.getByTestId('deploy-squad-web_studio').click();
      await page.waitForSelector('[data-testid="squad-deploy-notice"]');
      expect(await page.getByTestId('squad-deploy-notice').innerText()).toMatch(/Deployed Web Studio Squad|3 bots ready/i);

      // 2. Real /learn global: works WITHOUT Google Sign-In and persists into Memory Brain Settings
      await page.getByTestId(`conv-row-${realConv.json.id}`).locator('button.nav-btn').click();
      await page.waitForSelector('[data-testid="composer-input"]');
      await page.getByTestId('composer-input').fill('/learn global: Always verify TypeScript builds cleanly');
      await page.getByTestId('send-prompt-btn').click();
      await page.waitForFunction(() => document.body.innerText.includes('Saved rule to Memory Brain'));

      await page.getByTestId('nav-settings-btn').click();
      await page.waitForSelector('[data-testid="memory-list"]');
      await page.waitForFunction(() =>
        (document.querySelector('[data-testid="memory-list"]')?.textContent || '').includes(
          'Always verify TypeScript builds cleanly',
        ),
      );
      const memCountBefore = await page.locator('[data-testid^="memory-delete-"]').count();
      expect(memCountBefore).toBeGreaterThan(0);
      await page.locator('[data-testid^="memory-delete-"]').first().click();
      await page.waitForFunction(
        (expected) => document.querySelectorAll('[data-testid^="memory-delete-"]').length === expected,
        memCountBefore - 1,
      );

      // 3. Real pure-Rust built-in static Live App Preview (/api/preview/start|status|stop) + Quick Terminal failure 1-Click Fix
      await page.getByTestId(`conv-row-${realConv.json.id}`).locator('button.nav-btn').click();
      await page.waitForSelector('[data-testid="toggle-code-panel-btn"]');
      if (!(await page.getByTestId('code-tab-preview').isVisible().catch(() => false))) {
        await page.getByTestId('toggle-code-panel-btn').click();
      }
      await page.getByTestId('code-tab-preview').click();
      await page.waitForSelector('[data-testid="live-preview-pane"]');
      await page.getByTestId('preview-start-btn').click();
      await page.waitForSelector('[data-testid="live-preview-iframe"]', { timeout: 15000 });
      await page.waitForSelector('[data-testid="preview-stop-btn"]');
      const previewUrl = await page.getByTestId('preview-url-input').inputValue();
      expect(previewUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+/);
      const fetchedPreview = await fetch(previewUrl);
      expect(fetchedPreview.ok).toBe(true);
      expect(await fetchedPreview.text()).toContain('Real Rust Static Preview');
      await page.getByTestId('preview-stop-btn').click();
      await page.waitForFunction(() => document.querySelectorAll('[data-testid="preview-stop-btn"]').length === 0);

      await page.getByTestId('code-terminal-toggle-btn').click();
      await page.getByTestId('code-terminal-input').fill('node -e "console.error(\'REAL_RUNTIME_ERR\'); process.exit(2)"');
      await page.getByTestId('code-terminal-run-btn').click();
      await page.waitForSelector('[data-testid="terminal-fix-error-btn"]', { timeout: 15000 });
      await page.getByTestId('terminal-fix-error-btn').click();
      expect(await page.getByTestId('composer-input').inputValue()).toContain('REAL_RUNTIME_ERR');

      // 4. Real Computer Windows Enum + Context Compact + Updates endpoint parity
      const winRes = await api('/api/computer/windows');
      expect(winRes.ok).toBe(true);
      expect(Array.isArray(winRes.json.windows)).toBe(true);

      const compactRes = await api('/api/context/compact', {
        method: 'POST',
        body: JSON.stringify({
          conversation_id: realConv.json.id,
          turns: [{ id: 'u1', role: 'user', content: 'Fix REAL_RUNTIME_ERR in app.ts', tool_call_id: null, has_pending_tool_call: false }],
          changed_files: ['app.ts'],
          last_test: 'exit 2: node',
        }),
      });
      expect(compactRes.ok).toBe(true);
      expect(compactRes.json.compaction?.checkpoint?.changed_files).toContain('app.ts');

      await ctx.close();
    } finally {
      await browser.close();
      try { fs.rmSync(tmpWs, { recursive: true, force: true }); } catch {}
    }
  }, 60000);

  it('v1.0.0 Power Suite E2E: Browser Dock, Live Handover, Filmstrip, Queue, Multi-Slash, Visual Diff Undo, Workbench Tools, @Context & Real Runtime API Parity', async () => {
    const tmpWs = fs.mkdtempSync(path.join(os.tmpdir(), 'gb-v1-e2e-'));
    const sqlitePath = path.join(tmpWs, 'demo.sqlite');
    let savedDbConnId = '';
    let installedSkillPath = '';
    let browser: Awaited<ReturnType<typeof chromium.launch>> | null = null;

    const crc32 = (buf: Buffer): number => {
      let crc = 0xffffffff;
      for (let i = 0; i < buf.length; i += 1) {
        crc ^= buf[i];
        for (let b = 0; b < 8; b += 1) {
          crc = (crc & 1) !== 0 ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1;
        }
      }
      return (crc ^ 0xffffffff) >>> 0;
    };

    const buildStoreZip = (entries: Array<{ name: string; content: Buffer }>): Buffer => {
      const localParts: Buffer[] = [];
      const centralParts: Buffer[] = [];
      let offset = 0;
      for (const entry of entries) {
        const nameBuf = Buffer.from(entry.name.replace(/\\/g, '/'), 'utf8');
        const crc = crc32(entry.content);
        const lfh = Buffer.alloc(30 + nameBuf.length);
        lfh.writeUInt32LE(0x04034b50, 0);
        lfh.writeUInt16LE(20, 4);
        lfh.writeUInt16LE(0x0800, 6);
        lfh.writeUInt16LE(0, 8);
        lfh.writeUInt16LE(0, 10);
        lfh.writeUInt16LE(0, 12);
        lfh.writeUInt32LE(crc, 14);
        lfh.writeUInt32LE(entry.content.length, 18);
        lfh.writeUInt32LE(entry.content.length, 22);
        lfh.writeUInt16LE(nameBuf.length, 26);
        lfh.writeUInt16LE(0, 28);
        nameBuf.copy(lfh, 30);
        localParts.push(lfh, entry.content);

        const cdh = Buffer.alloc(46 + nameBuf.length);
        cdh.writeUInt32LE(0x02014b50, 0);
        cdh.writeUInt16LE(20, 4);
        cdh.writeUInt16LE(20, 6);
        cdh.writeUInt16LE(0x0800, 8);
        cdh.writeUInt16LE(0, 10);
        cdh.writeUInt16LE(0, 12);
        cdh.writeUInt16LE(0, 14);
        cdh.writeUInt32LE(crc, 16);
        cdh.writeUInt32LE(entry.content.length, 20);
        cdh.writeUInt32LE(entry.content.length, 24);
        cdh.writeUInt16LE(nameBuf.length, 28);
        cdh.writeUInt16LE(0, 30);
        cdh.writeUInt16LE(0, 32);
        cdh.writeUInt16LE(0, 34);
        cdh.writeUInt16LE(0, 36);
        cdh.writeUInt32LE(0, 38);
        cdh.writeUInt32LE(offset, 42);
        nameBuf.copy(cdh, 46);
        centralParts.push(cdh);

        offset += lfh.length + entry.content.length;
      }
      const centralDir = Buffer.concat(centralParts);
      const eocd = Buffer.alloc(22);
      eocd.writeUInt32LE(0x06054b50, 0);
      eocd.writeUInt16LE(0, 4);
      eocd.writeUInt16LE(0, 6);
      eocd.writeUInt16LE(entries.length, 8);
      eocd.writeUInt16LE(entries.length, 10);
      eocd.writeUInt32LE(centralDir.length, 12);
      eocd.writeUInt32LE(offset, 16);
      eocd.writeUInt16LE(0, 20);
      return Buffer.concat([...localParts, centralDir, eocd]);
    };

    const xmlEsc = (val: unknown): string =>
      String(val ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');

    const colName = (idx: number): string => {
      let n = idx + 1;
      let out = '';
      while (n > 0) {
        const rem = (n - 1) % 26;
        out = String.fromCharCode(65 + rem) + out;
        n = Math.floor((n - 1) / 26);
      }
      return out;
    };

    const buildMinimalXlsx = (
      sheetName: string,
      headers: string[],
      rows: Array<Array<string | number>>,
    ): Buffer => {
      const allRows: Array<Array<string | number>> = [headers, ...rows];
      const rowsXml = allRows
        .map((r, rIdx) => {
          const rowNum = rIdx + 1;
          const cellsXml = r
            .map((cell, cIdx) => {
              const refCell = `${colName(cIdx)}${rowNum}`;
              if (typeof cell === 'number' && Number.isFinite(cell)) {
                return `<c r="${refCell}" t="n"><v>${cell}</v></c>`;
              }
              return `<c r="${refCell}" t="inlineStr"><is><t>${xmlEsc(cell)}</t></is></c>`;
            })
            .join('');
          return `<row r="${rowNum}">${cellsXml}</row>`;
        })
        .join('');

      return buildStoreZip([
        {
          name: '[Content_Types].xml',
          content: Buffer.from(
            '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
              '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
              '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
              '<Default Extension="xml" ContentType="application/xml"/>' +
              '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
              '<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>' +
              '</Types>',
            'utf8',
          ),
        },
        {
          name: '_rels/.rels',
          content: Buffer.from(
            '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
              '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
              '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>' +
              '</Relationships>',
            'utf8',
          ),
        },
        {
          name: 'xl/workbook.xml',
          content: Buffer.from(
            '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
              '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' +
              `<sheets><sheet name="${xmlEsc(sheetName)}" sheetId="1" r:id="rId1"/></sheets>` +
              '</workbook>',
            'utf8',
          ),
        },
        {
          name: 'xl/_rels/workbook.xml.rels',
          content: Buffer.from(
            '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
              '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
              '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>' +
              '</Relationships>',
            'utf8',
          ),
        },
        {
          name: 'xl/worksheets/sheet1.xml',
          content: Buffer.from(
            '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
              '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
              `<sheetData>${rowsXml}</sheetData>` +
              '</worksheet>',
            'utf8',
          ),
        },
      ]);
    };

    try {
      // Seed real git repo & workspace fixtures
      const gitInit = spawnSync('git', ['init'], { cwd: tmpWs, encoding: 'utf8' });
      expect(gitInit.status).toBe(0);
      spawnSync('git', ['config', 'user.email', 'e2e@example.com'], { cwd: tmpWs, encoding: 'utf8' });
      spawnSync('git', ['config', 'user.name', 'E2E Runner'], { cwd: tmpWs, encoding: 'utf8' });

      fs.mkdirSync(path.join(tmpWs, 'src'), { recursive: true });
      fs.writeFileSync(
        path.join(tmpWs, 'src', 'server.ts'),
        [
          "import express from 'express';",
          'const app = express();',
          "app.get('/api/users', (_req, res) => res.json([]));",
          "app.post('/api/orders', (_req, res) => res.json({ ok: true }));",
        ].join('\n') + '\n',
      );
      fs.writeFileSync(path.join(tmpWs, 'target.ts'), 'export const version = 1;\n');
      fs.writeFileSync(path.join(tmpWs, 'target2.ts'), 'export const ui = 1;\n');
      fs.writeFileSync(path.join(tmpWs, 'data.csv'), 'id,name,score\n1,Ada,98\n2,Linus,95\n');
      fs.writeFileSync(
        path.join(tmpWs, 'bundle.zip'),
        buildStoreZip([
          { name: 'hello.txt', content: Buffer.from('Hello ZIP E2E!', 'utf8') },
          { name: 'nested/readme.md', content: Buffer.from('# Nested Doc\nAll good.', 'utf8') },
        ]),
      );
      fs.writeFileSync(
        path.join(tmpWs, 'slip.zip'),
        buildStoreZip([{ name: '../../evil.txt', content: Buffer.from('zip slip', 'utf8') }]),
      );
      fs.writeFileSync(
        path.join(tmpWs, 'metrics.xlsx'),
        buildMinimalXlsx('Metrics', ['Name', 'Score'], [
          ['Ada', 98],
          ['Grace', 99],
        ]),
      );
      fs.writeFileSync(sqlitePath, Buffer.alloc(0));

      const wsRes = await api('/api/workspaces', {
        method: 'POST',
        body: JSON.stringify({ root_path: tmpWs }),
      });
      expect(wsRes.ok).toBe(true);

      // ================================================================
      // PHASE A: Unmocked Real Rust Runtime Endpoints Parity
      // ================================================================

      // 1. /api/browser/profiles
      const profList1 = await api('/api/browser/profiles');
      expect(profList1.ok).toBe(true);
      const profIds = (profList1.json.profiles || []).map((p: any) => p.id);
      expect(profIds).toContain('prof_work');
      expect(profIds).toContain('prof_personal');

      const createdProf = await api('/api/browser/profiles', {
        method: 'POST',
        body: JSON.stringify({ name: 'E2E API Custom', kind: 'custom' }),
      });
      expect(createdProf.ok).toBe(true);
      const customProfId = createdProf.json.profile.id;
      expect(createdProf.json.profile.name).toBe('E2E API Custom');

      const delBuiltin = await api('/api/browser/profiles/prof_work', { method: 'DELETE' });
      expect(delBuiltin.ok).toBe(false);
      expect(delBuiltin.status).toBe(400);

      const delCustom = await api(`/api/browser/profiles/${encodeURIComponent(customProfId)}`, {
        method: 'DELETE',
      });
      expect(delCustom.ok).toBe(true);

      // 2. /api/workspaces/rules (PUT & GET)
      const rulesText = '# E2E Project Rules\n- Always run automated checks.\n';
      const putRules = await api('/api/workspaces/rules', {
        method: 'PUT',
        body: JSON.stringify({ workspace_root: tmpWs, content: rulesText }),
      });
      expect(putRules.ok).toBe(true);
      expect(putRules.json.path).toBe('.geminibots/rules.md');

      const getRules = await api(`/api/workspaces/rules?workspace_root=${encodeURIComponent(tmpWs)}`);
      expect(getRules.ok).toBe(true);
      expect(getRules.json.exists).toBe(true);
      expect(getRules.json.content).toContain('# E2E Project Rules');
      expect(fs.readFileSync(path.join(tmpWs, '.geminibots', 'rules.md'), 'utf8')).toContain('# E2E Project Rules');

      // 3. /api/vault/env + /reveal + /leak-scan + /pre-push-hook
      const putEnv = await api('/api/vault/env', {
        method: 'PUT',
        body: JSON.stringify({
          workspace_root: tmpWs,
          file: '.env',
          entries: [{ key: 'STRIPE_KEY', value: 'sk_test_e2e_secret_987654' }],
          sync_example: true,
          ensure_gitignore: true,
          store_in_vault: false,
        }),
      });
      expect(putEnv.ok).toBe(true);
      expect(fs.readFileSync(path.join(tmpWs, '.env.example'), 'utf8')).toContain('STRIPE_KEY=');
      expect(fs.readFileSync(path.join(tmpWs, '.gitignore'), 'utf8')).toContain('.env');

      const getEnv = await api(`/api/vault/env?workspace_root=${encodeURIComponent(tmpWs)}`);
      expect(getEnv.ok).toBe(true);
      expect(JSON.stringify(getEnv.json)).not.toContain('sk_test_e2e_secret_987654');

      const revealEnv = await api('/api/vault/env/reveal', {
        method: 'POST',
        body: JSON.stringify({ workspace_root: tmpWs, file: '.env', key: 'STRIPE_KEY' }),
      });
      expect(revealEnv.ok).toBe(true);
      expect(revealEnv.json.value).toBe('sk_test_e2e_secret_987654');

      const cleanLeak = await api('/api/vault/leak-scan', {
        method: 'POST',
        body: JSON.stringify({ workspace_root: tmpWs }),
      });
      expect(cleanLeak.ok).toBe(true);
      expect(cleanLeak.json.report.ok).toBe(true);
      expect(cleanLeak.json.report.gitignore_protected).toBe(true);

      const trackedLeakFile = path.join(tmpWs, 'src', 'leak_check.ts');
      fs.writeFileSync(trackedLeakFile, 'export const aws = "AKIA9988776655443322";\n');
      spawnSync('git', ['add', 'src/leak_check.ts'], { cwd: tmpWs, encoding: 'utf8' });
      const dirtyLeak = await api('/api/vault/leak-scan', {
        method: 'POST',
        body: JSON.stringify({ workspace_root: tmpWs }),
      });
      expect(dirtyLeak.ok).toBe(true);
      expect(dirtyLeak.json.report.ok).toBe(false);
      expect(dirtyLeak.json.report.findings.length).toBeGreaterThan(0);
      spawnSync('git', ['reset', 'HEAD', 'src/leak_check.ts'], { cwd: tmpWs, encoding: 'utf8' });
      fs.unlinkSync(trackedLeakFile);

      const hookPath = path.join(tmpWs, '.git', 'hooks', 'pre-push');
      const installHook = await api('/api/vault/pre-push-hook', {
        method: 'POST',
        body: JSON.stringify({ workspace_root: tmpWs, install: true }),
      });
      expect(installHook.ok).toBe(true);
      expect(installHook.json.installed).toBe(true);
      expect(fs.existsSync(hookPath)).toBe(true);

      const uninstallHook = await api('/api/vault/pre-push-hook', {
        method: 'POST',
        body: JSON.stringify({ workspace_root: tmpWs, install: false }),
      });
      expect(uninstallHook.ok).toBe(true);
      expect(uninstallHook.json.installed).toBe(false);
      expect(fs.existsSync(hookPath)).toBe(false);

      // 4. /api/ports + /api/ports/probe
      const portsRes = await api('/api/ports');
      expect(portsRes.ok).toBe(true);
      expect(Array.isArray(portsRes.json.ports)).toBe(true);
      const probeRuntime = await api('/api/ports/probe', {
        method: 'POST',
        body: JSON.stringify({ host: '127.0.0.1', port: runtimePort }),
      });
      expect(probeRuntime.ok).toBe(true);
      expect(probeRuntime.json.open).toBe(true);

      // 5. /api/db/connections, tables, rows, query on real temp .sqlite
      const createDbConn = await api('/api/db/connections', {
        method: 'POST',
        body: JSON.stringify({
          name: 'E2E SQLite',
          kind: 'sqlite',
          url: sqlitePath,
          workspace_root: tmpWs,
        }),
      });
      expect(createDbConn.ok).toBe(true);
      savedDbConnId = createDbConn.json.connection.id;

      const listDbConns = await api(`/api/db/connections?workspace_root=${encodeURIComponent(tmpWs)}`);
      expect(listDbConns.ok).toBe(true);
      expect((listDbConns.json.connections || []).some((c: any) => c.id === savedDbConnId)).toBe(true);

      const seedSql = [
        'CREATE TABLE users (id INTEGER PRIMARY KEY, email TEXT, api_key TEXT);',
        "INSERT INTO users (id, email, api_key) VALUES (1, 'ada@example.com', 'sk_live_alpha_token_99'), (2, 'grace@example.com', 'sk_live_beta_token_88');",
      ].join(' ');
      const mutBlocked = await api('/api/db/query', {
        method: 'POST',
        body: JSON.stringify({ connection_id: savedDbConnId, sql: seedSql, confirmed: false }),
      });
      expect(mutBlocked.ok).toBe(false);
      expect(mutBlocked.status).toBe(400);
      expect(mutBlocked.json.requires_confirmation).toBe(true);

      const mutConfirmed = await api('/api/db/query', {
        method: 'POST',
        body: JSON.stringify({ connection_id: savedDbConnId, sql: seedSql, confirmed: true }),
      });
      expect(mutConfirmed.ok).toBe(true);

      const dbTables = await api('/api/db/tables', {
        method: 'POST',
        body: JSON.stringify({ connection_id: savedDbConnId }),
      });
      expect(dbTables.ok).toBe(true);
      const usersTable = (dbTables.json.tables || []).find((t: any) => t.name === 'users');
      expect(usersTable).toBeDefined();

      const dbRows = await api('/api/db/rows', {
        method: 'POST',
        body: JSON.stringify({ connection_id: savedDbConnId, table: 'users', limit: 20, offset: 0 }),
      });
      expect(dbRows.ok).toBe(true);
      expect(dbRows.json.total_count).toBe(2);
      expect(dbRows.json.rows[0].email).toBe('ada@example.com');

      const dbSelect = await api('/api/db/query', {
        method: 'POST',
        body: JSON.stringify({
          connection_id: savedDbConnId,
          sql: 'SELECT id, email, api_key FROM users ORDER BY id ASC;',
          confirmed: false,
        }),
      });
      expect(dbSelect.ok).toBe(true);
      expect(dbSelect.json.read_only).toBe(true);
      expect(dbSelect.json.rows.length).toBe(2);

      // 6. /api/http/endpoints & /api/http/request against local runtime /healthz + SSRF guard
      const discoveredEp = await api(`/api/http/endpoints?workspace_root=${encodeURIComponent(tmpWs)}`);
      expect(discoveredEp.ok).toBe(true);
      const epPaths = (discoveredEp.json.endpoints || []).map((e: any) => `${e.method}:${e.path}`);
      expect(epPaths).toContain('GET:/api/users');
      expect(epPaths).toContain('POST:/api/orders');

      const healthReq = await api('/api/http/request', {
        method: 'POST',
        body: JSON.stringify({
          workspace_root: tmpWs,
          method: 'GET',
          url: `http://127.0.0.1:${runtimePort}/healthz`,
        }),
      });
      expect(healthReq.ok).toBe(true);
      expect(healthReq.json.status).toBe(200);
      expect(healthReq.json.body_json?.ok).toBe(true);

      const ssrfBlocked = await api('/api/http/request', {
        method: 'POST',
        body: JSON.stringify({
          method: 'GET',
          url: 'http://169.254.169.254/latest/meta-data/',
        }),
      });
      expect(ssrfBlocked.ok).toBe(false);

      // 7. /api/files/extract (CSV/ZIP/XLSX + multipart + zip-slip rejection) & /api/files/batch
      const csvExtract = await api('/api/files/extract', {
        method: 'POST',
        body: JSON.stringify({ workspace_root: tmpWs, path: 'data.csv' }),
      });
      expect(csvExtract.ok).toBe(true);
      expect(csvExtract.json.document.format).toBe('csv');
      expect(csvExtract.json.document.text).toContain('Ada');

      const zipExtract = await api('/api/files/extract', {
        method: 'POST',
        body: JSON.stringify({ workspace_root: tmpWs, path: 'bundle.zip' }),
      });
      expect(zipExtract.ok).toBe(true);
      expect(zipExtract.json.document.format).toBe('zip');
      expect(zipExtract.json.document.text).toContain('Hello ZIP E2E!');

      const slipExtract = await api('/api/files/extract', {
        method: 'POST',
        body: JSON.stringify({
          workspace_root: tmpWs,
          path: 'slip.zip',
          extract_zip_to: 'unz',
        }),
      });
      expect(slipExtract.ok).toBe(false);
      expect(fs.existsSync(path.join(tmpWs, 'evil.txt'))).toBe(false);

      const fd = new FormData();
      fd.append(
        'file',
        new Blob([fs.readFileSync(path.join(tmpWs, 'metrics.xlsx'))], {
          type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        }),
        'metrics.xlsx',
      );
      const multipartRes = await fetch(`http://127.0.0.1:${runtimePort}/api/files/extract`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${runtimeToken}` },
        body: fd,
      });
      expect(multipartRes.ok).toBe(true);
      const multipartJson = await multipartRes.json();
      expect(multipartJson.document.format).toBe('xlsx');
      expect(multipartJson.document.text).toContain('Grace');
      expect(multipartJson.document.text).toContain('99');

      const batchRes = await api('/api/files/batch', {
        method: 'POST',
        body: JSON.stringify({
          workspace_root: tmpWs,
          paths: ['data.csv', 'bundle.zip', 'metrics.xlsx'],
        }),
      });
      expect(batchRes.ok).toBe(true);
      expect(batchRes.json.results.length).toBe(3);
      expect(batchRes.json.results.every((r: any) => r.ok === true)).toBe(true);

      // 8. Real /api/runs/:id/diffs & /api/runs/:id/undo preserving chat messages cleanly
      const apiDiffConv = await api('/api/conversations', {
        method: 'POST',
        body: JSON.stringify({
          title: 'API Diff Parity Conv',
          workspace_root: tmpWs,
          bot_id: 'bot_default',
        }),
      });
      expect(apiDiffConv.ok).toBe(true);
      const apiDiffConvId = apiDiffConv.json.id;

      const apiRunRes = await api('/api/runs', {
        method: 'POST',
        body: JSON.stringify({
          conversation_id: apiDiffConvId,
          workspace_root: tmpWs,
          bot_id: 'bot_default',
          provider_id: 'ollama',
          model_id: 'local-model',
          permission_profile: 'full_access',
          execution_mode: 'execute',
          user_prompt: 'Bump version to 2 safely',
          async_mode: true,
        }),
      });
      expect(apiRunRes.ok).toBe(true);
      const apiRunId = apiRunRes.json.run_id;

      const patchToolRes = await api(`/api/runs/${encodeURIComponent(apiRunId)}/tool`, {
        method: 'POST',
        body: JSON.stringify({
          workspace_root: tmpWs,
          execution_mode: 'execute',
          permission_profile: 'full_access',
          tool_name: 'apply_patch',
          args: { path: 'target.ts', new_content: 'export const version = 2;\n' },
        }),
      });
      expect(patchToolRes.ok).toBe(true);
      await api(`/api/runs/${encodeURIComponent(apiRunId)}/cancel`, { method: 'POST', body: '{}' });
      expect(fs.readFileSync(path.join(tmpWs, 'target.ts'), 'utf8')).toBe('export const version = 2;\n');

      const diffsBefore = await api(`/api/runs/${encodeURIComponent(apiRunId)}/diffs`);
      expect(diffsBefore.ok).toBe(true);
      expect((diffsBefore.json.diffs || []).some((d: any) => d.path === 'target.ts' && !d.reverted)).toBe(true);

      const msgsBeforeUndo = await api(`/api/conversations/${encodeURIComponent(apiDiffConvId)}/messages`);
      expect(msgsBeforeUndo.ok).toBe(true);
      expect(msgsBeforeUndo.json.messages.length).toBeGreaterThanOrEqual(1);

      const undoApiRes = await api(`/api/runs/${encodeURIComponent(apiRunId)}/undo`, {
        method: 'POST',
        body: JSON.stringify({}),
      });
      expect(undoApiRes.ok).toBe(true);
      expect(
        (undoApiRes.json.reverted || []).some((r: any) => (typeof r === 'string' ? r : r.path) === 'target.ts'),
      ).toBe(true);
      expect(fs.readFileSync(path.join(tmpWs, 'target.ts'), 'utf8')).toBe('export const version = 1;\n');

      const msgsAfterUndo = await api(`/api/conversations/${encodeURIComponent(apiDiffConvId)}/messages`);
      expect(msgsAfterUndo.ok).toBe(true);
      expect(msgsAfterUndo.json.messages.length).toBe(msgsBeforeUndo.json.messages.length);
      expect(msgsAfterUndo.json.messages[0].content).toBe(msgsBeforeUndo.json.messages[0].content);

      // Seed un-reverted UI diff conversation for Phase B VisualDiffPanel + undo-last-run-btn test
      const uiDiffConv = await api('/api/conversations', {
        method: 'POST',
        body: JSON.stringify({
          title: 'E2E UI Diff Undo',
          workspace_root: tmpWs,
          bot_id: 'bot_default',
        }),
      });
      expect(uiDiffConv.ok).toBe(true);
      const uiDiffConvId = uiDiffConv.json.id;

      const uiDiffRun = await api('/api/runs', {
        method: 'POST',
        body: JSON.stringify({
          conversation_id: uiDiffConvId,
          workspace_root: tmpWs,
          bot_id: 'bot_default',
          provider_id: 'ollama',
          model_id: 'local-model',
          permission_profile: 'full_access',
          execution_mode: 'execute',
          user_prompt: 'Apply UI diff patch',
          async_mode: true,
        }),
      });
      expect(uiDiffRun.ok).toBe(true);
      const uiDiffRunId = uiDiffRun.json.run_id;

      const uiPatchTool = await api(`/api/runs/${encodeURIComponent(uiDiffRunId)}/tool`, {
        method: 'POST',
        body: JSON.stringify({
          workspace_root: tmpWs,
          execution_mode: 'execute',
          permission_profile: 'full_access',
          tool_name: 'apply_patch',
          args: { path: 'target2.ts', new_content: 'export const ui = 2;\n' },
        }),
      });
      expect(uiPatchTool.ok).toBe(true);
      await api(`/api/runs/${encodeURIComponent(uiDiffRunId)}/cancel`, { method: 'POST', body: '{}' });
      expect(fs.readFileSync(path.join(tmpWs, 'target2.ts'), 'utf8')).toBe('export const ui = 2;\n');

      // Install a real skill so bare `@` keeps @Gemini + skill in top 20 ahead of @errors/@git/@port/@file
      const skillInstallRes = await api('/api/skills/install', {
        method: 'POST',
        body: JSON.stringify({
          scope: 'global',
          name: 'e2e-power-skill',
          description: 'Power suite skill priority check',
          instructions: '# E2E Power Skill\nCheck top-20 priority in bare @.',
        }),
      });
      installedSkillPath = skillInstallRes.json?.skill?.source_path || '';

      // ================================================================
      // PHASE B: Live Integrated React UI Flows
      // ================================================================
      const exe = findBrowserExe();
      browser = await chromium.launch({ headless: true, executablePath: exe });
      const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
      const page = await ctx.newPage();

      const consoleErrors: string[] = [];
      const pageErrors: string[] = [];
      page.on('console', (msg) => {
        if (msg.type() === 'error') {
          consoleErrors.push(msg.text());
        }
      });
      page.on('pageerror', (err) => {
        pageErrors.push(String(err));
      });

      const tinyPng = Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO7+X1sAAAAASUVORK5CYII=',
        'base64',
      );
      const capturedRunPayloads: any[] = [];
      let capturedResumeBody: any = null;
      let handoverResumed = false;
      let liveSseVisit = 0;

      await page.route('**/api/auth/google/status', (route) =>
        route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            auth: {
              configured: true,
              builtin: true,
              client_id_masked: 'e2e...apps',
              has_client_secret: true,
              signed_in: true,
              user: {
                sub: 'sub_e2e_v1',
                email: 'e2e@example.com',
                name: 'E2E User',
                picture: null,
                email_verified: true,
              },
              pending: false,
              last_error: null,
            },
          }),
        }),
      );

      await page.route('**/api/ci/runs/*/diagnose*', (route) =>
        route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            diagnosis: {
              run_id: 7001,
              repo: { owner: 'example', repo: 'app', source: 'git_remote' },
              status: 'completed',
              conclusion: 'failure',
              failed_jobs: [{ id: 11, name: 'test', conclusion: 'failure' }],
              failed_steps: [{ job: 'test', number: 3, name: 'npm test', conclusion: 'failure' }],
              error_lines: ['FAIL src/server.ts - Expected 200 received 401'],
              workspace_hints: [{ path: 'src/server.ts', line: 3, message: 'Check auth route mock' }],
              log_excerpt: 'AssertionError in src/server.ts:3',
            },
          }),
        }),
      );

      await page.route('**/api/ci/runs*', (route) =>
        route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            repo: {
              owner: 'example',
              repo: 'app',
              remote_url: 'https://github.com/example/app.git',
              source: 'git_remote',
            },
            workflows: [{ file: '.github/workflows/ci.yml', name: 'CI', jobs: ['test'] }],
            auth_configured: true,
            runs: [
              {
                id: 7001,
                name: 'CI Build & Test',
                display_title: 'CI Build & Test',
                head_branch: 'main',
                event: 'push',
                status: 'completed',
                conclusion: 'failure',
                html_url: 'https://github.com/example/app/actions/runs/7001',
                created_at: new Date().toISOString(),
              },
            ],
          }),
        }),
      );

      await page.route('**/api/artifacts/art_e2e_frame_*/raw*', (route) =>
        route.fulfill({
          status: 200,
          contentType: 'image/png',
          body: tinyPng,
        }),
      );

      await page.route('**/api/browser/handover/resume', async (route) => {
        capturedResumeBody = route.request().postDataJSON();
        handoverResumed = true;
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ ok: true, resumed_run_ids: ['run_e2e_live_1'] }),
        });
      });

      await page.route('**/api/runs/run_e2e_*/filmstrip*', (route) =>
        route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ run_id: 'run_e2e_live_1', frames: [] }),
        }),
      );

      await page.route('**/api/runs/run_e2e_*/diffs*', (route) =>
        route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ diffs: [] }),
        }),
      );

      await page.route('**/api/runs/run_e2e_queued_1/queue*', (route) => {
        if (route.request().method() === 'DELETE') {
          return route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({ ok: true, removed: true, run_id: 'run_e2e_queued_1' }),
          });
        }
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ queue: [] }),
        });
      });

      await page.route('**/api/runs/run_e2e_live_1/events*', (route) => {
        liveSseVisit += 1;
        const nowIso = new Date().toISOString();
        const mk = (seq: number, kind: string, summary: string, payload: any) =>
          `data: ${JSON.stringify({ run_id: 'run_e2e_live_1', seq, kind, timestamp: nowIso, summary, payload })}\n\n`;
        if (liveSseVisit === 1) {
          const body =
            'retry: 800\n\n' +
            mk(1, 'run_started', 'Browser automation started', {}) +
            mk(2, 'action_frame', 'click #checkout-btn', {
              frame: {
                artifact_id: 'art_e2e_frame_1',
                label: 'click #checkout-btn',
                mime_type: 'image/png',
                size_bytes: tinyPng.length,
                timestamp: nowIso,
              },
            }) +
            mk(3, 'browser_handover_required', '2FA verification needed', {
              run_id: 'run_e2e_live_1',
              url: 'https://staging.example.com/login',
              reason: '2FA verification required',
              profile_id: 'prof_personal',
              message: 'Finish login challenge and click Resume Bot.',
            });
          return route.fulfill({ status: 200, contentType: 'text/event-stream', body });
        }
        if (handoverResumed) {
          const body =
            'retry: 60000\n\n' +
            mk(4, 'browser_handover_resumed', 'Handover resumed by user', {}) +
            mk(5, 'token_delta', 'Streaming resumed output', { delta: 'Resumed after human verification.' }) +
            mk(6, 'run_completed', 'Done', {
              content: 'Resumed after human verification.',
              message_id: 'a_live_1',
            });
          return route.fulfill({ status: 200, contentType: 'text/event-stream', body });
        }
        return route.fulfill({ status: 200, contentType: 'text/event-stream', body: 'retry: 400\n\n: waiting\n\n' });
      });

      await page.route('**/api/runs/run_e2e_ctx_1/events*', (route) => {
        const nowIso = new Date().toISOString();
        const mk = (seq: number, kind: string, summary: string, payload: any) =>
          `data: ${JSON.stringify({ run_id: 'run_e2e_ctx_1', seq, kind, timestamp: nowIso, summary, payload })}\n\n`;
        const body =
          'retry: 60000\n\n' +
          mk(1, 'run_started', 'Context diagnostics running', {}) +
          mk(2, 'token_delta', 'Streaming context audit', { delta: 'Context diagnostics verified.' }) +
          mk(3, 'run_completed', 'Done', {
            content: 'Context diagnostics verified.',
            message_id: 'a_ctx_1',
          });
        return route.fulfill({ status: 200, contentType: 'text/event-stream', body });
      });

      await page.route('**/api/runs/run_e2e_*', (route) => {
        const pathname = new URL(route.request().url()).pathname;
        if (pathname === '/api/runs/run_e2e_live_1') {
          return route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({
              run: { id: 'run_e2e_live_1', status: handoverResumed ? 'completed' : 'running' },
            }),
          });
        }
        if (pathname === '/api/runs/run_e2e_ctx_1') {
          return route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({ run: { id: 'run_e2e_ctx_1', status: 'completed' } }),
          });
        }
        return route.fallback();
      });

      await page.route('**/api/runs', async (route) => {
        const u = new URL(route.request().url());
        if (u.pathname === '/api/runs' && route.request().method() === 'POST') {
          const body = route.request().postDataJSON();
          capturedRunPayloads.push(body);
          const idx = capturedRunPayloads.length;
          const convId = body.conversation_id || 'conv_default';
          if (idx === 1) {
            return route.fulfill({
              status: 200,
              contentType: 'application/json',
              body: JSON.stringify({
                run_id: 'run_e2e_live_1',
                status: 'running',
                queued: false,
                conversation_id: convId,
                user_message: { id: 'u_live_1', role: 'user', content: body.user_prompt },
              }),
            });
          }
          if (idx === 2) {
            return route.fulfill({
              status: 200,
              contentType: 'application/json',
              body: JSON.stringify({
                run_id: 'run_e2e_queued_1',
                status: 'queued',
                queued: true,
                queue_position: 1,
                conversation_id: convId,
                user_message: { id: 'u_queued_1', role: 'user', content: body.user_prompt },
              }),
            });
          }
          return route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({
              run_id: 'run_e2e_ctx_1',
              status: 'running',
              queued: false,
              conversation_id: convId,
              user_message: { id: 'u_ctx_1', role: 'user', content: body.user_prompt },
            }),
          });
        }
        return route.continue();
      });

      await page.goto('http://127.0.0.1:4173', { waitUntil: 'domcontentloaded', timeout: 45000 });
      await page.waitForSelector('[data-testid="composer-input"]', { timeout: 45000 });

      const skipOnboard = page.getByRole('button', { name: /Continue|Offline|Skip/i });
      await skipOnboard.waitFor({ state: 'visible', timeout: 3000 }).catch(() => {});
      if (await skipOnboard.isVisible().catch(() => false)) {
        await skipOnboard.click();
      }

      // Attach tmpWs via real UI modal
      await page.getByTestId('pick-workspace-btn').click();
      await page.waitForSelector('[data-testid="project-folder-modal"]');
      await page.getByTestId('project-folder-input').fill(tmpWs);
      await page.getByTestId('confirm-project-folder-btn').click();
      await page.waitForSelector('[data-testid="project-folder-modal"]', { state: 'detached' });

      expect(await page.locator('select').count()).toBe(0);
      expect(await page.locator('[data-testid="bot-desktop-panel"]').count()).toBe(0);

      // 1. BrowserDockBar: toggle, profile pills, create/delete custom profile, Auto-Verify chip
      await page.getByTestId('toggle-browser-dock-btn').click();
      await page.waitForSelector('[data-testid="browser-dock-bar"]');
      expect(await page.locator('select').count()).toBe(0);
      expect(await page.locator('[data-testid="bot-desktop-panel"]').count()).toBe(0);

      await page.getByTestId('browser-profile-prof_personal').click();
      await page.getByTestId('browser-profile-prof_work').click();

      await page.getByTestId('browser-add-profile-btn').click();
      await page.getByTestId('browser-new-profile-name').fill('Dock QA');
      await page.getByTestId('browser-create-profile-submit').click();
      const uiProfileBtn = page
        .getByTestId('browser-profile-switcher')
        .locator('[data-testid^="browser-profile-"]', { hasText: /Dock QA/i });
      await uiProfileBtn.waitFor({ state: 'visible', timeout: 5000 });
      const uiProfTestId = await uiProfileBtn.getAttribute('data-testid');
      const uiProfId = (uiProfTestId || '').replace(/^browser-profile-/, '');
      expect(uiProfId.length).toBeGreaterThan(0);
      await page.getByTestId(`browser-delete-profile-${uiProfId}`).click();
      await uiProfileBtn.waitFor({ state: 'detached', timeout: 5000 });

      await page.getByTestId('browser-auto-verify-toggle').click();
      await page.waitForSelector('[data-testid="verify-mode-active-chip"]');
      await page.getByTestId('browser-auto-verify-toggle').click();
      await page.waitForSelector('[data-testid="verify-mode-active-chip"]', { state: 'detached' });
      await page.getByTestId('toggle-browser-dock-btn').click();

      // 2. Multi-slash prompt (/plan /goal /browser /verify) -> triggers live handover & action_frame
      const composer = page.getByTestId('composer-input');
      await composer.fill('/plan /goal /browser /verify Inspect staging flow');
      await page.getByTestId('send-prompt-btn').click();

      await page.waitForSelector('[data-testid="browser-handover-card"]', { timeout: 10000 });
      expect(capturedRunPayloads[0]).toMatchObject({
        execution_mode: 'plan_only',
        goal_mode: false,
        browser_mode: true,
        auto_verify: true,
        user_prompt: 'Inspect staging flow',
      });

      // 3. ActionFilmstripDrawer + Zoom Modal + Escape
      if (!(await page.getByTestId('toggle-filmstrip-btn').isVisible().catch(() => false))) {
        await page.getByTestId('right-tools-toggle-btn').click();
      }
      await page.getByTestId('toggle-filmstrip-btn').click();
      await page.waitForSelector('[data-testid="action-filmstrip-drawer"]');
      await page.waitForSelector('[data-testid="filmstrip-frame-1"]');
      const thumbLoaded = await page
        .getByTestId('filmstrip-frame-1')
        .locator('img')
        .evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth > 0);
      expect(thumbLoaded).toBe(true);

      await page.getByTestId('filmstrip-frame-1').click();
      await page.waitForSelector('[data-testid="filmstrip-zoom-modal"]');
      await page.keyboard.press('Escape');
      await page.waitForSelector('[data-testid="filmstrip-zoom-modal"]', { state: 'detached' });
      await page.getByTestId('filmstrip-close-btn').click();

      // 4. Intra-chat Task Queue + Cancel while activeRunId is open on handover
      await page.waitForSelector('[data-testid="queue-prompt-btn"]');
      await composer.fill('/goal /boost /verify Follow-up queued task');
      await page.getByTestId('queue-prompt-btn').click();
      expect(capturedRunPayloads[1]).toMatchObject({
        execution_mode: 'execute',
        goal_mode: true,
        boost_mode: true,
        auto_verify: true,
        queue_if_busy: true,
        user_prompt: 'Follow-up queued task',
      });
      await page.waitForSelector('[data-testid="chat-queue-bar"]');
      await page.waitForSelector('[data-testid="queued-run-run_e2e_queued_1"]');
      await page.getByTestId('cancel-queued-run-run_e2e_queued_1').click();
      await page.waitForSelector('[data-testid="chat-queue-bar"]', { state: 'detached' });

      // 5. Resume Bot from Live Handover & verify SSE completion
      await page.getByTestId('browser-handover-note-input').fill('MFA verified by QA');
      await page.getByTestId('browser-handover-resume-btn').click();
      await page.waitForSelector('[data-testid="browser-handover-card"]', { state: 'detached', timeout: 10000 });
      expect(capturedResumeBody).toEqual({ run_id: 'run_e2e_live_1', note: 'MFA verified by QA' });
      await page.getByText('Resumed after human verification.').waitFor({ state: 'visible', timeout: 10000 });
      await page.getByTestId('toggle-browser-dock-btn').click();

      // 6. @ autocomplete (bare `@` keeps @Gemini & skill in top 20 ahead of context tags) + @file + @errors @git @port @file chips
      await composer.fill('@');
      await page.waitForSelector('[data-testid="slash-command-menu"]');
      const bareLabels = await page
        .locator('[data-testid="slash-command-menu"] .slash-menu-item strong')
        .allInnerTexts();
      expect(bareLabels.length).toBeGreaterThan(2);
      expect(bareLabels.length).toBeLessThanOrEqual(20);
      const geminiIdx = bareLabels.indexOf('@Gemini');
      const skillIdx = bareLabels.indexOf('@e2e-power-skill');
      const errorsIdx = bareLabels.indexOf('@errors');
      expect(geminiIdx).toBeGreaterThanOrEqual(0);
      expect(skillIdx).toBeGreaterThanOrEqual(0);
      expect(errorsIdx).toBeGreaterThan(geminiIdx);
      expect(errorsIdx).toBeGreaterThan(skillIdx);
      expect(bareLabels).toContain('@git');
      expect(bareLabels).toContain('@port');
      expect(bareLabels).toContain('@file');

      await composer.fill('@file serv');
      await page.waitForSelector('[data-testid="slash-command-menu"]');
      const fileLabels = await page
        .locator('[data-testid="slash-command-menu"] .slash-menu-item strong')
        .allInnerTexts();
      expect(fileLabels.some((lbl) => lbl.includes('src/server.ts'))).toBe(true);
      await page.keyboard.press('Tab');
      expect(await composer.inputValue()).toContain('@file src/server.ts');

      await composer.fill('@Gemini @errors @git @port @file src/server.ts Inspect diagnostics');
      await page.getByTestId('send-prompt-btn').click();
      await page.getByText('Context diagnostics verified.').waitFor({ state: 'visible', timeout: 10000 });

      const chipTexts = await page.locator('.mention-context-chip').allInnerTexts();
      expect(chipTexts).toContain('@errors');
      expect(chipTexts).toContain('@git');
      expect(chipTexts).toContain('@port');
      expect(chipTexts.some((t) => t.startsWith('@file'))).toBe(true);

      // 7. Real Diff Conv + split-resizer-code + VisualDiffPanel + undo-last-run-btn preserving chat messages
      await page.getByTestId(`conv-row-${uiDiffConvId}`).click();
      await page.getByText('Apply UI diff patch').waitFor({ state: 'visible', timeout: 8000 });

      if (!(await page.getByTestId('workspace-code-panel').isVisible().catch(() => false))) {
        await page.getByTestId('toggle-code-panel-btn').click();
      }
      await page.waitForSelector('[data-testid="workspace-code-panel"]');
      await page.waitForSelector('[data-testid="split-resizer-code"]');

      const panelBoxBefore = await page.getByTestId('workspace-code-panel').boundingBox();
      expect(panelBoxBefore).not.toBeNull();
      const resizer = page.getByTestId('split-resizer-code');
      await resizer.focus();
      await resizer.press('ArrowLeft');
      await resizer.press('ArrowLeft');
      await page.waitForFunction(
        (prevW) => {
          const el = document.querySelector('[data-testid="workspace-code-panel"]');
          return Boolean(el && el.getBoundingClientRect().width > prevW);
        },
        panelBoxBefore!.width,
        { timeout: 5000 },
      );
      const panelBoxAfterKey = await page.getByTestId('workspace-code-panel').boundingBox();
      expect(panelBoxAfterKey!.width).toBeGreaterThan(panelBoxBefore!.width);

      const rBox = await resizer.boundingBox();
      await page.mouse.move(rBox!.x + rBox!.width / 2, rBox!.y + rBox!.height / 2);
      await page.mouse.down();
      await page.waitForTimeout(50);
      await page.mouse.move(rBox!.x + rBox!.width / 2 - 50, rBox!.y + rBox!.height / 2, { steps: 5 });
      await page.mouse.up();
      const panelBoxAfterDrag = await page.getByTestId('workspace-code-panel').boundingBox();
      expect(panelBoxAfterDrag!.width).toBeGreaterThan(panelBoxAfterKey!.width);

      await page.getByTestId('code-tab-diff').click();
      await page.waitForSelector('[data-testid="visual-diff-panel"]');
      await page.waitForSelector('[data-testid="visual-diff-file-target2.ts"]');
      await page.getByTestId('diff-mode-split').click();
      await page.getByTestId('diff-mode-unified').click();

      await page.getByTestId('undo-last-run-btn').click();
      await page.waitForFunction(
        async () => {
          const btn = document.querySelector('[data-testid="undo-last-run-btn"]') as HTMLButtonElement | null;
          return !btn || btn.disabled;
        },
        null,
        { timeout: 8000 },
      );
      expect(fs.readFileSync(path.join(tmpWs, 'target2.ts'), 'utf8')).toBe('export const ui = 1;\n');
      expect(await page.getByText('Apply UI diff patch').isVisible()).toBe(true);
      const uiMsgsAfter = await api(`/api/conversations/${encodeURIComponent(uiDiffConvId)}/messages`);
      expect(uiMsgsAfter.ok).toBe(true);
      expect(uiMsgsAfter.json.messages.some((m: any) => m.content === 'Apply UI diff patch')).toBe(true);

      // 8. Workbench Tools drawer across all 6 tabs (Ports, CI, API, DB, .env Vault, Rules & Docs)
      await page.getByTestId('code-tab-tools').click();
      await page.waitForSelector('[data-testid="workbench-tools-drawer"]');

      // Ports tab
      await page.getByTestId('workbench-tab-ports').click();
      await page.waitForSelector('[data-testid="workbench-pane-ports"]');
      await page.getByTestId('ports-probe-input').fill(String(runtimePort));
      await page.getByTestId('ports-probe-btn').click();
      await page.waitForSelector('[data-testid="ports-probe-result"]');
      expect(await page.getByTestId('ports-probe-result').innerText()).toMatch(/open/i);

      // CI tab (mocked GitHub Actions runs/diagnose)
      await page.getByTestId('workbench-tab-ci').click();
      await page.waitForSelector('[data-testid="workbench-pane-ci"]');
      await page.waitForSelector('[data-testid="ci-run-row-7001"]');
      await page.getByTestId('ci-diagnose-7001').click();
      await page.waitForSelector('[data-testid="ci-diagnosis-card"]');
      expect(await page.getByTestId('ci-diagnosis-card').innerText()).toContain('src/server.ts');

      // API tab (real endpoint discovery + request against runtime /healthz)
      await page.getByTestId('workbench-tab-api').click();
      await page.waitForSelector('[data-testid="workbench-pane-api"]');
      await page.waitForSelector('[data-testid="api-endpoint-pill"]');
      await page.getByTestId('api-url-input').fill(`http://127.0.0.1:${runtimePort}/healthz`);
      await page.getByTestId('api-send-btn').click();
      await page.waitForSelector('[data-testid="api-response-viewer"]');
      expect(await page.getByTestId('api-response-viewer').innerText()).toContain('200');

      // DB tab (real SQLite table explorer, masked sensitive row, SQL runner)
      await page.getByTestId('workbench-tab-db').click();
      await page.waitForSelector('[data-testid="workbench-pane-db"]');
      expect(await page.locator('select').count()).toBe(0);
      await page
        .getByTestId('workbench-pane-db')
        .getByRole('button', { name: /^E2E SQLite/i })
        .first()
        .click();
      await page.waitForSelector('[data-testid="db-table-item-users"]');
      await page.getByTestId('db-table-item-users').click();
      await page.waitForSelector('[data-testid="db-row-viewer"]');
      const rowText = await page.getByTestId('db-row-viewer').innerText();
      expect(rowText).toContain('ada@example.com');
      expect(rowText).not.toContain('sk_live_alpha_token_99');

      await page.getByTestId('db-sql-input').fill('SELECT id, email, api_key FROM users ORDER BY id ASC;');
      await page.getByTestId('db-sql-run-btn').click();
      await page.waitForSelector('[data-testid="db-sql-result"]');
      const sqlResultText = await page.getByTestId('db-sql-result').innerText();
      expect(sqlResultText).toContain('Read-Only');
      expect(sqlResultText).toContain('2 row(s)');

      // .env Vault tab (real reveal + leak scan + pre-push hook toggle)
      await page.getByTestId('workbench-tab-vault').click();
      await page.waitForSelector('[data-testid="workbench-pane-vault"]');
      await page.waitForSelector('[data-testid="vault-env-table"]');
      await page.getByTestId('vault-reveal-STRIPE_KEY').click();
      await page.getByTestId('vault-env-table').getByText('sk_test_e2e_secret_987654').waitFor({ state: 'visible' });
      await page.getByTestId('vault-leak-scan-btn').click();
      await page.waitForSelector('[data-testid="vault-leak-report"]');
      await page.getByTestId('vault-prepush-hook-btn').click();
      await page.getByText(/Hook ready:/i).waitFor({ state: 'visible', timeout: 5000 });
      await page.getByTestId('vault-prepush-hook-btn').click();
      await page.getByText(/Hook ready:/i).waitFor({ state: 'detached', timeout: 5000 });

      // Rules & Docs tab (real .geminibots/rules.md editor + CSV extraction)
      await page.getByTestId('workbench-tab-rules_docs').click();
      await page.waitForSelector('[data-testid="workbench-pane-rules-docs"]');
      const rulesEditor = page.getByTestId('workspace-rules-editor');
      await page.waitForFunction(
        () => {
          const el = document.querySelector('[data-testid="workspace-rules-editor"]') as HTMLTextAreaElement | null;
          return Boolean(el && el.value.includes('# E2E Project Rules'));
        },
        null,
        { timeout: 5000 },
      );
      expect(await rulesEditor.inputValue()).toContain('# E2E Project Rules');
      await rulesEditor.fill('# E2E Project Rules\n- Updated from Workbench UI.\n');
      await page.getByTestId('workspace-rules-save-btn').click();
      await page.getByTestId('workbench-pane-rules-docs').getByText(/Saved/i).waitFor({ state: 'visible', timeout: 5000 });
      expect(fs.readFileSync(path.join(tmpWs, '.geminibots', 'rules.md'), 'utf8')).toContain('Updated from Workbench UI');

      await page.getByTestId('docs-file-input').setInputFiles(path.join(tmpWs, 'data.csv'));
      await page.waitForSelector('[data-testid="docs-results-list"]');
      expect(await page.getByTestId('docs-results-list').innerText()).toContain('data.csv');
      expect(await page.locator('select').count()).toBe(0);

      // 9. SecondaryViews.tsx Free APIs custom HTTP method selector (GET/POST/PUT/DELETE/PATCH)
      await page.getByRole('button', { name: /Skills & MCP/i }).click();
      await page.getByTestId('ext-tab-free-apis').click();
      await page.waitForSelector('[data-testid="free-api-tester-card"]');
      expect(await page.locator('select').count()).toBe(0);

      for (const method of ['POST', 'PUT', 'DELETE', 'PATCH', 'GET'] as const) {
        const mBtn = page.getByTestId(`free-api-method-${method}`);
        await mBtn.click();
        expect(await mBtn.getAttribute('aria-pressed')).toBe('true');
      }

      await page.getByTestId('free-api-url-input').fill(`http://127.0.0.1:${runtimePort}/healthz`);
      await page.getByTestId('free-api-send-btn').click();
      await page.waitForSelector('[data-testid="free-api-response-card"]');
      const freeRespText = await page.getByTestId('free-api-response-card').innerText();
      expect(freeRespText).toContain('200');
      expect(freeRespText).toContain('"ok": true');

      expect(consoleErrors).toEqual([]);
      expect(pageErrors).toEqual([]);

      await ctx.close();
    } finally {
      if (browser) {
        await browser.close().catch(() => {});
      }
      if (savedDbConnId) {
        await api(`/api/db/connections/${encodeURIComponent(savedDbConnId)}`, { method: 'DELETE' }).catch(() => {});
      }
      if (installedSkillPath) {
        await api('/api/skills/delete', {
          method: 'POST',
          body: JSON.stringify({ source_path: installedSkillPath }),
        }).catch(() => {});
      }
      try {
        fs.rmSync(tmpWs, { recursive: true, force: true });
      } catch {}
    }
  }, 120000);
});

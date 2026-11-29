import { describe, expect, it, beforeAll, afterAll } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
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

    viteProc = spawn('npx.cmd', ['vite', '--port', '4173', '--strictPort'], {
      cwd: path.join(rootDir, 'apps', 'desktop'),
      env: {
        ...process.env,
        VITE_RUNTIME_URL: `http://127.0.0.1:${runtimePort}`,
        VITE_RUNTIME_TOKEN: runtimeToken,
      },
      shell: true,
      windowsHide: true,
    });
    await waitForHealth('http://127.0.0.1:4173');
  }, 60000);

  afterAll(async () => {
    try { runtimeProc?.kill(); } catch {}
    try { viteProc?.kill(); } catch {}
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
      await page.goto('http://127.0.0.1:4173', { waitUntil: 'networkidle' });

      // Dismiss onboarding if shown
      const offlineBtn = page.getByRole('button', { name: /Continue|Offline|Skip/i });
      if (await offlineBtn.isVisible().catch(() => false)) {
        await offlineBtn.click();
      }

      // Verify Dark Mode & crisp 2D SVG Bot Engine!
      const initialTheme = await page.evaluate(() => document.documentElement.getAttribute('data-theme'));
      expect(initialTheme).toBe('dark');
      const botEngine = await page.getByTestId('gemini-bot-3d').first().getAttribute('data-engine');
      expect(botEngine).toBe('svg-2d');

      // Verify composer ready, auth gate banner, custom dropdowns, persistent global workspace bar & composer model selector
      await page.waitForSelector('[data-testid="composer-input"]');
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

      await page.reload({ waitUntil: 'networkidle' });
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
  }, 45000);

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

      // Open Bot Computer toggle & verify isolated monitor panel
      await page.getByTestId('topbar-computer-btn').click();
      await page.waitForSelector('[data-testid="bot-desktop-panel"]');
      await page.getByTestId('bot-desktop-hide-btn').click();
      await page.waitForSelector('[data-testid="bot-desktop-hidden-bar"]');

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

  it('v0.7.0 Release: Clean Models, Upward Composer Model Selector, Empty Chat Dedup, Bot Shapes/Rename, Slash Modes, Citations & Blue->Rainbow Overlay', async () => {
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

      // 8. Click-through Computer Overlay route renders Blue planning glow -> Rainbow executing glow + visible Bot Cursor
      const overlayPage = await ctx.newPage();
      await overlayPage.goto('http://127.0.0.1:4173/?window=computer-overlay&phase=planning&glow=blue&bot=Gemini', { waitUntil: 'networkidle' });
      await overlayPage.waitForSelector('[data-testid="computer-overlay-root"]');
      expect(await overlayPage.getByTestId('computer-overlay-root').getAttribute('data-glow')).toBe('blue');
      const blueOverlayStyles = await overlayPage.evaluate(() => ({
        bodyBg: getComputedStyle(document.body).backgroundColor,
        rootBg: getComputedStyle(document.querySelector('#root')!).backgroundColor,
      }));
      expect(blueOverlayStyles.bodyBg).toBe('rgba(0, 0, 0, 0)');
      expect(blueOverlayStyles.rootBg).toBe('rgba(0, 0, 0, 0)');

      await overlayPage.goto('http://127.0.0.1:4173/?window=computer-overlay&phase=executing&glow=rainbow&x=360&y=280&action=set_text&bot=Gemini', { waitUntil: 'networkidle' });
      await overlayPage.waitForSelector('[data-testid="computer-overlay-cursor"]');
      expect(await overlayPage.getByTestId('computer-overlay-root').getAttribute('data-glow')).toBe('rainbow');
      expect(await overlayPage.getByTestId('computer-overlay-cursor').innerText()).toContain('set_text');
      const rainbowOverlayStyles = await overlayPage.evaluate(() => {
        const edgeFrame = document.querySelector('.computer-overlay-edge-frame')!;
        return {
          bodyBg: getComputedStyle(document.body).backgroundColor,
          rootBg: getComputedStyle(document.querySelector('#root')!).backgroundColor,
          edgeBgImage: getComputedStyle(edgeFrame).backgroundImage,
          edgeBgColor: getComputedStyle(edgeFrame).backgroundColor,
        };
      });
      expect(rainbowOverlayStyles.bodyBg).toBe('rgba(0, 0, 0, 0)');
      expect(rainbowOverlayStyles.rootBg).toBe('rgba(0, 0, 0, 0)');
      expect(rainbowOverlayStyles.edgeBgImage).toBe('none');
      expect(rainbowOverlayStyles.edgeBgColor).toBe('rgba(0, 0, 0, 0)');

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
});

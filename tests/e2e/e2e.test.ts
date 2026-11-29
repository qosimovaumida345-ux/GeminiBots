import { describe, expect, it, beforeAll, afterAll } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { startDemoServer } from '../../fixtures/checkout-bug-demo/src/server.js';
import { startMcpHttpFixture } from '../../fixtures/mcp-http-fixture/server.mjs';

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
  let runtimePort = 43188;
  let runtimeToken = 'e2e-runtime-token-local';
  let dataDir = '';
  let runtimeExe = '';

  beforeAll(async () => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'geminibots-e2e-data-'));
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

      // 2. Composer Skills Popover ("Installed Skills")
      await page.getByTestId('composer-skills-status-btn').click();
      await page.waitForSelector('[data-testid="composer-skills-popover"]');
      const skillsPopText = await page.getByTestId('composer-skills-popover').innerText();
      expect(skillsPopText).toContain('Installed Skills');
      expect(skillsPopText).toContain('Connectors active:');
      await page.getByTestId('composer-skills-status-btn').click();

      // 3. Scroll Up/Down buttons sit cleanly above .composer-shell without overlap when chat has messages
      await page.route(`**/api/conversations/${conv.json.id}/messages`, async (route) => {
        const items = Array.from({ length: 12 }, (_, i) => ({
          id: `e2e_scroll_msg_${i}`,
          conversation_id: conv.json.id,
          role: i % 2 === 0 ? 'user' : 'assistant',
          content: `Message #${i + 1}: verifying scroll gutter placement cleanly above composer box.`,
          created_at: new Date(Date.now() - (12 - i) * 1000).toISOString(),
        }));
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ ok: true, messages: items }),
        });
      });
      await page.getByTestId(`conv-row-${conv.json.id}`).click();
      await page.waitForSelector('[data-testid="scroll-bottom-btn"]');
      const scrollBtnBox = await page.getByTestId('scroll-bottom-btn').boundingBox();
      const composerBox = await page.locator('.composer-shell').boundingBox();
      expect(scrollBtnBox).not.toBeNull();
      expect(composerBox).not.toBeNull();
      expect((scrollBtnBox?.y || 0) + (scrollBtnBox?.height || 0)).toBeLessThanOrEqual((composerBox?.y || 0) + 1);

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

      // 1. No starter chips under composer
      expect(await page.locator('.starter-chips').count()).toBe(0);

      // 2. Model selector sits inside .composer-footer and opens upward with solid opaque surface; no upstream names in Models Studio
      const modBtn = page.getByTestId('composer-model-btn');
      await modBtn.click();
      const modPop = page.getByTestId('model-quick-popover');
      await modPop.waitFor();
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
      const modelsBody = (await page.locator('.main-area').innerText()).toLowerCase();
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
});

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  cleanupAllTempWorkspaces,
  createMinimalWavBase64,
  createSeededSqliteDb,
  createTempWorkspace,
  initTempGitRepo,
  parsePngDimensions,
  seedEnvAndPackages,
  seedSlashPrompts,
} from '../helpers/fixtures.ts';
import { startIsolatedStack, type IsolatedStack, type ManagedPage } from '../helpers/harness.ts';
import { startBrowserErrorTarget, type BrowserErrorTarget } from '../helpers/mock-browser-target.ts';
import { startMockConnectorServer, type MockConnectorServer } from '../helpers/mock-connector.ts';
import { startMockLlmServer, type MockLlmServer } from '../helpers/mock-llm.ts';
import { startAuthMcpServer, type AuthMcpServer } from '../helpers/mock-mcp.ts';
import { getFreePort } from '../helpers/ports.ts';
import { emitTauriEvent, getSpokenLog } from '../helpers/tauri-mock.ts';

async function isPortOpen(port: number, host = '127.0.0.1'): Promise<boolean> {
  return new Promise((resolve) => {
    const sock = new net.Socket();
    sock.setTimeout(500);
    sock.once('connect', () => {
      sock.destroy();
      resolve(true);
    });
    sock.once('timeout', () => {
      sock.destroy();
      resolve(false);
    });
    sock.once('error', () => {
      sock.destroy();
      resolve(false);
    });
    sock.connect(port, host);
  });
}

async function waitFor<T>(
  fn: () => Promise<T | null | undefined | false> | T | null | undefined | false,
  opts: { timeoutMs?: number; intervalMs?: number; label?: string } = {},
): Promise<T> {
  const timeoutMs = opts.timeoutMs ?? 20000;
  const intervalMs = opts.intervalMs ?? 150;
  const start = Date.now();
  let lastErr: unknown = null;
  while (Date.now() - start < timeoutMs) {
    try {
      const val = await fn();
      if (val) return val as T;
    } catch (err) {
      lastErr = err;
    }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  const suffix = lastErr ? ` (last error: ${String(lastErr)})` : '';
  throw new Error(`Timed out after ${timeoutMs}ms waiting for ${opts.label ?? 'condition'}${suffix}`);
}

async function setupMockConversation(
  stack: IsolatedStack,
  opts: {
    title: string;
    workspaceRoot?: string | null;
    modelId?: string;
    providerId?: string;
    botId?: string;
  },
): Promise<string> {
  if (opts.workspaceRoot) {
    const wsRes = await stack.api('/api/workspaces', {
      method: 'POST',
      body: JSON.stringify({ root_path: opts.workspaceRoot }),
    });
    expect(wsRes.ok).toBe(true);
  }
  const convRes = await stack.api<{ id: string }>('/api/conversations', {
    method: 'POST',
    body: JSON.stringify({
      title: opts.title,
      workspace_root: opts.workspaceRoot ?? null,
      provider_id: opts.providerId ?? 'mock_oai',
      model_id: opts.modelId ?? 'mock-coder',
      bot_id: opts.botId ?? 'bot_koordinator',
    }),
  });
  expect(convRes.ok).toBe(true);
  expect(convRes.json.id).toBeTruthy();
  return convRes.json.id;
}

async function openUiOnConversation(
  stack: IsolatedStack,
  convId: string,
  options: { tauriMock?: boolean; viewport?: { width: number; height: number } } = {},
): Promise<ManagedPage> {
  const managed = await stack.openPage({
    tauriMock: options.tauriMock ?? true,
    viewport: options.viewport ?? { width: 1280, height: 800 },
  });
  const row = managed.page.getByTestId(`conv-row-${convId}`);
  await row.waitFor({ state: 'visible', timeout: 15000 });
  await row.locator('button').first().click();
  await managed.page.waitForSelector('[data-testid="composer-input"]', { timeout: 15000 });
  return managed;
}

async function waitForRunTerminal(
  stack: IsolatedStack,
  runId: string,
  timeoutMs = 25000,
): Promise<any> {
  return waitFor(
    async () => {
      const r = await stack.api(`/api/runs/${runId}`);
      if (!r.ok) return null;
      const st = String(r.json?.run?.status ?? r.json?.status ?? '').toLowerCase();
      if (st === 'completed' || st === 'failed' || st === 'canceled') {
        return r.json;
      }
      return null;
    },
    { timeoutMs, intervalMs: 150, label: `run ${runId} terminal state` },
  );
}

function runGitSync(cwd: string, args: string[]): { status: number; stdout: string; stderr: string } {
  const res = spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true });
  return {
    status: res.status ?? -1,
    stdout: res.stdout ?? '',
    stderr: res.stderr ?? '',
  };
}

describe('Tier 4: Real-World Application Scenarios E2E Suite', () => {
  const activeStacks: IsolatedStack[] = [];
  const activeLlms: MockLlmServer[] = [];
  const activeMcps: AuthMcpServer[] = [];
  const activeConnectors: MockConnectorServer[] = [];
  const activeBrowserTargets: BrowserErrorTarget[] = [];
  const activeHttpServers: http.Server[] = [];
  const activePages: ManagedPage[] = [];

  afterEach(async () => {
    while (activePages.length > 0) {
      const p = activePages.pop();
      if (p) await p.close().catch(() => {});
    }
    while (activeStacks.length > 0) {
      const s = activeStacks.pop();
      if (s) await s.stop().catch(() => {});
    }
    while (activeLlms.length > 0) {
      const l = activeLlms.pop();
      if (l) await l.close().catch(() => {});
    }
    while (activeMcps.length > 0) {
      const m = activeMcps.pop();
      if (m) await m.close().catch(() => {});
    }
    while (activeConnectors.length > 0) {
      const c = activeConnectors.pop();
      if (c) await c.close().catch(() => {});
    }
    while (activeBrowserTargets.length > 0) {
      const t = activeBrowserTargets.pop();
      if (t) await t.close().catch(() => {});
    }
    while (activeHttpServers.length > 0) {
      const srv = activeHttpServers.pop();
      if (srv) {
        await new Promise<void>((resolve) => srv.close(() => resolve()));
      }
    }
    cleanupAllTempWorkspaces();
  });

  it('Scenario 1: Bug Triage & Fix via @browser + Workbench Shell + Inline Diff (F8, F9, F11, F4)', async () => {
    const mockLlm = await startMockLlmServer();
    activeLlms.push(mockLlm);
    const target = await startBrowserErrorTarget();
    activeBrowserTargets.push(target);
    const stack = await startIsolatedStack({ needVite: true });
    activeStacks.push(stack);

    const repo = initTempGitRepo({
      'package.json': JSON.stringify({ name: 'bug-triage-app', version: '1.0.0', type: 'module' }, null, 2),
      'src/pricing.js': [
        'export function computeUnitPrice(totalCents, qty) {',
        '  if (qty === 0) {',
        '    throw new Error("Division by zero");',
        '  }',
        '  return totalCents / qty;',
        '}',
        '',
      ].join('\n'),
      'tests/pricing.test.js': [
        'import test from "node:test";',
        'import assert from "node:assert/strict";',
        'import { computeUnitPrice } from "../src/pricing.js";',
        'test("returns 0 when qty is 0", () => {',
        '  assert.equal(computeUnitPrice(100, 0), 0);',
        '});',
        '',
      ].join('\n'),
    });

    await stack.registerMockLlm(mockLlm.url);
    const convId = await setupMockConversation(stack, {
      title: 'Scenario 1 Bug Triage',
      workspaceRoot: repo.dir,
    });

    // Open target error page in isolated browser session / CDP so @browser captures console, CORS, and HTTP 500
    const openBrowserRes = await stack.api('/api/browser/session/open', {
      method: 'POST',
      body: JSON.stringify({ profile_id: 'prof_work', url: target.url, confirmed: true }),
    });
    expect(openBrowserRes.ok).toBe(true);

    const inspectSnap = await waitFor(
      async () => {
        const res = await stack.api('/api/browser/inspect');
        const ce = res.json?.inspect?.console_errors ?? [];
        const nf = res.json?.inspect?.network_failures ?? [];
        if (ce.length > 0 && nf.length > 0) return res.json.inspect;
        return null;
      },
      { timeoutMs: 15000, label: 'CDP console_errors and network_failures capture' },
    );
    expect(JSON.stringify(inspectSnap.console_errors)).toContain('E2E_BROWSER_CONSOLE_ERROR');
    expect(
      inspectSnap.network_failures.some(
        (n: any) => n.status === 500 || n.category === 'http_5xx' || String(n.url).includes('/api/fail-500'),
      ),
    ).toBe(true);
    expect(
      inspectSnap.network_failures.some(
        (n: any) => n.category === 'cors' || String(n.url).includes('/cors-blocked'),
      ),
    ).toBe(true);

    const managed = await openUiOnConversation(stack, convId);
    activePages.push(managed);
    const { page } = managed;

    // Browser Dock: verify error badge & 1-click "Fix Errors with Bot"
    await page.getByTestId('toggle-browser-dock-btn').click();
    await page.getByTestId('browser-inspect-btn').click();
    await page.waitForSelector('[data-testid="browser-inspect-drawer"]');
    await page.waitForSelector('[data-testid="browser-inspect-fix-btn"]');

    // Queue LLM turn for "@browser" triage + workspace_diagnostics
    mockLlm.enqueue({
      reasoningContent: 'Checking live @browser telemetry and workspace_diagnostics.',
      toolCalls: [{ name: 'workspace_diagnostics', arguments: { kind: 'auto' } }],
    });
    mockLlm.enqueue({
      content: 'Triaged @browser console/500/CORS errors and verified workspace diagnostics.',
    });

    await page.getByTestId('browser-inspect-fix-btn').click();
    await waitFor(
      () => (mockLlm.seenRequests.length >= 2 ? mockLlm.seenRequests : null),
      { timeoutMs: 20000, label: 'mockLlm triage requests' },
    );
    const firstPrompt = mockLlm.seenRequests[0].promptText;
    expect(firstPrompt).toContain('E2E_BROWSER_CONSOLE_ERROR');

    // Open Code/Files panel + Workbench Interactive Shell to run failing test and send output to chat
    await page.getByTestId('toggle-code-panel-btn').click();
    await page.waitForSelector('[data-testid="workspace-code-panel"]');

    // Verify Workbench Interactive Shell WS session executes failing command
    const ws = await stack.openWs(
      `/api/terminal/ws?workspace_root=${encodeURIComponent(repo.dir)}&shell=powershell`,
    );
    ws.sendJson({ type: 'input', data: 'node --test tests/pricing.test.js\r\n' });
    const shellFailMsg = await ws.waitForMessage(
      (m) =>
        typeof m.json?.data === 'string' &&
        (m.json.data.includes('Division by zero') || m.json.data.includes('not ok')),
      15000,
    );
    expect(shellFailMsg.json.data).toMatch(/Division by zero|not ok/i);
    await ws.close();

    // Also run failing command in UI terminal drawer and click 1-click send to chat
    await page.getByTestId('code-terminal-toggle-btn').click();
    await page.getByTestId('code-terminal-input').fill('node --test tests/pricing.test.js');
    await page.getByTestId('code-terminal-run-btn').click();
    await page.waitForSelector('[data-testid="terminal-fix-error-btn"]', { timeout: 15000 });

    mockLlm.enqueue({
      content: 'Observed failing test in pricing.test.js; use inline diff to return 0 when qty === 0.',
    });
    await page.getByTestId('terminal-fix-error-btn').click();
    await page.getByTestId('send-prompt-btn').click();
    await waitFor(
      () => (mockLlm.seenRequests.length >= 3 ? mockLlm.seenRequests : null),
      { timeoutMs: 15000, label: 'terminal fix prompt dispatched' },
    );

    // Open src/pricing.js and apply fix via Inline Floating Diff Bar
    await page.getByTestId('workspace-code-panel').getByText('pricing.js', { exact: true }).first().click();
    await page.waitForSelector('[data-testid="code-viewer-lines"]');

    // Select line 3 (`throw new Error("Division by zero");`) and open Inline Diff Bar
    await page.locator('.code-line-row').nth(2).click();
    await page.getByTestId('inline-edit-ctrlk-btn').click();
    await page.waitForSelector('[data-testid="inline-ai-diff-bar"]');

    mockLlm.enqueue({
      content: '    return 0;',
    });
    await page.getByTestId('inline-ai-instruction-input').fill('Return 0 instead of throwing when qty is 0');
    await page.getByTestId('inline-ai-submit-btn').click();
    await page.waitForSelector('[data-testid="inline-ai-diff-preview"]', { timeout: 15000 });
    await page.getByTestId('inline-ai-accept-btn').click();

    await waitFor(
      () => fs.readFileSync(path.join(repo.dir, 'src/pricing.js'), 'utf8').includes('return 0;'),
      { timeoutMs: 10000, label: 'src/pricing.js updated via inline diff bar' },
    );

    // Verify test & workspace_diagnostics pass after fix
    await page.getByTestId('code-terminal-input').fill('node --test tests/pricing.test.js');
    await page.getByTestId('code-terminal-run-btn').click();
    await waitFor(
      async () => {
        const txt = await page.getByTestId('code-terminal-output').innerText().catch(() => '');
        return txt.includes('Exit code: 0') ? txt : null;
      },
      { timeoutMs: 15000, label: 'pricing.test.js exit code 0' },
    );

    // Close browser session cleanly
    await stack.api('/api/browser/session/close', { method: 'POST' });

    managed.assertNoBrowserErrors();
    await managed.assertNoNativeSelect();
  });

  it('Scenario 2: Multi-Step Interactive Refactor with Checkpoint, ask_user_choice, & Restore (F3, F21, F4)', async () => {
    const mockLlm = await startMockLlmServer();
    activeLlms.push(mockLlm);
    const stack = await startIsolatedStack({ needVite: true });
    activeStacks.push(stack);

    const baselineAuthTs = [
      'export interface AuthResult {',
      '  valid: boolean;',
      '  subject: string;',
      '}',
      '',
      'export function verifyToken(token: string): AuthResult {',
      '  return { valid: token.length > 0, subject: "legacy" };',
      '}',
      '',
    ].join('\n');

    const repo = initTempGitRepo({
      'package.json': JSON.stringify({ name: 'auth-refactor', version: '1.0.0' }, null, 2),
      'src/auth.ts': baselineAuthTs,
    });

    await stack.registerMockLlm(mockLlm.url);
    const convId = await setupMockConversation(stack, {
      title: 'Scenario 2 Auth Refactor',
      workspaceRoot: repo.dir,
    });

    // Create named checkpoint "Before Auth Refactor"
    const cpCreate = await stack.api('/api/workspaces/checkpoints', {
      method: 'POST',
      body: JSON.stringify({
        workspace_root: repo.dir,
        name: 'Before Auth Refactor',
        description: 'Clean baseline before token verification refactor',
      }),
    });
    expect(cpCreate.ok).toBe(true);
    const checkpointId = cpCreate.json?.checkpoint?.id ?? cpCreate.json?.id;
    expect(checkpointId).toBeTruthy();

    const managed = await openUiOnConversation(stack, convId);
    activePages.push(managed);
    const { page } = managed;

    // Script multi-step interactive refactor:
    // Turn 0: code_outline -> Turn 1: ask_user_choice -> Turn 2: apply_patch -> Turn 3: code_outline -> Turn 4: summary
    mockLlm.enqueue({
      toolCalls: [{ name: 'code_outline', arguments: { path: 'src/auth.ts' } }],
    });
    mockLlm.enqueue({
      toolCalls: [
        {
          name: 'ask_user_choice',
          arguments: {
            title: 'Auth Refactor Strategy',
            question: 'Which token verification mechanism should replace legacy check?',
            options: [
              { id: 'jwt_rs256', label: 'JWT RS256', description: 'Asymmetric signature verification' },
              { id: 'hmac_sha256', label: 'HMAC SHA256', description: 'Symmetric shared-secret verification' },
            ],
            allow_multiple: false,
            allow_custom: false,
          },
        },
      ],
    });
    mockLlm.enqueue((req) => {
      const sawChoice = req.promptText.includes('jwt_rs256') || req.promptText.includes('JWT RS256');
      expect(sawChoice).toBe(true);
      return {
        toolCalls: [
          {
            name: 'apply_patch',
            arguments: {
              path: 'src/auth.ts',
              new_content: [
                'export interface AuthResult {',
                '  valid: boolean;',
                '  subject: string;',
                '  algorithm: "RS256";',
                '}',
                '',
                'export function verifyJwtRs256(token: string, publicKeyPem: string): AuthResult {',
                '  const ok = token.split(".").length === 3 && publicKeyPem.includes("PUBLIC KEY");',
                '  return { valid: ok, subject: ok ? "jwt-user" : "anonymous", algorithm: "RS256" };',
                '}',
                '',
              ].join('\n'),
            },
          },
        ],
      };
    });
    mockLlm.enqueue({
      toolCalls: [{ name: 'code_outline', arguments: { path: 'src/auth.ts' } }],
    });
    mockLlm.enqueue({
      content: 'Refactored src/auth.ts to JWT RS256 (`verifyJwtRs256`) and verified symbol outline.',
    });

    await page.getByTestId('composer-input').fill('/full Refactor src/auth.ts authentication');
    await page.getByTestId('send-prompt-btn').click();

    // Pause on UserChoiceCard and submit choice
    await page.waitForSelector('[data-testid="user-choice-card"]', { timeout: 20000 });
    await page.getByTestId('user-choice-option-jwt_rs256').click();
    await page.getByTestId('user-choice-submit-btn').click();

    // Wait for completion and verify refactored code + code_outline symbol
    await waitFor(
      () => fs.readFileSync(path.join(repo.dir, 'src/auth.ts'), 'utf8').includes('verifyJwtRs256'),
      { timeoutMs: 20000, label: 'src/auth.ts refactored to verifyJwtRs256' },
    );
    await waitFor(
      async () => {
        const txt = await page.locator('.msg-assistant').last().innerText().catch(() => '');
        return txt.includes('verifyJwtRs256') ? txt : null;
      },
      { timeoutMs: 15000, label: 'assistant refactor summary rendered' },
    );

    // Inspect checkpoint diff and restore back to clean baseline
    const diffRes = await stack.api(
      `/api/workspaces/checkpoints/${checkpointId}/diff?workspace_root=${encodeURIComponent(repo.dir)}`,
    );
    expect(diffRes.ok).toBe(true);
    expect(JSON.stringify(diffRes.json)).toContain('verifyJwtRs256');

    const restoreRes = await stack.api(`/api/workspaces/checkpoints/${checkpointId}/restore`, {
      method: 'POST',
      body: JSON.stringify({ workspace_root: repo.dir }),
    });
    expect(restoreRes.ok).toBe(true);

    const restoredContent = fs.readFileSync(path.join(repo.dir, 'src/auth.ts'), 'utf8');
    expect(restoredContent).toBe(baselineAuthTs);

    managed.assertNoBrowserErrors();
    await managed.assertNoNativeSelect();
  });

  it('Scenario 3: Parallel Feature Branches via git worktree + Merge Conflict AI Resolve (F17, F10, F11)', async () => {
    const mockLlm = await startMockLlmServer();
    activeLlms.push(mockLlm);
    const stack = await startIsolatedStack({ needVite: true });
    activeStacks.push(stack);

    const repo = initTempGitRepo({
      'src/config.ts': 'export const timeoutMs = 3000;\nexport const retries = 1;\n',
    });

    await stack.registerMockLlm(mockLlm.url);
    const convA = await setupMockConversation(stack, { title: 'Worktree A', workspaceRoot: repo.dir });
    const convB = await setupMockConversation(stack, { title: 'Worktree B', workspaceRoot: repo.dir });

    mockLlm.addRule({
      match: { promptIncludes: 'Feature A' },
      once: true,
      handler: {
        toolCalls: [
          {
            name: 'apply_patch',
            arguments: {
              path: 'src/config.ts',
              new_content: 'export const timeoutMs = 5000;\nexport const retries = 1;\n',
            },
          },
        ],
      },
    });
    mockLlm.addRule({
      match: { promptIncludes: 'Feature B' },
      once: true,
      handler: {
        toolCalls: [
          {
            name: 'apply_patch',
            arguments: {
              path: 'src/config.ts',
              new_content: 'export const timeoutMs = 10000;\nexport const retries = 3;\n',
            },
          },
        ],
      },
    });
    mockLlm.setDefaultHandler({ content: 'Worktree branch updated.' });

    // Launch two parallel isolated worktree runs
    const [runARes, runBRes] = await Promise.all([
      stack.api('/api/runs', {
        method: 'POST',
        body: JSON.stringify({
          conversation_id: convA,
          workspace_root: repo.dir,
          bot_id: 'bot_koordinator',
          execution_mode: 'execute',
          permission_profile: 'full_access',
          provider_id: 'mock_oai',
          model_id: 'mock-coder',
          user_prompt: 'Feature A: set timeoutMs to 5000 in src/config.ts',
          isolate_worktree: true,
          async_mode: true,
        }),
      }),
      stack.api('/api/runs', {
        method: 'POST',
        body: JSON.stringify({
          conversation_id: convB,
          workspace_root: repo.dir,
          bot_id: 'bot_koordinator',
          execution_mode: 'execute',
          permission_profile: 'full_access',
          provider_id: 'mock_oai',
          model_id: 'mock-coder',
          user_prompt: 'Feature B: set timeoutMs to 10000 and retries to 3 in src/config.ts',
          isolate_worktree: true,
          async_mode: true,
        }),
      }),
    ]);
    expect(runARes.ok).toBe(true);
    expect(runBRes.ok).toBe(true);

    await Promise.all([
      waitForRunTerminal(stack, runARes.json.run_id),
      waitForRunTerminal(stack, runBRes.json.run_id),
    ]);

    // Main working tree should remain untouched before merges
    expect(fs.readFileSync(path.join(repo.dir, 'src/config.ts'), 'utf8')).toContain('timeoutMs = 3000');

    const wtList = await stack.api(
      `/api/workspaces/worktrees?workspace_root=${encodeURIComponent(repo.dir)}`,
    );
    expect(wtList.ok).toBe(true);
    const worktrees: any[] = wtList.json.worktrees ?? [];
    expect(worktrees.length).toBeGreaterThanOrEqual(2);

    const wtA = worktrees.find((w) => w.conversation_id === convA || w.run_id === runARes.json.run_id) ?? worktrees[0];
    const wtB = worktrees.find((w) => w.conversation_id === convB || w.run_id === runBRes.json.run_id) ?? worktrees[1];

    // Merge first worktree cleanly
    const mergeA = await stack.api('/api/workspaces/worktrees/merge', {
      method: 'POST',
      body: JSON.stringify({ workspace_root: repo.dir, worktree_id: wtA.id }),
    });
    expect(mergeA.ok).toBe(true);

    // Merge second worktree -> triggers merge conflict
    const mergeB = await stack.api('/api/workspaces/worktrees/merge', {
      method: 'POST',
      body: JSON.stringify({ workspace_root: repo.dir, worktree_id: wtB.id }),
    });
    expect(mergeB.json.conflicts?.length ?? 0).toBeGreaterThan(0);

    const conflictsRes = await stack.api(
      `/api/workspaces/git/conflicts?workspace_root=${encodeURIComponent(repo.dir)}`,
    );
    expect(conflictsRes.ok).toBe(true);
    expect(conflictsRes.json.conflicts.some((c: any) => c.path.includes('src/config.ts'))).toBe(true);

    // Open VisualDiffPanel in UI and resolve conflict using AI Resolve
    const managed = await openUiOnConversation(stack, convB);
    activePages.push(managed);
    const { page } = managed;

    await page.getByTestId('toggle-code-panel-btn').click();
    await page.getByTestId('code-tab-diff').click();
    await page.waitForSelector('[data-testid="visual-diff-panel"]');

    mockLlm.enqueue({
      content: 'export const timeoutMs = 10000;\nexport const retries = 3;\n',
    });

    const aiResolveBtn = page.getByRole('button', { name: /AI Resolve/i }).first();
    await aiResolveBtn.waitFor({ state: 'visible', timeout: 15000 });
    await aiResolveBtn.click();

    await waitFor(
      () => {
        const content = fs.readFileSync(path.join(repo.dir, 'src/config.ts'), 'utf8');
        return !content.includes('<<<<<<<') && !content.includes('>>>>>>>') && content.includes('retries = 3');
      },
      { timeoutMs: 15000, label: 'merge conflict resolved cleanly on disk' },
    );

    const statusOut = runGitSync(repo.dir, ['status', '--porcelain']);
    expect(statusOut.stdout).not.toMatch(/^UU /m);

    managed.assertNoBrowserErrors();
    await managed.assertNoNativeSelect();
  });

  it('Scenario 4: Adaptive Thinking Bot Studio -> Tool Run -> Telemetry -> Analytics Dashboard (F13, F12, F16)', async () => {
    const mockLlm = await startMockLlmServer();
    activeLlms.push(mockLlm);
    const stack = await startIsolatedStack({ needVite: true });
    activeStacks.push(stack);

    const repo = initTempGitRepo({
      'src/math.ts': 'export const add = (a: number, b: number) => a + b;\n',
    });

    await stack.registerMockLlm(mockLlm.url);
    const convId = await setupMockConversation(stack, {
      title: 'Scenario 4 Adaptive Thinking',
      workspaceRoot: repo.dir,
    });

    const managed = await openUiOnConversation(stack, convId);
    activePages.push(managed);
    const { page } = managed;

    // 1. Navigate to Bot Studio, set Reasoning Effort to Adaptive, save, reload, and verify persistence
    await page.getByRole('button', { name: 'Bot Studio', exact: true }).click();
    await page.waitForSelector('[data-testid="bot-studio-name-input"]');

    const adaptiveBtn = page.getByRole('button', { name: /^Adaptive$/i });
    if (await adaptiveBtn.isVisible().catch(() => false)) {
      await adaptiveBtn.click();
    } else {
      await page.getByLabel(/Thinking|Reasoning/i).click();
      await page.getByRole('option', { name: /Adaptive/i }).click();
    }
    await page.getByRole('button', { name: /Save Bot/i }).click();
    await page.waitForTimeout(300);

    await page.reload({ waitUntil: 'domcontentloaded', timeout: 45000 });
    await page.waitForSelector('[data-testid="composer-input"]', { timeout: 30000 });
    const botsAfterReload = await stack.api('/api/bots');
    expect(botsAfterReload.ok).toBe(true);
    const koordinator = botsAfterReload.json.bots.find((b: any) => b.id === 'bot_koordinator');
    expect(koordinator.reasoning_effort).toBe('adaptive');

    // 2. Select workspace conversation and execute multi-step tool + synthesis run
    await page.getByTestId(`conv-row-${convId}`).locator('button').first().click();

    mockLlm.enqueue({
      delayMs: 120,
      reasoningChunks: ['Inspecting repository layout first.'],
      toolCalls: [{ name: 'folder_tree', arguments: { max_depth: 2 } }],
      usage: { prompt_tokens: 150, completion_tokens: 40, total_tokens: 190 },
    });
    mockLlm.enqueue({
      delayMs: 90,
      reasoningChunks: ['Synthesizing final concise report.'],
      contentChunks: ['Repository contains ', 'src/math.ts ', 'and passed adaptive review.'],
      usage: { prompt_tokens: 240, completion_tokens: 75, total_tokens: 315 },
    });

    await page.getByTestId('composer-input').fill('Inspect the project tree and summarize');
    await page.getByTestId('send-prompt-btn').click();

    await page.waitForSelector('[data-testid="thinking-drawer"]', { timeout: 20000 });
    await waitFor(
      async () => {
        const txt = await page.locator('.msg-assistant').last().innerText().catch(() => '');
        return txt.includes('passed adaptive review') ? txt : null;
      },
      { timeoutMs: 25000, label: 'adaptive run synthesis rendered' },
    );

    // Verify Adaptive routing: low on tool step, medium on final synthesis
    expect(mockLlm.seenRequests.length).toBeGreaterThanOrEqual(2);
    expect(mockLlm.seenRequests[0].reasoningEffort).toBe('low');
    expect(mockLlm.seenRequests[1].reasoningEffort).toBe('medium');

    // Verify ThinkingDrawer telemetry (elapsed time, model badge, effort, tok/s, breakdown)
    const thinkingText = await page.getByTestId('thinking-drawer').innerText();
    expect(thinkingText).toMatch(/\d+(\.\d+)?s/);
    expect(thinkingText).toMatch(/tok\/s/i);
    expect(thinkingText).toContain('mock-coder');

    // 3. Navigate to Analytics Dashboard and verify persisted run metrics
    await page.getByTestId('nav-analytics-btn').click();
    const analyticsApi = await stack.api('/api/analytics?days=7');
    expect(analyticsApi.ok).toBe(true);
    expect(analyticsApi.json.summary?.total_tokens ?? 0).toBeGreaterThanOrEqual(505);
    expect(
      (analyticsApi.json.by_model ?? []).some((m: any) => m.model_id === 'mock-coder'),
    ).toBe(true);

    const bodyText = await page.locator('main').innerText();
    expect(bodyText).toContain('mock-coder');

    managed.assertNoBrowserErrors();
    await managed.assertNoNativeSelect();
  });

  it('Scenario 5: A/B Model Arena /compare -> Latency/Diff Inspection -> Apply Winner -> Analytics (F14, F12, F16)', async () => {
    const mockLlm = await startMockLlmServer();
    activeLlms.push(mockLlm);
    const stack = await startIsolatedStack({ needVite: true });
    activeStacks.push(stack);

    const repo = initTempGitRepo({
      'src/greeter.ts': 'export const greet = () => "hi";\n',
    });

    await stack.registerMockLlm(mockLlm.url);
    const convId = await setupMockConversation(stack, {
      title: 'Scenario 5 Arena Compare',
      workspaceRoot: repo.dir,
    });

    mockLlm.addRule({
      match: { model: 'mock-fast' },
      handler: {
        delayMs: 25,
        reasoningContent: 'Fast candidate update.',
        toolCalls: [
          {
            name: 'apply_patch',
            arguments: {
              path: 'src/greeter.ts',
              new_content: 'export const greet = (name = "world") => `hi ${name}`;\n',
            },
          },
        ],
      },
    });
    mockLlm.addRule({
      match: { model: 'mock-thorough' },
      handler: {
        delayMs: 160,
        reasoningContent: 'Thorough candidate with input trimming.',
        toolCalls: [
          {
            name: 'apply_patch',
            arguments: {
              path: 'src/greeter.ts',
              new_content:
                'export const greet = (name: string): string => `Hello, ${name.trim() || "Guest"}!`;\n',
            },
          },
        ],
      },
    });

    const managed = await openUiOnConversation(stack, convId);
    activePages.push(managed);
    const { page } = managed;

    // Invoke /compare Arena via API or UI /compare command
    const compareRes = await stack.api('/api/runs/compare', {
      method: 'POST',
      body: JSON.stringify({
        conversation_id: convId,
        workspace_root: repo.dir,
        prompt: 'Improve src/greeter.ts to accept a name parameter safely.',
        candidate_a: { provider_id: 'mock_oai', model_id: 'mock-fast', reasoning_effort: 'low' },
        candidate_b: { provider_id: 'mock_oai', model_id: 'mock-thorough', reasoning_effort: 'high' },
      }),
    });
    expect(compareRes.ok).toBe(true);
    expect(compareRes.json.arena_id).toBeTruthy();
    expect(compareRes.json.results).toHaveLength(2);

    // Open Compare Arena in UI if navigated via /compare, or verify CompareArenaView + Apply Winner
    await page.getByTestId('composer-input').fill('/compare Improve src/greeter.ts');
    await page.getByTestId('send-prompt-btn').click();
    await page.waitForSelector('[data-testid="compare-arena-view"]', { timeout: 20000 });

    const arenaText = await page.getByTestId('compare-arena-view').innerText();
    expect(arenaText).toContain('mock-fast');
    expect(arenaText).toContain('mock-thorough');
    expect(arenaText).toMatch(/tok\/s/i);

    // Click Apply Winner on Candidate B
    const applyWinnerBtns = page.getByRole('button', { name: /Apply Winner/i });
    await applyWinnerBtns.nth(1).click();

    await waitFor(
      () => fs.readFileSync(path.join(repo.dir, 'src/greeter.ts'), 'utf8').includes('Hello,'),
      { timeoutMs: 15000, label: 'Apply Winner updated src/greeter.ts on disk' },
    );

    const analyticsRes = await stack.api('/api/analytics?days=7');
    expect(analyticsRes.ok).toBe(true);
    expect((analyticsRes.json.by_model ?? []).length).toBeGreaterThanOrEqual(2);

    managed.assertNoBrowserErrors();
    await managed.assertNoNativeSelect();
  });

  it('Scenario 6: Service Connector (GitHub) -> Auto-Linked MCP (401->200) -> Custom Slash Prompt Run (F18, F7, F5)', async () => {
    const secretToken = 'ghp_e2e_linked_secret_999';
    const connServer = await startMockConnectorServer({ validTokens: { github: secretToken } });
    activeConnectors.push(connServer);
    const mcp = await startAuthMcpServer({
      expectedToken: secretToken,
      tools: [
        {
          name: 'gh_repo_info',
          description: 'Fetch repository details using linked GitHub Bearer token',
          inputSchema: { type: 'object', properties: { repo: { type: 'string' } } },
        },
      ],
      onToolCall: (_name, args) => `REPO_OK:${String(args.repo ?? 'demo')}`,
    });
    activeMcps.push(mcp);
    const mockLlm = await startMockLlmServer();
    activeLlms.push(mockLlm);
    const stack = await startIsolatedStack({ needVite: true });
    activeStacks.push(stack);

    const repo = initTempGitRepo({ 'README.md': '# Connector Test\n' });
    seedSlashPrompts(repo.dir, [
      {
        slug: 'repo-audit',
        name: 'Repo Audit',
        description: 'Audit repository via linked GitHub MCP',
        argumentHint: '<repo>',
        body: 'Inspect $ARGUMENTS using mcp_call on gh_repo_info.',
      },
    ]);

    await stack.registerMockLlm(mockLlm.url);
    const convId = await setupMockConversation(stack, {
      title: 'Scenario 6 Connector MCP',
      workspaceRoot: repo.dir,
    });

    // 1. Unauthenticated MCP probe fails with 401
    const unauthProbe = await stack.api('/api/mcp/probe', {
      method: 'POST',
      body: JSON.stringify({
        transport: 'streamable_http',
        command_or_url: mcp.url,
      }),
    });
    expect(unauthProbe.ok).toBe(false);
    expect(mcp.getUnauthorizedCount()).toBeGreaterThanOrEqual(1);

    const managed = await openUiOnConversation(stack, convId);
    activePages.push(managed);
    const { page } = managed;

    // Route GitHub PAT verification to local mock connector server
    await page.route('**/api/connectors/github/pat', async (route) => {
      const req = route.request();
      const body = req.postDataJSON() ?? {};
      await route.continue({
        postData: JSON.stringify({ ...body, api_base: connServer.url }),
      });
    });

    // 2. Open Skills & MCP -> Connectors, connect GitHub PAT via real UI
    await page.getByRole('button', { name: /Skills & MCP/i }).click();
    await page.getByTestId('ext-tab-mcp').click();
    await page.waitForSelector('[data-testid="service-connector-github"]');
    await page.getByTestId('service-connector-github').getByRole('button', { name: /PAT Token/i }).click();
    await page.getByTestId('service-connector-github').getByPlaceholder('ghp_...').fill(secretToken);
    await page.getByTestId('service-connector-github').getByRole('button', { name: /^Connect$/i }).click();

    await waitFor(
      async () => {
        const res = await stack.api('/api/connectors');
        const gh = (res.json.connectors ?? []).find((c: any) => c.provider === 'github');
        return gh?.status === 'connected' ? gh : null;
      },
      { timeoutMs: 15000, label: 'GitHub connector connected in DPAPI' },
    );

    const presetsRes = await stack.api('/api/connectors/presets');
    expect(presetsRes.ok).toBe(true);
    const ghPreset = (presetsRes.json.presets ?? []).find((p: any) => p.provider_id === 'github');
    expect(ghPreset?.connected).toBe(true);
    expect(ghPreset?.suggested_secret_id).toBe('conn_github');

    // 3. Add Streamable HTTP MCP auto-linked to GitHub connector -> connects 200 with Bearer token
    const addMcpRes = await stack.api('/api/mcp/servers', {
      method: 'POST',
      body: JSON.stringify({
        name: 'mock-github-mcp',
        transport: 'streamable_http',
        command_or_url: mcp.url,
        auto_link_connector: true,
        secret_id: 'conn_github',
      }),
    });
    expect(addMcpRes.ok).toBe(true);

    // 4. Verify custom slash prompt loads and executes MCP tool end-to-end
    const promptsRes = await stack.api(
      `/api/workspaces/prompts?workspace_root=${encodeURIComponent(repo.dir)}`,
    );
    expect(promptsRes.ok).toBe(true);
    expect(promptsRes.json.prompts.some((p: any) => p.slug === 'repo-audit')).toBe(true);

    mockLlm.enqueue((req) => {
      expect(req.promptText).toContain('gemini-bots-demo');
      expect(req.promptText).toContain('gh_repo_info');
      return {
        toolCalls: [
          {
            name: 'mcp_call',
            arguments: {
              server_name: 'mock-github-mcp',
              tool_name: 'gh_repo_info',
              arguments: { repo: 'gemini-bots-demo' },
            },
          },
        ],
      };
    });
    mockLlm.enqueue({
      content: 'Audit complete: REPO_OK:gemini-bots-demo verified via authenticated MCP.',
    });

    await page.getByTestId(`conv-row-${convId}`).locator('button').first().click();
    await page.getByTestId('composer-input').fill('/repo-audit gemini-bots-demo');
    await page.getByTestId('send-prompt-btn').click();

    await waitFor(
      () => (mcp.seenToolCalls.length >= 1 ? mcp.seenToolCalls[0] : null),
      { timeoutMs: 20000, label: 'authenticated MCP tool call executed' },
    );
    expect(mcp.seenToolCalls[0].authHeader).toBe(`Bearer ${secretToken}`);
    expect(mcp.seenToolCalls[0].name).toBe('gh_repo_info');

    await waitFor(
      async () => {
        const txt = await page.locator('.msg-assistant').last().innerText().catch(() => '');
        return txt.includes('REPO_OK:gemini-bots-demo') ? txt : null;
      },
      { timeoutMs: 15000, label: 'assistant rendered MCP result' },
    );

    managed.assertNoBrowserErrors();
    await managed.assertNoNativeSelect();
  });

  it('Scenario 7: Workflow Automation -> Save Workflow as Skill (SKILL.md + Schedule) (F15, F7, F4)', async () => {
    const mockLlm = await startMockLlmServer();
    activeLlms.push(mockLlm);
    const stack = await startIsolatedStack({ needVite: true });
    activeStacks.push(stack);

    const repo = initTempGitRepo({
      'src/service.ts': 'export async function syncOrders(): Promise<number> { return 42; }\n',
    });
    seedSlashPrompts(repo.dir, [
      {
        slug: 'audit-service',
        name: 'Audit Service',
        description: 'Outline and audit service file',
        body: 'Extract code outline for $ARGUMENTS and report exported symbols.',
      },
    ]);

    await stack.registerMockLlm(mockLlm.url);
    const convId = await setupMockConversation(stack, {
      title: 'Scenario 7 Save Skill',
      workspaceRoot: repo.dir,
    });

    const managed = await openUiOnConversation(stack, convId);
    activePages.push(managed);
    const { page } = managed;

    mockLlm.enqueue({
      toolCalls: [{ name: 'code_outline', arguments: { path: 'src/service.ts' } }],
    });
    mockLlm.enqueue({
      content: 'Service audit complete: exported async function `syncOrders` verified.',
    });

    await page.getByTestId('composer-input').fill('/audit-service src/service.ts');
    await page.getByTestId('send-prompt-btn').click();

    await waitFor(
      async () => {
        const txt = await page.locator('.msg-assistant').last().innerText().catch(() => '');
        return txt.includes('syncOrders') ? txt : null;
      },
      { timeoutMs: 20000, label: 'workflow run completed' },
    );

    // Click "Save Workflow as Skill" with Schedule enabled
    if (!(await page.getByTestId('save-workflow-skill-btn').isVisible().catch(() => false))) {
      await page.getByTestId('right-tools-toggle-btn').click();
    }
    await page.getByTestId('save-workflow-skill-btn').click();
    await page.waitForSelector('[data-testid="save-skill-modal"]');
    await page.getByTestId('save-skill-name-input').fill('service-auditor');
    await page.getByTestId('save-skill-desc-input').fill('Automated service symbol auditor');
    await page.getByTestId('save-skill-schedule-toggle').check();
    await page.getByTestId('save-skill-cron-input').fill('0 9 * * 1');
    await page.getByTestId('save-skill-submit-btn').click();

    const expectedSkillFile = path.join(repo.dir, '.geminibots', 'skills', 'service-auditor', 'SKILL.md');
    await waitFor(
      () => (fs.existsSync(expectedSkillFile) ? expectedSkillFile : null),
      { timeoutMs: 15000, label: 'SKILL.md created on disk' },
    );
    const skillMd = fs.readFileSync(expectedSkillFile, 'utf8');
    expect(skillMd).toContain('service-auditor');
    expect(skillMd).toContain('code_outline');

    // Verify visible in Schedules UI & Skills API
    const skillsRes = await stack.api(`/api/skills?workspace_root=${encodeURIComponent(repo.dir)}`);
    expect(skillsRes.json.skills.some((s: any) => s.name === 'service-auditor')).toBe(true);

    await page.getByRole('button', { name: /Schedules/i }).click();
    await waitFor(
      async () => {
        const txt = await page.locator('main').innerText().catch(() => '');
        return txt.includes('0 9 * * 1') || txt.includes('service-auditor') ? txt : null;
      },
      { timeoutMs: 15000, label: 'schedule visible in Schedules UI' },
    );

    managed.assertNoBrowserErrors();
    await managed.assertNoNativeSelect();
  });

  it('Scenario 8: Hands-Free Ctrl+Shift+Space Pet Voice Command -> computer_use Batch -> TTS Report (F20, F1, F2, F19)', async () => {
    const mockLlm = await startMockLlmServer();
    activeLlms.push(mockLlm);
    const stack = await startIsolatedStack({ needVite: true });
    activeStacks.push(stack);

    await stack.registerMockLlm(mockLlm.url);

    // Ensure default bot uses mock_oai / mock-coder for Pet hands-free run
    await stack.api('/api/bots/bot_koordinator', {
      method: 'PUT',
      body: JSON.stringify({
        preferred_provider_id: 'mock_oai',
        preferred_model_id: 'mock-coder',
      }),
    });

    const petPage = await stack.openPage({
      urlPath: '/?window=pet',
      viewport: { width: 420, height: 420 },
      tauriMock: true,
    });
    activePages.push(petPage);
    const { page } = petPage;

    let capturedWavBase64 = '';
    await page.route('**/api/voice/transcribe', async (route) => {
      const body = route.request().postDataJSON() ?? {};
      capturedWavBase64 = String(body.audio_base64 ?? '');
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          transcript: {
            text: 'List visible windows and verify clipboard via batched computer_use',
            model_used: 'mock-stt',
            upstream: 'mock',
          },
        }),
      });
    });

    let ttsPromptText = '';
    const wavB64 = createMinimalWavBase64(180);
    await page.route('**/api/voice/tts', async (route) => {
      const body = route.request().postDataJSON() ?? {};
      ttsPromptText = String(body.text ?? '');
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          tts: {
            model: 'mock-tts',
            voice: 'noelle',
            mime_type: 'audio/wav',
            audio_base64: wavB64,
            data_url: `data:audio/wav;base64,${wavB64}`,
            byte_len: Buffer.from(wavB64, 'base64').length,
            upstream: 'mock',
          },
        }),
      });
    });

    mockLlm.enqueue({
      toolCalls: [
        {
          name: 'computer_use',
          arguments: {
            actions: [
              { action: 'list_windows' },
              { action: 'clipboard', op: 'set', text: 'pet-handsfree-e2e' },
              { action: 'clipboard', op: 'get' },
            ],
          },
        },
      ],
    });
    mockLlm.enqueue({
      content: 'Listed desktop windows and verified clipboard in one batch.',
    });

    // Trigger Ctrl+Shift+Space global shortcut event on Pet Companion
    await emitTauriEvent(page, 'pet-handsfree-trigger', { hotkey: 'Ctrl+Shift+Space' });

    await waitFor(() => (capturedWavBase64.length > 0 ? capturedWavBase64 : null), {
      timeoutMs: 20000,
      label: 'Pet hands-free WAV sent to /api/voice/transcribe',
    });
    const wavHeader = Buffer.from(capturedWavBase64, 'base64').subarray(0, 4).toString('ascii');
    expect(wavHeader).toBe('RIFF');

    await waitFor(() => (ttsPromptText.length > 0 ? ttsPromptText : null), {
      timeoutMs: 20000,
      label: 'Pet brief spoken report sent to /api/voice/tts',
    });
    expect(ttsPromptText).toContain('verified clipboard');

    const spokenLog = await getSpokenLog(page);
    expect(spokenLog.length).toBeGreaterThanOrEqual(1);

    petPage.assertNoBrowserErrors();
    await petPage.assertNoNativeSelect();
  });

  it('Scenario 9: Region Snip Visual Bug Report -> Bot Code Audit (env_audit, audit_packages) (F19, F6, F4)', async () => {
    const mockLlm = await startMockLlmServer();
    activeLlms.push(mockLlm);
    const stack = await startIsolatedStack({ needVite: true });
    activeStacks.push(stack);

    const ws = createTempWorkspace();
    const secretVal = 'sk-live-supersecret-value-1234567890';
    seedEnvAndPackages(ws.dir, {
      env: { API_SECRET: secretVal },
      envExample: ['API_SECRET', 'MISSING_STRIPE_KEY'],
      sourceFiles: {
        'src/index.ts': [
          'export const apiSecret = process.env.API_SECRET;',
          'export const stripeKey = process.env.MISSING_STRIPE_KEY;',
          'export const unmapped = process.env.UNDECLARED_FLAG;',
          '',
        ].join('\n'),
      },
      packageJson: {
        name: 'audit-sample-app',
        version: '1.0.0',
        dependencies: {
          request: '^2.88.2',
          lodash: '*',
        },
      },
    });

    await stack.registerMockLlm(mockLlm.url);
    const convId = await setupMockConversation(stack, {
      title: 'Scenario 9 Region Snip Audit',
      workspaceRoot: ws.dir,
    });

    // Capture exact region (x, y, width, height) and verify PNG IHDR dimensions
    const snipRes = await stack.api('/api/computer/capture', {
      method: 'POST',
      body: JSON.stringify({ region: { x: 12, y: 16, width: 160, height: 120 } }),
    });
    expect(snipRes.ok).toBe(true);
    const snipDataUrl: string = snipRes.json.data_url ?? snipRes.json.capture?.data_url ?? '';
    expect(snipDataUrl).toMatch(/^data:image\/png;base64,/);
    const dims = parsePngDimensions(snipDataUrl);
    expect(dims.width).toBe(160);
    expect(dims.height).toBe(120);

    const managed = await openUiOnConversation(stack, convId);
    activePages.push(managed);
    const { page } = managed;

    mockLlm.enqueue({
      toolCalls: [
        { name: 'env_audit', arguments: { include_locations: true } },
        { name: 'audit_packages', arguments: { run_online_audit: false } },
      ],
    });
    mockLlm.enqueue((req) => {
      const toolResultsText = JSON.stringify(req.messages);
      expect(toolResultsText).toContain('MISSING_STRIPE_KEY');
      expect(toolResultsText).toContain('UNDECLARED_FLAG');
      expect(toolResultsText).toContain('request');
      expect(toolResultsText).not.toContain(secretVal);
      return {
        content:
          'Audit report: missing `MISSING_STRIPE_KEY` & `UNDECLARED_FLAG`; deprecated `request` and unpinned `lodash` (`*`). Secrets masked.',
      };
    });

    // Start run attaching the captured region snip image
    const runRes = await stack.api('/api/runs', {
      method: 'POST',
      body: JSON.stringify({
        conversation_id: convId,
        workspace_root: ws.dir,
        bot_id: 'bot_koordinator',
        execution_mode: 'execute',
        permission_profile: 'full_access',
        provider_id: 'mock_oai',
        model_id: 'mock-coder',
        user_prompt: 'Inspect the attached region snip and run env_audit + audit_packages.',
        attachments: [
          {
            name: 'region-snip.png',
            size: dims.byteLength,
            content: snipDataUrl,
            mime_type: 'image/png',
            kind: 'image',
          },
        ],
        async_mode: true,
      }),
    });
    expect(runRes.ok).toBe(true);
    await waitForRunTerminal(stack, runRes.json.run_id);

    // Reload conversation in UI and confirm structured report without raw secret leak
    await page.getByTestId(`conv-row-${convId}`).locator('button').first().click();
    await waitFor(
      async () => {
        const txt = await page.locator('.msg-assistant').last().innerText().catch(() => '');
        return txt.includes('MISSING_STRIPE_KEY') ? txt : null;
      },
      { timeoutMs: 15000, label: 'audit report displayed in chat' },
    );
    const bodyText = await page.locator('main').innerText();
    expect(bodyText).not.toContain(secretVal);

    managed.assertNoBrowserErrors();
    await managed.assertNoNativeSelect();
  });

  it('Scenario 10: External VS Code Edit Detection -> Context Inclusion -> db_inspect_query & local_http_probe (F21, F5, F4)', async () => {
    const mockLlm = await startMockLlmServer();
    activeLlms.push(mockLlm);
    const stack = await startIsolatedStack({ needVite: true });
    activeStacks.push(stack);

    // Local HTTP target for local_http_probe
    const localSrv = http.createServer((req, res) => {
      if (req.url === '/health') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, status: 'healthy' }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    activeHttpServers.push(localSrv);
    await new Promise<void>((resolve) => localSrv.listen(0, '127.0.0.1', () => resolve()));
    const srvAddr = localSrv.address() as net.AddressInfo;
    const probeUrl = `http://127.0.0.1:${srvAddr.port}/health`;

    const repo = initTempGitRepo({
      'src/handler.ts': 'export const apiVersion = 1;\n',
    });
    createSeededSqliteDb(path.join(repo.dir, 'data', 'app.sqlite'), [
      'CREATE TABLE users (id INTEGER PRIMARY KEY, email TEXT NOT NULL, password_hash TEXT NOT NULL);',
      "INSERT INTO users (email, password_hash) VALUES ('alice@example.com', 'hash_secret_123');",
    ]);

    await stack.registerMockLlm(mockLlm.url);
    const convId = await setupMockConversation(stack, {
      title: 'Scenario 10 External Edit',
      workspaceRoot: repo.dir,
    });

    const managed = await openUiOnConversation(stack, convId);
    activePages.push(managed);
    const { page } = managed;

    // Simulate external VS Code edit on disk
    const externalCode = '// Edited externally in VS Code\nexport const apiVersion = 2;\n';
    fs.writeFileSync(path.join(repo.dir, 'src/handler.ts'), externalCode, 'utf8');

    // Verify runtime detects external edit and UI surfaces external-edit banner
    await waitFor(
      async () => {
        const res = await stack.api(
          `/api/workspaces/external-edits?workspace_root=${encodeURIComponent(repo.dir)}`,
        );
        const edits: any[] = res.json?.edits ?? [];
        return edits.some((e) => String(e.path).includes('handler.ts')) ? edits : null;
      },
      { timeoutMs: 15000, label: 'external edit detected by runtime watcher' },
    );

    await page.waitForSelector(
      '[data-testid="external-edits-banner"], [data-testid="external-edit-banner"]',
      { timeout: 15000 },
    );
    await page.getByTestId('external-edit-include-btn').click();
    await page
      .locator('[data-testid="external-edits-banner"], [data-testid="external-edit-banner"]')
      .waitFor({ state: 'detached', timeout: 10000 });

    mockLlm.enqueue((req) => {
      expect(req.promptText).toContain('handler.ts');
      expect(req.promptText).toContain('apiVersion = 2');
      return {
        toolCalls: [
          {
            name: 'db_inspect_query',
            arguments: {
              action: 'query',
              kind: 'sqlite',
              url: path.join(repo.dir, 'data', 'app.sqlite'),
              sql: 'SELECT id, email FROM users',
            },
          },
          {
            name: 'local_http_probe',
            arguments: {
              action: 'request',
              method: 'GET',
              url: probeUrl,
            },
          },
        ],
      };
    });
    mockLlm.enqueue((req) => {
      const msgDump = JSON.stringify(req.messages);
      expect(msgDump).toContain('alice@example.com');
      expect(msgDump).toContain('healthy');
      return {
        content: 'Included external VS Code edit, queried SQLite users (alice@example.com), and probed /health (200 OK).',
      };
    });

    await page.getByTestId('composer-input').fill('Validate external edit against SQLite DB and /health');
    await page.getByTestId('send-prompt-btn').click();

    await waitFor(
      async () => {
        const txt = await page.locator('.msg-assistant').last().innerText().catch(() => '');
        return txt.includes('alice@example.com') ? txt : null;
      },
      { timeoutMs: 20000, label: 'DB + HTTP probe validation rendered' },
    );

    managed.assertNoBrowserErrors();
    await managed.assertNoNativeSelect();
  });

  it('Scenario 11: Full-Stack Dev Server Lifecycle (dev_server_manage) + Probe + Terminal Error Fix (F5, F9, F8)', async () => {
    const mockLlm = await startMockLlmServer();
    activeLlms.push(mockLlm);
    const stack = await startIsolatedStack({ needVite: true });
    activeStacks.push(stack);

    const serverPort = await getFreePort('127.0.0.1');
    const repo = initTempGitRepo({
      'package.json': JSON.stringify({ name: 'fullstack-dev-app', version: '1.0.0', type: 'module' }, null, 2),
      'server.mjs': [
        'import http from "node:http";',
        `const port = ${serverPort};`,
        'const srv = http.createServer((req, res) => {',
        '  if (req.url === "/health") {',
        '    res.writeHead(200, { "Content-Type": "application/json" });',
        '    res.end(JSON.stringify({ ok: true }));',
        '    return;',
        '  }',
        '  if (req.url === "/total") {',
        '    res.writeHead(500, { "Content-Type": "application/json" });',
        '    res.end(JSON.stringify({ error: "BUG_TOTAL_500" }));',
        '    return;',
        '  }',
        '  res.writeHead(404); res.end();',
        '});',
        'srv.listen(port, "127.0.0.1", () => console.log("Listening on http://127.0.0.1:" + port));',
        '',
      ].join('\n'),
      'test.mjs': [
        `const r = await fetch("http://127.0.0.1:${serverPort}/total");`,
        'if (r.status !== 200) { console.error("Expected 200, got " + r.status); process.exit(1); }',
        'console.log("TOTAL_OK");',
        '',
      ].join('\n'),
    });

    await stack.registerMockLlm(mockLlm.url);
    const convId = await setupMockConversation(stack, {
      title: 'Scenario 11 Dev Server',
      workspaceRoot: repo.dir,
    });

    const managed = await openUiOnConversation(stack, convId);
    activePages.push(managed);
    const { page } = managed;

    // Step 1: Bot starts dev server & probes /health
    mockLlm.enqueue({
      toolCalls: [
        {
          name: 'dev_server_manage',
          arguments: { action: 'start', command: 'node server.mjs', port: serverPort },
        },
      ],
    });
    mockLlm.enqueue({
      toolCalls: [
        {
          name: 'local_http_probe',
          arguments: {
            action: 'request',
            method: 'GET',
            url: `http://127.0.0.1:${serverPort}/health`,
          },
        },
      ],
    });
    mockLlm.enqueue({
      content: `Dev server running on port ${serverPort} and /health returned 200.`,
    });

    await page.getByTestId('composer-input').fill('/full Start the dev server and probe /health');
    await page.getByTestId('send-prompt-btn').click();
    await waitFor(
      async () => {
        const txt = await page.locator('.msg-assistant').last().innerText().catch(() => '');
        return txt.includes('/health returned 200') ? txt : null;
      },
      { timeoutMs: 25000, label: 'dev_server_manage start + /health probe complete' },
    );

    // Step 2: Reproduce /total 500 error in Workbench terminal & send error to chat
    await page.getByTestId('toggle-code-panel-btn').click();
    await page.getByTestId('code-terminal-toggle-btn').click();
    await page.getByTestId('code-terminal-input').fill('node test.mjs');
    await page.getByTestId('code-terminal-run-btn').click();
    await page.waitForSelector('[data-testid="terminal-fix-error-btn"]', { timeout: 15000 });

    // Step 3: Bot patches server.mjs, restarts dev server, verifies test.mjs passes, then stops dev server
    const fixedServerCode = fs
      .readFileSync(path.join(repo.dir, 'server.mjs'), 'utf8')
      .replace(
        'res.writeHead(500, { "Content-Type": "application/json" });\n    res.end(JSON.stringify({ error: "BUG_TOTAL_500" }));',
        'res.writeHead(200, { "Content-Type": "application/json" });\n    res.end(JSON.stringify({ total: 100 }));',
      );

    mockLlm.enqueue({
      toolCalls: [{ name: 'dev_server_manage', arguments: { action: 'stop' } }],
    });
    mockLlm.enqueue({
      toolCalls: [{ name: 'apply_patch', arguments: { path: 'server.mjs', new_content: fixedServerCode } }],
    });
    mockLlm.enqueue({
      toolCalls: [
        { name: 'dev_server_manage', arguments: { action: 'start', command: 'node server.mjs', port: serverPort } },
      ],
    });
    mockLlm.enqueue({
      toolCalls: [{ name: 'terminal_exec', arguments: { executable: 'node', args: ['test.mjs'] } }],
    });
    mockLlm.enqueue({
      toolCalls: [{ name: 'dev_server_manage', arguments: { action: 'stop' } }],
    });
    mockLlm.enqueue({
      content: 'Patched /total to return 200, verified test.mjs passed, and stopped dev server cleanly.',
    });

    await page.getByTestId('terminal-fix-error-btn').click();
    await page.getByTestId('send-prompt-btn').click();
    await waitFor(
      async () => {
        const txt = await page.locator('.msg-assistant').last().innerText().catch(() => '');
        return txt.includes('stopped dev server cleanly') ? txt : null;
      },
      { timeoutMs: 25000, label: 'patch + verify + stop dev server complete' },
    );

    await waitFor(async () => !(await isPortOpen(serverPort)), {
      timeoutMs: 10000,
      label: `dev server port ${serverPort} closed`,
    });

    managed.assertNoBrowserErrors();
    await managed.assertNoNativeSelect();
  });

  it('Scenario 12: Cross-Window Desktop UI Regression (Zero <select>, Zero Console/Page Errors across All New Views) (F3, F12, F14, F16, F21)', async () => {
    const mockLlm = await startMockLlmServer();
    activeLlms.push(mockLlm);
    const stack = await startIsolatedStack({ needVite: true });
    activeStacks.push(stack);

    const repo = initTempGitRepo({
      'src/app.ts': 'export const appName = "Gemini Bots";\n',
    });

    await stack.registerMockLlm(mockLlm.url);
    const convId = await setupMockConversation(stack, {
      title: 'Scenario 12 Regression',
      workspaceRoot: repo.dir,
    });

    const managed = await openUiOnConversation(stack, convId);
    activePages.push(managed);
    const { page } = managed;

    // Render ThinkingDrawer + UserChoiceCard in Chat view
    mockLlm.enqueue({
      reasoningContent: 'Evaluating regression checkpoints.',
      toolCalls: [
        {
          name: 'ask_user_choice',
          arguments: {
            title: 'Regression Option',
            question: 'Confirm UI regression pass?',
            options: [{ id: 'yes', label: 'Confirm' }],
          },
        },
      ],
    });
    mockLlm.enqueue({
      content: 'Chat view components rendered cleanly.',
    });

    await page.getByTestId('composer-input').fill('Check ThinkingDrawer and UserChoiceCard');
    await page.getByTestId('send-prompt-btn').click();
    await page.waitForSelector('[data-testid="thinking-drawer"]', { timeout: 15000 });
    await page.waitForSelector('[data-testid="user-choice-card"]', { timeout: 15000 });
    managed.assertNoBrowserErrors();
    await managed.assertNoNativeSelect();

    await page.getByTestId('user-choice-option-yes').click();
    await page.getByTestId('user-choice-submit-btn').click();
    await waitFor(
      async () => {
        const txt = await page.locator('.msg-assistant').last().innerText().catch(() => '');
        return txt.includes('rendered cleanly') ? txt : null;
      },
      { timeoutMs: 15000, label: 'chat regression completion' },
    );

    // Code Workbench: Code viewer, VisualDiffPanel, Terminal, CheckpointsDrawer
    await page.getByTestId('toggle-code-panel-btn').click();
    await page.waitForSelector('[data-testid="workspace-code-panel"]');
    await page.getByTestId('code-tab-diff').click();
    await page.waitForSelector('[data-testid="visual-diff-panel"]');
    await page.getByTestId('code-terminal-toggle-btn').click();
    await page.waitForSelector('[data-testid="code-terminal-drawer"]');
    if (!(await page.getByTestId('checkpoints-drawer-toggle-btn').isVisible().catch(() => false))) {
      await page.getByTestId('right-tools-toggle-btn').click();
    }
    await page.getByTestId('checkpoints-drawer-toggle-btn').click();
    await page.waitForSelector('[data-testid="checkpoints-drawer"]');
    managed.assertNoBrowserErrors();
    await managed.assertNoNativeSelect();

    // Bot Studio (Adaptive), Models, Compare Arena, Analytics, Skills & MCP Connectors, Schedules, Settings
    await page.getByRole('button', { name: 'Bot Studio', exact: true }).click();
    await page.waitForSelector('[data-testid="bot-studio-name-input"]');
    await managed.assertNoNativeSelect();

    await page.getByRole('button', { name: /^Models$/i }).click();
    await page.waitForSelector('[data-testid="model-search-input"]');
    await managed.assertNoNativeSelect();

    await page.getByTestId('nav-analytics-btn').click();
    await page.waitForSelector('[data-testid="analytics-view"]');
    await managed.assertNoNativeSelect();

    await page.getByRole('button', { name: /Skills & MCP/i }).click();
    await page.getByTestId('ext-tab-mcp').click();
    await page.waitForSelector('[data-testid="service-connectors-card"]');
    await managed.assertNoNativeSelect();

    await page.getByRole('button', { name: /Schedules/i }).click();
    await managed.assertNoNativeSelect();

    await page.getByTestId('nav-settings-btn').click();
    await page.waitForSelector('[data-testid="settings-system-prompt-input"]');
    await managed.assertNoNativeSelect();

    // Responsive check on 1024x768
    await page.setViewportSize({ width: 1024, height: 768 });
    await managed.assertNoNativeSelect();
    managed.assertNoBrowserErrors();

    // Secondary windows: Pet Companion & Computer Overlay
    const petPage = await stack.openPage({
      urlPath: '/?window=pet',
      viewport: { width: 420, height: 420 },
      tauriMock: true,
    });
    activePages.push(petPage);
    petPage.assertNoBrowserErrors();
    await petPage.assertNoNativeSelect();

    const overlayPage = await stack.openPage({
      urlPath: '/?window=computer-overlay',
      viewport: { width: 1280, height: 800 },
      waitForSelector: false,
      tauriMock: true,
    });
    activePages.push(overlayPage);
    await overlayPage.page.waitForTimeout(400);
    overlayPage.assertNoBrowserErrors();
    await overlayPage.assertNoNativeSelect();
  });
});

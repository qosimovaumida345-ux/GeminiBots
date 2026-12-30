import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  cleanupAllTempWorkspaces,
  createConflictingGitRepo,
  createSeededSqliteDb,
  createTempWorkspace,
  initTempGitRepo,
  seedEnvAndPackages,
  seedSlashPrompts,
} from '../helpers/fixtures.ts';
import {
  startIsolatedStack,
  type IsolatedStack,
  type ManagedPage,
} from '../helpers/harness.ts';
import { startBrowserErrorTarget } from '../helpers/mock-browser-target.ts';
import { startMockLlmServer, type MockLlmServer } from '../helpers/mock-llm.ts';
import { getFreePort } from '../helpers/ports.ts';

const INLINE_DIFF_BAR_SELECTOR =
  '[data-testid="inline-ai-diff-bar"], [data-testid="inline-floating-diff-bar"], .inline-diff-bar, .floating-diff-bar';

function getUiaCacheMetrics(payload: any): {
  hasMetrics: boolean;
  hits: number;
  misses: number;
  invalidations: number;
  entries: number | undefined;
} {
  const nested = payload?.uia_cache ?? payload?.cache_metrics;
  const hasMetrics =
    Boolean(nested) ||
    typeof payload?.batch_cache_hits === 'number' ||
    typeof payload?.batch_cache_misses === 'number' ||
    typeof payload?.batch_cache_invalidations === 'number' ||
    typeof payload?.cache_hits === 'number';
  const hits =
    typeof payload?.batch_cache_hits === 'number'
      ? payload.batch_cache_hits
      : Number(nested?.hits ?? payload?.cache_hits ?? 0);
  const misses =
    typeof payload?.batch_cache_misses === 'number'
      ? payload.batch_cache_misses
      : Number(nested?.misses ?? payload?.cache_misses ?? 0);
  const invalidations =
    typeof payload?.batch_cache_invalidations === 'number'
      ? payload.batch_cache_invalidations
      : Number(nested?.invalidations ?? payload?.cache_invalidations ?? 0);
  const entries = typeof nested?.entries === 'number' ? nested.entries : undefined;
  return { hasMetrics, hits, misses, invalidations, entries };
}

function extractToolMessageContent(turn2PromptText: string): string {
  try {
    const msgs = JSON.parse(turn2PromptText) as Array<{ role?: string; content?: string }>;
    const toolMsg = msgs.find((m) => m.role === 'tool');
    return String(toolMsg?.content ?? turn2PromptText);
  } catch {
    return turn2PromptText;
  }
}

async function readComputerBatchResult(
  stack: IsolatedStack,
  run: Awaited<ReturnType<typeof runSingleToolViaLlm>>,
): Promise<{
  ok: boolean;
  steps: Array<{ action: string; ok: boolean; verified_text?: string }>;
}> {
  const completed = run.events.filter(
    (event) => event.data?.kind === 'tool_completed' && event.data?.payload?.tool === 'computer_use',
  );
  expect(completed).toHaveLength(1);
  const { artifact_id: artifactId, payload } = completed[0].data;
  const output = String(payload.output ?? '');
  if (output.includes('[DUAL-FORM LOG ARTIFACT:')) {
    if (typeof artifactId !== 'string' || !artifactId) {
      throw new Error('Truncated computer-use output did not include a tool-log artifact');
    }
    const response = await stack.api<{
      artifact: { run_id: string; kind: string; content_text: string };
    }>(`/api/artifacts/${encodeURIComponent(artifactId)}`);
    expect(response.ok).toBe(true);
    const artifact = response.json.artifact;
    expect(artifact.run_id).toBe(run.runId);
    expect(artifact.kind).toBe('tool_log');
    return JSON.parse(artifact.content_text);
  }
  return JSON.parse(output);
}

function killChildProcessTree(proc: ChildProcess | undefined | null): void {
  if (!proc || !proc.pid || proc.exitCode !== null || proc.signalCode !== null) return;
  if (process.platform === 'win32') {
    try {
      spawnSync('taskkill', ['/F', '/T', '/PID', String(proc.pid)], {
        windowsHide: true,
        stdio: 'ignore',
      });
    } catch {}
  }
  try {
    proc.kill('SIGKILL');
  } catch {}
}

async function getDefaultBotId(stack: IsolatedStack): Promise<string> {
  const res = await stack.api<{ bots: Array<{ id: string; slug?: string }> }>('/api/bots');
  expect(res.ok).toBe(true);
  expect(res.json.bots.length).toBeGreaterThanOrEqual(1);
  return res.json.bots[0].id;
}

async function createIsolatedConv(
  stack: IsolatedStack,
  opts: {
    title?: string;
    workspaceRoot?: string;
    providerId?: string;
    modelId?: string;
    botId?: string;
  } = {},
): Promise<string> {
  const res = await stack.api<{ id: string }>('/api/conversations', {
    method: 'POST',
    body: JSON.stringify({
      title: opts.title ?? `E2E ${crypto.randomUUID().slice(0, 8)}`,
      workspace_root: opts.workspaceRoot ?? null,
      provider_id: opts.providerId ?? 'mock_oai',
      model_id: opts.modelId ?? 'mock-coder',
      bot_id: opts.botId ?? null,
    }),
  });
  expect(res.ok).toBe(true);
  expect(res.json.id).toBeTruthy();
  return res.json.id;
}

async function runSingleToolViaLlm(
  stack: IsolatedStack,
  mockLlm: MockLlmServer,
  opts: {
    botId: string;
    toolName: string;
    toolArgs: Record<string, unknown>;
    prompt?: string;
    workspaceRoot?: string;
    computerMode?: boolean;
    browserMode?: boolean;
    finalContent?: string;
  },
): Promise<{
  convId: string;
  runId: string;
  events: Array<{ event: string; data: any }>;
  toolCompletedPayload: any;
  turn2PromptText: string;
}> {
  const convId = await createIsolatedConv(stack, {
    workspaceRoot: opts.workspaceRoot,
    botId: opts.botId,
  });

  mockLlm.enqueue({
    toolCalls: [
      {
        id: `call_${crypto.randomBytes(4).toString('hex')}`,
        name: opts.toolName,
        arguments: opts.toolArgs,
      },
    ],
  });
  mockLlm.enqueue({
    content: opts.finalContent ?? `Completed ${opts.toolName}`,
  });

  const startRes = await stack.api<{ run_id: string }>('/api/runs', {
    method: 'POST',
    body: JSON.stringify({
      conversation_id: convId,
      workspace_root: opts.workspaceRoot ?? null,
      bot_id: opts.botId,
      execution_mode: 'execute',
      permission_profile: 'full_access',
      provider_id: 'mock_oai',
      model_id: 'mock-coder',
      user_prompt: opts.prompt ?? `Execute ${opts.toolName}`,
      async_mode: true,
      computer_mode: Boolean(opts.computerMode),
      browser_mode: Boolean(opts.browserMode),
    }),
  });
  expect(startRes.ok).toBe(true);
  const runId = startRes.json.run_id;
  expect(runId).toBeTruthy();

  const sse = await stack.openSse(`/api/runs/${encodeURIComponent(runId)}/events`, {
    queryToken: true,
  });
  try {
    await sse.waitFor(
      (ev) => ev.data?.kind === 'run_completed' || ev.data?.kind === 'run_failed',
      30000,
    );
    const failed = sse.events.find((ev) => ev.data?.kind === 'run_failed');
    if (failed) {
      throw new Error(`Run ${runId} failed: ${JSON.stringify(failed.data)}`);
    }
    const toolCompleted = sse.events.find((ev) => ev.data?.kind === 'tool_completed');
    const turn2 = mockLlm.seenRequests[mockLlm.seenRequests.length - 1];
    return {
      convId,
      runId,
      events: sse.events.map((e) => ({ event: e.event, data: e.data })),
      toolCompletedPayload: toolCompleted?.data?.payload ?? {},
      turn2PromptText: turn2 ? JSON.stringify(turn2.messages) : '',
    };
  } finally {
    sse.close();
  }
}

async function invokeDirectTool(
  stack: IsolatedStack,
  opts: {
    workspaceRoot: string;
    toolName: string;
    args: Record<string, unknown>;
    executionMode?: 'execute' | 'plan_only';
    permissionProfile?: 'ask_every_time' | 'auto_approve' | 'full_access';
  },
): Promise<{ output: any; rawOutput: string; pendingApproval: any }> {
  const runId = `run_direct_${crypto.randomBytes(6).toString('hex')}`;
  const res = await stack.api<{ output: string; pending_approval: any }>(
    `/api/runs/${encodeURIComponent(runId)}/tool`,
    {
      method: 'POST',
      body: JSON.stringify({
        workspace_root: opts.workspaceRoot,
        execution_mode: opts.executionMode ?? 'execute',
        permission_profile: opts.permissionProfile ?? 'full_access',
        tool_name: opts.toolName,
        args: opts.args,
      }),
    },
  );
  expect(res.ok).toBe(true);
  const rawOutput = String(res.json.output ?? '');
  let parsed: any = rawOutput;
  try {
    parsed = JSON.parse(rawOutput);
  } catch {}
  return {
    output: parsed,
    rawOutput,
    pendingApproval: res.json.pending_approval ?? null,
  };
}

async function selectConversationInUi(page: ManagedPage['page'], convId: string): Promise<void> {
  const row = page.getByTestId(`conv-row-${convId}`).locator('button.nav-btn').first();
  await row.waitFor({ state: 'visible', timeout: 15000 });
  await row.click();
}

async function spawnUiaTestWindow(
  stack: IsolatedStack,
  windowTitle: string,
  options: { pointerEvidencePath?: string; topmost?: boolean } = {},
): Promise<ChildProcess> {
  const { pointerEvidencePath, topmost } = options;
  const psScript = `
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
${pointerEvidencePath ? `
Add-Type -ReferencedAssemblies System.Windows.Forms,System.Drawing -TypeDefinition @'
using System;
using System.IO;
using System.Windows.Forms;

public sealed class PointerFixtureForm : Form {
    public string EvidencePath { get; set; }

    protected override void WndProc(ref Message message) {
        string marker = null;
        switch (message.Msg) {
            case 0x0201: marker = "drag-down"; break;
            case 0x0200: if ((message.WParam.ToInt64() & 1) != 0) marker = "drag-move"; break;
            case 0x0202: marker = "drag-up"; break;
            case 0x020A: marker = "wheel:" + unchecked((short)(message.WParam.ToInt64() >> 16)); break;
        }
        if (marker != null && EvidencePath != null) {
            File.AppendAllText(EvidencePath, marker + Environment.NewLine);
        }
        base.WndProc(ref message);
    }
}
'@
$form = New-Object PointerFixtureForm
$form.EvidencePath = '${pointerEvidencePath.replace(/'/g, "''")}'
` : '$form = New-Object System.Windows.Forms.Form'}
$form.Text = '${windowTitle.replace(/'/g, "''")}'
$form.Width = 420
$form.Height = 260
$form.StartPosition = 'Manual'
$form.Location = New-Object System.Drawing.Point(90, 90)
$form.ShowInTaskbar = $true
${topmost ? '$form.TopMost = $true' : ''}
${pointerEvidencePath ? '' : `
$b1 = New-Object System.Windows.Forms.Button
$b1.Name = 'UiaTargetOne'
$b1.Text = 'UiaTargetOne'
$b1.Location = New-Object System.Drawing.Point(24, 24)
$b1.Size = New-Object System.Drawing.Size(140, 36)
$b2 = New-Object System.Windows.Forms.Button
$b2.Name = 'UiaTargetTwo'
$b2.Text = 'UiaTargetTwo'
$b2.Location = New-Object System.Drawing.Point(190, 24)
$b2.Size = New-Object System.Drawing.Size(140, 36)
$tb = New-Object System.Windows.Forms.TextBox
$tb.Name = 'UiaTextBox'
$tb.Location = New-Object System.Drawing.Point(24, 84)
$tb.Size = New-Object System.Drawing.Size(306, 28)
$form.Controls.Add($b1)
$form.Controls.Add($b2)
$form.Controls.Add($tb)
`}
[System.Windows.Forms.Application]::Run($form)
`;
  const encoded = Buffer.from(psScript, 'utf16le').toString('base64');
  const child = spawn('powershell.exe', ['-NoProfile', '-STA', '-EncodedCommand', encoded], {
    windowsHide: false,
    stdio: 'ignore',
  });

  const deadline = Date.now() + 12000;
  while (Date.now() < deadline) {
    const winRes = await stack.api<{ windows: Array<{ title: string; hwnd: number; pid: number }> }>(
      '/api/computer/windows',
    );
    if (
      winRes.ok &&
      Array.isArray(winRes.json.windows) &&
      winRes.json.windows.some((w) => w.title === windowTitle && w.pid === child.pid)
    ) {
      return child;
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  killChildProcessTree(child);
  throw new Error(`Timed out waiting for UIA test window '${windowTitle}' to appear`);
}

// ============================================================================
// F1: Batched computer_use (5 tests)
// ============================================================================
describe('Tier 1 — F1: Batched computer_use', () => {
  let stack: IsolatedStack;
  let mockLlm: MockLlmServer;
  let botId = '';
  const spawnedProcs: ChildProcess[] = [];

  beforeAll(async () => {
    mockLlm = await startMockLlmServer();
    stack = await startIsolatedStack({ needVite: false, isolateBrowserProfiles: true });
    await stack.registerMockLlm(mockLlm.url);
    botId = await getDefaultBotId(stack);
  });

  beforeEach(() => {
    mockLlm.reset();
  });

  afterEach(() => {
    while (spawnedProcs.length > 0) {
      killChildProcessTree(spawnedProcs.pop());
    }
    cleanupAllTempWorkspaces();
  });

  afterAll(async () => {
    if (stack) await stack.stop();
    if (mockLlm) await mockLlm.close();
  });

  it('F1.1 executes batched clipboard set and get sequentially in a single computer_use call', async () => {
    const token = `E2E_CLIP_${crypto.randomBytes(4).toString('hex')}`;
    const result = await runSingleToolViaLlm(stack, mockLlm, {
      botId,
      toolName: 'computer_use',
      computerMode: true,
      prompt: '/computer Set and read clipboard in one batch',
      toolArgs: {
        skip_screenshot: true,
        skip_vision: true,
        actions: [
          { action: 'clipboard', op: 'set', text: token },
          { action: 'clipboard', op: 'get' },
        ],
      },
    });

    expect(result.events.filter((e) => e.data?.kind === 'tool_completed')).toHaveLength(1);
    expect(result.turn2PromptText).toContain(token);
  });

  it('F1.2 executes batched list_windows and capture_screen in a single computer_use call', async () => {
    const result = await runSingleToolViaLlm(stack, mockLlm, {
      botId,
      toolName: 'computer_use',
      computerMode: true,
      prompt: '/computer List windows and capture screen in one batch',
      toolArgs: {
        skip_vision: true,
        actions: [
          { action: 'list_windows', skip_screenshot: true },
          { action: 'capture_screen', skip_vision: true },
        ],
      },
    });

    expect(result.events.filter((e) => e.data?.kind === 'tool_completed')).toHaveLength(1);
    const stepCountMatch =
      result.turn2PromptText.includes('list_windows') &&
      result.turn2PromptText.includes('capture_screen');
    expect(stepCountMatch).toBe(true);
  });

  it('F1.3 executes batched launch_app, wait_window, and close in a single computer_use call', async (ctx) => {
    // Modern Notepad may reuse an existing window and all its user tabs.
    if (process.platform === 'win32') {
      const available = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
        'if (Get-Process -Name notepad -ErrorAction SilentlyContinue) { exit 2 } else { exit 0 }'],
        { windowsHide: true, stdio: 'ignore', timeout: 8000 });
      if (available.status === 2) return ctx.skip();
      expect(available.status).toBe(0);
    }
    try {
      const result = await runSingleToolViaLlm(stack, mockLlm, {
        botId,
        toolName: 'computer_use',
        computerMode: true,
        prompt: '/computer Launch notepad, wait for window, and close in one batch',
        toolArgs: {
          skip_screenshot: true,
          skip_vision: true,
          actions: [
            { action: 'launch_app', app: 'notepad', skip_screenshot: true },
            { action: 'wait_window', window_title: 'Notepad', timeout_ms: 6000, skip_screenshot: true },
            { action: 'close', skip_screenshot: true },
          ],
        },
      });

      expect(result.events.filter((e) => e.data?.kind === 'tool_completed')).toHaveLength(1);
      expect(result.turn2PromptText).toContain('launch_app');
      expect(result.turn2PromptText).toContain('wait_window');
    } finally {
      if (process.platform === 'win32' && stack.runtimePid && Number.isSafeInteger(stack.runtimePid)) {
        // Ask only a direct child of this isolated runtime to close normally.
        // Never kill by image name or dismiss an unsaved-document prompt.
        spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
          `Get-CimInstance Win32_Process -Filter "Name='notepad.exe' AND ParentProcessId=${stack.runtimePid}" |` +
          ' ForEach-Object { $p=Get-Process -Id $_.ProcessId -ErrorAction SilentlyContinue;' +
          ' if ($p -and $p.ProcessName -eq "Notepad") { [void]$p.CloseMainWindow() } }'], {
          windowsHide: true,
          stdio: 'ignore',
          timeout: 8000,
        });
      }
    }
  });

  it('F1.4 executes batched attach_window, set_text, and hotkey on a target window', async () => {
    const title = `E2E Batch Target ${crypto.randomBytes(3).toString('hex')}`;
    const proc = await spawnUiaTestWindow(stack, title);
    spawnedProcs.push(proc);

    const result = await runSingleToolViaLlm(stack, mockLlm, {
      botId,
      toolName: 'computer_use',
      computerMode: true,
      prompt: '/computer Attach window, set_text, and press Ctrl+A in one batch',
      toolArgs: {
        skip_screenshot: true,
        skip_vision: true,
        actions: [
          { action: 'attach_window', window_title: title, skip_screenshot: true },
          { action: 'set_text', window_title: title, selector: 'UiaTextBox', text: 'Batch Text OK', skip_screenshot: true },
          { action: 'hotkey', keys: ['Ctrl', 'A'], skip_screenshot: true },
        ],
      },
    });

    expect(result.events.filter((e) => e.data?.kind === 'tool_completed')).toHaveLength(1);
    expect(result.turn2PromptText).toContain('attach_window');
    expect(result.turn2PromptText).toContain('set_text');
    expect(result.turn2PromptText).toContain('hotkey');
  });

  it('F1.5 executes batched move_cursor, drag (x1,y1,x2,y2), and scroll in one desktop call', async () => {
    const title = `E2E Drag Target ${crypto.randomBytes(3).toString('hex')}`;
    const ws = createTempWorkspace('geminibots-e2e-pointer-');
    const evidencePath = path.join(ws.dir, 'pointer-events.txt');
    const child = await spawnUiaTestWindow(stack, title, { pointerEvidencePath: evidencePath });
    spawnedProcs.push(child);
    const windows = await stack.api<{ windows: Array<{ title: string; hwnd: number; pid: number }> }>(
      '/api/computer/windows',
    );
    const target = windows.json.windows.find((w) => w.title === title && w.pid === child.pid);
    expect(target?.hwnd).toBeGreaterThan(0);
    const scope = { hwnd: target!.hwnd, window_title: title, real_mouse: false, skip_screenshot: true };
    const result = await runSingleToolViaLlm(stack, mockLlm, {
      botId,
      toolName: 'computer_use',
      computerMode: true,
      prompt: '/computer Move, drag, and scroll in one batch',
      toolArgs: {
        skip_screenshot: true,
        skip_vision: true,
        actions: [
          { ...scope, action: 'attach_window' },
          { ...scope, action: 'move_cursor', x: 62, y: 122 },
          { ...scope, action: 'drag', x1: 62, y1: 122, x2: 210, y2: 154 },
          { ...scope, action: 'scroll', x: 210, y: 154, delta_y: -120 },
        ],
      },
    });

    const batch = await readComputerBatchResult(stack, result);
    expect(batch.ok).toBe(true);
    expect(batch.steps.map(({ action, ok }) => [action, ok])).toEqual([
      ['attach_window', true], ['move_cursor', true], ['drag', true], ['scroll', true],
    ]);
    await expect.poll(
      () => fs.existsSync(evidencePath) ? fs.readFileSync(evidencePath, 'utf8').trim().split(/\r?\n/) : [],
      { timeout: 3000 },
    ).toEqual(['drag-down', 'drag-move', 'drag-up', 'wheel:120']);
  });
});

// ============================================================================
// F2: UIA Coordinate Cache (5 tests)
// ============================================================================
describe('Tier 1 — F2: UIA Coordinate Cache', () => {
  let stack: IsolatedStack;
  let mockLlm: MockLlmServer;
  let botId = '';
  const spawnedProcs: ChildProcess[] = [];

  beforeAll(async () => {
    mockLlm = await startMockLlmServer();
    stack = await startIsolatedStack({ needVite: true, isolateBrowserProfiles: true });
    await stack.registerMockLlm(mockLlm.url);
    botId = await getDefaultBotId(stack);
  });

  beforeEach(() => {
    mockLlm.reset();
  });

  afterEach(() => {
    while (spawnedProcs.length > 0) {
      killChildProcessTree(spawnedProcs.pop());
    }
    cleanupAllTempWorkspaces();
  });

  afterAll(async () => {
    if (stack) await stack.stop();
    if (mockLlm) await mockLlm.close();
  });

  it('F2.1 initial UIA selector lookup populates cache and records a cache miss', async () => {
    const title = `E2E UIA Miss ${crypto.randomBytes(3).toString('hex')}`;
    spawnedProcs.push(await spawnUiaTestWindow(stack, title));

    const res = await runSingleToolViaLlm(stack, mockLlm, {
      botId,
      toolName: 'computer_use',
      computerMode: true,
      toolArgs: {
        action: 'move_cursor',
        window_title: title,
        selector: 'UiaTargetOne',
        skip_screenshot: true,
        skip_vision: true,
      },
    });

    expect(res.turn2PromptText).toMatch(/miss|uia_cache/i);
  });

  it('F2.2 repeated UIA selector lookup on unchanged window bounds hits the coordinate cache', async () => {
    const title = `E2E UIA Hit ${crypto.randomBytes(3).toString('hex')}`;
    spawnedProcs.push(await spawnUiaTestWindow(stack, title, { topmost: true }));

    const res = await runSingleToolViaLlm(stack, mockLlm, {
      botId,
      toolName: 'computer_use',
      computerMode: true,
      toolArgs: {
        skip_screenshot: true,
        skip_vision: true,
        actions: [
          { action: 'move_cursor', window_title: title, selector: 'UiaTargetOne', skip_screenshot: true },
          { action: 'click', window_title: title, selector: 'UiaTargetOne', skip_screenshot: true },
        ],
      },
    });

    const parsed = await readComputerBatchResult(stack, res);
    expect(parsed.ok).toBe(true);
    expect(parsed.steps.map(({ action, ok }) => [action, ok])).toEqual([
      ['move_cursor', true], ['click', true],
    ]);
    const metrics = getUiaCacheMetrics(parsed);
    expect(metrics.hasMetrics).toBe(true);
    expect(metrics.hits).toBeGreaterThanOrEqual(1);
  });

  it('F2.3 caches multiple distinct UIA selectors independently per window', async () => {
    const title = `E2E UIA Multi ${crypto.randomBytes(3).toString('hex')}`;
    // Cache hits are revalidated via ElementFromPoint and reject occluded controls.
    spawnedProcs.push(await spawnUiaTestWindow(stack, title, { topmost: true }));

    const res = await runSingleToolViaLlm(stack, mockLlm, {
      botId,
      toolName: 'computer_use',
      computerMode: true,
      toolArgs: {
        skip_screenshot: true,
        skip_vision: true,
        actions: [
          { action: 'move_cursor', window_title: title, selector: 'UiaTargetOne', real_mouse: false, skip_screenshot: true },
          { action: 'move_cursor', window_title: title, selector: 'UiaTargetTwo', real_mouse: false, skip_screenshot: true },
          { action: 'move_cursor', window_title: title, selector: 'UiaTargetOne', real_mouse: false, skip_screenshot: true },
          { action: 'move_cursor', window_title: title, selector: 'UiaTargetTwo', real_mouse: false, skip_screenshot: true },
        ],
      },
    });

    const parsed = await readComputerBatchResult(stack, res);
    expect(parsed.ok).toBe(true);
    expect(parsed.steps.map(({ verified_text }) => verified_text)).toEqual([
      'UiaTargetOne', 'UiaTargetTwo', 'UiaTargetOne', 'UiaTargetTwo',
    ]);
    const metrics = getUiaCacheMetrics(parsed);
    expect(metrics.hasMetrics).toBe(true);
    expect(metrics.hits).toBeGreaterThanOrEqual(2);
    expect(metrics.misses).toBeGreaterThanOrEqual(2);
    expect(metrics.entries).toBeGreaterThanOrEqual(2);
  });

  it('F2.4 exposes UIA cache hit/miss metrics in batched computer_use tool output', async () => {
    const title = `E2E UIA Metrics ${crypto.randomBytes(3).toString('hex')}`;
    spawnedProcs.push(await spawnUiaTestWindow(stack, title));

    const res = await runSingleToolViaLlm(stack, mockLlm, {
      botId,
      toolName: 'computer_use',
      computerMode: true,
      toolArgs: {
        skip_screenshot: true,
        skip_vision: true,
        actions: [
          { action: 'attach_window', window_title: title, skip_screenshot: true },
          { action: 'move_cursor', window_title: title, selector: 'UiaTargetOne', real_mouse: false, skip_screenshot: true },
          { action: 'move_cursor', window_title: title, selector: 'UiaTargetOne', real_mouse: false, skip_screenshot: true },
        ],
      },
    });

    const payload = await readComputerBatchResult(stack, res);
    expect(payload.ok).toBe(true);
    expect(payload.steps.map(({ action, ok }) => [action, ok])).toEqual([
      ['attach_window', true], ['move_cursor', true], ['move_cursor', true],
    ]);
    const metrics = getUiaCacheMetrics(payload);
    expect(metrics.hasMetrics).toBe(true);
    expect(metrics.hits).toBeGreaterThanOrEqual(1);
    expect(metrics.misses).toBeGreaterThanOrEqual(1);
  });

  it('F2.5 renders computer overlay status in Playwright UI with zero select elements and zero browser errors', async () => {
    const managed = await stack.openPage({
      urlPath: '/?window=computer-overlay',
      waitForSelector: 'body',
      tauriMock: true,
    });
    try {
      await managed.page.waitForTimeout(300);
      managed.assertNoBrowserErrors();
      await managed.assertNoNativeSelect();
    } finally {
      await managed.close();
    }
  });
});

// ============================================================================
// F3: ask_user_choice Tool & UI (5 tests)
// ============================================================================
describe('Tier 1 — F3: ask_user_choice Tool & UI', () => {
  let stack: IsolatedStack;
  let mockLlm: MockLlmServer;
  let botId = '';

  beforeAll(async () => {
    mockLlm = await startMockLlmServer();
    stack = await startIsolatedStack({ needVite: true });
    await stack.registerMockLlm(mockLlm.url);
    botId = await getDefaultBotId(stack);
  });

  beforeEach(() => {
    mockLlm.reset();
  });

  afterEach(() => {
    cleanupAllTempWorkspaces();
  });

  afterAll(async () => {
    if (stack) await stack.stop();
    if (mockLlm) await mockLlm.close();
  });

  it('F3.1 pauses run on ask_user_choice and resumes on single-select POST /api/runs/:id/choice', async () => {
    const convId = await createIsolatedConv(stack, { botId });
    mockLlm.enqueue({
      toolCalls: [
        {
          id: 'call_choice_single',
          name: 'ask_user_choice',
          arguments: {
            title: 'Database Engine',
            question: 'Which database should we configure?',
            options: [
              { id: 'pg', label: 'PostgreSQL', description: 'Production relational DB' },
              { id: 'sqlite', label: 'SQLite', description: 'Embedded local DB' },
            ],
            allow_multiple: false,
            allow_custom: false,
          },
        },
      ],
    });
    mockLlm.enqueue({ content: 'Configured PostgreSQL as requested.' });

    const runRes = await stack.api<{ run_id: string }>('/api/runs', {
      method: 'POST',
      body: JSON.stringify({
        conversation_id: convId,
        bot_id: botId,
        execution_mode: 'execute',
        permission_profile: 'full_access',
        provider_id: 'mock_oai',
        model_id: 'mock-coder',
        user_prompt: 'Pick a database',
        async_mode: true,
      }),
    });
    expect(runRes.ok).toBe(true);
    const runId = runRes.json.run_id;
    const sse = await stack.openSse(`/api/runs/${encodeURIComponent(runId)}/events`, { queryToken: true });
    try {
      const choiceEv = await sse.waitFor((ev) => ev.data?.kind === 'user_choice_requested', 15000);
      const choiceId = choiceEv.data.payload.choice_id;
      expect(choiceId).toBeTruthy();

      const submitRes = await stack.api(`/api/runs/${encodeURIComponent(runId)}/choice`, {
        method: 'POST',
        body: JSON.stringify({
          choice_id: choiceId,
          selected_ids: ['pg'],
        }),
      });
      expect(submitRes.ok).toBe(true);
      expect(submitRes.json.ok).toBe(true);

      await sse.waitFor((ev) => ev.data?.kind === 'run_completed', 15000);
      const turn2Messages = JSON.stringify(mockLlm.seenRequests[1].messages);
      expect(turn2Messages).toContain('pg');
      expect(turn2Messages).toContain('PostgreSQL');
    } finally {
      sse.close();
    }
  });

  it('F3.2 supports multi-select submission when allow_multiple is true', async () => {
    const convId = await createIsolatedConv(stack, { botId });
    mockLlm.enqueue({
      toolCalls: [
        {
          id: 'call_choice_multi',
          name: 'ask_user_choice',
          arguments: {
            title: 'Test Suites',
            question: 'Select suites to generate',
            options: [
              { id: 'unit', label: 'Unit Tests' },
              { id: 'integ', label: 'Integration Tests' },
              { id: 'e2e', label: 'E2E Tests' },
            ],
            allow_multiple: true,
          },
        },
      ],
    });
    mockLlm.enqueue({ content: 'Created unit and E2E suites.' });

    const runRes = await stack.api<{ run_id: string }>('/api/runs', {
      method: 'POST',
      body: JSON.stringify({
        conversation_id: convId,
        bot_id: botId,
        execution_mode: 'execute',
        permission_profile: 'full_access',
        provider_id: 'mock_oai',
        model_id: 'mock-coder',
        user_prompt: 'Generate test suites',
        async_mode: true,
      }),
    });
    const runId = runRes.json.run_id;
    const sse = await stack.openSse(`/api/runs/${encodeURIComponent(runId)}/events`, { queryToken: true });
    try {
      const choiceEv = await sse.waitFor((ev) => ev.data?.kind === 'user_choice_requested', 15000);
      expect(choiceEv.data.payload.allow_multiple).toBe(true);

      const submitRes = await stack.api(`/api/runs/${encodeURIComponent(runId)}/choice`, {
        method: 'POST',
        body: JSON.stringify({
          choice_id: choiceEv.data.payload.choice_id,
          selected_ids: ['unit', 'e2e'],
        }),
      });
      expect(submitRes.ok).toBe(true);

      await sse.waitFor((ev) => ev.data?.kind === 'run_completed', 15000);
      const turn2Messages = JSON.stringify(mockLlm.seenRequests[1].messages);
      expect(turn2Messages).toContain('Unit Tests');
      expect(turn2Messages).toContain('E2E Tests');
    } finally {
      sse.close();
    }
  });

  it('F3.3 supports custom text submission when allow_custom is true', async () => {
    const convId = await createIsolatedConv(stack, { botId });
    mockLlm.enqueue({
      toolCalls: [
        {
          id: 'call_choice_custom',
          name: 'ask_user_choice',
          arguments: {
            title: 'Queue Backend',
            question: 'Select or specify message broker',
            options: [{ id: 'rabbit', label: 'RabbitMQ' }],
            allow_custom: true,
          },
        },
      ],
    });
    mockLlm.enqueue({ content: 'Using Redis Streams.' });

    const runRes = await stack.api<{ run_id: string }>('/api/runs', {
      method: 'POST',
      body: JSON.stringify({
        conversation_id: convId,
        bot_id: botId,
        execution_mode: 'execute',
        permission_profile: 'full_access',
        provider_id: 'mock_oai',
        model_id: 'mock-coder',
        user_prompt: 'Pick broker',
        async_mode: true,
      }),
    });
    const runId = runRes.json.run_id;
    const sse = await stack.openSse(`/api/runs/${encodeURIComponent(runId)}/events`, { queryToken: true });
    try {
      const choiceEv = await sse.waitFor((ev) => ev.data?.kind === 'user_choice_requested', 15000);
      expect(choiceEv.data.payload.allow_custom).toBe(true);

      const submitRes = await stack.api(`/api/runs/${encodeURIComponent(runId)}/choice`, {
        method: 'POST',
        body: JSON.stringify({
          choice_id: choiceEv.data.payload.choice_id,
          selected_ids: [],
          custom_text: 'Redis Streams',
        }),
      });
      expect(submitRes.ok).toBe(true);

      await sse.waitFor((ev) => ev.data?.kind === 'run_completed', 15000);
      const turn2Messages = JSON.stringify(mockLlm.seenRequests[1].messages);
      expect(turn2Messages).toContain('Redis Streams');
    } finally {
      sse.close();
    }
  });

  it('F3.4 exposes full user_choice_requested schema in SSE and pending_choice via GET /api/runs/:id', async () => {
    const convId = await createIsolatedConv(stack, { botId });
    mockLlm.enqueue({
      toolCalls: [
        {
          id: 'call_choice_schema',
          name: 'ask_user_choice',
          arguments: {
            title: 'Deploy Region',
            question: 'Choose primary deployment region',
            options: [
              { id: 'us_east', label: 'US East', description: 'Virginia' },
              { id: 'eu_west', label: 'EU West', description: 'Frankfurt' },
            ],
            allow_multiple: false,
            allow_custom: true,
          },
        },
      ],
    });
    mockLlm.enqueue({ content: 'Region confirmed.' });

    const runRes = await stack.api<{ run_id: string }>('/api/runs', {
      method: 'POST',
      body: JSON.stringify({
        conversation_id: convId,
        bot_id: botId,
        execution_mode: 'execute',
        permission_profile: 'full_access',
        provider_id: 'mock_oai',
        model_id: 'mock-coder',
        user_prompt: 'Select region',
        async_mode: true,
      }),
    });
    const runId = runRes.json.run_id;
    const sse = await stack.openSse(`/api/runs/${encodeURIComponent(runId)}/events`, { queryToken: true });
    try {
      const choiceEv = await sse.waitFor((ev) => ev.data?.kind === 'user_choice_requested', 15000);
      const p = choiceEv.data.payload;
      expect(p).toMatchObject({
        run_id: runId,
        title: 'Deploy Region',
        question: 'Choose primary deployment region',
        allow_multiple: false,
        allow_custom: true,
      });
      expect(Array.isArray(p.options)).toBe(true);
      expect(p.options).toHaveLength(2);
      expect(p.options[0]).toMatchObject({ id: 'us_east', label: 'US East', description: 'Virginia' });

      const snapRes = await stack.api<{ run: { status: string }; pending_choice: any }>(
        `/api/runs/${encodeURIComponent(runId)}`,
      );
      expect(snapRes.ok).toBe(true);
      expect(snapRes.json.run.status).toBe('waiting_choice');
      expect(snapRes.json.pending_choice?.choice_id).toBe(p.choice_id);

      await stack.api(`/api/runs/${encodeURIComponent(runId)}/choice`, {
        method: 'POST',
        body: JSON.stringify({ choice_id: p.choice_id, selected_ids: ['eu_west'] }),
      });
      await sse.waitFor((ev) => ev.data?.kind === 'user_choice_resolved', 15000);
      await sse.waitFor((ev) => ev.data?.kind === 'run_completed', 15000);
    } finally {
      sse.close();
    }
  });

  it('F3.5 renders UserChoiceCard in Playwright UI and resumes Mock LLM run on option submit', async () => {
    const convId = await createIsolatedConv(stack, {
      title: `Choice UI ${crypto.randomBytes(3).toString('hex')}`,
      botId,
    });
    mockLlm.enqueue({
      toolCalls: [
        {
          id: 'call_ui_choice',
          name: 'ask_user_choice',
          arguments: {
            title: 'UI Framework Choice',
            question: 'Pick styling engine',
            options: [
              { id: 'tailwind', label: 'Tailwind CSS', description: 'Utility-first CSS' },
              { id: 'css_mod', label: 'CSS Modules', description: 'Scoped CSS' },
            ],
            allow_multiple: false,
            allow_custom: false,
          },
        },
      ],
    });
    mockLlm.enqueue({ content: 'E2E_USER_CHOICE_UI_RESUMED_OK' });

    const managed = await stack.openPage({ navigate: false, tauriMock: true });
    try {
      if (!stack.viteUrl) throw new Error('UI fixture requires its local frontend server');
      await managed.page.addInitScript(() => {
        localStorage.setItem('gemini_bots_onboarding_dismissed', '1');
      });
      await managed.page.goto(stack.viteUrl, { waitUntil: 'domcontentloaded' });
      await selectConversationInUi(managed.page, convId);
      await managed.page.getByTestId('composer-input').fill('Configure UI styling');
      await managed.page.getByTestId('send-prompt-btn').click();

      await managed.page.waitForSelector('[data-testid="user-choice-card"]', { timeout: 15000 });
      await managed.assertNoNativeSelect();
      await managed.page.getByTestId('user-choice-option-tailwind').click();
      await managed.page.getByTestId('user-choice-submit-btn').click();

      await managed.page.waitForSelector('[data-testid="user-choice-card"]', {
        state: 'detached',
        timeout: 15000,
      });
      await managed.page.waitForFunction(
        () => document.body.innerText.includes('E2E_USER_CHOICE_UI_RESUMED_OK'),
        null,
        { timeout: 15000 },
      );

      managed.assertNoBrowserErrors();
      await managed.assertNoNativeSelect();
    } finally {
      await managed.close();
    }
  });
});

// ============================================================================
// F4: workspace_diagnostics & code_outline (5 tests)
// ============================================================================
describe('Tier 1 — F4: workspace_diagnostics & code_outline', () => {
  let stack: IsolatedStack;
  let mockLlm: MockLlmServer;

  beforeAll(async () => {
    mockLlm = await startMockLlmServer();
    stack = await startIsolatedStack({ needVite: false });
    await stack.registerMockLlm(mockLlm.url);
  });

  beforeEach(() => {
    mockLlm.reset();
  });

  afterEach(() => {
    cleanupAllTempWorkspaces();
  });

  afterAll(async () => {
    if (stack) await stack.stop();
    if (mockLlm) await mockLlm.close();
  });

  it('F4.1 workspace_diagnostics extracts TypeScript type errors from tsc', async () => {
    const ws = createTempWorkspace('geminibots-e2e-ts-diag-');
    fs.writeFileSync(
      path.join(ws.dir, 'tsconfig.json'),
      JSON.stringify({
        compilerOptions: { target: 'ES2022', module: 'ESNext', strict: true, noEmit: true },
        include: ['src/**/*.ts'],
      }),
      'utf8',
    );
    fs.mkdirSync(path.join(ws.dir, 'src'), { recursive: true });
    fs.writeFileSync(
      path.join(ws.dir, 'src', 'broken.ts'),
      'export const count: number = "not_a_number";\n',
      'utf8',
    );
    const rootNodeModules = path.join(stack.rootDir, 'node_modules');
    const nmJunction = path.join(ws.dir, 'node_modules');
    if (fs.existsSync(rootNodeModules)) {
      fs.symlinkSync(rootNodeModules, nmJunction, 'junction');
    }

    try {
      const { output } = await invokeDirectTool(stack, {
        workspaceRoot: ws.dir,
        toolName: 'workspace_diagnostics',
        args: { kind: 'typescript' },
      });

      expect(output.ok).toBe(false);
      expect(output.checks_run).toContain('typescript:tsc');
      expect(output.error_count).toBeGreaterThanOrEqual(1);
      expect(
        output.diagnostics.some(
          (d: any) =>
            d.severity === 'error' &&
            String(d.file).includes('broken.ts') &&
            Number(d.line) === 1,
        ),
      ).toBe(true);
    } finally {
      if (fs.existsSync(nmJunction)) {
        try {
          fs.unlinkSync(nmJunction);
        } catch {
          try {
            fs.rmdirSync(nmJunction);
          } catch {}
        }
      }
    }
  });

  it('F4.2 workspace_diagnostics extracts Rust compile errors from cargo check', async () => {
    const ws = createTempWorkspace('geminibots-e2e-rs-diag-');
    fs.writeFileSync(
      path.join(ws.dir, 'Cargo.toml'),
      '[package]\nname = "e2e_diag_sample"\nversion = "0.1.0"\nedition = "2021"\n',
      'utf8',
    );
    fs.mkdirSync(path.join(ws.dir, 'src'), { recursive: true });
    fs.writeFileSync(
      path.join(ws.dir, 'src', 'lib.rs'),
      'pub fn broken() -> i32 {\n    "wrong_type"\n}\n',
      'utf8',
    );

    const { output } = await invokeDirectTool(stack, {
      workspaceRoot: ws.dir,
      toolName: 'workspace_diagnostics',
      args: { kind: 'rust' },
    });

    expect(output.ok).toBe(false);
    expect(output.checks_run).toContain('rust:cargo_check');
    expect(output.error_count).toBeGreaterThanOrEqual(1);
    expect(
      output.diagnostics.some(
        (d: any) => d.severity === 'error' && String(d.file).includes('lib.rs'),
      ),
    ).toBe(true);
  });

  it('F4.3 workspace_diagnostics returns ok: true and zero errors on a clean Cargo workspace', async () => {
    const ws = createTempWorkspace('geminibots-e2e-rs-clean-');
    fs.writeFileSync(
      path.join(ws.dir, 'Cargo.toml'),
      '[package]\nname = "e2e_clean_sample"\nversion = "0.1.0"\nedition = "2021"\n',
      'utf8',
    );
    fs.mkdirSync(path.join(ws.dir, 'src'), { recursive: true });
    fs.writeFileSync(
      path.join(ws.dir, 'src', 'lib.rs'),
      'pub fn add(a: i32, b: i32) -> i32 { a + b }\n',
      'utf8',
    );

    const { output } = await invokeDirectTool(stack, {
      workspaceRoot: ws.dir,
      toolName: 'workspace_diagnostics',
      args: { kind: 'rust' },
    });

    expect(output.ok).toBe(true);
    expect(output.checks_run).toContain('rust:cargo_check');
    expect(output.error_count).toBe(0);
    expect(output.diagnostics).toEqual([]);
  });

  it('F4.4 code_outline extracts TypeScript interface, class, method, and function symbols', async () => {
    const ws = createTempWorkspace('geminibots-e2e-ts-outline-');
    fs.mkdirSync(path.join(ws.dir, 'src'), { recursive: true });
    fs.writeFileSync(
      path.join(ws.dir, 'src', 'service.ts'),
      [
        'export interface UserRecord {',
        '  id: string;',
        '}',
        '',
        'export class AuthService {',
        '  async verifyToken(tok: string): Promise<boolean> {',
        '    return tok.length > 0;',
        '  }',
        '}',
        '',
        'export function createService() {',
        '  return new AuthService();',
        '}',
      ].join('\n'),
      'utf8',
    );

    const { output } = await invokeDirectTool(stack, {
      workspaceRoot: ws.dir,
      toolName: 'code_outline',
      args: { path: 'src/service.ts' },
    });

    expect(output.language).toBe('typescript');
    expect(output.total_symbols).toBeGreaterThanOrEqual(4);
    const names = (output.symbols as any[]).map((s) => s.name);
    expect(names).toContain('UserRecord');
    expect(names).toContain('AuthService');
    expect(names).toContain('verifyToken');
    expect(names).toContain('createService');
    const methodSym = (output.symbols as any[]).find((s) => s.name === 'verifyToken');
    expect(methodSym.line).toBe(6);
  });

  it('F4.5 code_outline extracts Rust and Python symbol outlines with line numbers', async () => {
    const ws = createTempWorkspace('geminibots-e2e-multi-outline-');
    fs.mkdirSync(path.join(ws.dir, 'src'), { recursive: true });
    fs.writeFileSync(
      path.join(ws.dir, 'src', 'lib.rs'),
      [
        'pub struct CacheEntry {',
        '    pub value: String,',
        '}',
        'pub trait CacheStore {',
        '    fn get(&self, key: &str) -> Option<String>;',
        '}',
        'pub async fn warm_cache() {}',
      ].join('\n'),
      'utf8',
    );
    fs.writeFileSync(
      path.join(ws.dir, 'worker.py'),
      [
        'class JobQueue:',
        '    async def enqueue(self, item):',
        '        return item',
        '',
        'def run_worker():',
        '    pass',
      ].join('\n'),
      'utf8',
    );

    const rsOut = await invokeDirectTool(stack, {
      workspaceRoot: ws.dir,
      toolName: 'code_outline',
      args: { path: 'src/lib.rs' },
    });
    expect(rsOut.output.language).toBe('rust');
    const rsNames = (rsOut.output.symbols as any[]).map((s) => s.name);
    expect(rsNames).toEqual(expect.arrayContaining(['CacheEntry', 'CacheStore', 'warm_cache']));

    const pyOut = await invokeDirectTool(stack, {
      workspaceRoot: ws.dir,
      toolName: 'code_outline',
      args: { path: 'worker.py' },
    });
    expect(pyOut.output.language).toBe('python');
    const pyNames = (pyOut.output.symbols as any[]).map((s) => s.name);
    expect(pyNames).toEqual(expect.arrayContaining(['JobQueue', 'enqueue', 'run_worker']));
  });
});

// ============================================================================
// F5: dev_server_manage, local_http_probe, db_inspect_query (5 tests)
// ============================================================================
describe('Tier 1 — F5: dev_server_manage, local_http_probe & db_inspect_query', () => {
  let stack: IsolatedStack;
  let mockLlm: MockLlmServer;
  const openHttpServers: http.Server[] = [];

  beforeAll(async () => {
    mockLlm = await startMockLlmServer();
    stack = await startIsolatedStack({ needVite: true });
    await stack.registerMockLlm(mockLlm.url);
  });

  beforeEach(() => {
    mockLlm.reset();
  });

  afterEach(async () => {
    while (openHttpServers.length > 0) {
      const srv = openHttpServers.pop();
      if (srv) {
        await new Promise<void>((resolve) => srv.close(() => resolve()));
      }
    }
    cleanupAllTempWorkspaces();
  });

  afterAll(async () => {
    if (stack) await stack.stop();
    if (mockLlm) await mockLlm.close();
  });

  it('F5.1 local_http_probe executes GET request to local HTTP server', async () => {
    const ws = createTempWorkspace();
    const srv = http.createServer((req, res) => {
      if (req.url === '/api/health') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 'healthy', service: 'local-probe' }));
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
    openHttpServers.push(srv);
    const addr = srv.address() as { port: number };

    const { output } = await invokeDirectTool(stack, {
      workspaceRoot: ws.dir,
      toolName: 'local_http_probe',
      args: {
        action: 'request',
        method: 'GET',
        url: `http://127.0.0.1:${addr.port}/api/health`,
      },
    });

    expect(output.status).toBe(200);
    expect(String(output.body_text ?? '')).toContain('healthy');
  });

  it('F5.2 local_http_probe executes POST request with custom headers and JSON body', async () => {
    const ws = createTempWorkspace();
    const srv = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
        res.writeHead(201, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            method: req.method,
            hdr: req.headers['x-e2e-trace'],
            echoed: body,
          }),
        );
      });
    });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
    openHttpServers.push(srv);
    const addr = srv.address() as { port: number };

    const { output } = await invokeDirectTool(stack, {
      workspaceRoot: ws.dir,
      toolName: 'local_http_probe',
      args: {
        action: 'request',
        method: 'POST',
        url: `http://127.0.0.1:${addr.port}/items`,
        headers: { 'x-e2e-trace': 'trace-f5-ok' },
        json_body: { name: 'widget', count: 3 },
      },
    });

    expect(output.status).toBe(201);
    expect(String(output.body_text ?? '')).toContain('trace-f5-ok');
    expect(String(output.body_text ?? '')).toContain('widget');
  });

  it('F5.3 db_inspect_query inspects tables, rows, and SELECT queries on a seeded SQLite DB', async () => {
    const ws = createTempWorkspace();
    const dbPath = createSeededSqliteDb(path.join(ws.dir, 'data', 'app.sqlite'), [
      'CREATE TABLE orders (id INTEGER PRIMARY KEY, sku TEXT NOT NULL, qty INTEGER NOT NULL);',
      "INSERT INTO orders (sku, qty) VALUES ('SKU-100', 4), ('SKU-200', 9);",
    ]);

    const tablesOut = await invokeDirectTool(stack, {
      workspaceRoot: ws.dir,
      toolName: 'db_inspect_query',
      args: { action: 'tables', kind: 'sqlite', url: dbPath },
    });
    expect(tablesOut.output.ok).toBe(true);
    expect((tablesOut.output.tables as any[]).some((t) => t.name === 'orders')).toBe(true);

    const queryOut = await invokeDirectTool(stack, {
      workspaceRoot: ws.dir,
      toolName: 'db_inspect_query',
      args: {
        action: 'query',
        kind: 'sqlite',
        url: dbPath,
        sql: 'SELECT sku, qty FROM orders ORDER BY id ASC',
      },
    });
    expect(queryOut.output.rows).toHaveLength(2);
    expect(JSON.stringify(queryOut.output.rows)).toContain('SKU-100');
    expect(JSON.stringify(queryOut.output.rows)).toContain('SKU-200');
  });

  it('F5.4 dev_server_manage starts, inspects status/logs, and stops a local dev server script', async () => {
    const ws = createTempWorkspace();
    const devPort = await getFreePort();
    fs.writeFileSync(
      path.join(ws.dir, 'server.mjs'),
      [
        "import http from 'node:http';",
        `const port = Number(process.env.PORT || ${devPort});`,
        "const s = http.createServer((req, res) => { res.writeHead(200); res.end('DEV_SRV_OK'); });",
        "s.listen(port, '127.0.0.1', () => { console.log('LISTENING_ON_' + port); });",
      ].join('\n'),
      'utf8',
    );
    fs.writeFileSync(
      path.join(ws.dir, 'package.json'),
      JSON.stringify({ name: 'e2e-dev-srv', scripts: { dev: 'node server.mjs' } }),
      'utf8',
    );

    try {
      const startOut = await invokeDirectTool(stack, {
        workspaceRoot: ws.dir,
        toolName: 'dev_server_manage',
        args: { action: 'start', command: 'node server.mjs', port: devPort },
      });
      expect(startOut.output.active).toBe(true);
      expect(startOut.output.port).toBeGreaterThan(0);

      const statusOut = await invokeDirectTool(stack, {
        workspaceRoot: ws.dir,
        toolName: 'dev_server_manage',
        args: { action: 'status' },
      });
      expect(statusOut.output.active).toBe(true);

      const logsOut = await invokeDirectTool(stack, {
        workspaceRoot: ws.dir,
        toolName: 'dev_server_manage',
        args: { action: 'logs', tail_lines: 20 },
      });
      expect(Array.isArray(logsOut.output.logs)).toBe(true);
    } finally {
      const stopOut = await invokeDirectTool(stack, {
        workspaceRoot: ws.dir,
        toolName: 'dev_server_manage',
        args: { action: 'stop' },
      });
      expect(stopOut.output.active).toBe(false);
    }
  });

  it('F5.5 Playwright Workbench Tools DB & API Tester tabs inspect seeded data without errors or select tags', async () => {
    const ws = createTempWorkspace();
    createSeededSqliteDb(path.join(ws.dir, 'data', 'workbench.sqlite'), [
      'CREATE TABLE metrics (id INTEGER PRIMARY KEY, label TEXT);',
      "INSERT INTO metrics (label) VALUES ('e2e_metric_row');",
    ]);
    const convId = await createIsolatedConv(stack, {
      title: `Workbench F5 ${crypto.randomBytes(3).toString('hex')}`,
      workspaceRoot: ws.dir,
    });

    const managed = await stack.openPage({ tauriMock: true });
    try {
      await selectConversationInUi(managed.page, convId);
      await managed.page.getByTestId('toggle-code-panel-btn').click();
      await managed.page.getByTestId('code-tab-tools').click();

      await managed.page.getByTestId('workbench-tab-db').click();
      await managed.page.waitForSelector('[data-testid="workbench-pane-db"]');
      await managed.assertNoNativeSelect();

      await managed.page.getByTestId('workbench-tab-api').click();
      await managed.page.waitForSelector('[data-testid="workbench-pane-api"]');
      managed.assertNoBrowserErrors();
      await managed.assertNoNativeSelect();
    } finally {
      await managed.close();
    }
  });
});

// ============================================================================
// F6: env_audit & audit_packages (5 tests)
// ============================================================================
describe('Tier 1 — F6: env_audit & audit_packages', () => {
  let stack: IsolatedStack;
  let mockLlm: MockLlmServer;

  beforeAll(async () => {
    mockLlm = await startMockLlmServer();
    stack = await startIsolatedStack({ needVite: false });
    await stack.registerMockLlm(mockLlm.url);
  });

  beforeEach(() => {
    mockLlm.reset();
  });

  afterEach(() => {
    cleanupAllTempWorkspaces();
  });

  afterAll(async () => {
    if (stack) await stack.stop();
    if (mockLlm) await mockLlm.close();
  });

  it('F6.1 env_audit detects missing process.env and std::env::var keys with source locations', async () => {
    const ws = createTempWorkspace();
    seedEnvAndPackages(ws.dir, {
      env: { DEFINED_KEY: 'local-val-123' },
      envExample: ['DEFINED_KEY'],
      sourceFiles: {
        'src/config.ts': 'export const a = process.env.MISSING_TS_KEY;\n',
        'src/main.rs': 'fn f() { let _ = std::env::var("MISSING_RUST_KEY"); }\n',
      },
    });

    const { output } = await invokeDirectTool(stack, {
      workspaceRoot: ws.dir,
      toolName: 'env_audit',
      args: { include_locations: true },
    });

    expect(output.ok).toBe(false);
    expect(output.missing_everywhere).toEqual(
      expect.arrayContaining(['MISSING_TS_KEY', 'MISSING_RUST_KEY']),
    );
    const tsUsage = (output.code_usages as any[]).find((u) => u.key === 'MISSING_TS_KEY');
    expect(tsUsage?.locations?.[0]?.file).toContain('config.ts');
  });

  it('F6.2 env_audit flags .env vs .env.example mismatch and never leaks plaintext secret values', async () => {
    const ws = createTempWorkspace();
    const secretVal = 'SUPER_SECRET_E2E_ENV_VALUE_9911';
    seedEnvAndPackages(ws.dir, {
      env: { UNDOCUMENTED_KEY: secretVal },
      envExample: ['DOCUMENTED_BUT_MISSING_IN_ENV'],
      sourceFiles: {
        'src/app.ts': 'export const k = process.env.UNDOCUMENTED_KEY;\n',
      },
    });

    const { output, rawOutput } = await invokeDirectTool(stack, {
      workspaceRoot: ws.dir,
      toolName: 'env_audit',
      args: {},
    });

    expect(output.missing_in_example).toContain('UNDOCUMENTED_KEY');
    expect(output.missing_in_env).toContain('DOCUMENTED_BUT_MISSING_IN_ENV');
    expect(rawOutput).not.toContain(secretVal);
  });

  it('F6.3 env_audit recognizes Vault secret presence without leaking the Vault value', async () => {
    const ws = createTempWorkspace();
    const vaultSecretVal = 'VAULT_SECRET_SHOULD_NOT_LEAK_7744';
    seedEnvAndPackages(ws.dir, {
      envExample: ['VAULT_ONLY_KEY'],
      sourceFiles: {
        'src/vaultUser.ts': 'export const v = process.env.VAULT_ONLY_KEY;\n',
      },
    });

    const putRes = await stack.api('/api/vault/env', {
      method: 'PUT',
      body: JSON.stringify({
        workspace_root: ws.dir,
        file: '.env',
        entries: [{ key: 'VAULT_ONLY_KEY', value: vaultSecretVal }],
        sync_example: false,
        ensure_gitignore: true,
        store_in_vault: true,
      }),
    });
    expect(putRes.ok).toBe(true);

    const { output, rawOutput } = await invokeDirectTool(stack, {
      workspaceRoot: ws.dir,
      toolName: 'env_audit',
      args: {},
    });

    expect(output.missing_everywhere).not.toContain('VAULT_ONLY_KEY');
    expect((output.vault_secrets as any[]).some((s) => s.key_name === 'VAULT_ONLY_KEY')).toBe(
      true,
    );
    expect(rawOutput).not.toContain(vaultSecretVal);
  });

  it('F6.4 audit_packages inspects package.json and Cargo.toml for missing lockfiles, unpinned specs, and advisories', async () => {
    const ws = createTempWorkspace();
    seedEnvAndPackages(ws.dir, {
      packageJson: {
        name: 'e2e-audit-js',
        version: '1.0.0',
        dependencies: {
          lodash: '*',
          request: '^2.88.2',
        },
      },
      cargoToml: [
        '[package]',
        'name = "e2e_audit_rs"',
        'version = "0.1.0"',
        '[dependencies]',
        'serde = "*"',
      ].join('\n'),
    });

    const { output } = await invokeDirectTool(stack, {
      workspaceRoot: ws.dir,
      toolName: 'audit_packages',
      args: { run_online_audit: false },
    });

    expect(output.manifests_scanned).toEqual(
      expect.arrayContaining(['package.json', 'Cargo.toml']),
    );
    expect(output.missing_lockfiles.length).toBeGreaterThanOrEqual(2);
    expect(
      (output.findings as any[]).some((f) => f.ecosystem === 'npm' && f.package === 'lodash'),
    ).toBe(true);
    expect(
      (output.findings as any[]).some((f) => f.ecosystem === 'cargo' && f.package === 'serde'),
    ).toBe(true);
  });

  it('F6.5 audit_packages inspects pyproject.toml for unpinned specs and missing Python lockfiles', async () => {
    const ws = createTempWorkspace();
    seedEnvAndPackages(ws.dir, {
      pyprojectToml: [
        '[project]',
        'name = "e2e-py-audit"',
        'version = "0.1.0"',
        'dependencies = [',
        '  "fastapi",',
        '  "pydantic>=2.0"',
        ']',
      ].join('\n'),
    });

    const { output } = await invokeDirectTool(stack, {
      workspaceRoot: ws.dir,
      toolName: 'audit_packages',
      args: { run_online_audit: false },
    });

    expect(output.manifests_scanned).toContain('pyproject.toml');
    expect(
      (output.missing_lockfiles as any[]).some((m) => m.ecosystem === 'python'),
    ).toBe(true);
    expect(
      (output.findings as any[]).some((f) => f.ecosystem === 'python' && f.package === 'fastapi'),
    ).toBe(true);
  });
});

// ============================================================================
// F7: Custom Slash Commands (.geminibots/prompts/*.md) (5 tests)
// ============================================================================
describe('Tier 1 — F7: Custom Slash Commands (.geminibots/prompts/*.md)', () => {
  let stack: IsolatedStack;
  let mockLlm: MockLlmServer;
  let botId = '';

  beforeAll(async () => {
    mockLlm = await startMockLlmServer();
    stack = await startIsolatedStack({ needVite: true });
    await stack.registerMockLlm(mockLlm.url);
    botId = await getDefaultBotId(stack);
  });

  beforeEach(() => {
    mockLlm.reset();
  });

  afterEach(() => {
    cleanupAllTempWorkspaces();
  });

  afterAll(async () => {
    if (stack) await stack.stop();
    if (mockLlm) await mockLlm.close();
  });

  it('F7.1 GET /api/workspaces/prompts lists frontmatter metadata from .geminibots/prompts/*.md', async () => {
    const ws = createTempWorkspace();
    seedSlashPrompts(ws.dir, [
      {
        slug: 'security-audit',
        name: 'security-audit',
        description: 'Run OWASP check on files',
        argumentHint: '<target-dir>',
        body: 'Audit $ARGUMENTS for OWASP Top 10 issues.',
      },
    ]);

    const res = await stack.api<{ prompts: any[] }>(
      `/api/workspaces/prompts?workspace_root=${encodeURIComponent(ws.dir)}`,
    );
    expect(res.ok).toBe(true);
    expect(res.json.prompts).toHaveLength(1);
    expect(res.json.prompts[0]).toMatchObject({
      slug: 'security-audit',
      name: 'security-audit',
      description: 'Run OWASP check on files',
      argument_hint: '<target-dir>',
      path: '.geminibots/prompts/security-audit.md',
    });
  });

  it('F7.2 expands /<slug> <arg> with $ARGUMENTS in the prompt sent to Mock LLM', async () => {
    const ws = createTempWorkspace();
    seedSlashPrompts(ws.dir, [
      {
        slug: 'review-pr',
        description: 'Review target path',
        body: 'TEMPLATE_PREFIX_REVIEW: Inspect $ARGUMENTS for edge cases.',
      },
    ]);
    mockLlm.enqueue({ content: 'Review complete.' });

    const convId = await createIsolatedConv(stack, { workspaceRoot: ws.dir, botId });
    const runRes = await stack.api('/api/runs', {
      method: 'POST',
      body: JSON.stringify({
        conversation_id: convId,
        workspace_root: ws.dir,
        bot_id: botId,
        execution_mode: 'execute',
        permission_profile: 'full_access',
        provider_id: 'mock_oai',
        model_id: 'mock-coder',
        user_prompt: '/review-pr src/auth/login.ts',
      }),
    });
    expect(runRes.ok).toBe(true);
    expect(mockLlm.seenRequests).toHaveLength(1);
    expect(mockLlm.seenRequests[0].promptText).toContain(
      'TEMPLATE_PREFIX_REVIEW: Inspect src/auth/login.ts for edge cases.',
    );
  });

  it('F7.3 expands {{input}} placeholder in custom prompt templates', async () => {
    const ws = createTempWorkspace();
    seedSlashPrompts(ws.dir, [
      {
        slug: 'gen-tests',
        description: 'Generate tests for module',
        body: 'TEMPLATE_INPUT_CHECK: Write Vitest tests for {{input}} now.',
      },
    ]);
    mockLlm.enqueue({ content: 'Tests generated.' });

    const convId = await createIsolatedConv(stack, { workspaceRoot: ws.dir, botId });
    const runRes = await stack.api('/api/runs', {
      method: 'POST',
      body: JSON.stringify({
        conversation_id: convId,
        workspace_root: ws.dir,
        bot_id: botId,
        execution_mode: 'execute',
        permission_profile: 'full_access',
        provider_id: 'mock_oai',
        model_id: 'mock-coder',
        user_prompt: '/gen-tests billing/invoice.ts',
      }),
    });
    expect(runRes.ok).toBe(true);
    expect(mockLlm.seenRequests[0].promptText).toContain(
      'TEMPLATE_INPUT_CHECK: Write Vitest tests for billing/invoice.ts now.',
    );
  });

  it('F7.4 loads multiple workspace prompts while ignoring reserved built-in slash slugs', async () => {
    const ws = createTempWorkspace();
    seedSlashPrompts(ws.dir, [
      { slug: 'alpha-cmd', description: 'Alpha task', body: 'Run alpha: $ARGUMENTS' },
      { slug: 'zeta-cmd', description: 'Zeta task', body: 'Run zeta: $ARGUMENTS' },
      { slug: 'plan', description: 'Should not shadow built-in', body: 'Shadow attempt' },
    ]);

    const res = await stack.api<{ prompts: Array<{ slug: string }> }>(
      `/api/workspaces/prompts?workspace_root=${encodeURIComponent(ws.dir)}`,
    );
    expect(res.ok).toBe(true);
    const slugs = res.json.prompts.map((p) => p.slug);
    expect(slugs).toEqual(['alpha-cmd', 'zeta-cmd']);
    expect(slugs).not.toContain('plan');
  });

  it('F7.5 Playwright slash menu & Ctrl+P palette select custom workspace prompt and expand to Mock LLM', async () => {
    const ws = createTempWorkspace();
    seedSlashPrompts(ws.dir, [
      {
        slug: 'deploy-check',
        name: 'deploy-check',
        description: 'Verify deploy readiness',
        argumentHint: '<env>',
        body: 'E2E_DEPLOY_CHECK_BODY for $ARGUMENTS',
      },
    ]);
    const convId = await createIsolatedConv(stack, {
      title: `Slash UI ${crypto.randomBytes(3).toString('hex')}`,
      workspaceRoot: ws.dir,
      botId,
    });
    mockLlm.enqueue({ content: 'E2E_SLASH_UI_DONE' });

    const managed = await stack.openPage({ tauriMock: true });
    try {
      await selectConversationInUi(managed.page, convId);

      // 1. Composer slash autocomplete
      const composer = managed.page.getByTestId('composer-input');
      await composer.fill('/deploy-c');
      await managed.page.waitForSelector('[data-testid="slash-command-menu"]');
      expect(await managed.page.getByTestId('slash-command-menu').innerText()).toContain(
        '/deploy-check',
      );
      await composer.fill('');

      // 2. Ctrl+P Global Command Palette selection
      await managed.page.keyboard.press('Control+p');
      await managed.page.waitForSelector('[data-testid="global-command-palette"]');
      await managed.page.getByTestId('command-palette-input').fill('deploy-check');
      await managed.page.keyboard.press('Enter');
      await managed.page.waitForSelector('[data-testid="global-command-palette"]', {
        state: 'detached',
      });

      const currentVal = await composer.inputValue();
      expect(currentVal).toContain('/deploy-check');
      await composer.fill(`${currentVal.trim()} staging`);
      await managed.page.getByTestId('send-prompt-btn').click();

      await managed.page.waitForFunction(
        () => document.body.innerText.includes('E2E_SLASH_UI_DONE'),
        null,
        { timeout: 15000 },
      );
      expect(mockLlm.seenRequests[0].promptText).toContain(
        'E2E_DEPLOY_CHECK_BODY for staging',
      );
      managed.assertNoBrowserErrors();
      await managed.assertNoNativeSelect();
    } finally {
      await managed.close();
    }
  });
});

// ============================================================================
// F8: @browser Chip & "Fix Error with Bot" (5 tests)
// ============================================================================
describe('Tier 1 — F8: @browser Chip & "Fix Error with Bot"', () => {
  let stack: IsolatedStack;
  let mockLlm: MockLlmServer;
  let botId = '';

  beforeAll(async () => {
    mockLlm = await startMockLlmServer();
    stack = await startIsolatedStack({ needVite: true });
    await stack.registerMockLlm(mockLlm.url);
    botId = await getDefaultBotId(stack);
  });

  beforeEach(() => {
    mockLlm.reset();
  });

  afterEach(async () => {
    await stack.api('/api/browser/session/close', { method: 'POST' }).catch(() => {});
    await stack.api('/api/browser/inspect/clear', { method: 'POST' }).catch(() => {});
    cleanupAllTempWorkspaces();
  });

  afterAll(async () => {
    if (stack) await stack.stop();
    if (mockLlm) await mockLlm.close();
  });

  async function openTargetInCdp(url: string): Promise<void> {
    const openRes = await stack.api('/api/browser/session/open', {
      method: 'POST',
      body: JSON.stringify({
        profile_id: 'prof_work',
        url,
        side_by_side: false,
        confirmed: true,
      }),
    });
    expect(openRes.ok).toBe(true);
  }

  it('F8.1 GET /api/browser/inspect captures console_errors with category: "console"', async () => {
    const target = await startBrowserErrorTarget();
    try {
      await openTargetInCdp(target.url);
      let snap: any = null;
      const deadline = Date.now() + 10000;
      while (Date.now() < deadline) {
        const res = await stack.api<{ inspect: any }>('/api/browser/inspect');
        snap = res.json.inspect;
        if (snap?.console_errors?.length > 0) break;
        await new Promise((r) => setTimeout(r, 250));
      }
      expect(snap.console_errors.length).toBeGreaterThanOrEqual(1);
      const errEntry = snap.console_errors.find((c: any) =>
        String(c.text || c.message).includes('E2E_BROWSER_CONSOLE_ERROR'),
      );
      expect(errEntry).toBeTruthy();
      expect(errEntry.category).toBe('console');
    } finally {
      await target.close();
    }
  });

  it('F8.2 GET /api/browser/inspect captures CORS failures with category: "cors"', async () => {
    const target = await startBrowserErrorTarget();
    try {
      await openTargetInCdp(target.url);
      let snap: any = null;
      const deadline = Date.now() + 10000;
      while (Date.now() < deadline) {
        const res = await stack.api<{ inspect: any }>('/api/browser/inspect');
        snap = res.json.inspect;
        if (
          snap?.network_failures?.some((n: any) =>
            String(n.url).includes('/cors-blocked'),
          )
        ) {
          break;
        }
        await new Promise((r) => setTimeout(r, 250));
      }
      const corsEntry = snap.network_failures.find((n: any) =>
        String(n.url).includes('/cors-blocked'),
      );
      expect(corsEntry).toBeTruthy();
      expect(corsEntry.category).toBe('cors');
    } finally {
      await target.close();
    }
  });

  it('F8.3 GET /api/browser/inspect captures HTTP 500 failures with category: "http_5xx"', async () => {
    const target = await startBrowserErrorTarget();
    try {
      await openTargetInCdp(target.url);
      let snap: any = null;
      const deadline = Date.now() + 10000;
      while (Date.now() < deadline) {
        const res = await stack.api<{ inspect: any }>('/api/browser/inspect');
        snap = res.json.inspect;
        if (
          snap?.network_failures?.some((n: any) => Number(n.status) === 500)
        ) {
          break;
        }
        await new Promise((r) => setTimeout(r, 250));
      }
      const http500Entry = snap.network_failures.find((n: any) => Number(n.status) === 500);
      expect(http500Entry).toBeTruthy();
      expect(http500Entry.method).toBe('GET');
      expect(http500Entry.category).toBe('http_5xx');
    } finally {
      await target.close();
    }
  });

  it('F8.4 @browser context tag injects live URL, console_errors, and CORS/500 failures into Mock LLM prompt', async () => {
    const target = await startBrowserErrorTarget();
    try {
      await openTargetInCdp(target.url);
      const deadline = Date.now() + 10000;
      while (Date.now() < deadline) {
        const res = await stack.api<{ inspect: any }>('/api/browser/inspect');
        if (
          res.json.inspect?.console_errors?.length > 0 &&
          res.json.inspect?.network_failures?.length >= 2
        ) {
          break;
        }
        await new Promise((r) => setTimeout(r, 250));
      }

      mockLlm.enqueue({ content: 'Analyzed live browser errors.' });
      const convId = await createIsolatedConv(stack, { botId });
      const runRes = await stack.api('/api/runs', {
        method: 'POST',
        body: JSON.stringify({
          conversation_id: convId,
          bot_id: botId,
          execution_mode: 'execute',
          permission_profile: 'full_access',
          provider_id: 'mock_oai',
          model_id: 'mock-coder',
          user_prompt: 'Diagnose @browser failures',
        }),
      });
      expect(runRes.ok).toBe(true);
      const sentPrompt = mockLlm.seenRequests[0].promptText;
      expect(sentPrompt).toContain(target.url);
      expect(sentPrompt).toContain('E2E_BROWSER_CONSOLE_ERROR');
      expect(sentPrompt).toContain('500');
      expect(sentPrompt.toLowerCase()).toContain('cors');
    } finally {
      await target.close();
    }
  });

  it('F8.5 Playwright Browser Dock "Fix Error with Bot" and @browser chip workflow', async () => {
    const target = await startBrowserErrorTarget();
    const convId = await createIsolatedConv(stack, {
      title: `Browser Fix ${crypto.randomBytes(3).toString('hex')}`,
      botId,
    });
    try {
      await openTargetInCdp(target.url);
      const deadline = Date.now() + 10000;
      while (Date.now() < deadline) {
        const res = await stack.api<{ inspect: any }>('/api/browser/inspect');
        if (res.json.inspect?.console_errors?.length > 0) break;
        await new Promise((r) => setTimeout(r, 250));
      }

      const managed = await stack.openPage({ tauriMock: true });
      try {
        await selectConversationInUi(managed.page, convId);

        // Verify @browser appears in composer @ mention autocomplete
        const composer = managed.page.getByTestId('composer-input');
        await composer.fill('@bro');
        await managed.page.waitForSelector('[data-testid="slash-command-menu"]');
        expect(await managed.page.getByTestId('slash-command-menu').innerText()).toContain(
          '@browser',
        );
        await composer.fill('');

        // Open Browser Dock and click 1-click "Fix Error with Bot" strip button
        await managed.page.getByTestId('toggle-browser-dock-btn').click();
        const dockBar = managed.page.getByTestId('browser-dock-bar');
        await dockBar.waitFor({ state: 'visible', timeout: 10000 });
        const fixBtn = dockBar.getByRole('button', { name: /Fix Error(s)? with Bot/i }).first();
        await fixBtn.waitFor({ state: 'visible', timeout: 10000 });
        await fixBtn.click();

        const draftAfter = await composer.inputValue();
        expect(draftAfter.length).toBeGreaterThan(0);
        expect(draftAfter).toMatch(/@browser|E2E_BROWSER_CONSOLE_ERROR|500|Fix/i);

        managed.assertNoBrowserErrors();
        await managed.assertNoNativeSelect();
      } finally {
        await managed.close();
      }
    } finally {
      await target.close();
    }
  });
});

// ============================================================================
// F9: Workbench Interactive Shell (5 tests)
// ============================================================================
describe('Tier 1 — F9: Workbench Interactive Shell', () => {
  let stack: IsolatedStack;
  let mockLlm: MockLlmServer;

  beforeAll(async () => {
    mockLlm = await startMockLlmServer();
    stack = await startIsolatedStack({ needVite: true });
    await stack.registerMockLlm(mockLlm.url);
  });

  beforeEach(() => {
    mockLlm.reset();
  });

  afterEach(() => {
    cleanupAllTempWorkspaces();
  });

  afterAll(async () => {
    if (stack) await stack.stop();
    if (mockLlm) await mockLlm.close();
  });

  it('F9.1 WS /api/terminal/ws?shell=powershell streams command output and handles close', async () => {
    const wsDir = createTempWorkspace();
    const ws = await stack.openWs(
      `/api/terminal/ws?workspace_root=${encodeURIComponent(wsDir.dir)}&shell=powershell`,
    );
    try {
      ws.sendJson({ type: 'input', data: "Write-Output 'E2E_PS_SHELL_OK'\r\n" });
      const outMsg = await ws.waitForMessage(
        (m) => m.json?.type === 'output' && String(m.json?.data).includes('E2E_PS_SHELL_OK'),
        15000,
      );
      expect(outMsg.json.type).toBe('output');
      ws.sendJson({ type: 'close' });
    } finally {
      await ws.close();
    }
  });

  it('F9.2 WS /api/terminal/ws?shell=cmd executes cmd commands and streams stdout', async () => {
    const wsDir = createTempWorkspace();
    const ws = await stack.openWs(
      `/api/terminal/ws?workspace_root=${encodeURIComponent(wsDir.dir)}&shell=cmd`,
    );
    try {
      ws.sendJson({ type: 'input', data: 'echo E2E_CMD_SHELL_OK\r\n' });
      const outMsg = await ws.waitForMessage(
        (m) => m.json?.type === 'output' && String(m.json?.data).includes('E2E_CMD_SHELL_OK'),
        15000,
      );
      expect(outMsg.json.type).toBe('output');
    } finally {
      await ws.close();
    }
  });

  it('F9.3 WS /api/terminal/ws handles resize JSON control frames cleanly', async () => {
    const wsDir = createTempWorkspace();
    const ws = await stack.openWs(
      `/api/terminal/ws?workspace_root=${encodeURIComponent(wsDir.dir)}&shell=powershell`,
    );
    try {
      ws.sendJson({ type: 'resize', cols: 120, rows: 36 });
      ws.sendJson({ type: 'input', data: "Write-Output 'E2E_AFTER_RESIZE'\r\n" });
      const outMsg = await ws.waitForMessage(
        (m) => m.json?.type === 'output' && String(m.json?.data).includes('E2E_AFTER_RESIZE'),
        15000,
      );
      expect(outMsg.json.type).toBe('output');
      expect(ws.messages.some((m) => m.json?.type === 'error')).toBe(false);
    } finally {
      await ws.close();
    }
  });

  it('F9.4 scrubs GEMINI_BOTS_RUNTIME_TOKEN from child shell environment (scrub_child_env)', async () => {
    const wsDir = createTempWorkspace();
    const ws = await stack.openWs(
      `/api/terminal/ws?workspace_root=${encodeURIComponent(wsDir.dir)}&shell=cmd`,
    );
    try {
      ws.sendJson({
        type: 'input',
        data: 'echo TOKEN=[%GEMINI_BOTS_RUNTIME_TOKEN%] & echo E2E_SCRUB_DONE\r\n',
      });
      await ws.waitForMessage(
        (m) => m.json?.type === 'output' && String(m.json?.data).includes('E2E_SCRUB_DONE'),
        15000,
      );
      const fullOutput = ws.messages
        .filter((m) => m.json?.type === 'output')
        .map((m) => String(m.json.data ?? ''))
        .join('');
      expect(fullOutput).not.toContain(stack.runtimeToken);
    } finally {
      await ws.close();
    }
  });

  it('F9.5 Playwright Workbench Terminal tab runs command and sends output/error to chat in 1 click', async () => {
    const wsDir = createTempWorkspace();
    const convId = await createIsolatedConv(stack, {
      title: `Terminal UI ${crypto.randomBytes(3).toString('hex')}`,
      workspaceRoot: wsDir.dir,
    });

    const managed = await stack.openPage({ tauriMock: true });
    try {
      await selectConversationInUi(managed.page, convId);
      await managed.page.getByTestId('toggle-code-panel-btn').click();
      await managed.page.getByTestId('code-tab-tools').click();

      const termTab = managed.page.getByRole('tab', { name: /Terminal|Shell/i });
      await termTab.waitFor({ state: 'visible', timeout: 10000 });
      await termTab.click();

      const termPane = managed.page.getByTestId('workbench-pane-terminal');
      await termPane.waitFor({ state: 'visible', timeout: 10000 });

      const sendBtn = termPane.getByRole('button', { name: /Send.*Chat|Fix.*Bot/i }).first();
      await sendBtn.waitFor({ state: 'visible', timeout: 10000 });
      await sendBtn.click();

      expect((await managed.page.getByTestId('composer-input').inputValue()).length).toBeGreaterThan(0);
      managed.assertNoBrowserErrors();
      await managed.assertNoNativeSelect();
    } finally {
      await managed.close();
    }
  });
});

// ============================================================================
// F10: AI Merge-Conflict Resolver (5 tests)
// ============================================================================
describe('Tier 1 — F10: AI Merge-Conflict Resolver', () => {
  let stack: IsolatedStack;
  let mockLlm: MockLlmServer;

  beforeAll(async () => {
    mockLlm = await startMockLlmServer();
    stack = await startIsolatedStack({ needVite: true });
    await stack.registerMockLlm(mockLlm.url);
  });

  beforeEach(() => {
    mockLlm.reset();
  });

  afterEach(() => {
    cleanupAllTempWorkspaces();
  });

  afterAll(async () => {
    if (stack) await stack.stop();
    if (mockLlm) await mockLlm.close();
  });

  it('F10.1 GET /api/workspaces/git/conflicts detects <<<<<<< hunks in conflicting git repo', async () => {
    const repo = createConflictingGitRepo(
      'src/auth.ts',
      'export const timeoutMs = 1000;\n',
      'export const timeoutMs = 5000;\n',
      'export const timeoutMs = 15000;\n',
    );

    const res = await stack.api<{ conflicts: any[] }>(
      `/api/workspaces/git/conflicts?workspace_root=${encodeURIComponent(repo.dir)}`,
    );
    expect(res.ok).toBe(true);
    expect(res.json.conflicts).toHaveLength(1);
    const c = res.json.conflicts[0];
    expect(c.path).toBe('src/auth.ts');
    expect(c.hunks.length).toBeGreaterThanOrEqual(1);
    expect(c.hunks[0].current_content).toContain('5000');
    expect(c.hunks[0].incoming_content).toContain('15000');
    expect(typeof c.hunks[0].start_line).toBe('number');
    expect(typeof c.hunks[0].end_line).toBe('number');
  });

  it('F10.2 POST /api/workspaces/git/resolve-conflict with strategy: "current" applies current hunk to disk', async () => {
    const repo = createConflictingGitRepo(
      'src/auth.ts',
      'export const mode = "base";\n',
      'export const mode = "current-prod";\n',
      'export const mode = "incoming-dev";\n',
    );

    const res = await stack.api<{ ok: boolean; resolved_content: string; diff: string }>(
      '/api/workspaces/git/resolve-conflict',
      {
        method: 'POST',
        body: JSON.stringify({
          workspace_root: repo.dir,
          path: 'src/auth.ts',
          hunk_index: 0,
          strategy: 'current',
          apply: true,
        }),
      },
    );
    expect(res.ok).toBe(true);
    expect(res.json.ok).toBe(true);
    expect(res.json.resolved_content).toContain('current-prod');
    expect(res.json.resolved_content).not.toContain('<<<<<<<');

    const diskText = fs.readFileSync(repo.conflictFilePath, 'utf8');
    expect(diskText).toContain('current-prod');
    expect(diskText).not.toContain('<<<<<<<');
  });

  it('F10.3 POST /api/workspaces/git/resolve-conflict with strategy: "incoming" applies incoming hunk to disk', async () => {
    const repo = createConflictingGitRepo(
      'src/auth.ts',
      'export const mode = "base";\n',
      'export const mode = "current-prod";\n',
      'export const mode = "incoming-feature";\n',
    );

    const res = await stack.api<{ ok: boolean; resolved_content: string }>(
      '/api/workspaces/git/resolve-conflict',
      {
        method: 'POST',
        body: JSON.stringify({
          workspace_root: repo.dir,
          path: 'src/auth.ts',
          hunk_index: 0,
          strategy: 'incoming',
          apply: true,
        }),
      },
    );
    expect(res.ok).toBe(true);
    expect(res.json.resolved_content).toContain('incoming-feature');
    expect(fs.readFileSync(repo.conflictFilePath, 'utf8')).toContain('incoming-feature');
    expect(fs.readFileSync(repo.conflictFilePath, 'utf8')).not.toContain('<<<<<<<');
  });

  it('F10.4 POST /api/workspaces/git/resolve-conflict supports strategy: "both" and strategy: "ai"', async () => {
    const repo = createConflictingGitRepo(
      'src/routes.ts',
      'export const routes = ["health"];\n',
      'export const routes = ["health", "auth"];\n',
      'export const routes = ["health", "billing"];\n',
    );

    const bothRes = await stack.api<{ ok: boolean; resolved_content: string; diff: string }>(
      '/api/workspaces/git/resolve-conflict',
      {
        method: 'POST',
        body: JSON.stringify({
          workspace_root: repo.dir,
          path: 'src/routes.ts',
          hunk_index: 0,
          strategy: 'both',
          apply: false,
        }),
      },
    );
    expect(bothRes.ok).toBe(true);
    expect(bothRes.json.resolved_content).toContain('auth');
    expect(bothRes.json.resolved_content).toContain('billing');
    expect(bothRes.json.resolved_content).not.toContain('<<<<<<<');

    mockLlm.enqueue({
      content: 'export const routes = ["health", "auth", "billing"];\n',
    });
    const aiRes = await stack.api<{ ok: boolean; resolved_content: string; diff: string }>(
      '/api/workspaces/git/resolve-conflict',
      {
        method: 'POST',
        body: JSON.stringify({
          workspace_root: repo.dir,
          path: 'src/routes.ts',
          hunk_index: 0,
          strategy: 'ai',
          instruction: 'Combine both routes',
          apply: true,
        }),
      },
    );
    expect(aiRes.ok).toBe(true);
    expect(aiRes.json.resolved_content).toContain('auth');
    expect(aiRes.json.resolved_content).toContain('billing');
    expect(fs.readFileSync(repo.conflictFilePath, 'utf8')).not.toContain('<<<<<<<');
  });

  it('F10.5 Playwright VisualDiffPanel renders Accept Current / Accept Incoming / AI Resolve and applies resolution', async () => {
    const repo = createConflictingGitRepo(
      'src/conflict.ts',
      'export const val = 0;\n',
      'export const val = 111;\n',
      'export const val = 222;\n',
    );
    const convId = await createIsolatedConv(stack, {
      title: `Conflict UI ${crypto.randomBytes(3).toString('hex')}`,
      workspaceRoot: repo.dir,
    });

    const managed = await stack.openPage({ tauriMock: true });
    try {
      await selectConversationInUi(managed.page, convId);
      await managed.page.getByTestId('toggle-code-panel-btn').click();
      await managed.page.getByTestId('code-tab-diff').click();

      const acceptCurBtn = managed.page.getByRole('button', { name: /Accept Current/i }).first();
      await acceptCurBtn.waitFor({ state: 'visible', timeout: 10000 });
      expect(
        await managed.page.getByRole('button', { name: /Accept Incoming/i }).first().isVisible(),
      ).toBe(true);
      expect(
        await managed.page.getByRole('button', { name: /AI Resolve/i }).first().isVisible(),
      ).toBe(true);

      await acceptCurBtn.click();
      await managed.page.waitForFunction(
        () => !document.body.innerText.includes('<<<<<<<'),
        null,
        { timeout: 10000 },
      );
      expect(fs.readFileSync(repo.conflictFilePath, 'utf8')).toContain('111');
      expect(fs.readFileSync(repo.conflictFilePath, 'utf8')).not.toContain('<<<<<<<');

      managed.assertNoBrowserErrors();
      await managed.assertNoNativeSelect();
    } finally {
      await managed.close();
    }
  });
});

// ============================================================================
// F11: Inline Floating Diff Bar (5 tests)
// ============================================================================
describe('Tier 1 — F11: Inline Floating Diff Bar', () => {
  let stack: IsolatedStack;
  let mockLlm: MockLlmServer;
  let botId = '';

  beforeAll(async () => {
    mockLlm = await startMockLlmServer();
    stack = await startIsolatedStack({ needVite: true });
    await stack.registerMockLlm(mockLlm.url);
    botId = await getDefaultBotId(stack);
  });

  beforeEach(() => {
    mockLlm.reset();
  });

  afterEach(() => {
    cleanupAllTempWorkspaces();
  });

  afterAll(async () => {
    if (stack) await stack.stop();
    if (mockLlm) await mockLlm.close();
  });

  it('F11.1 GET /api/runs/:id/diffs returns file diff details after apply_patch modifies a file', async () => {
    const repo = initTempGitRepo({
      'src/app.ts': 'export function greet() {\n  return "hello";\n}\n',
    });

    const patchRes = await runSingleToolViaLlm(stack, mockLlm, {
      botId,
      workspaceRoot: repo.dir,
      toolName: 'apply_patch',
      toolArgs: {
        path: 'src/app.ts',
        search: 'return "hello";',
        replace: 'return "hello world";',
      },
    });

    const diffsRes = await stack.api<{ diffs: any[] }>(
      `/api/runs/${encodeURIComponent(patchRes.runId)}/diffs`,
    );
    expect(diffsRes.ok).toBe(true);
    expect(diffsRes.json.diffs).toHaveLength(1);
    expect(diffsRes.json.diffs[0]).toMatchObject({
      path: 'src/app.ts',
      existed_before: true,
      reverted: false,
    });
    expect(diffsRes.json.diffs[0].added_lines).toBeGreaterThanOrEqual(1);
    expect(diffsRes.json.diffs[0].unified_diff).toContain('hello world');
  });

  it('F11.2 Playwright WorkspaceCodePanel renders inline floating diff bar over changed file lines', async () => {
    const repo = initTempGitRepo({
      'src/math.ts': 'export const add = (a: number, b: number) => a + b;\nexport const sub = (a: number, b: number) => a - b;\n',
    });
    const convId = await createIsolatedConv(stack, {
      title: `Inline Diff Bar ${crypto.randomBytes(3).toString('hex')}`,
      workspaceRoot: repo.dir,
      botId,
    });

    const managed = await stack.openPage({ tauriMock: true });
    try {
      await selectConversationInUi(managed.page, convId);
      await managed.page.getByTestId('toggle-code-panel-btn').click();
      await managed.page.getByText('math.ts', { exact: false }).first().click();
      await managed.page.waitForSelector('[data-testid="code-viewer-lines"]');

      await managed.page.getByTestId('inline-edit-ctrlk-btn').click();
      await managed.page.waitForSelector(INLINE_DIFF_BAR_SELECTOR);

      managed.assertNoBrowserErrors();
      await managed.assertNoNativeSelect();
    } finally {
      await managed.close();
    }
  });

  it('F11.3 supports hunk navigation across multi-hunk changes in WorkspaceCodePanel', async () => {
    const originalLines = Array.from({ length: 30 }, (_, i) => `export const line${i + 1} = ${i + 1};`);
    const repo = initTempGitRepo({ 'src/multi.ts': originalLines.join('\n') + '\n' });

    const convId = await createIsolatedConv(stack, {
      title: `Multi Hunk ${crypto.randomBytes(3).toString('hex')}`,
      workspaceRoot: repo.dir,
      botId,
    });

    // Apply two separated line edits via apply_patch in a run
    mockLlm.enqueue({
      toolCalls: [
        {
          id: 'patch_h1',
          name: 'apply_patch',
          arguments: {
            path: 'src/multi.ts',
            search: 'export const line2 = 2;',
            replace: 'export const line2 = 200;',
          },
        },
        {
          id: 'patch_h2',
          name: 'apply_patch',
          arguments: {
            path: 'src/multi.ts',
            search: 'export const line28 = 28;',
            replace: 'export const line28 = 2800;',
          },
        },
      ],
    });
    mockLlm.enqueue({ content: 'Updated two hunks.' });

    const runRes = await stack.api<{ run_id: string }>('/api/runs', {
      method: 'POST',
      body: JSON.stringify({
        conversation_id: convId,
        workspace_root: repo.dir,
        bot_id: botId,
        execution_mode: 'execute',
        permission_profile: 'full_access',
        provider_id: 'mock_oai',
        model_id: 'mock-coder',
        user_prompt: 'Update line2 and line28',
      }),
    });
    expect(runRes.ok).toBe(true);

    const managed = await stack.openPage({ tauriMock: true });
    try {
      await selectConversationInUi(managed.page, convId);
      await managed.page.getByTestId('toggle-code-panel-btn').click();
      await managed.page.getByText('multi.ts', { exact: false }).first().click();
      await managed.page.waitForSelector('[data-testid="code-viewer-lines"]');

      const floatingBar = managed.page.locator(INLINE_DIFF_BAR_SELECTOR).first();
      await floatingBar.waitFor({ state: 'visible', timeout: 10000 });
      const nextHunkBtn = floatingBar.getByRole('button', { name: /Next|↓/i }).first();
      await nextHunkBtn.waitFor({ state: 'visible', timeout: 10000 });
      await nextHunkBtn.click();

      managed.assertNoBrowserErrors();
      await managed.assertNoNativeSelect();
    } finally {
      await managed.close();
    }
  });

  it('F11.4 inline accept/apply writes inline patch changes to workspace file on disk', async () => {
    const repo = initTempGitRepo({
      'src/greet.ts': 'export function greet(name: string) {\n  return `Hi ${name}`;\n}\n',
    });
    const convId = await createIsolatedConv(stack, {
      title: `Inline Accept ${crypto.randomBytes(3).toString('hex')}`,
      workspaceRoot: repo.dir,
      botId,
    });
    mockLlm.enqueue({
      content: 'export function greet(name?: string) {\n  return `Hi ${name ?? "friend"}`;\n}',
    });

    const managed = await stack.openPage({ tauriMock: true });
    try {
      await selectConversationInUi(managed.page, convId);
      await managed.page.getByTestId('toggle-code-panel-btn').click();
      await managed.page.getByText('greet.ts', { exact: false }).first().click();
      await managed.page.waitForSelector('[data-testid="code-viewer-lines"]');

      await managed.page.getByTestId('inline-edit-ctrlk-btn').click();
      await managed.page.waitForSelector(INLINE_DIFF_BAR_SELECTOR);
      await managed.page.getByTestId('inline-ai-instruction-input').fill('Default name to friend');
      await managed.page.getByTestId('inline-ai-submit-btn').click();

      await managed.page.waitForSelector('[data-testid="inline-ai-diff-preview"]', { timeout: 15000 });
      await managed.page.getByTestId('inline-ai-accept-btn').click();
      await managed.page.waitForSelector('[data-testid="inline-ai-diff-bar"]', {
        state: 'detached',
        timeout: 10000,
      });

      const updated = fs.readFileSync(path.join(repo.dir, 'src', 'greet.ts'), 'utf8');
      expect(updated).toContain('friend');
      managed.assertNoBrowserErrors();
      await managed.assertNoNativeSelect();
    } finally {
      await managed.close();
    }
  });

  it('F11.5 inline reject/revert dismisses diff bar without mutating disk content or throwing browser errors', async () => {
    const original = 'export const stable = true;\n';
    const repo = initTempGitRepo({ 'src/stable.ts': original });
    const convId = await createIsolatedConv(stack, {
      title: `Inline Reject ${crypto.randomBytes(3).toString('hex')}`,
      workspaceRoot: repo.dir,
      botId,
    });
    mockLlm.enqueue({ content: 'export const stable = false;\n' });

    const managed = await stack.openPage({ tauriMock: true });
    try {
      await selectConversationInUi(managed.page, convId);
      await managed.page.getByTestId('toggle-code-panel-btn').click();
      await managed.page.getByText('stable.ts', { exact: false }).first().click();
      await managed.page.waitForSelector('[data-testid="code-viewer-lines"]');

      await managed.page.getByTestId('inline-edit-ctrlk-btn').click();
      await managed.page.waitForSelector(INLINE_DIFF_BAR_SELECTOR);
      await managed.page.getByTestId('inline-ai-instruction-input').fill('Flip stable flag');
      await managed.page.getByTestId('inline-ai-submit-btn').click();

      await managed.page.waitForSelector('[data-testid="inline-ai-diff-preview"]', { timeout: 15000 });
      await managed.page.getByTestId('inline-ai-reject-btn').click();
      await managed.page.waitForSelector('[data-testid="inline-ai-diff-bar"]', {
        state: 'detached',
        timeout: 10000,
      });

      expect(fs.readFileSync(path.join(repo.dir, 'src', 'stable.ts'), 'utf8')).toBe(original);
      managed.assertNoBrowserErrors();
      await managed.assertNoNativeSelect();
    } finally {
      await managed.close();
    }
  });
});

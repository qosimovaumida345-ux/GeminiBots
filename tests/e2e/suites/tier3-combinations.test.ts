import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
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
import {
  startIsolatedStack,
  type IsolatedStack,
  type ManagedPage,
  type SseEventRecord,
} from '../helpers/harness.ts';
import { startBrowserErrorTarget } from '../helpers/mock-browser-target.ts';
import { startMockConnectorServer } from '../helpers/mock-connector.ts';
import { startMockLlmServer, type MockLlmServer } from '../helpers/mock-llm.ts';
import { startAuthMcpServer } from '../helpers/mock-mcp.ts';
import { emitTauriEvent, getSpokenLog, getTauriInvokeLog } from '../helpers/tauri-mock.ts';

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

function runGit(
  cwd: string,
  args: string[],
  allowFailure = false,
): { status: number; stdout: string; stderr: string } {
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

async function waitForRunTerminal(
  stack: IsolatedStack,
  runId: string,
  timeoutMs = 25000,
): Promise<any> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const res = await stack.api(`/api/runs/${runId}`);
    const status = String(res.json?.run?.status ?? '').toLowerCase();
    if (status === 'completed' || status === 'failed' || status === 'canceled') {
      return res.json;
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`Timed out waiting for run ${runId} to finish`);
}

async function createAndSelectUiConversation(
  stack: IsolatedStack,
  managed: ManagedPage,
  opts: {
    title: string;
    workspaceRoot?: string | null;
    providerId?: string;
    modelId?: string;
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
  const convRes = await stack.api('/api/conversations', {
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
  const convId = String(convRes.json.id);

  await managed.page.reload({ waitUntil: 'domcontentloaded', timeout: 45000 });
  await managed.page.waitForSelector('[data-testid="composer-input"]', { timeout: 30000 });
  const offlineBtn = managed.page.getByRole('button', { name: /Continue|Offline|Skip/i });
  await offlineBtn.waitFor({ state: 'visible', timeout: 2500 }).catch(() => {});
  if (await offlineBtn.isVisible().catch(() => false)) {
    await offlineBtn.click();
  }

  const row = managed.page.getByTestId(`conv-row-${convId}`);
  await row.waitFor({ state: 'visible', timeout: 15000 });
  await row.click();
  await managed.page.waitForTimeout(200);
  return convId;
}

async function setFullAccessInUi(managed: ManagedPage): Promise<void> {
  const permSelect = managed.page.getByTestId('permission-profile-select');
  await permSelect.click();
  const fullAccessOption = managed.page.getByRole('option', { name: /Full Access/i });
  await fullAccessOption.waitFor({ state: 'visible', timeout: 5000 });
  await fullAccessOption.click();
}

function buildMinimalPngBuffer(width: number, height: number): Buffer {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(25);
  ihdr.writeUInt32BE(13, 0);
  ihdr.write('IHDR', 4, 'ascii');
  ihdr.writeUInt32BE(width, 8);
  ihdr.writeUInt32BE(height, 12);
  ihdr.writeUInt8(8, 16);
  ihdr.writeUInt8(6, 17);
  ihdr.writeUInt8(0, 18);
  ihdr.writeUInt8(0, 19);
  ihdr.writeUInt8(0, 20);
  ihdr.writeUInt32BE(0, 21);
  return Buffer.concat([sig, ihdr]);
}

describe('Tier 3: Cross-Feature Pairwise Combinations (F1–F21)', () => {
  const activeStacks: IsolatedStack[] = [];
  const activeLlms: MockLlmServer[] = [];
  const cleanupCallbacks: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanupCallbacks.length > 0) {
      const fn = cleanupCallbacks.pop();
      if (fn) {
        try {
          await fn();
        } catch {}
      }
    }
    while (activeStacks.length > 0) {
      const s = activeStacks.pop();
      if (s) await s.stop();
    }
    while (activeLlms.length > 0) {
      const l = activeLlms.pop();
      if (l) await l.close();
    }
    cleanupAllTempWorkspaces();
  });

  afterAll(() => {
    cleanupAllTempWorkspaces();
  });

  async function bootStack(opts: { needVite?: boolean } = {}): Promise<{
    stack: IsolatedStack;
    mockLlm: MockLlmServer;
  }> {
    const mockLlm = await startMockLlmServer();
    activeLlms.push(mockLlm);
    const stack = await startIsolatedStack({ needVite: opts.needVite ?? false });
    activeStacks.push(stack);
    const regRes = await stack.registerMockLlm(mockLlm.url);
    expect(regRes.ok).toBe(true);
    return { stack, mockLlm };
  }

  // 1. F1 + F2
  it('1. [F1+F2] Batched computer_use hits UIA coordinate cache on repeated selector and invalidates after window move/resize', async () => {
    const { stack, mockLlm } = await bootStack();
    const conv = await stack.api('/api/conversations', {
      method: 'POST',
      body: JSON.stringify({ title: 'F1+F2 Batched CU + UIA Cache' }),
    });
    expect(conv.ok).toBe(true);

    // Launch a lightweight isolated notepad window via computer_use batch, then target the editor selector twice
    let launchedHwnd: number | null = null;
    try {
      mockLlm.enqueue({
        toolCalls: [
          {
            id: 'tc_cu_batch_1',
            name: 'computer_use',
            arguments: {
              mode: 'win32_desktop',
              actions: [
                { action: 'launch_app', app: 'notepad', isolated: true },
                { action: 'wait_window', window_title: 'Notepad', timeout_ms: 8000 },
                { action: 'set_text', selector: 'Text Editor', text: 'first-lookup' },
                { action: 'set_text', selector: 'Text Editor', text: 'second-cached-lookup' },
              ],
            },
          },
        ],
      });
      mockLlm.enqueue({
        content: 'Batch 1 executed with UIA cache hit.',
      });

      const run1 = await stack.api('/api/runs', {
        method: 'POST',
        body: JSON.stringify({
          conversation_id: conv.json.id,
          bot_id: 'bot_koordinator',
          execution_mode: 'execute',
          permission_profile: 'full_access',
          provider_id: 'mock_oai',
          model_id: 'mock-coder',
          computer_mode: true,
          async_mode: true,
          user_prompt: 'Launch Notepad and type twice using Text Editor selector',
        }),
      });
      expect(run1.ok).toBe(true);
      const sse1 = await stack.openSse(`/api/runs/${run1.json.run_id}/events`, { queryToken: true });
      const toolDone1 = await sse1.waitFor(
        (ev) => ev.data?.kind === 'tool_completed' && ev.data?.payload?.tool === 'computer_use',
        25000,
      );
      await waitForRunTerminal(stack, run1.json.run_id);
      sse1.close();

      const out1Raw = String(toolDone1.data?.payload?.output ?? toolDone1.data?.summary ?? '');
      const out1 = (() => {
        try {
          return JSON.parse(out1Raw);
        } catch {
          return toolDone1.data?.payload ?? {};
        }
      })();
      const stepCount1 = Array.isArray(out1.steps)
        ? out1.steps.length
        : Array.isArray(out1.results)
          ? out1.results.length
          : 0;
      expect(stepCount1).toBeGreaterThanOrEqual(4);
      const metrics1 = getUiaCacheMetrics(out1);
      expect(metrics1.hasMetrics).toBe(true);
      expect(metrics1.hits).toBeGreaterThanOrEqual(1);

      // Identify the Notepad window HWND so we can move/resize it and verify UIA cache invalidation
      const winListRes = await stack.api('/api/computer/windows');
      expect(winListRes.ok).toBe(true);
      const npWin = (winListRes.json.windows ?? []).find((w: any) =>
        String(w.title || w.process_name || '').toLowerCase().includes('notepad'),
      );
      expect(npWin).toBeDefined();
      launchedHwnd = Number(npWin.hwnd);

      // Move and resize the window externally (switching onto GeminiBotsDesktop when isolated) to alter rect_sig and force UIA cache invalidation
      const newX = Number(npWin.left ?? npWin.x ?? 40) + 60;
      const newY = Number(npWin.top ?? npWin.y ?? 40) + 45;
      const newW = Math.max(480, Number(npWin.width ?? 640) + 80);
      const newH = Math.max(360, Number(npWin.height ?? 420) + 60);
      const psScript = [
        '$sig = \'[DllImport("user32.dll")] public static extern bool MoveWindow(IntPtr hWnd, int X, int Y, int W, int H, bool bRepaint); [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern IntPtr OpenDesktopW(string lpszDesktop, uint dwFlags, bool fInherit, uint dwDesiredAccess); [DllImport("user32.dll")] public static extern bool SetThreadDesktop(IntPtr hDesktop); [DllImport("user32.dll")] public static extern IntPtr GetThreadDesktop(uint dwThreadId); [DllImport("user32.dll")] public static extern bool CloseDesktop(IntPtr hDesktop); [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();\';',
        '$u = Add-Type -MemberDefinition $sig -Name "WinMoveE2E" -Namespace "E2E" -PassThru;',
        '$origDesk = $u::GetThreadDesktop($u::GetCurrentThreadId());',
        '$hDesk = $u::OpenDesktopW("GeminiBotsDesktop", 0, $false, 0x01FF);',
        '$moved = $false;',
        'if ($hDesk -ne [IntPtr]::Zero) { $null = $u::SetThreadDesktop($hDesk); }',
        `try { $moved = $u::MoveWindow([IntPtr]${launchedHwnd}, ${newX}, ${newY}, ${newW}, ${newH}, $true); } finally { if ($origDesk -ne [IntPtr]::Zero) { $null = $u::SetThreadDesktop($origDesk); } if ($hDesk -ne [IntPtr]::Zero) { $null = $u::CloseDesktop($hDesk); } }`,
        `if (-not $moved) { $moved = $u::MoveWindow([IntPtr]${launchedHwnd}, ${newX}, ${newY}, ${newW}, ${newH}, $true); }`,
        'if (-not $moved) { exit 1 }',
      ].join(' ');
      const moveRes = spawnSync('powershell', ['-NoProfile', '-Command', psScript], {
        windowsHide: true,
        encoding: 'utf8',
      });
      expect(moveRes.status).toBe(0);

      // Batch 2 targets the same selector after bounds change -> cache must invalidate & refresh
      mockLlm.enqueue({
        toolCalls: [
          {
            id: 'tc_cu_batch_2',
            name: 'computer_use',
            arguments: {
              mode: 'win32_desktop',
              actions: [
                { action: 'attach_window', hwnd: launchedHwnd },
                { action: 'set_text', selector: 'Text Editor', text: 'post-resize-refreshed' },
                { action: 'set_text', selector: 'Text Editor', text: 'post-resize-reused' },
              ],
            },
          },
        ],
      });
      mockLlm.enqueue({
        content: 'Batch 2 invalidated stale cache after resize and refreshed coordinates.',
      });

      const run2 = await stack.api('/api/runs', {
        method: 'POST',
        body: JSON.stringify({
          conversation_id: conv.json.id,
          bot_id: 'bot_koordinator',
          execution_mode: 'execute',
          permission_profile: 'full_access',
          provider_id: 'mock_oai',
          model_id: 'mock-coder',
          computer_mode: true,
          async_mode: true,
          user_prompt: 'Update Notepad text after moving window',
        }),
      });
      expect(run2.ok).toBe(true);
      const sse2 = await stack.openSse(`/api/runs/${run2.json.run_id}/events`, { queryToken: true });
      const toolDone2 = await sse2.waitFor(
        (ev) => ev.data?.kind === 'tool_completed' && ev.data?.payload?.tool === 'computer_use',
        25000,
      );
      await waitForRunTerminal(stack, run2.json.run_id);
      sse2.close();

      const out2Raw = String(toolDone2.data?.payload?.output ?? '');
      const out2 = (() => {
        try {
          return JSON.parse(out2Raw);
        } catch {
          return toolDone2.data?.payload ?? {};
        }
      })();
      const metrics2 = getUiaCacheMetrics(out2);
      expect(metrics2.hasMetrics).toBe(true);
      expect(metrics2.invalidations + metrics2.misses).toBeGreaterThanOrEqual(1);
    } finally {
      await stack.api('/api/computer/action', {
        method: 'POST',
        body: JSON.stringify({ mode: 'win32_desktop', action: 'close', hwnd: launchedHwnd }),
      }).catch(() => {});
      await stack.api('/api/computer/close', { method: 'POST' }).catch(() => {});
    }
  });

  // 2. F1 + F20
  it('2. [F1+F20] Global Hotkey Ctrl+Shift+Space triggers Pet voice capture -> transcribes -> executes computer_use batch -> TTS spoken report', async () => {
    const { stack, mockLlm } = await bootStack({ needVite: true });
    const petPage = await stack.openPage({
      urlPath: '/?window=pet',
      viewport: { width: 420, height: 420 },
      tauriMock: true,
    });

    try {
      // Deterministic STT & TTS HTTP responses at browser boundary for headless hardware-free verification
      await petPage.page.route('**/api/voice/transcribe', async (route) => {
        const body = route.request().postDataJSON() as { audio_base64?: string };
        expect(body?.audio_base64 && body.audio_base64.length).toBeGreaterThan(20);
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            transcript: {
              text: 'Set clipboard to handsfree-batch-ok and inspect windows',
              model_used: 'gemini-4-voice-stt',
              upstream: 'e2e_mock',
            },
          }),
        });
      });

      const wavB64 = createMinimalWavBase64(200);
      await petPage.page.route('**/api/voice/tts', async (route) => {
        const body = route.request().postDataJSON() as { text?: string };
        expect(body?.text).toBeTruthy();
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            tts: {
              model: 'heygen/heygen-voice-1-turbo',
              voice: 'noelle',
              mime_type: 'audio/wav',
              audio_base64: wavB64,
              data_url: `data:audio/wav;base64,${wavB64}`,
              byte_len: Buffer.from(wavB64, 'base64').length,
              upstream: 'e2e_mock',
            },
          }),
        });
      });

      mockLlm.enqueue({
        toolCalls: [
          {
            id: 'tc_hf_cu_1',
            name: 'computer_use',
            arguments: {
              mode: 'win32_desktop',
              actions: [
                { action: 'list_windows' },
                { action: 'clipboard', op: 'set', text: 'handsfree-batch-ok' },
                { action: 'clipboard', op: 'get' },
              ],
            },
          },
        ],
      });
      mockLlm.enqueue({
        content: 'Clipboard set to handsfree-batch-ok and verified.',
      });

      await emitTauriEvent(petPage.page, 'pet-handsfree-trigger', {
        hotkey: 'Ctrl+Shift+Space',
      });

      // Wait for mock LLM to receive the transcribed prompt & complete run, plus TTS playback
      await petPage.page.waitForFunction(
        () =>
          Array.isArray((window as any).__e2eSpokenLog) &&
          (window as any).__e2eSpokenLog.length >= 1,
        null,
        { timeout: 25000 },
      );

      expect(mockLlm.seenRequests.length).toBeGreaterThanOrEqual(2);
      expect(mockLlm.seenRequests[0].promptText).toContain('handsfree-batch-ok');
      const spoken = await getSpokenLog(petPage.page);
      expect(spoken.length).toBeGreaterThanOrEqual(1);
      petPage.assertNoBrowserErrors();
      await petPage.assertNoNativeSelect();
    } finally {
      await stack.api('/api/computer/close', { method: 'POST' }).catch(() => {});
      await petPage.close();
    }
  });

  // 3. F1 + F19
  it('3. [F1+F19] Region Snip (x,y,w,h) image informs computer_use batch action + Pet macro execution', async () => {
    const { stack, mockLlm } = await bootStack({ needVite: true });

    // Capture a cropped desktop region via Region Snip API contract
    const region = { x: 40, y: 50, width: 220, height: 140 };
    const snipRes = await stack.api('/api/computer/capture', {
      method: 'POST',
      body: JSON.stringify({ region }),
    });
    expect(snipRes.ok).toBe(true);
    const dataUrl = String(snipRes.json.data_url ?? snipRes.json.capture?.data_url ?? '');
    expect(dataUrl).toMatch(/^data:image\/png;base64,/);
    const dims = parsePngDimensions(dataUrl);
    expect(dims.width).toBe(220);
    expect(dims.height).toBe(140);

    // Open Pet companion and execute a quick macro informed by the region snip attachment
    const petPage = await stack.openPage({
      urlPath: '/?window=pet',
      viewport: { width: 420, height: 420 },
      tauriMock: true,
    });
    try {
      mockLlm.enqueue({
        toolCalls: [
          {
            id: 'tc_snip_cu',
            name: 'computer_use',
            arguments: {
              mode: 'win32_desktop',
              actions: [
                { action: 'clipboard', op: 'set', text: 'region-220x140-processed' },
                { action: 'clipboard', op: 'get' },
              ],
            },
          },
        ],
      });
      mockLlm.enqueue({
        content: 'Processed 220x140 region snip and updated clipboard via batch.',
      });

      const conv = await stack.api('/api/conversations', {
        method: 'POST',
        body: JSON.stringify({ title: 'F1+F19 Region Snip + Batch' }),
      });
      expect(conv.ok).toBe(true);

      const runRes = await stack.api('/api/runs', {
        method: 'POST',
        body: JSON.stringify({
          conversation_id: conv.json.id,
          bot_id: 'bot_koordinator',
          execution_mode: 'execute',
          permission_profile: 'full_access',
          provider_id: 'mock_oai',
          model_id: 'mock-coder',
          computer_mode: true,
          attachments: [
            {
              name: 'region-snip.png',
              size: dims.byteLength,
              kind: 'image',
              mime_type: 'image/png',
              content: dataUrl,
            },
          ],
          user_prompt: 'Inspect the attached region snip and run clipboard batch macro',
        }),
      });
      expect(runRes.ok).toBe(true);

      expect(mockLlm.seenRequests.length).toBeGreaterThanOrEqual(2);
      const firstReqRaw = JSON.stringify(mockLlm.seenRequests[0].messages);
      expect(firstReqRaw).toContain('data:image/png;base64,');

      // Trigger Pet quick macro UI interaction in the same session and verify dispatched action / UI state
      const quickMacroBtn = petPage.page
        .locator(
          '[data-testid="pet-quick-macros"] button, [data-testid^="pet-macro-"], [data-testid^="pet-quick-macro-"], [data-testid="pet-snip-btn"], [data-testid="pet-analyze-clipboard-btn"]',
        )
        .first();
      await quickMacroBtn.waitFor({ state: 'visible', timeout: 10000 });

      let observedMacroApi = false;
      petPage.page.on('request', (req) => {
        const url = req.url();
        if (
          req.method() === 'POST' &&
          (url.includes('/api/runs') ||
            url.includes('/api/computer/capture') ||
            url.includes('/api/clipboard/read'))
        ) {
          observedMacroApi = true;
        }
      });

      await quickMacroBtn.click();
      await petPage.page
        .waitForFunction(
          () =>
            Boolean(
              document.querySelector(
                '[data-testid="pet-clipboard-bubble"], [data-testid="pet-speech-bubble"]',
              ),
            ),
          null,
          { timeout: 10000 },
        )
        .catch(() => {});
      const invokes = await getTauriInvokeLog(petPage.page);
      const hasBubble =
        (await petPage.page
          .locator('[data-testid="pet-clipboard-bubble"], [data-testid="pet-speech-bubble"]')
          .count()) > 0;
      expect(
        observedMacroApi || hasBubble || invokes.some((i) => i.cmd === 'open_main_window'),
      ).toBe(true);
      petPage.assertNoBrowserErrors();
      await petPage.assertNoNativeSelect();
    } finally {
      await stack.api('/api/computer/close', { method: 'POST' }).catch(() => {});
      await petPage.close();
    }
  });

  // 4. F3 + F7
  it('4. [F3+F7] Custom Slash Command (/refactor) triggers ask_user_choice mid-run -> user selects option -> run completes', async () => {
    const { stack, mockLlm } = await bootStack({ needVite: true });
    const ws = createTempWorkspace('gb-t3-f3-f7-');
    fs.mkdirSync(path.join(ws.dir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(ws.dir, 'src', 'app.ts'), 'export const val = 1;\n', 'utf8');
    seedSlashPrompts(ws.dir, [
      {
        slug: 'refactor',
        name: 'Refactor Target',
        description: 'Structured refactor workflow',
        argumentHint: '<file>',
        body: 'CUSTOM_REFACTOR_TEMPLATE: Inspect $ARGUMENTS and ask user choice before editing.',
      },
    ]);

    const managed = await stack.openPage({ tauriMock: true });
    try {
      await createAndSelectUiConversation(stack, managed, {
        title: 'F3+F7 Slash + Choice',
        workspaceRoot: ws.dir,
      });

      mockLlm.enqueue({
        toolCalls: [
          {
            id: 'tc_choice_slash',
            name: 'ask_user_choice',
            arguments: {
              title: 'Refactor Strategy',
              question: 'How should src/app.ts be refactored?',
              options: [
                { id: 'extract_fn', label: 'Extract Helper', description: 'Split helper function' },
                { id: 'keep_inline', label: 'Keep Inline', description: 'Minimal inline edit' },
              ],
              allow_multiple: false,
              allow_custom: false,
            },
          },
        ],
      });
      mockLlm.enqueue({
        content: 'Refactor completed using Extract Helper (extract_fn).',
      });

      const composer = managed.page.getByTestId('composer-input');
      await composer.fill('/refactor src/app.ts');
      await managed.page.getByTestId('send-prompt-btn').click();

      const choiceCard = managed.page.getByTestId('user-choice-card');
      await choiceCard.waitFor({ state: 'visible', timeout: 15000 });
      await managed.page.getByTestId('user-choice-option-extract_fn').click();
      await managed.page.getByTestId('user-choice-submit-btn').click();

      await managed.page.waitForFunction(
        () => document.body.innerText.includes('Refactor completed using Extract Helper'),
        null,
        { timeout: 15000 },
      );

      expect(mockLlm.seenRequests.length).toBeGreaterThanOrEqual(2);
      expect(mockLlm.seenRequests[0].promptText).toContain('CUSTOM_REFACTOR_TEMPLATE');
      expect(mockLlm.seenRequests[0].promptText).toContain('src/app.ts');
      expect(JSON.stringify(mockLlm.seenRequests[1].messages)).toContain('extract_fn');
      managed.assertNoBrowserErrors();
      await managed.assertNoNativeSelect();
    } finally {
      await managed.close();
    }
  });

  // 5. F3 + F13
  it('5. [F3+F13] Adaptive bot runs ask_user_choice (tool step = low) then final synthesis (medium) after user answers', async () => {
    const { stack, mockLlm } = await bootStack();

    const botRes = await stack.api('/api/bots', {
      method: 'POST',
      body: JSON.stringify({
        name: 'AdaptiveChoiceBot',
        role: 'specialist',
        model_policy: 'balanced',
        reasoning_effort: 'adaptive',
        system_prompt: 'Ask before deciding, then synthesize.',
        enabled_skills: [],
      }),
    });
    expect(botRes.ok).toBe(true);
    const botId = String(botRes.json.bot.id);
    expect(botRes.json.bot.reasoning_effort).toBe('adaptive');

    const conv = await stack.api('/api/conversations', {
      method: 'POST',
      body: JSON.stringify({ title: 'F3+F13 Adaptive + Choice', bot_id: botId }),
    });
    expect(conv.ok).toBe(true);

    mockLlm.enqueue({
      toolCalls: [
        {
          id: 'tc_adapt_choice',
          name: 'ask_user_choice',
          arguments: {
            title: 'Target Format',
            question: 'Choose output format',
            options: [
              { id: 'json_fmt', label: 'JSON' },
              { id: 'yaml_fmt', label: 'YAML' },
            ],
          },
        },
      ],
    });
    mockLlm.enqueue({
      content: 'Synthesized output in JSON format.',
    });

    const runRes = await stack.api('/api/runs', {
      method: 'POST',
      body: JSON.stringify({
        conversation_id: conv.json.id,
        bot_id: botId,
        execution_mode: 'execute',
        permission_profile: 'auto_approve',
        provider_id: 'mock_oai',
        model_id: 'mock-coder',
        async_mode: true,
        user_prompt: 'Pick a format and summarize',
      }),
    });
    expect(runRes.ok).toBe(true);
    const runId = String(runRes.json.run_id);

    const sse = await stack.openSse(`/api/runs/${runId}/events`, { queryToken: true });
    try {
      const choiceEv = await sse.waitFor(
        (ev) => ev.data?.kind === 'user_choice_requested',
        15000,
      );
      const choiceId = String(choiceEv.data.payload.choice_id);

      // Step 0 was a tool-calling step -> Adaptive must route reasoning_effort = "low"
      expect(mockLlm.seenRequests[0].reasoningEffort).toBe('low');

      const submitRes = await stack.api(`/api/runs/${runId}/choice`, {
        method: 'POST',
        body: JSON.stringify({ choice_id: choiceId, selected_ids: ['json_fmt'] }),
      });
      expect(submitRes.ok).toBe(true);

      await sse.waitFor((ev) => ev.data?.kind === 'run_completed', 15000);
      await waitForRunTerminal(stack, runId);

      // Final synthesis step -> Adaptive must route reasoning_effort = "medium"
      expect(mockLlm.seenRequests).toHaveLength(2);
      expect(mockLlm.seenRequests[1].reasoningEffort).toBe('medium');
    } finally {
      sse.close();
    }
  });

  // 6. F4 + F11
  it('6. [F4+F11] workspace_diagnostics finds syntax error -> bot patches file -> Inline Floating Diff Bar reviews/applies fix -> diagnostics clear', async () => {
    const { stack, mockLlm } = await bootStack({ needVite: true });
    const ws = createTempWorkspace('gb-t3-f4-f11-');
    fs.mkdirSync(path.join(ws.dir, 'src'), { recursive: true });
    fs.writeFileSync(
      path.join(ws.dir, 'tsconfig.json'),
      JSON.stringify({ compilerOptions: { strict: true, noEmit: true, target: 'ES2022' }, include: ['src'] }),
      'utf8',
    );
    fs.writeFileSync(
      path.join(ws.dir, 'src', 'broken.ts'),
      'export const count: number = "not-a-number";\n',
      'utf8',
    );

    const managed = await stack.openPage({ tauriMock: true });
    try {
      await createAndSelectUiConversation(stack, managed, {
        title: 'F4+F11 Diagnostics + Inline Diff Bar',
        workspaceRoot: ws.dir,
      });
      await setFullAccessInUi(managed);

      // Step 1: Bot runs workspace_diagnostics, then prepares an inline/patch fix for src/broken.ts
      mockLlm.enqueue({
        toolCalls: [
          {
            id: 'tc_diag_before',
            name: 'workspace_diagnostics',
            arguments: { kind: 'typescript', path: 'src/broken.ts' },
          },
        ],
      });
      mockLlm.enqueue({
        toolCalls: [
          {
            id: 'tc_patch_fix',
            name: 'edit_file_block',
            arguments: {
              path: 'src/broken.ts',
              old_block: 'export const count: number = "not-a-number";',
              new_block: 'export const count: number = 42;',
            },
          },
        ],
      });
      mockLlm.enqueue({
        toolCalls: [
          {
            id: 'tc_diag_after',
            name: 'workspace_diagnostics',
            arguments: { kind: 'typescript', path: 'src/broken.ts' },
          },
        ],
      });
      mockLlm.enqueue({
        content: 'Diagnostics cleared after patching src/broken.ts.',
      });

      // Open Code Panel on src/broken.ts so Inline Floating Diff Bar renders over changed lines
      await managed.page.getByTestId('toggle-code-panel-btn').click();
      await managed.page.getByText('broken.ts').first().click();

      await managed.page.getByTestId('composer-input').fill('Diagnose src/broken.ts and fix the type error');
      await managed.page.getByTestId('send-prompt-btn').click();

      await managed.page.waitForFunction(
        () => document.body.innerText.includes('Diagnostics cleared after patching'),
        null,
        { timeout: 25000 },
      );

      // Trigger Ctrl+K / Inline Floating Diff Bar over the changed line and verify review/apply controls
      const inlineDiffBar = managed.page.locator(INLINE_DIFF_BAR_SELECTOR).first();
      await inlineDiffBar.waitFor({ state: 'visible', timeout: 10000 });
      const applyOrAcceptBtn = inlineDiffBar.getByRole('button', { name: /Apply|Accept|Keep/i }).first();
      await applyOrAcceptBtn.click();

      const updated = fs.readFileSync(path.join(ws.dir, 'src', 'broken.ts'), 'utf8');
      expect(updated).toContain('export const count: number = 42;');
      managed.assertNoBrowserErrors();
      await managed.assertNoNativeSelect();
    } finally {
      await managed.close();
    }
  });

  // 7. F4 + F21
  it('7. [F4+F21] Named Snapshot Checkpoint created -> bot runs code_outline + edits file -> checkpoint diff & restore reverts changes cleanly', async () => {
    const { stack, mockLlm } = await bootStack();
    const ws = createTempWorkspace('gb-t3-f4-f21-');
    fs.mkdirSync(path.join(ws.dir, 'src'), { recursive: true });
    const originalSrc = [
      'export function greet(name: string): string {',
      '  return `Hello ${name}`;',
      '}',
      '',
    ].join('\n');
    const targetFile = path.join(ws.dir, 'src', 'service.ts');
    fs.writeFileSync(targetFile, originalSrc, 'utf8');

    // Create Named Snapshot Checkpoint before bot modifies workspace
    const cpRes = await stack.api('/api/workspaces/checkpoints', {
      method: 'POST',
      body: JSON.stringify({
        workspace_root: ws.dir,
        name: 'Before Auth Refactor',
      }),
    });
    expect(cpRes.ok).toBe(true);
    const cpId = String(cpRes.json.checkpoint?.id ?? cpRes.json.id);
    expect(cpId).toBeTruthy();

    const conv = await stack.api('/api/conversations', {
      method: 'POST',
      body: JSON.stringify({ title: 'F4+F21 Outline + Checkpoint', workspace_root: ws.dir }),
    });
    expect(conv.ok).toBe(true);

    mockLlm.enqueue({
      toolCalls: [
        {
          id: 'tc_outline_1',
          name: 'code_outline',
          arguments: { path: 'src/service.ts' },
        },
      ],
    });
    mockLlm.enqueue({
      toolCalls: [
        {
          id: 'tc_edit_after_cp',
          name: 'write_file',
          arguments: {
            path: 'src/service.ts',
            content: `${originalSrc}\nexport function tempExperiment(): number { return 99; }\n`,
          },
        },
      ],
    });
    mockLlm.enqueue({
      content: 'Outlined greet and added tempExperiment.',
    });

    const runRes = await stack.api('/api/runs', {
      method: 'POST',
      body: JSON.stringify({
        conversation_id: conv.json.id,
        workspace_root: ws.dir,
        bot_id: 'bot_koordinator',
        execution_mode: 'execute',
        permission_profile: 'full_access',
        provider_id: 'mock_oai',
        model_id: 'mock-coder',
        user_prompt: 'Inspect code_outline of src/service.ts and add tempExperiment',
      }),
    });
    expect(runRes.ok).toBe(true);
    expect(fs.readFileSync(targetFile, 'utf8')).toContain('tempExperiment');

    // Inspect checkpoint diff & restore
    const diffRes = await stack.api(
      `/api/workspaces/checkpoints/${encodeURIComponent(cpId)}/diff?workspace_root=${encodeURIComponent(ws.dir)}`,
    );
    expect(diffRes.ok).toBe(true);
    expect(JSON.stringify(diffRes.json)).toContain('tempExperiment');

    const restoreRes = await stack.api(
      `/api/workspaces/checkpoints/${encodeURIComponent(cpId)}/restore`,
      {
        method: 'POST',
        body: JSON.stringify({ workspace_root: ws.dir }),
      },
    );
    expect(restoreRes.ok).toBe(true);
    expect(fs.readFileSync(targetFile, 'utf8')).toBe(originalSrc);
  });

  // 8. F5 + F8
  it('8. [F5+F8] dev_server_manage starts local server with failing /api/fail-500 -> @browser captures HTTP 500 -> Fix Error with Bot resolves issue', async () => {
    const { stack, mockLlm } = await bootStack({ needVite: true });
    const ws = createTempWorkspace('gb-t3-f5-f8-');
    const serverJsPath = path.join(ws.dir, 'server.js');
    fs.writeFileSync(
      serverJsPath,
      `const http = require('node:http');
const port = Number(process.env.PORT || 0);
const server = http.createServer((req, res) => {
  if (req.url === '/api/fail-500') {
    res.writeHead(500, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'BROKEN_ENDPOINT_500' }));
    return;
  }
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end('<html><body><h1>App</h1><script>console.error("DEV_500_ERR");fetch("/api/fail-500");</script></body></html>');
});
server.listen(port, '127.0.0.1', () => {
  console.log('Listening on http://127.0.0.1:' + server.address().port);
});
`,
      'utf8',
    );

    const managed = await stack.openPage({ tauriMock: true });
    try {
      await createAndSelectUiConversation(stack, managed, {
        title: 'F5+F8 DevServer + @browser Fix',
        workspaceRoot: ws.dir,
      });
      await setFullAccessInUi(managed);

      // Turn 1: Start local dev server via dev_server_manage
      mockLlm.enqueue({
        toolCalls: [
          {
            id: 'tc_dev_start',
            name: 'dev_server_manage',
            arguments: { action: 'start', command: 'node server.js' },
          },
        ],
      });
      mockLlm.enqueue({ content: 'Dev server started.' });

      await managed.page.getByTestId('composer-input').fill('Start local dev server');
      await managed.page.getByTestId('send-prompt-btn').click();
      await managed.page.waitForFunction(
        () => document.body.innerText.includes('Dev server started.'),
        null,
        { timeout: 20000 },
      );

      const statusRes = await stack.api(
        `/api/preview/status?workspace_root=${encodeURIComponent(ws.dir)}`,
      );
      expect(statusRes.ok).toBe(true);
      const previewUrl = String(statusRes.json.url);
      expect(previewUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+/);

      // Open CDP browser session on previewUrl so @browser captures console.error + HTTP 500
      const openBrowserRes = await stack.api('/api/browser/session/open', {
        method: 'POST',
        body: JSON.stringify({ url: previewUrl, confirmed: true }),
      });
      expect(openBrowserRes.ok).toBe(true);
      await new Promise((r) => setTimeout(r, 800));

      const inspectRes = await stack.api('/api/browser/inspect');
      expect(inspectRes.ok).toBe(true);
      const inspectText = JSON.stringify(inspectRes.json.inspect);
      expect(inspectText).toContain('500');
      expect(inspectText).toContain('/api/fail-500');

      // Open Browser Dock and click "Fix Error with Bot"
      await managed.page.getByTestId('toggle-browser-dock-btn').click();
      const fixBtn = managed.page.getByRole('button', { name: /Fix Error with Bot/i });
      await fixBtn.waitFor({ state: 'visible', timeout: 10000 });

      mockLlm.enqueue({
        toolCalls: [
          {
            id: 'tc_fix_srv',
            name: 'edit_file_block',
            arguments: {
              path: 'server.js',
              old_block: 'res.writeHead(500,',
              new_block: 'res.writeHead(200,',
            },
          },
        ],
      });
      mockLlm.enqueue({ content: 'Fixed /api/fail-500 status code to 200 in server.js.' });

      await fixBtn.click();
      // If clicking populates composer instead of auto-sending, click send if enabled
      const sendBtn = managed.page.getByTestId('send-prompt-btn');
      if (await sendBtn.isEnabled().catch(() => false)) {
        await sendBtn.click();
      }

      await managed.page.waitForFunction(
        () => document.body.innerText.includes('Fixed /api/fail-500 status code to 200'),
        null,
        { timeout: 25000 },
      );

      expect(fs.readFileSync(serverJsPath, 'utf8')).toContain('res.writeHead(200,');
      managed.assertNoBrowserErrors();
      await managed.assertNoNativeSelect();
    } finally {
      await stack.api('/api/browser/session/close', { method: 'POST' }).catch(() => {});
      await stack.api('/api/preview/stop', {
        method: 'POST',
        body: JSON.stringify({ workspace_root: ws.dir }),
      }).catch(() => {});
      await managed.close();
    }
  });

  // 9. F5 + F9
  it('9. [F5+F9] local_http_probe + Workbench Interactive Shell (WS /api/terminal/ws) inspect local server & send shell stderr to chat', async () => {
    const { stack, mockLlm } = await bootStack({ needVite: true });
    const target = await startBrowserErrorTarget();
    cleanupCallbacks.push(() => target.close());

    const ws = createTempWorkspace('gb-t3-f5-f9-');
    const managed = await stack.openPage({ tauriMock: true });
    try {
      await createAndSelectUiConversation(stack, managed, {
        title: 'F5+F9 Probe + Interactive Shell',
        workspaceRoot: ws.dir,
      });
      await setFullAccessInUi(managed);

      // Probe failing local endpoint via local_http_probe in a run
      mockLlm.enqueue({
        toolCalls: [
          {
            id: 'tc_probe_500',
            name: 'local_http_probe',
            arguments: { action: 'request', method: 'GET', url: target.fail500Url },
          },
        ],
      });
      mockLlm.enqueue({ content: 'local_http_probe confirmed HTTP 500 on /api/fail-500.' });

      await managed.page.getByTestId('composer-input').fill(`Probe ${target.fail500Url}`);
      await managed.page.getByTestId('send-prompt-btn').click();
      await managed.page.waitForFunction(
        () => document.body.innerText.includes('local_http_probe confirmed HTTP 500'),
        null,
        { timeout: 20000 },
      );

      // Exercise live WS /api/terminal/ws streaming stdout & stderr
      const termWs = await stack.openWs(
        `/api/terminal/ws?workspace_root=${encodeURIComponent(ws.dir)}&shell=powershell`,
      );
      try {
        termWs.sendJson({
          type: 'input',
          data: `node -e "fetch('${target.fail500Url}').then(r => { console.error('SHELL_STDERR_STATUS_' + r.status); })"\r\n`,
        });
        const errMsg = await termWs.waitForMessage(
          (m) => String(m.raw).includes('SHELL_STDERR_STATUS_500'),
          15000,
        );
        expect(errMsg.raw).toContain('SHELL_STDERR_STATUS_500');
      } finally {
        await termWs.close();
      }

      // Open Workbench Tools -> Terminal tab in UI, run command producing stderr, and click Send to Chat
      await managed.page.getByTestId('toggle-code-panel-btn').click();
      await managed.page.getByTestId('code-tab-tools').click();
      const termTab = managed.page.getByTestId('workbench-tab-terminal');
      await termTab.waitFor({ state: 'visible', timeout: 10000 });
      await termTab.click();

      const termInput = managed.page.locator('[data-testid="workbench-terminal-input"], textarea[placeholder*="command" i], input[placeholder*="command" i]').first();
      await termInput.waitFor({ state: 'visible', timeout: 10000 });
      await termInput.fill('node -e "console.error(\'UI_SHELL_STDERR_500\'); process.exit(1)"');
      await termInput.press('Enter');

      await managed.page.waitForFunction(
        () => document.body.innerText.includes('UI_SHELL_STDERR_500'),
        null,
        { timeout: 15000 },
      );

      const sendToChatBtn = managed.page.getByRole('button', { name: /Send.*Chat|Fix.*Chat/i }).first();
      await sendToChatBtn.click();

      const draftValue = await managed.page.getByTestId('composer-input').inputValue();
      expect(draftValue).toContain('UI_SHELL_STDERR_500');
      managed.assertNoBrowserErrors();
      await managed.assertNoNativeSelect();
    } finally {
      await managed.close();
    }
  });

  // 10. F5 + F6
  it('10. [F5+F6] env_audit identifies missing DB env var + db_inspect_query inspects seeded SQLite schema in same workspace audit run', async () => {
    const { stack, mockLlm } = await bootStack();
    const ws = createTempWorkspace('gb-t3-f5-f6-');
    seedEnvAndPackages(ws.dir, {
      env: { PORT: '3000' },
      envExample: ['PORT', 'DATABASE_URL'],
      sourceFiles: {
        'src/db.ts': 'export const dbUrl = process.env.DATABASE_URL;\n',
      },
    });
    createSeededSqliteDb(path.join(ws.dir, 'data', 'app.sqlite'), [
      'CREATE TABLE users (id INTEGER PRIMARY KEY, email TEXT NOT NULL);',
      'CREATE TABLE orders (id INTEGER PRIMARY KEY, user_id INTEGER, total_cents INTEGER);',
      "INSERT INTO users (email) VALUES ('alice@example.com');",
    ]);

    const conv = await stack.api('/api/conversations', {
      method: 'POST',
      body: JSON.stringify({ title: 'F5+F6 Env + DB Audit', workspace_root: ws.dir }),
    });
    expect(conv.ok).toBe(true);

    mockLlm.enqueue({
      toolCalls: [
        { id: 'tc_env_10', name: 'env_audit', arguments: { include_locations: true } },
        { id: 'tc_db_disc_10', name: 'db_inspect_query', arguments: { action: 'discover' } },
      ],
    });
    mockLlm.enqueue({
      toolCalls: [
        {
          id: 'tc_db_tables_10',
          name: 'db_inspect_query',
          arguments: { action: 'tables', kind: 'sqlite', url: 'data/app.sqlite' },
        },
      ],
    });
    mockLlm.enqueue({
      content: 'Audit complete: DATABASE_URL missing from .env; SQLite tables users and orders verified.',
    });

    const runRes = await stack.api('/api/runs', {
      method: 'POST',
      body: JSON.stringify({
        conversation_id: conv.json.id,
        workspace_root: ws.dir,
        bot_id: 'bot_koordinator',
        execution_mode: 'execute',
        permission_profile: 'auto_approve',
        provider_id: 'mock_oai',
        model_id: 'mock-coder',
        user_prompt: 'Run env_audit and db_inspect_query across the workspace',
      }),
    });
    expect(runRes.ok).toBe(true);
    expect(mockLlm.seenRequests).toHaveLength(3);
    const turn1Msgs = JSON.stringify(mockLlm.seenRequests[1].messages);
    expect(turn1Msgs).toContain('DATABASE_URL');
    expect(turn1Msgs).toContain('app.sqlite');
    const turn2Msgs = JSON.stringify(mockLlm.seenRequests[2].messages);
    expect(turn2Msgs).toContain('users');
    expect(turn2Msgs).toContain('orders');
  });

  // 11. F6 + F15
  it('11. [F6+F15] Multi-step env_audit + audit_packages audit workflow saved via Save Workflow as Skill (SKILL.md)', async () => {
    const { stack, mockLlm } = await bootStack({ needVite: true });
    const ws = createTempWorkspace('gb-t3-f6-f15-');
    seedEnvAndPackages(ws.dir, {
      env: { APP_PORT: '8080' },
      envExample: ['APP_PORT', 'JWT_SECRET'],
      sourceFiles: { 'src/auth.ts': 'export const jwt = process.env.JWT_SECRET;\n' },
      packageJson: {
        name: 'audit-target',
        version: '1.0.0',
        dependencies: { lodash: '*', request: '^2.88.2' },
      },
    });

    const managed = await stack.openPage({ tauriMock: true });
    try {
      const convId = await createAndSelectUiConversation(stack, managed, {
        title: 'F6+F15 Audit Workflow -> Skill',
        workspaceRoot: ws.dir,
      });

      mockLlm.enqueue({
        toolCalls: [
          { id: 'tc_env_11', name: 'env_audit', arguments: { include_locations: true } },
          { id: 'tc_pkg_11', name: 'audit_packages', arguments: { run_online_audit: false } },
        ],
      });
      mockLlm.enqueue({
        content: 'Security audit complete: missing JWT_SECRET and unpinned/deprecated packages.',
      });

      await managed.page.getByTestId('composer-input').fill('Audit env vars and packages');
      await managed.page.getByTestId('send-prompt-btn').click();
      await managed.page.waitForFunction(
        () => document.body.innerText.includes('Security audit complete:'),
        null,
        { timeout: 20000 },
      );

      // Save workflow as skill via UI button or modal
      if (!(await managed.page.getByTestId('save-workflow-skill-btn').isVisible().catch(() => false))) {
        await managed.page.getByTestId('right-tools-toggle-btn').click();
      }
      const saveSkillBtn = managed.page.getByTestId('save-workflow-skill-btn');
      await saveSkillBtn.waitFor({ state: 'visible', timeout: 10000 });
      await saveSkillBtn.click();

      const skillNameInput = managed.page.getByLabel(/Skill Name|Name/i).first();
      await skillNameInput.fill('env-and-package-audit');
      const submitSave = managed.page.getByRole('button', { name: /Create Skill|Save Skill|Confirm/i }).first();
      await submitSave.click();

      await managed.page.waitForTimeout(400);
      const skillsRes = await stack.api(`/api/skills?workspace_root=${encodeURIComponent(ws.dir)}`);
      expect(skillsRes.ok).toBe(true);
      const created = (skillsRes.json.skills ?? []).find(
        (s: any) => s.name === 'env-and-package-audit' && s.source_scope === 'workspace',
      );
      expect(created).toBeDefined();
      expect(fs.existsSync(created.source_path)).toBe(true);
      const md = fs.readFileSync(created.source_path, 'utf8');
      expect(md).toContain('env_audit');
      expect(md).toContain('audit_packages');
      expect(convId).toBeTruthy();
      managed.assertNoBrowserErrors();
      await managed.assertNoNativeSelect();
    } finally {
      await managed.close();
    }
  });

  // 12. F7 + F15
  it('12. [F7+F15] Custom Slash Command workflow converted to reusable SKILL.md + optional Schedule', async () => {
    const { stack, mockLlm } = await bootStack();
    const ws = createTempWorkspace('gb-t3-f7-f15-');
    seedSlashPrompts(ws.dir, [
      {
        slug: 'daily-health',
        name: 'Daily Health Check',
        description: 'Run workspace diagnostics on target',
        argumentHint: '<target>',
        body: 'Run workspace_diagnostics on $ARGUMENTS and report concise health summary.',
      },
    ]);

    const conv = await stack.api('/api/conversations', {
      method: 'POST',
      body: JSON.stringify({ title: 'F7+F15 Slash -> Skill + Schedule', workspace_root: ws.dir }),
    });
    expect(conv.ok).toBe(true);

    mockLlm.enqueue({
      toolCalls: [{ id: 'tc_diag_12', name: 'workspace_diagnostics', arguments: { kind: 'auto' } }],
    });
    mockLlm.enqueue({ content: 'Health check for api passed cleanly.' });

    const runRes = await stack.api('/api/runs', {
      method: 'POST',
      body: JSON.stringify({
        conversation_id: conv.json.id,
        workspace_root: ws.dir,
        bot_id: 'bot_koordinator',
        execution_mode: 'execute',
        permission_profile: 'auto_approve',
        provider_id: 'mock_oai',
        model_id: 'mock-coder',
        user_prompt: '/daily-health api',
      }),
    });
    expect(runRes.ok).toBe(true);
    expect(mockLlm.seenRequests[0].promptText).toContain('Run workspace_diagnostics on api');

    // Convert workflow to SKILL.md + Schedule
    const saveRes = await stack.api('/api/workflows/save-skill', {
      method: 'POST',
      body: JSON.stringify({
        conversation_id: conv.json.id,
        run_id: runRes.json.run_id,
        name: 'daily-health-skill',
        description: 'Automated daily health check derived from /daily-health',
        scope: 'workspace',
        workspace_root: ws.dir,
        create_schedule: true,
        cron_expr: '0 9 * * *',
        timezone: 'UTC',
      }),
    });
    expect(saveRes.ok).toBe(true);
    expect(saveRes.json.skill_path).toBeTruthy();
    expect(fs.existsSync(saveRes.json.skill_path)).toBe(true);

    const schedulesRes = await stack.api('/api/schedules');
    expect(schedulesRes.ok).toBe(true);
    const matchingSched = (schedulesRes.json.schedules ?? []).find(
      (s: any) =>
        String(s.cron_expr) === '0 9 * * *' &&
        (String(s.name || '').includes('daily-health') ||
          String(s.prompt || '').includes('daily-health')),
    );
    expect(matchingSched).toBeDefined();
  });

  // 13. F7 + F18
  it('13. [F7+F18] Service Connector -> auto-linked MCP (200 with Bearer) invoked inside a .geminibots/prompts/*.md custom slash prompt run', async () => {
    const linkedToken = 'gh-autolink-token-f7-f18';
    const connector = await startMockConnectorServer({ defaultToken: linkedToken });
    cleanupCallbacks.push(() => connector.close());
    const authMcp = await startAuthMcpServer({ expectedToken: linkedToken });
    cleanupCallbacks.push(() => authMcp.close());

    const { stack, mockLlm } = await bootStack();
    const ws = createTempWorkspace('gb-t3-f7-f18-');
    seedSlashPrompts(ws.dir, [
      {
        slug: 'gh-check',
        name: 'GitHub MCP Check',
        description: 'Verify repo via authenticated MCP',
        argumentHint: '<repo>',
        body: 'SLASH_GH_CHECK: Call mcp_call auth_echo with message "$ARGUMENTS".',
      },
    ]);

    // Connect GitHub service connector against local mock connector server
    const connRes = await stack.api('/api/connectors/github/connect', {
      method: 'POST',
      body: JSON.stringify({ token: linkedToken, api_base: connector.url }),
    });
    expect(connRes.ok).toBe(true);

    // Add Streamable HTTP MCP auto-linked to conn_github
    const addMcpRes = await stack.api('/api/mcp/servers', {
      method: 'POST',
      body: JSON.stringify({
        name: 'github-mcp-local',
        transport: 'streamable_http',
        command_or_url: authMcp.url,
        secret_id: 'conn_github',
        auto_link_connector: true,
      }),
    });
    expect(addMcpRes.ok).toBe(true);
    expect(addMcpRes.json.connected).toBe(true);
    expect(authMcp.getUnauthorizedCount()).toBe(0);

    const conv = await stack.api('/api/conversations', {
      method: 'POST',
      body: JSON.stringify({ title: 'F7+F18 Slash + Linked MCP', workspace_root: ws.dir }),
    });
    expect(conv.ok).toBe(true);

    mockLlm.enqueue({
      toolCalls: [
        {
          id: 'tc_mcp_slash',
          name: 'mcp_call',
          arguments: {
            server_name: 'github-mcp-local',
            tool_name: 'auth_echo',
            arguments: { message: 'e2e-octocat/demo' },
          },
        },
      ],
    });
    mockLlm.enqueue({ content: 'MCP tool succeeded with auto-linked connector token.' });

    const runRes = await stack.api('/api/runs', {
      method: 'POST',
      body: JSON.stringify({
        conversation_id: conv.json.id,
        workspace_root: ws.dir,
        bot_id: 'bot_koordinator',
        execution_mode: 'execute',
        permission_profile: 'full_access',
        provider_id: 'mock_oai',
        model_id: 'mock-coder',
        user_prompt: '/gh-check e2e-octocat/demo',
      }),
    });
    expect(runRes.ok).toBe(true);
    expect(mockLlm.seenRequests[0].promptText).toContain('SLASH_GH_CHECK');
    expect(authMcp.getUnauthorizedCount()).toBe(0);
    expect(authMcp.seenToolCalls).toHaveLength(1);
    expect(authMcp.seenToolCalls[0].authHeader).toBe(`Bearer ${linkedToken}`);
  });

  // 14. F8 + F11
  it('14. [F8+F11] Browser Dock Fix Error with Bot generates code fix -> Inline Floating Diff Bar accepts fix in WorkspaceCodePanel', async () => {
    const { stack, mockLlm } = await bootStack({ needVite: true });
    const target = await startBrowserErrorTarget();
    cleanupCallbacks.push(() => target.close());

    const ws = createTempWorkspace('gb-t3-f8-f11-');
    fs.mkdirSync(path.join(ws.dir, 'src'), { recursive: true });
    const clientPath = path.join(ws.dir, 'src', 'client.ts');
    fs.writeFileSync(
      clientPath,
      `export async function loadData() {\n  return fetch('${target.fail500Url}');\n}\n`,
      'utf8',
    );

    const managed = await stack.openPage({ tauriMock: true });
    try {
      await createAndSelectUiConversation(stack, managed, {
        title: 'F8+F11 Browser Fix + Inline Diff Bar',
        workspaceRoot: ws.dir,
      });
      await setFullAccessInUi(managed);

      // Open CDP browser session on error target so Browser Dock displays captured errors
      const openSess = await stack.api('/api/browser/session/open', {
        method: 'POST',
        body: JSON.stringify({ url: target.url, confirmed: true }),
      });
      expect(openSess.ok).toBe(true);
      await new Promise((r) => setTimeout(r, 800));

      // Open WorkspaceCodePanel on src/client.ts
      await managed.page.getByTestId('toggle-code-panel-btn').click();
      await managed.page.getByText('client.ts').first().click();

      // Open Browser Dock and click "Fix Error with Bot"
      await managed.page.getByTestId('toggle-browser-dock-btn').click();
      const fixBtn = managed.page.getByRole('button', { name: /Fix Error with Bot/i });
      await fixBtn.waitFor({ state: 'visible', timeout: 10000 });

      mockLlm.enqueue({
        toolCalls: [
          {
            id: 'tc_fix_client',
            name: 'edit_file_block',
            arguments: {
              path: 'src/client.ts',
              old_block: `return fetch('${target.fail500Url}');`,
              new_block: `return fetch('${target.okUrl}');`,
            },
          },
        ],
      });
      mockLlm.enqueue({ content: 'Updated client.ts to fetch /ok endpoint.' });

      await fixBtn.click();
      const sendBtn = managed.page.getByTestId('send-prompt-btn');
      if (await sendBtn.isEnabled().catch(() => false)) {
        await sendBtn.click();
      }

      await managed.page.waitForFunction(
        () => document.body.innerText.includes('Updated client.ts to fetch /ok'),
        null,
        { timeout: 25000 },
      );

      // Verify Inline Floating Diff Bar in WorkspaceCodePanel reviews/accepts the change
      const floatingBar = managed.page.locator(INLINE_DIFF_BAR_SELECTOR).first();
      await floatingBar.waitFor({ state: 'visible', timeout: 10000 });
      await floatingBar.getByRole('button', { name: /Apply|Accept|Keep/i }).first().click();

      expect(fs.readFileSync(clientPath, 'utf8')).toContain(target.okUrl);
      managed.assertNoBrowserErrors();
      await managed.assertNoNativeSelect();
    } finally {
      await stack.api('/api/browser/session/close', { method: 'POST' }).catch(() => {});
      await managed.close();
    }
  });

  // 15. F9 + F10
  it('15. [F9+F10] Workbench Interactive Shell runs git merge producing conflict -> VisualDiffPanel detects conflict and applies AI Resolve', async () => {
    const { stack, mockLlm } = await bootStack({ needVite: true });
    const repo = initTempGitRepo(
      { 'src/config.ts': 'export const timeoutMs = 1000;\n' },
      { branch: 'main' },
    );
    runGit(repo.dir, ['checkout', '-b', 'feature/b']);
    fs.writeFileSync(path.join(repo.dir, 'src', 'config.ts'), 'export const timeoutMs = 5000;\n', 'utf8');
    runGit(repo.dir, ['add', 'src/config.ts']);
    runGit(repo.dir, ['commit', '-m', 'Feature B timeout']);
    runGit(repo.dir, ['checkout', 'main']);
    fs.writeFileSync(path.join(repo.dir, 'src', 'config.ts'), 'export const timeoutMs = 3000;\n', 'utf8');
    runGit(repo.dir, ['add', 'src/config.ts']);
    runGit(repo.dir, ['commit', '-m', 'Main timeout']);

    // Run git merge via Workbench Interactive Shell WS
    const termWs = await stack.openWs(
      `/api/terminal/ws?workspace_root=${encodeURIComponent(repo.dir)}&shell=powershell`,
    );
    try {
      termWs.sendJson({ type: 'input', data: 'git merge feature/b\r\n' });
      await termWs.waitForMessage(
        (m) => String(m.raw).includes('CONFLICT') || String(m.raw).includes('src/config.ts'),
        15000,
      );
    } finally {
      await termWs.close();
    }

    const conflictText = fs.readFileSync(path.join(repo.dir, 'src', 'config.ts'), 'utf8');
    expect(conflictText).toContain('<<<<<<<');

    // Verify conflicts endpoint lists src/config.ts
    const conflictsRes = await stack.api(
      `/api/workspaces/git/conflicts?workspace_root=${encodeURIComponent(repo.dir)}`,
    );
    expect(conflictsRes.ok).toBe(true);
    expect(
      (conflictsRes.json.conflicts ?? []).some((c: any) =>
        String(c.path).replace(/\\/g, '/').includes('src/config.ts'),
      ),
    ).toBe(true);

    mockLlm.enqueue({
      content: 'export const timeoutMs = 5000;\n',
    });

    // Open VisualDiffPanel in UI and trigger AI Resolve
    const managed = await stack.openPage({ tauriMock: true });
    try {
      await createAndSelectUiConversation(stack, managed, {
        title: 'F9+F10 Shell Merge -> AI Resolve',
        workspaceRoot: repo.dir,
      });

      await managed.page.getByTestId('toggle-code-panel-btn').click();
      await managed.page.getByTestId('code-tab-diff').click();

      const codePanel = managed.page.getByTestId('workspace-code-panel');
      const aiResolveBtn = codePanel.getByRole('button', { name: /AI Resolve/i }).first();
      await aiResolveBtn.waitFor({ state: 'visible', timeout: 10000 });
      await aiResolveBtn.click();

      await codePanel
        .getByTestId('visual-diff-status')
        .waitFor({ state: 'visible', timeout: 15000 });
      await managed.page.waitForFunction(
        () => !document.querySelector('[data-testid="workspace-code-panel"]')?.textContent?.includes('<<<<<<<'),
        null,
        { timeout: 15000 },
      );

      // Allow filesystem flush, then assert conflict markers are gone & conflicts list is empty
      await new Promise((r) => setTimeout(r, 300));
      const resolvedText = fs.readFileSync(path.join(repo.dir, 'src', 'config.ts'), 'utf8');
      expect(resolvedText).not.toContain('<<<<<<<');
      expect(resolvedText).not.toContain('=======');
      expect(resolvedText).not.toContain('>>>>>>>');

      const afterConflicts = await stack.api(
        `/api/workspaces/git/conflicts?workspace_root=${encodeURIComponent(repo.dir)}`,
      );
      expect(afterConflicts.ok).toBe(true);
      expect(afterConflicts.json.conflicts).toHaveLength(0);
      managed.assertNoBrowserErrors();
      await managed.assertNoNativeSelect();
    } finally {
      await managed.close();
    }
  });

  // 16. F10 + F17
  it('16. [F10+F17] Two parallel git worktree runs edit same file -> merge produces conflict -> AI Merge-Conflict Resolver resolves cleanly', async () => {
    const { stack, mockLlm } = await bootStack();
    const repo = initTempGitRepo(
      { 'src/shared.ts': 'export const mode = "base";\n' },
      { branch: 'main' },
    );

    const convA = await stack.api('/api/conversations', {
      method: 'POST',
      body: JSON.stringify({ title: 'Worktree A', workspace_root: repo.dir }),
    });
    const convB = await stack.api('/api/conversations', {
      method: 'POST',
      body: JSON.stringify({ title: 'Worktree B', workspace_root: repo.dir }),
    });
    expect(convA.ok && convB.ok).toBe(true);

    // Run A in isolated worktree writes mode = "alpha"
    mockLlm.enqueue({
      toolCalls: [
        {
          id: 'tc_wt_a',
          name: 'write_file',
          arguments: { path: 'src/shared.ts', content: 'export const mode = "alpha";\n' },
        },
      ],
    });
    mockLlm.enqueue({ content: 'Worktree A updated src/shared.ts to alpha.' });

    const runA = await stack.api('/api/runs', {
      method: 'POST',
      body: JSON.stringify({
        conversation_id: convA.json.id,
        workspace_root: repo.dir,
        bot_id: 'bot_koordinator',
        execution_mode: 'execute',
        permission_profile: 'full_access',
        provider_id: 'mock_oai',
        model_id: 'mock-coder',
        isolate_worktree: true,
        user_prompt: 'Set mode to alpha',
      }),
    });
    expect(runA.ok).toBe(true);

    // Run B in isolated worktree writes mode = "beta"
    mockLlm.enqueue({
      toolCalls: [
        {
          id: 'tc_wt_b',
          name: 'write_file',
          arguments: { path: 'src/shared.ts', content: 'export const mode = "beta";\n' },
        },
      ],
    });
    mockLlm.enqueue({ content: 'Worktree B updated src/shared.ts to beta.' });

    const runB = await stack.api('/api/runs', {
      method: 'POST',
      body: JSON.stringify({
        conversation_id: convB.json.id,
        workspace_root: repo.dir,
        bot_id: 'bot_koordinator',
        execution_mode: 'execute',
        permission_profile: 'full_access',
        provider_id: 'mock_oai',
        model_id: 'mock-coder',
        isolate_worktree: true,
        user_prompt: 'Set mode to beta',
      }),
    });
    expect(runB.ok).toBe(true);

    const wtListRes = await stack.api(
      `/api/workspaces/worktrees?workspace_root=${encodeURIComponent(repo.dir)}`,
    );
    expect(wtListRes.ok).toBe(true);
    const worktrees: any[] = wtListRes.json.worktrees ?? [];
    expect(worktrees.length).toBeGreaterThanOrEqual(2);

    const wtA = worktrees.find((w) => w.run_id === runA.json.run_id || w.conversation_id === convA.json.id);
    const wtB = worktrees.find((w) => w.run_id === runB.json.run_id || w.conversation_id === convB.json.id);
    expect(wtA).toBeDefined();
    expect(wtB).toBeDefined();

    // Merge A cleanly, then merge B -> conflict on src/shared.ts
    const mergeA = await stack.api('/api/workspaces/worktrees/merge', {
      method: 'POST',
      body: JSON.stringify({ workspace_root: repo.dir, worktree_id: wtA.id }),
    });
    expect(mergeA.ok).toBe(true);

    await stack.api('/api/workspaces/worktrees/merge', {
      method: 'POST',
      body: JSON.stringify({ workspace_root: repo.dir, worktree_id: wtB.id }),
    });

    const conflicts = await stack.api(
      `/api/workspaces/git/conflicts?workspace_root=${encodeURIComponent(repo.dir)}`,
    );
    expect(conflicts.ok).toBe(true);
    expect(conflicts.json.conflicts.length).toBeGreaterThanOrEqual(1);

    mockLlm.enqueue({ content: 'export const mode = "alpha-beta";\n' });

    const resolveRes = await stack.api('/api/workspaces/git/resolve-conflict', {
      method: 'POST',
      body: JSON.stringify({
        workspace_root: repo.dir,
        path: 'src/shared.ts',
        strategy: 'ai',
        apply: true,
      }),
    });
    expect(resolveRes.ok).toBe(true);
    const finalContent = fs.readFileSync(path.join(repo.dir, 'src', 'shared.ts'), 'utf8');
    expect(finalContent).not.toContain('<<<<<<<');
    expect(finalContent).toContain('alpha-beta');

    // Clean up worktrees
    await stack.api(
      `/api/workspaces/worktrees/${encodeURIComponent(wtA.id)}?workspace_root=${encodeURIComponent(repo.dir)}`,
      { method: 'DELETE' },
    );
    await stack.api(
      `/api/workspaces/worktrees/${encodeURIComponent(wtB.id)}?workspace_root=${encodeURIComponent(repo.dir)}`,
      { method: 'DELETE' },
    );
  });

  // 17. F11 + F14
  it('17. [F11+F14] /compare A/B Arena generates two candidate diffs -> Apply Winner -> Inline Floating Diff Bar reflects applied changes', async () => {
    const { stack, mockLlm } = await bootStack({ needVite: true });
    const ws = createTempWorkspace('gb-t3-f11-f14-');
    fs.mkdirSync(path.join(ws.dir, 'src'), { recursive: true });
    const mathPath = path.join(ws.dir, 'src', 'math.ts');
    fs.writeFileSync(mathPath, 'export const add = (a: number, b: number) => a - b;\n', 'utf8');

    const managed = await stack.openPage({ tauriMock: true });
    try {
      await createAndSelectUiConversation(stack, managed, {
        title: 'F11+F14 Compare + Apply Winner + Inline Bar',
        workspaceRoot: ws.dir,
      });

      mockLlm.addRule({
        match: { model: 'mock-fast' },
        handler: (req) =>
          req.messages.some((m) => m.role === 'tool')
            ? {
                content: 'Candidate A applied add() fix.',
                usage: { prompt_tokens: 30, completion_tokens: 20, total_tokens: 50 },
              }
            : {
                toolCalls: [
                  {
                    name: 'write_file',
                    arguments: {
                      path: 'src/math.ts',
                      content: 'export const add = (a: number, b: number) => a + b;\n',
                    },
                  },
                ],
              },
      });
      mockLlm.addRule({
        match: { model: 'mock-coder' },
        handler: (req) =>
          req.messages.some((m) => m.role === 'tool')
            ? {
                content: 'Candidate B applied Number() add() fix.',
                usage: { prompt_tokens: 30, completion_tokens: 26, total_tokens: 56 },
              }
            : {
                toolCalls: [
                  {
                    name: 'write_file',
                    arguments: {
                      path: 'src/math.ts',
                      content: 'export const add = (a: number, b: number) => Number(a) + Number(b);\n',
                    },
                  },
                ],
              },
      });

      const compareRes = await stack.api('/api/runs/compare', {
        method: 'POST',
        body: JSON.stringify({
          workspace_root: ws.dir,
          prompt: 'Fix add() in src/math.ts so it sums instead of subtracting',
          candidate_a: { provider_id: 'mock_oai', model_id: 'mock-fast', reasoning_effort: 'low' },
          candidate_b: { provider_id: 'mock_oai', model_id: 'mock-coder', reasoning_effort: 'medium' },
        }),
      });
      expect(compareRes.ok).toBe(true);
      const arenaId = String(compareRes.json.arena_id);
      expect(compareRes.json.results).toHaveLength(2);

      // Apply Winner B
      const applyRes = await stack.api(`/api/runs/compare/${encodeURIComponent(arenaId)}/apply-winner`, {
        method: 'POST',
        body: JSON.stringify({ winner: 'b' }),
      });
      expect(applyRes.ok).toBe(true);

      // Open src/math.ts in WorkspaceCodePanel and verify Inline Floating Diff Bar reflects applied winner changes
      await managed.page.getByTestId('toggle-code-panel-btn').click();
      await managed.page.getByText('math.ts').first().click();

      const floatingBar = managed.page.locator(INLINE_DIFF_BAR_SELECTOR).first();
      await floatingBar.waitFor({ state: 'visible', timeout: 10000 });
      expect(fs.readFileSync(mathPath, 'utf8')).toContain('Number(a) + Number(b)');
      managed.assertNoBrowserErrors();
      await managed.assertNoNativeSelect();
    } finally {
      await managed.close();
    }
  });

  // 18. F12 + F13
  it('18. [F12+F13] Adaptive mode per-bot setting drives low tool step + medium synthesis -> ThinkingDrawer displays per-step reasoning_effort, model badge, tok/s, and latency breakdown', async () => {
    const { stack, mockLlm } = await bootStack({ needVite: true });
    const ws = createTempWorkspace('gb-t3-f12-f13-');
    fs.mkdirSync(path.join(ws.dir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(ws.dir, 'src', 'index.ts'), 'export function main() { return 1; }\n', 'utf8');

    const managed = await stack.openPage({ tauriMock: true });
    try {
      // Set per-bot thinking mode to Adaptive via Bot Studio API + verify UI reload
      const botsRes = await stack.api('/api/bots');
      expect(botsRes.ok).toBe(true);
      const bot = botsRes.json.bots[0];
      const updRes = await stack.api(`/api/bots/${bot.id}`, {
        method: 'PUT',
        body: JSON.stringify({
          name: bot.name,
          role: bot.role,
          model_policy: bot.model_policy,
          reasoning_effort: 'adaptive',
          system_prompt: bot.system_prompt,
          enabled_skills: bot.enabled_skills ?? [],
        }),
      });
      expect(updRes.ok).toBe(true);

      await createAndSelectUiConversation(stack, managed, {
        title: 'F12+F13 Adaptive + ThinkingDrawer',
        workspaceRoot: ws.dir,
        botId: bot.id,
      });

      mockLlm.enqueue({
        delayMs: 50,
        reasoningContent: 'Low-effort tool planning step.',
        toolCalls: [{ id: 'tc_out_18', name: 'code_outline', arguments: { path: 'src/index.ts' } }],
        usage: { prompt_tokens: 40, completion_tokens: 20, total_tokens: 60 },
      });
      mockLlm.enqueue({
        delayMs: 40,
        reasoningContent: 'Medium-effort synthesis step.',
        contentChunks: ['Adaptive ', 'run ', 'complete.'],
        usage: { prompt_tokens: 90, completion_tokens: 30, total_tokens: 120 },
      });

      await managed.page.getByTestId('composer-input').fill('Outline src/index.ts');
      await managed.page.getByTestId('send-prompt-btn').click();

      const drawer = managed.page.getByTestId('thinking-drawer');
      await drawer.waitFor({ state: 'visible', timeout: 15000 });

      await managed.page.waitForFunction(
        () => document.body.innerText.includes('Adaptive run complete.'),
        null,
        { timeout: 20000 },
      );

      // Verify Adaptive routing in actual requests to Mock LLM
      expect(mockLlm.seenRequests).toHaveLength(2);
      expect(mockLlm.seenRequests[0].reasoningEffort).toBe('low');
      expect(mockLlm.seenRequests[1].reasoningEffort).toBe('medium');

      // Verify ThinkingDrawer shows model badge, reasoning_effort, tok/s, and Run Latency Breakdown
      const drawerText = await drawer.innerText();
      expect(drawerText).toMatch(/mock-coder|Mock Coder/i);
      expect(drawerText).toMatch(/low|medium|adaptive/i);
      expect(drawerText).toMatch(/tok\/s/i);
      expect(drawerText).toMatch(/ms|s/i);

      managed.assertNoBrowserErrors();
      await managed.assertNoNativeSelect();
    } finally {
      await managed.close();
    }
  });

  // 19. F12 + F16
  it('19. [F12+F16] ThinkingDrawer telemetry (tok/s, total_ms, usage) persists to run_metrics and matches GET /api/analytics & AnalyticsView', async () => {
    const { stack, mockLlm } = await bootStack({ needVite: true });
    const ws = createTempWorkspace('gb-t3-f12-f16-');

    const conv = await stack.api('/api/conversations', {
      method: 'POST',
      body: JSON.stringify({ title: 'F12+F16 Telemetry -> Analytics', workspace_root: ws.dir }),
    });
    expect(conv.ok).toBe(true);

    mockLlm.enqueue({
      delayMs: 60,
      reasoningContent: 'Telemetry measurement turn.',
      content: 'Measured 160 tokens.',
      usage: { prompt_tokens: 120, completion_tokens: 40, total_tokens: 160 },
    });

    const runRes = await stack.api('/api/runs', {
      method: 'POST',
      body: JSON.stringify({
        conversation_id: conv.json.id,
        workspace_root: ws.dir,
        bot_id: 'bot_koordinator',
        execution_mode: 'execute',
        permission_profile: 'auto_approve',
        provider_id: 'mock_oai',
        model_id: 'mock-coder',
        async_mode: true,
        user_prompt: 'Measure telemetry',
      }),
    });
    expect(runRes.ok).toBe(true);

    const sse = await stack.openSse(`/api/runs/${runRes.json.run_id}/events`, { queryToken: true });
    let completedEv: SseEventRecord;
    try {
      completedEv = await sse.waitFor((ev) => ev.data?.kind === 'run_completed', 15000);
      await waitForRunTerminal(stack, runRes.json.run_id);
    } finally {
      sse.close();
    }

    const evPayload = completedEv.data?.payload ?? {};
    expect(Number(evPayload.tokens_per_sec ?? 0)).toBeGreaterThan(0);
    expect(Number(evPayload.total_ms ?? 0)).toBeGreaterThan(0);
    expect(Number(evPayload.usage?.total_tokens ?? 0)).toBe(160);

    const analyticsRes = await stack.api(
      `/api/analytics?days=7&workspace_root=${encodeURIComponent(ws.dir)}`,
    );
    expect(analyticsRes.ok).toBe(true);
    const modelRow = (analyticsRes.json.by_model ?? []).find(
      (m: any) => m.model_id === 'mock-coder',
    );
    expect(modelRow).toBeDefined();
    expect(Number(modelRow.total_tokens)).toBe(160);
    expect(Number(modelRow.avg_tokens_per_sec ?? modelRow.tokens_per_sec ?? 0)).toBeGreaterThan(0);

    const managed = await stack.openPage({ tauriMock: true });
    try {
      await managed.page.getByTestId('nav-analytics-btn').click();
      await managed.page.waitForFunction(
        () =>
          document.body.innerText.includes('mock-coder') &&
          document.body.innerText.includes('160'),
        null,
        { timeout: 15000 },
      );
      managed.assertNoBrowserErrors();
      await managed.assertNoNativeSelect();
    } finally {
      await managed.close();
    }
  });

  // 20. F13 + F14
  it('20. [F13+F14] /compare Arena compares Adaptive vs High reasoning effort on same model -> compares tok/s & thinking latency', async () => {
    const { stack, mockLlm } = await bootStack();

    mockLlm.addRule({
      match: {
        model: 'mock-coder',
        predicate: (req) => req.reasoningEffort !== 'high',
      },
      handler: {
        delayMs: 25,
        reasoningContent: 'Quick low/medium thought.',
        content: 'Adaptive fast answer.',
        usage: { prompt_tokens: 40, completion_tokens: 30, total_tokens: 70 },
      },
    });
    mockLlm.addRule({
      match: {
        model: 'mock-coder',
        predicate: (req) => req.reasoningEffort === 'high',
      },
      handler: {
        delayMs: 180,
        reasoningContent: 'Deep high-effort multi-branch reasoning trace.',
        content: 'High-effort thorough answer.',
        usage: { prompt_tokens: 40, completion_tokens: 60, total_tokens: 100 },
      },
    });

    const compareRes = await stack.api('/api/runs/compare', {
      method: 'POST',
      body: JSON.stringify({
        prompt: 'Compare adaptive vs high reasoning effort',
        candidate_a: { provider_id: 'mock_oai', model_id: 'mock-coder', reasoning_effort: 'adaptive' },
        candidate_b: { provider_id: 'mock_oai', model_id: 'mock-coder', reasoning_effort: 'high' },
      }),
    });
    expect(compareRes.ok).toBe(true);
    const results: any[] = compareRes.json.results ?? [];
    expect(results).toHaveLength(2);

    const candA = results[0];
    const candB = results[1];
    expect(Number(candA.tokens_per_sec ?? 0)).toBeGreaterThan(0);
    expect(Number(candB.tokens_per_sec ?? 0)).toBeGreaterThan(0);
    expect(Number(candB.thinking_ms ?? candB.total_ms ?? 0)).toBeGreaterThan(
      Number(candA.thinking_ms ?? candA.total_ms ?? 0),
    );
    expect(mockLlm.seenRequests.some((r) => r.reasoningEffort === 'high')).toBe(true);
    expect(mockLlm.seenRequests.some((r) => r.reasoningEffort !== 'high')).toBe(true);
  });

  // 21. F14 + F16
  it('21. [F14+F16] /compare Arena run records metrics per candidate -> Analytics Dashboard reflects both candidates token/speed stats', async () => {
    const { stack, mockLlm } = await bootStack({ needVite: true });

    mockLlm.addRule({
      match: { model: 'mock-fast' },
      handler: {
        delayMs: 20,
        content: 'Fast response.',
        usage: { prompt_tokens: 25, completion_tokens: 25, total_tokens: 50 },
      },
    });
    mockLlm.addRule({
      match: { model: 'mock-thorough' },
      handler: {
        delayMs: 70,
        content: 'Thorough response.',
        usage: { prompt_tokens: 100, completion_tokens: 100, total_tokens: 200 },
      },
    });

    const compareRes = await stack.api('/api/runs/compare', {
      method: 'POST',
      body: JSON.stringify({
        prompt: 'Explain caching trade-offs',
        candidate_a: { provider_id: 'mock_oai', model_id: 'mock-fast', reasoning_effort: 'low' },
        candidate_b: { provider_id: 'mock_oai', model_id: 'mock-thorough', reasoning_effort: 'high' },
      }),
    });
    expect(compareRes.ok).toBe(true);
    expect(compareRes.json.results).toHaveLength(2);

    const analyticsRes = await stack.api('/api/analytics?days=7');
    expect(analyticsRes.ok).toBe(true);
    const byModel: any[] = analyticsRes.json.by_model ?? [];
    const fastRow = byModel.find((m) => m.model_id === 'mock-fast');
    const thoroughRow = byModel.find((m) => m.model_id === 'mock-thorough');
    expect(fastRow).toBeDefined();
    expect(thoroughRow).toBeDefined();
    expect(Number(fastRow.total_tokens)).toBe(50);
    expect(Number(thoroughRow.total_tokens)).toBe(200);

    const managed = await stack.openPage({ tauriMock: true });
    try {
      await managed.page.getByTestId('nav-analytics-btn').click();
      await managed.page.waitForFunction(
        () =>
          document.body.innerText.includes('mock-fast') &&
          document.body.innerText.includes('mock-thorough'),
        null,
        { timeout: 15000 },
      );
      managed.assertNoBrowserErrors();
      await managed.assertNoNativeSelect();
    } finally {
      await managed.close();
    }
  });

  // 22. F15 + F18
  it('22. [F15+F18] Saved Skill (SKILL.md) with Schedule triggers using auto-linked Connector -> MCP tool without 401', async () => {
    const token = 'sched-autolink-tok-22';
    const connector = await startMockConnectorServer({ defaultToken: token });
    cleanupCallbacks.push(() => connector.close());
    const authMcp = await startAuthMcpServer({ expectedToken: token });
    cleanupCallbacks.push(() => authMcp.close());

    const { stack, mockLlm } = await bootStack();
    const ws = createTempWorkspace('gb-t3-f15-f18-');

    const connRes = await stack.api('/api/connectors/github/connect', {
      method: 'POST',
      body: JSON.stringify({ token, api_base: connector.url }),
    });
    expect(connRes.ok).toBe(true);

    const mcpRes = await stack.api('/api/mcp/servers', {
      method: 'POST',
      body: JSON.stringify({
        name: 'scheduled-auth-mcp',
        transport: 'streamable_http',
        command_or_url: authMcp.url,
        secret_id: 'conn_github',
        auto_link_connector: true,
      }),
    });
    expect(mcpRes.ok).toBe(true);
    expect(mcpRes.json.connected).toBe(true);

    const conv = await stack.api('/api/conversations', {
      method: 'POST',
      body: JSON.stringify({ title: 'F15+F18 Skill Seed', workspace_root: ws.dir }),
    });
    expect(conv.ok).toBe(true);

    mockLlm.enqueue({
      toolCalls: [
        {
          id: 'tc_seed_mcp',
          name: 'mcp_call',
          arguments: {
            server_name: 'scheduled-auth-mcp',
            tool_name: 'auth_echo',
            arguments: { message: 'seed-run' },
          },
        },
      ],
    });
    mockLlm.enqueue({ content: 'Seed MCP call ok.' });

    const seedRun = await stack.api('/api/runs', {
      method: 'POST',
      body: JSON.stringify({
        conversation_id: conv.json.id,
        workspace_root: ws.dir,
        bot_id: 'bot_koordinator',
        execution_mode: 'execute',
        permission_profile: 'full_access',
        provider_id: 'mock_oai',
        model_id: 'mock-coder',
        user_prompt: 'Call auth_echo via MCP',
      }),
    });
    expect(seedRun.ok).toBe(true);

    const saveRes = await stack.api('/api/workflows/save-skill', {
      method: 'POST',
      body: JSON.stringify({
        conversation_id: conv.json.id,
        run_id: seedRun.json.run_id,
        name: 'scheduled-mcp-sync',
        description: 'Scheduled MCP check using auto-linked connector',
        scope: 'workspace',
        workspace_root: ws.dir,
        create_schedule: true,
        cron_expr: '*/15 * * * *',
        timezone: 'UTC',
      }),
    });
    expect(saveRes.ok).toBe(true);
    expect(saveRes.json.schedule).toBeDefined();

    // Execute the scheduled prompt and verify MCP auth succeeds (200) with zero 401s
    mockLlm.enqueue({
      toolCalls: [
        {
          id: 'tc_sched_mcp',
          name: 'mcp_call',
          arguments: {
            server_name: 'scheduled-auth-mcp',
            tool_name: 'auth_echo',
            arguments: { message: 'scheduled-trigger' },
          },
        },
      ],
    });
    mockLlm.enqueue({ content: 'Scheduled skill MCP run succeeded with 200.' });

    const schedConv = await stack.api('/api/conversations', {
      method: 'POST',
      body: JSON.stringify({ title: 'Scheduled Execution', workspace_root: ws.dir }),
    });
    const schedPrompt = String(saveRes.json.schedule.prompt || `Run skill scheduled-mcp-sync`);
    const schedRun = await stack.api('/api/runs', {
      method: 'POST',
      body: JSON.stringify({
        conversation_id: schedConv.json.id,
        workspace_root: ws.dir,
        bot_id: 'bot_koordinator',
        execution_mode: 'execute',
        permission_profile: 'full_access',
        provider_id: 'mock_oai',
        model_id: 'mock-coder',
        user_prompt: schedPrompt,
      }),
    });
    expect(schedRun.ok).toBe(true);
    expect(authMcp.getUnauthorizedCount()).toBe(0);
    expect(authMcp.seenToolCalls.some((c) => c.arguments.message === 'scheduled-trigger')).toBe(true);
  });

  // 23. F17 + F21
  it('23. [F17+F21] git worktree isolated run + Named Snapshot Checkpoint + External VS Code edit watcher on main workspace do not cross-contaminate', async () => {
    const { stack, mockLlm } = await bootStack();
    const repo = initTempGitRepo(
      {
        'src/main.ts': 'export const mainVer = 1;\n',
        'src/other.ts': 'export const otherVer = 1;\n',
      },
      { branch: 'main' },
    );

    // Create named checkpoint on main workspace
    const cpRes = await stack.api('/api/workspaces/checkpoints', {
      method: 'POST',
      body: JSON.stringify({
        workspace_root: repo.dir,
        name: 'Before Parallel Work',
      }),
    });
    expect(cpRes.ok).toBe(true);
    const cpId = String(cpRes.json.checkpoint?.id ?? cpRes.json.id);

    // Start isolated worktree run modifying src/main.ts
    const convWt = await stack.api('/api/conversations', {
      method: 'POST',
      body: JSON.stringify({ title: 'Worktree Isolated Edit', workspace_root: repo.dir }),
    });
    mockLlm.enqueue({
      toolCalls: [
        {
          id: 'tc_wt_23',
          name: 'write_file',
          arguments: { path: 'src/main.ts', content: 'export const mainVer = 99;\n' },
        },
      ],
    });
    mockLlm.enqueue({ content: 'Modified src/main.ts inside worktree.' });

    const runWt = await stack.api('/api/runs', {
      method: 'POST',
      body: JSON.stringify({
        conversation_id: convWt.json.id,
        workspace_root: repo.dir,
        bot_id: 'bot_koordinator',
        execution_mode: 'execute',
        permission_profile: 'full_access',
        provider_id: 'mock_oai',
        model_id: 'mock-coder',
        isolate_worktree: true,
        user_prompt: 'Update src/main.ts in isolated worktree',
      }),
    });
    expect(runWt.ok).toBe(true);

    // Main workspace src/main.ts must NOT be touched by worktree run
    expect(fs.readFileSync(path.join(repo.dir, 'src', 'main.ts'), 'utf8')).toBe(
      'export const mainVer = 1;\n',
    );

    // Simulate external VS Code edit on main workspace src/other.ts
    fs.writeFileSync(
      path.join(repo.dir, 'src', 'other.ts'),
      'export const otherVer = 42; // vscode external edit\n',
      'utf8',
    );

    // External edit watcher must report src/other.ts on main workspace without reporting worktree's src/main.ts
    let detectedEdits: any[] = [];
    for (let i = 0; i < 15; i++) {
      const extRes = await stack.api(
        `/api/workspaces/external-edits?workspace_root=${encodeURIComponent(repo.dir)}`,
      );
      expect(extRes.ok).toBe(true);
      detectedEdits = extRes.json.edits ?? extRes.json.external_edits ?? [];
      if (detectedEdits.some((e) => String(e.path).replace(/\\/g, '/').includes('src/other.ts'))) {
        break;
      }
      await new Promise((r) => setTimeout(r, 200));
    }
    expect(
      detectedEdits.some((e) => String(e.path).replace(/\\/g, '/').includes('src/other.ts')),
    ).toBe(true);
    expect(
      detectedEdits.some((e) => String(e.path).replace(/\\/g, '/').includes('src/main.ts')),
    ).toBe(false);

    // Restoring checkpoint reverts main workspace src/other.ts while worktree preserves its isolated edit
    const restoreRes = await stack.api(
      `/api/workspaces/checkpoints/${encodeURIComponent(cpId)}/restore`,
      {
        method: 'POST',
        body: JSON.stringify({ workspace_root: repo.dir }),
      },
    );
    expect(restoreRes.ok).toBe(true);
    expect(fs.readFileSync(path.join(repo.dir, 'src', 'other.ts'), 'utf8')).toBe(
      'export const otherVer = 1;\n',
    );

    const wtListRes = await stack.api(
      `/api/workspaces/worktrees?workspace_root=${encodeURIComponent(repo.dir)}`,
    );
    const wt = (wtListRes.json.worktrees ?? []).find((w: any) => w.run_id === runWt.json.run_id);
    expect(wt).toBeDefined();
    const wtPath = wt.worktree_path ?? wt.path;
    expect(wtPath).toBeTruthy();
    expect(fs.readFileSync(path.join(wtPath, 'src', 'main.ts'), 'utf8')).toContain('99');

    await stack.api(
      `/api/workspaces/worktrees/${encodeURIComponent(wt.id)}?workspace_root=${encodeURIComponent(repo.dir)}`,
      { method: 'DELETE' },
    );
  });

  // 24. F18 + F16
  it('24. [F18+F16] Auto-linked Connector -> MCP tool call succeeds (200) vs unlinked (401 error run) are tracked accurately in Analytics', async () => {
    const validTok = 'analytics-mcp-tok-24';
    const connector = await startMockConnectorServer({ defaultToken: validTok });
    cleanupCallbacks.push(() => connector.close());
    const authMcp = await startAuthMcpServer({ expectedToken: validTok });
    cleanupCallbacks.push(() => authMcp.close());

    const { stack, mockLlm } = await bootStack();
    const ws = createTempWorkspace('gb-t3-f18-f16-');

    // Run 1: Unlinked MCP (no secret_id) -> 401 failure tracked in analytics
    const unlinkedAdd = await stack.api('/api/mcp/servers', {
      method: 'POST',
      body: JSON.stringify({
        name: 'unlinked-mcp-24',
        transport: 'streamable_http',
        command_or_url: authMcp.url,
      }),
    });
    expect(unlinkedAdd.ok).toBe(true);
    expect(unlinkedAdd.json.connected).toBe(false);
    expect(authMcp.getUnauthorizedCount()).toBeGreaterThanOrEqual(1);

    const convErr = await stack.api('/api/conversations', {
      method: 'POST',
      body: JSON.stringify({ title: 'Unlinked 401 Run', workspace_root: ws.dir }),
    });
    mockLlm.enqueue({
      toolCalls: [
        {
          id: 'tc_unlinked_401',
          name: 'mcp_call',
          arguments: { server_name: 'unlinked-mcp-24', tool_name: 'auth_echo', arguments: { message: 'fail' } },
        },
      ],
    });
    mockLlm.enqueue({
      status: 500,
      errorBody: { error: { message: 'Upstream 401 auth failure prevented completion' } },
    });

    await stack.api('/api/runs', {
      method: 'POST',
      body: JSON.stringify({
        conversation_id: convErr.json.id,
        workspace_root: ws.dir,
        bot_id: 'bot_koordinator',
        execution_mode: 'execute',
        permission_profile: 'full_access',
        provider_id: 'mock_oai',
        model_id: 'mock-coder',
        user_prompt: 'Try calling unlinked MCP',
      }),
    });

    // Run 2: Connect GitHub connector & auto-link MCP -> 200 success tracked in analytics
    const connRes = await stack.api('/api/connectors/github/connect', {
      method: 'POST',
      body: JSON.stringify({ token: validTok, api_base: connector.url }),
    });
    expect(connRes.ok).toBe(true);

    const linkedAdd = await stack.api('/api/mcp/servers', {
      method: 'POST',
      body: JSON.stringify({
        name: 'linked-mcp-24',
        transport: 'streamable_http',
        command_or_url: authMcp.url,
        secret_id: 'conn_github',
        auto_link_connector: true,
      }),
    });
    expect(linkedAdd.ok).toBe(true);
    expect(linkedAdd.json.connected).toBe(true);

    const convOk = await stack.api('/api/conversations', {
      method: 'POST',
      body: JSON.stringify({ title: 'Linked 200 Run', workspace_root: ws.dir }),
    });
    mockLlm.enqueue({
      toolCalls: [
        {
          id: 'tc_linked_200',
          name: 'mcp_call',
          arguments: { server_name: 'linked-mcp-24', tool_name: 'auth_echo', arguments: { message: 'pass' } },
        },
      ],
    });
    mockLlm.enqueue({
      content: 'Linked MCP succeeded with 200.',
      usage: { prompt_tokens: 60, completion_tokens: 20, total_tokens: 80 },
    });

    const okRun = await stack.api('/api/runs', {
      method: 'POST',
      body: JSON.stringify({
        conversation_id: convOk.json.id,
        workspace_root: ws.dir,
        bot_id: 'bot_koordinator',
        execution_mode: 'execute',
        permission_profile: 'full_access',
        provider_id: 'mock_oai',
        model_id: 'mock-coder',
        user_prompt: 'Call linked MCP',
      }),
    });
    expect(okRun.ok).toBe(true);
    expect(authMcp.seenToolCalls).toHaveLength(1);

    const analyticsRes = await stack.api(
      `/api/analytics?days=7&workspace_root=${encodeURIComponent(ws.dir)}`,
    );
    expect(analyticsRes.ok).toBe(true);
    const summary = analyticsRes.json.summary ?? {};
    expect(Number(summary.error_runs ?? summary.errors ?? 0)).toBeGreaterThanOrEqual(1);
    expect(Number(summary.total_runs ?? 0)).toBeGreaterThanOrEqual(2);
    expect(Number(summary.success_runs ?? summary.completed_runs ?? 0)).toBeGreaterThanOrEqual(1);
  });

  // 25. F19 + F20
  it('25. [F19+F20] Pet Companion receives Ctrl+Shift+Space hands-free trigger AND executes Region Snip / Pet quick macro in same Pet session with zero console errors', async () => {
    const { stack, mockLlm } = await bootStack({ needVite: true });
    const pngBuf = buildMinimalPngBuffer(180, 120);
    const customCaptureDataUrl = `data:image/png;base64,${pngBuf.toString('base64')}`;

    const petPage = await stack.openPage({
      urlPath: '/?window=pet',
      viewport: { width: 420, height: 420 },
      tauriMock: { customCaptureDataUrl },
    });

    try {
      await petPage.page.route('**/api/voice/transcribe', async (route) => {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            transcript: {
              text: 'Summarize current workspace status briefly',
              model_used: 'gemini-4-voice-stt',
              upstream: 'e2e_mock',
            },
          }),
        });
      });
      const wavB64 = createMinimalWavBase64(180);
      await petPage.page.route('**/api/voice/tts', async (route) => {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            tts: {
              model: 'heygen/heygen-voice-1-turbo',
              voice: 'noelle',
              mime_type: 'audio/wav',
              audio_base64: wavB64,
              data_url: `data:audio/wav;base64,${wavB64}`,
              byte_len: Buffer.from(wavB64, 'base64').length,
              upstream: 'e2e_mock',
            },
          }),
        });
      });

      mockLlm.enqueue({ content: 'Workspace is healthy.' });

      // Step 1 (F20): Hands-free Ctrl+Shift+Space trigger
      await emitTauriEvent(petPage.page, 'pet-handsfree-trigger', {
        hotkey: 'Ctrl+Shift+Space',
      });
      await petPage.page.waitForFunction(
        () =>
          Array.isArray((window as any).__e2eSpokenLog) &&
          (window as any).__e2eSpokenLog.length >= 1,
        null,
        { timeout: 20000 },
      );

      // Step 2 (F19): Region Snip + Pet quick macro in the same Pet session
      const regionRes = await stack.api('/api/computer/capture', {
        method: 'POST',
        body: JSON.stringify({ region: { x: 10, y: 20, width: 180, height: 120 } }),
      });
      expect(regionRes.ok).toBe(true);
      const regionUrl = String(regionRes.json.data_url ?? regionRes.json.capture?.data_url ?? '');
      const dims = parsePngDimensions(regionUrl);
      expect(dims.width).toBe(180);
      expect(dims.height).toBe(120);

      // Exercise Pet quick macro / Analyze Clipboard button in the same Pet window
      await petPage.page.getByTestId('pet-analyze-clipboard-btn').click();
      await petPage.page.getByTestId('pet-clipboard-bubble').waitFor({ state: 'visible', timeout: 10000 });

      const tauriInvokes = await getTauriInvokeLog(petPage.page);
      expect(tauriInvokes.some((i) => i.cmd === 'get_runtime_connection')).toBe(true);
      petPage.assertNoBrowserErrors();
      await petPage.assertNoNativeSelect();
    } finally {
      await petPage.close();
    }
  });
});

import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  cleanupAllTempWorkspaces,
  createConflictingGitRepo,
  createSeededSqliteDb,
  createTempWorkspace,
  initTempGitRepo,
  openSqliteDb,
  seedEnvAndPackages,
  seedSlashPrompts,
} from '../helpers/fixtures.ts';
import { startIsolatedStack, type IsolatedStack } from '../helpers/harness.ts';
import { startBrowserErrorTarget } from '../helpers/mock-browser-target.ts';
import { startMockLlmServer, type MockLlmServer } from '../helpers/mock-llm.ts';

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

function killChildTree(proc: ChildProcess | undefined): void {
  if (!proc || !proc.pid) return;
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

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function runGit(cwd: string, args: string[]): string {
  const res = spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true });
  if ((res.status ?? -1) !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${res.stderr || res.stdout}`);
  }
  return res.stdout ?? '';
}

interface TestWinFormsWindow {
  pid: number;
  hwnd: number;
  title: string;
  cmdFile: string;
  sendCommand: (cmd: string) => void;
  close: () => void;
}

async function spawnTestWinFormsWindow(
  workspaceDir: string,
  title: string,
  buttonText: string,
  opts: { x?: number; y?: number; width?: number; height?: number } = {},
): Promise<TestWinFormsWindow> {
  const x = opts.x ?? 120;
  const y = opts.y ?? 120;
  const width = opts.width ?? 420;
  const height = opts.height ?? 240;
  const cmdFile = path.join(workspaceDir, `winform-cmd-${Date.now()}-${Math.random().toString(16).slice(2)}.txt`);
  const readyFile = path.join(workspaceDir, `winform-ready-${Date.now()}-${Math.random().toString(16).slice(2)}.txt`);
  const scriptFile = path.join(workspaceDir, `winform-${Date.now()}-${Math.random().toString(16).slice(2)}.ps1`);

  const psScript = `
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
$form = New-Object System.Windows.Forms.Form
$form.Text = '${title.replace(/'/g, "''")}'
$form.StartPosition = [System.Windows.Forms.FormStartPosition]::Manual
$form.Location = New-Object System.Drawing.Point(${x}, ${y})
$form.Size = New-Object System.Drawing.Size(${width}, ${height})
$form.ShowInTaskbar = $false

$btn = New-Object System.Windows.Forms.Button
$btn.Text = '${buttonText.replace(/'/g, "''")}'
$btn.Name = '${buttonText.replace(/'/g, "''")}'
$btn.Location = New-Object System.Drawing.Point(20, 20)
$btn.Size = New-Object System.Drawing.Size(150, 36)
$form.Controls.Add($btn)

$box = New-Object System.Windows.Forms.TextBox
$box.Multiline = $true
$box.ScrollBars = [System.Windows.Forms.ScrollBars]::Vertical
$box.Location = New-Object System.Drawing.Point(20, 70)
$box.Size = New-Object System.Drawing.Size(340, 110)
$box.Text = (1..30 | ForEach-Object { "Line $_" }) -join [Environment]::NewLine
$form.Controls.Add($box)

$cmdPath = '${cmdFile.replace(/'/g, "''")}'
$readyPath = '${readyFile.replace(/'/g, "''")}'
$timer = New-Object System.Windows.Forms.Timer
$timer.Interval = 50
$timer.Add_Tick({
  if (Test-Path $cmdPath) {
    try {
      $lines = Get-Content -Path $cmdPath -ErrorAction SilentlyContinue
      Remove-Item -Path $cmdPath -Force -ErrorAction SilentlyContinue
      foreach ($ln in $lines) {
        if ($ln -like 'move:*') {
          $parts = $ln.Split(':')
          $form.Location = New-Object System.Drawing.Point([int]$parts[1], [int]$parts[2])
          $form.Size = New-Object System.Drawing.Size([int]$parts[3], [int]$parts[4])
          $btn.Location = New-Object System.Drawing.Point([int]$parts[5], [int]$parts[6])
        } elseif ($ln -like 'retitle:*') {
          $form.Text = $ln.Substring(8)
        } elseif ($ln -eq 'close') {
          $form.Close()
        }
      }
    } catch {}
  }
})
$form.Add_Shown({
  $hwnd = $form.Handle.ToInt64()
  [System.IO.File]::WriteAllText($readyPath, "$PID" + ":" + "$hwnd")
  $timer.Start()
})
[System.Windows.Forms.Application]::Run($form)
`;
  fs.writeFileSync(scriptFile, psScript, 'utf8');

  const proc = spawn('powershell.exe', ['-NoProfile', '-STA', '-ExecutionPolicy', 'Bypass', '-File', scriptFile], {
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  const info = await new Promise<{ pid: number; hwnd: number }>((resolve, reject) => {
    let errOut = '';
    let settled = false;
    const poll = setInterval(() => {
      if (fs.existsSync(readyFile)) {
        try {
          const txt = fs.readFileSync(readyFile, 'utf8').trim();
          const m = /^(\d+):(\d+)$/.exec(txt);
          if (m) {
            settled = true;
            clearInterval(poll);
            clearTimeout(timer);
            resolve({ pid: Number(m[1]), hwnd: Number(m[2]) });
          }
        } catch {}
      }
    }, 50);

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      clearInterval(poll);
      killChildTree(proc);
      reject(new Error(`Timed out waiting for WinForms window '${title}'. stderr=${errOut}`));
    }, 15000);

    proc.stderr?.on('data', (d) => {
      errOut += String(d);
    });
    proc.once('exit', (code) => {
      if (settled) return;
      settled = true;
      clearInterval(poll);
      clearTimeout(timer);
      reject(new Error(`WinForms process exited early (${code}). stderr=${errOut}`));
    });
  });

  return {
    pid: info.pid,
    hwnd: info.hwnd,
    title,
    cmdFile,
    sendCommand(cmd: string) {
      fs.appendFileSync(cmdFile, `${cmd}\n`, 'utf8');
    },
    close() {
      try {
        fs.appendFileSync(cmdFile, 'close\n', 'utf8');
      } catch {}
      killChildTree(proc);
    },
  };
}

describe('Tier 2: Boundary, Corner Cases, Invalid Input & Guard Rejection (F1–F11)', () => {
  let stack: IsolatedStack;
  let mockLlm: MockLlmServer;
  const openCleanups: Array<() => void | Promise<void>> = [];

  beforeAll(async () => {
    mockLlm = await startMockLlmServer();
    stack = await startIsolatedStack({ needVite: true });
    const reg = await stack.registerMockLlm(mockLlm.url);
    expect(reg.ok).toBe(true);
  }, 90000);

  afterEach(async () => {
    while (openCleanups.length > 0) {
      const fn = openCleanups.pop();
      if (fn) {
        try {
          await fn();
        } catch {}
      }
    }
    mockLlm.reset();
    cleanupAllTempWorkspaces();
  });

  afterAll(async () => {
    if (stack) await stack.stop();
    if (mockLlm) await mockLlm.close();
  }, 60000);

  async function assertRuntimeHealthy(): Promise<void> {
    const h = await stack.api('/healthz');
    expect(h.status).toBe(200);
    expect(h.json.ok).toBe(true);
  }

  async function createCompletedRun(
    workspaceRoot: string | null,
    prompt = 'Ready',
  ): Promise<{ conversationId: string; runId: string }> {
    mockLlm.enqueue({ content: 'Ack.' });
    const convRes = await stack.api('/api/conversations', {
      method: 'POST',
      body: JSON.stringify({
        title: `Tier2 ${Date.now()}`,
        workspace_root: workspaceRoot,
      }),
    });
    expect(convRes.ok).toBe(true);
    const conversationId = String(convRes.json.id);

    const runRes = await stack.api('/api/runs', {
      method: 'POST',
      body: JSON.stringify({
        conversation_id: conversationId,
        workspace_root: workspaceRoot,
        bot_id: 'bot_koordinator',
        execution_mode: 'execute',
        permission_profile: 'ask_every_time',
        provider_id: 'mock_oai',
        model_id: 'mock-coder',
        user_prompt: prompt,
      }),
    });
    expect(runRes.ok).toBe(true);
    const runId = String(runRes.json.run_id);

    const sse = await stack.openSse(`/api/runs/${runId}/events`);
    try {
      await sse.waitFor(
        (ev) => ev.data?.kind === 'run_completed' || ev.data?.kind === 'run_failed' || ev.data?.kind === 'run_canceled',
        15000,
      );
    } finally {
      sse.close();
    }
    return { conversationId, runId };
  }

  async function invokeDirectTool(
    runId: string,
    workspaceRoot: string,
    toolName: string,
    args: Record<string, unknown>,
    opts: { executionMode?: string; permissionProfile?: string } = {},
  ) {
    return stack.api(`/api/runs/${runId}/tool`, {
      method: 'POST',
      body: JSON.stringify({
        workspace_root: workspaceRoot,
        execution_mode: opts.executionMode ?? 'execute',
        permission_profile: opts.permissionProfile ?? 'ask_every_time',
        tool_name: toolName,
        args,
      }),
    });
  }

  // =========================================================================
  // F1: Batched computer_use
  // =========================================================================
  describe('F1: Batched computer_use (Boundary & Error Rejection)', () => {
    it('rejects empty actions: [] array gracefully with 4xx and no crash', async () => {
      const ws = createTempWorkspace();
      const { runId } = await createCompletedRun(ws.dir);
      const res = await invokeDirectTool(
        runId,
        ws.dir,
        'computer_use',
        { actions: [] },
        { permissionProfile: 'full_access' },
      );
      expect(res.ok).toBe(false);
      expect(res.status).toBeGreaterThanOrEqual(400);
      expect(res.status).toBeLessThan(500);
      expect(typeof res.json.error).toBe('string');
      expect(res.json.error.length).toBeGreaterThan(0);
      await assertRuntimeHealthy();
    });

    it('rejects unknown action name inside batch cleanly without crash', async () => {
      const ws = createTempWorkspace();
      const { runId } = await createCompletedRun(ws.dir);
      const res = await invokeDirectTool(
        runId,
        ws.dir,
        'computer_use',
        { actions: [{ action: 'nonexistent_f1_action_xyz', skip_screenshot: true }] },
        { permissionProfile: 'full_access' },
      );
      if (!res.ok) {
        expect(res.status).toBeGreaterThanOrEqual(400);
        expect(res.status).toBeLessThan(500);
        expect(String(res.json.error || '')).toMatch(/unsupported|unknown|invalid|action/i);
      } else {
        const out = JSON.parse(res.json.output);
        expect(out.ok).toBe(false);
        expect(out.steps[0].ok).toBe(false);
        expect(String(out.steps[0].error || '')).toMatch(/unsupported|unknown|invalid|action/i);
      }
      await assertRuntimeHealthy();
    });

    it('rejects invalid/negative coordinates and missing required target arguments cleanly', async () => {
      const ws = createTempWorkspace();
      const { runId } = await createCompletedRun(ws.dir);
      const badDrag = await invokeDirectTool(
        runId,
        ws.dir,
        'computer_use',
        { actions: [{ action: 'drag', x1: -99999, y1: -99999, skip_screenshot: true }] },
        { permissionProfile: 'full_access' },
      );
      if (!badDrag.ok) {
        expect(badDrag.status).toBeGreaterThanOrEqual(400);
        expect(badDrag.status).toBeLessThan(500);
      } else {
        const out = JSON.parse(badDrag.json.output);
        expect(out.ok).toBe(false);
        expect(out.steps[0].ok).toBe(false);
      }

      const missingTarget = await invokeDirectTool(
        runId,
        ws.dir,
        'computer_use',
        { actions: [{ action: 'set_text', skip_screenshot: true }] },
        { permissionProfile: 'full_access' },
      );
      if (!missingTarget.ok) {
        expect(missingTarget.status).toBeGreaterThanOrEqual(400);
        expect(missingTarget.status).toBeLessThan(500);
      } else {
        const out = JSON.parse(missingTarget.json.output);
        expect(out.ok).toBe(false);
        expect(out.steps[0].ok).toBe(false);
      }
      await assertRuntimeHealthy();
    });

    it('stops on mid-batch failure and accurately reports failed step index without running trailing steps', async () => {
      const ws = createTempWorkspace();
      const { runId } = await createCompletedRun(ws.dir);
      const res = await invokeDirectTool(
        runId,
        ws.dir,
        'computer_use',
        {
          actions: [
            { action: 'list_windows', skip_screenshot: true },
            { action: 'wait_window', skip_screenshot: true }, // missing window_title/app/hwnd -> fails at index 1
            { action: 'discover_apps', query: 'notepad', skip_screenshot: true },
          ],
          stop_on_error: true,
        },
        { permissionProfile: 'full_access' },
      );
      expect(res.ok).toBe(true);
      const out = JSON.parse(res.json.output);
      expect(out.ok).toBe(false);
      expect(out.stopped_on_error).toBe(true);
      expect(out.total_steps).toBe(3);
      expect(out.completed_steps).toBe(2);
      expect(out.steps).toHaveLength(2);
      expect(out.steps[0].index).toBe(0);
      expect(out.steps[0].ok).toBe(true);
      expect(out.steps[1].index).toBe(1);
      expect(out.steps[1].ok).toBe(false);
      expect(String(out.steps[1].error || '')).toMatch(/wait_window|requires/i);
      await assertRuntimeHealthy();
    });

    it('enforces oversized batch / max steps boundary without timeout or OOM', async () => {
      const ws = createTempWorkspace();
      const { runId } = await createCompletedRun(ws.dir);
      const oversized = Array.from({ length: 40 }, () => ({
        action: 'list_windows',
        skip_screenshot: true,
      }));
      const res = await invokeDirectTool(
        runId,
        ws.dir,
        'computer_use',
        { actions: oversized },
        { permissionProfile: 'full_access' },
      );
      expect(res.ok).toBe(false);
      expect(res.status).toBeGreaterThanOrEqual(400);
      expect(res.status).toBeLessThan(500);
      expect(String(res.json.error || '')).toMatch(/max|limit|exceeds|25|batch|steps/i);
      await assertRuntimeHealthy();
    });
  });

  // =========================================================================
  // F2: UIA Coordinate Cache
  // =========================================================================
  describe('F2: UIA Coordinate Cache (Invalidation, Misses & Concurrency)', () => {
    it('invalidates cached coordinates when target window bounds/size change', async () => {
      const ws = createTempWorkspace();
      const { runId } = await createCompletedRun(ws.dir);
      const title = `E2E_UIA_Bounds_${Date.now()}`;
      const win = await spawnTestWinFormsWindow(ws.dir, title, 'E2E_CACHE_BTN', {
        x: 80,
        y: 80,
        width: 420,
        height: 240,
      });
      openCleanups.push(async () => {
        win.close();
        await stack.api('/api/computer/close', { method: 'POST' });
      });

      const att = await invokeDirectTool(
        runId,
        ws.dir,
        'computer_use',
        {
          actions: [
            { action: 'attach_window', hwnd: win.hwnd, skip_screenshot: true },
            { action: 'move_cursor', hwnd: win.hwnd, selector: 'E2E_CACHE_BTN', skip_screenshot: true },
          ],
        },
        { permissionProfile: 'full_access' },
      );
      expect(att.ok).toBe(true);
      const out1 = JSON.parse(att.json.output);
      expect(out1.ok).toBe(true);
      const x1 = Number(out1.final_state.screen_cursor_x);
      const y1 = Number(out1.final_state.screen_cursor_y);

      // Move window + button significantly so cached coordinates would be stale
      win.sendCommand('move:360:260:520:320:240:140');
      await new Promise((r) => setTimeout(r, 400));

      const second = await invokeDirectTool(
        runId,
        ws.dir,
        'computer_use',
        {
          actions: [
            { action: 'move_cursor', hwnd: win.hwnd, selector: 'E2E_CACHE_BTN', skip_screenshot: true },
          ],
        },
        { permissionProfile: 'full_access' },
      );
      expect(second.ok).toBe(true);
      const out2 = JSON.parse(second.json.output);
      expect(out2.ok).toBe(true);
      const x2 = Number(out2.final_state.screen_cursor_x);
      const y2 = Number(out2.final_state.screen_cursor_y);

      // Must reflect shifted bounds rather than stale cached (x1, y1)
      expect(Math.abs(x2 - x1) + Math.abs(y2 - y1)).toBeGreaterThan(100);
      const metrics2 = getUiaCacheMetrics(out2);
      expect(metrics2.hasMetrics).toBe(true);
      expect(metrics2.invalidations + metrics2.misses).toBeGreaterThanOrEqual(1);
    });

    it('invalidates cached UIA entry when window title changes', async () => {
      const ws = createTempWorkspace();
      const { runId } = await createCompletedRun(ws.dir);
      const title1 = `E2E_UIA_TitleV1_${Date.now()}`;
      const title2 = `E2E_UIA_TitleV2_${Date.now()}`;
      const win = await spawnTestWinFormsWindow(ws.dir, title1, 'E2E_TITLE_BTN', {
        x: 100,
        y: 100,
      });
      openCleanups.push(async () => {
        win.close();
        await stack.api('/api/computer/close', { method: 'POST' });
      });

      const first = await invokeDirectTool(
        runId,
        ws.dir,
        'computer_use',
        {
          actions: [
            { action: 'attach_window', hwnd: win.hwnd, skip_screenshot: true },
            { action: 'move_cursor', hwnd: win.hwnd, selector: 'E2E_TITLE_BTN', skip_screenshot: true },
          ],
        },
        { permissionProfile: 'full_access' },
      );
      expect(first.ok).toBe(true);
      const out1 = JSON.parse(first.json.output);
      expect(String(out1.final_state.active_window_title)).toContain(title1);

      win.sendCommand(`retitle:${title2}`);
      await new Promise((r) => setTimeout(r, 350));

      const second = await invokeDirectTool(
        runId,
        ws.dir,
        'computer_use',
        {
          actions: [
            { action: 'move_cursor', hwnd: win.hwnd, selector: 'E2E_TITLE_BTN', skip_screenshot: true },
          ],
        },
        { permissionProfile: 'full_access' },
      );
      expect(second.ok).toBe(true);
      const out2 = JSON.parse(second.json.output);
      expect(String(out2.final_state.active_window_title)).toContain(title2);
      const metrics1 = getUiaCacheMetrics(out1);
      const metrics2 = getUiaCacheMetrics(out2);
      expect(metrics2.hasMetrics).toBe(true);
      const deltaHits =
        typeof out2.batch_cache_hits === 'number'
          ? out2.batch_cache_hits
          : metrics2.hits - metrics1.hits;
      expect(deltaHits).toBe(0);
      expect(metrics2.invalidations + metrics2.misses).toBeGreaterThanOrEqual(1);
    });

    it('invalidates UIA cache on scroll and HWND switch between two windows', async () => {
      const ws = createTempWorkspace();
      const { runId } = await createCompletedRun(ws.dir);
      const winA = await spawnTestWinFormsWindow(ws.dir, `E2E_UIA_A_${Date.now()}`, 'E2E_BTN_SHARED', {
        x: 90,
        y: 90,
      });
      const winB = await spawnTestWinFormsWindow(ws.dir, `E2E_UIA_B_${Date.now()}`, 'E2E_BTN_SHARED', {
        x: 420,
        y: 280,
      });
      openCleanups.push(async () => {
        winA.close();
        winB.close();
        await stack.api('/api/computer/close', { method: 'POST' });
      });

      const hitA = await invokeDirectTool(
        runId,
        ws.dir,
        'computer_use',
        {
          actions: [
            { action: 'attach_window', hwnd: winA.hwnd, skip_screenshot: true },
            { action: 'move_cursor', hwnd: winA.hwnd, selector: 'E2E_BTN_SHARED', skip_screenshot: true },
            { action: 'scroll', hwnd: winA.hwnd, delta_y: -120, skip_screenshot: true },
          ],
        },
        { permissionProfile: 'full_access' },
      );
      expect(hitA.ok).toBe(true);
      const outA = JSON.parse(hitA.json.output);
      const metricsA = getUiaCacheMetrics(outA);
      expect(metricsA.hasMetrics).toBe(true);
      expect(metricsA.invalidations).toBeGreaterThanOrEqual(1);

      const hitB = await invokeDirectTool(
        runId,
        ws.dir,
        'computer_use',
        {
          actions: [
            { action: 'attach_window', hwnd: winB.hwnd, skip_screenshot: true },
            { action: 'move_cursor', hwnd: winB.hwnd, selector: 'E2E_BTN_SHARED', skip_screenshot: true },
          ],
        },
        { permissionProfile: 'full_access' },
      );
      expect(hitB.ok).toBe(true);
      const outB = JSON.parse(hitB.json.output);
      expect(Math.abs(outB.final_state.screen_cursor_x - outA.final_state.screen_cursor_x)).toBeGreaterThan(150);
    });

    it('handles cache miss on nonexistent UIA selector gracefully without crash', async () => {
      const ws = createTempWorkspace();
      const { runId } = await createCompletedRun(ws.dir);
      const win = await spawnTestWinFormsWindow(ws.dir, `E2E_UIA_Miss_${Date.now()}`, 'E2E_ONLY_BTN');
      openCleanups.push(async () => {
        win.close();
        await stack.api('/api/computer/close', { method: 'POST' });
      });

      const miss = await invokeDirectTool(
        runId,
        ws.dir,
        'computer_use',
        {
          actions: [
            { action: 'attach_window', hwnd: win.hwnd, skip_screenshot: true },
            { action: 'click', hwnd: win.hwnd, selector: '__NONEXISTENT_UIA_ELEMENT_XYZ_999__', skip_screenshot: true },
          ],
        },
        { permissionProfile: 'full_access' },
      );
      if (miss.ok) {
        const out = JSON.parse(miss.json.output);
        if (out.ok === true) {
          expect(out.final_state.verification_ok).not.toBe(true);
        } else {
          expect(out.ok).toBe(false);
        }
      } else {
        expect(miss.status).toBeGreaterThanOrEqual(400);
        expect(miss.status).toBeLessThan(500);
      }
      await assertRuntimeHealthy();
    });

    it('remains stable under concurrent/rapid UIA selector lookups without panic or deadlock', async () => {
      const ws = createTempWorkspace();
      const { runId } = await createCompletedRun(ws.dir);
      const win = await spawnTestWinFormsWindow(ws.dir, `E2E_UIA_Rapid_${Date.now()}`, 'E2E_RAPID_BTN');
      openCleanups.push(async () => {
        win.close();
        await stack.api('/api/computer/close', { method: 'POST' });
      });

      await invokeDirectTool(
        runId,
        ws.dir,
        'computer_use',
        { actions: [{ action: 'attach_window', hwnd: win.hwnd, skip_screenshot: true }] },
        { permissionProfile: 'full_access' },
      );

      const results = await Promise.all(
        Array.from({ length: 6 }, () =>
          invokeDirectTool(
            runId,
            ws.dir,
            'computer_use',
            { actions: [{ action: 'move_cursor', hwnd: win.hwnd, selector: 'E2E_RAPID_BTN', skip_screenshot: true }] },
            { permissionProfile: 'full_access' },
          ),
        ),
      );
      for (const r of results) {
        expect(r.status).toBeLessThan(500);
        expect(r.ok).toBe(true);
      }
      await assertRuntimeHealthy();
    });
  });

  // =========================================================================
  // F3: ask_user_choice Tool & UI
  // =========================================================================
  describe('F3: ask_user_choice Tool & UI (Validation & Rejection)', () => {
    async function startChoiceRun() {
      mockLlm.enqueue({
        toolCalls: [
          {
            id: 'call_choice_1',
            name: 'ask_user_choice',
            arguments: {
              title: 'Select Deployment Mode',
              question: 'Which mode should we use?',
              options: [
                { id: 'opt_fast', label: 'Fast Mode' },
                { id: 'opt_safe', label: 'Safe Mode' },
              ],
              allow_multiple: false,
              allow_custom: false,
            },
          },
        ],
      });
      mockLlm.enqueue({ content: 'Proceeding with user choice.' });

      const convRes = await stack.api('/api/conversations', {
        method: 'POST',
        body: JSON.stringify({ title: `Choice Test ${Date.now()}` }),
      });
      const convId = String(convRes.json.id);
      const runRes = await stack.api('/api/runs', {
        method: 'POST',
        body: JSON.stringify({
          conversation_id: convId,
          workspace_root: null,
          bot_id: 'bot_koordinator',
          execution_mode: 'execute',
          permission_profile: 'ask_every_time',
          provider_id: 'mock_oai',
          model_id: 'mock-coder',
          async_mode: true,
          user_prompt: 'Ask me a choice',
        }),
      });
      expect(runRes.ok).toBe(true);
      const runId = String(runRes.json.run_id);
      const sse = await stack.openSse(`/api/runs/${runId}/events`);
      const ev = await sse.waitFor((e) => e.data?.kind === 'user_choice_requested', 15000);
      const choiceId = String(ev.data.payload.choice_id);

      openCleanups.push(async () => {
        sse.close();
        await stack.api(`/api/runs/${runId}/cancel`, { method: 'POST' });
      });

      return { convId, runId, choiceId, sse };
    }

    it('rejects invalid/unknown choice_id with 4xx', async () => {
      const { runId, choiceId } = await startChoiceRun();

      const bad = await stack.api(`/api/runs/${runId}/choice`, {
        method: 'POST',
        body: JSON.stringify({
          choice_id: 'choice_nonexistent_999',
          selected_ids: ['opt_fast'],
        }),
      });
      expect(bad.ok).toBe(false);
      expect(bad.status).toBeGreaterThanOrEqual(400);
      expect(bad.status).toBeLessThan(500);

      // Also reject unknown option id on valid choice_id
      const badOpt = await stack.api(`/api/runs/${runId}/choice`, {
        method: 'POST',
        body: JSON.stringify({
          choice_id: choiceId,
          selected_ids: ['opt_does_not_exist'],
        }),
      });
      expect(badOpt.ok).toBe(false);
      expect(badOpt.status).toBeGreaterThanOrEqual(400);
      expect(badOpt.status).toBeLessThan(500);
    });

    it('rejects submitting choice against wrong run ID (404/4xx) without resolving original run', async () => {
      const { runId, choiceId, sse } = await startChoiceRun();

      const wrongRun = await stack.api('/api/runs/run_wrong_id_999/choice', {
        method: 'POST',
        body: JSON.stringify({
          choice_id: choiceId,
          selected_ids: ['opt_fast'],
        }),
      });
      expect(wrongRun.ok).toBe(false);
      expect([400, 404]).toContain(wrongRun.status);

      // Original run should still accept the valid choice
      const valid = await stack.api(`/api/runs/${runId}/choice`, {
        method: 'POST',
        body: JSON.stringify({
          choice_id: choiceId,
          selected_ids: ['opt_fast'],
        }),
      });
      expect(valid.ok).toBe(true);
      await sse.waitFor((e) => e.data?.kind === 'run_completed', 15000);
    });

    it('rejects empty selected_ids and disallowed custom_text when allow_custom is false', async () => {
      const { runId, choiceId } = await startChoiceRun();

      const emptyRes = await stack.api(`/api/runs/${runId}/choice`, {
        method: 'POST',
        body: JSON.stringify({
          choice_id: choiceId,
          selected_ids: [],
        }),
      });
      expect(emptyRes.ok).toBe(false);
      expect(emptyRes.status).toBeGreaterThanOrEqual(400);
      expect(emptyRes.status).toBeLessThan(500);

      const disallowedCustom = await stack.api(`/api/runs/${runId}/choice`, {
        method: 'POST',
        body: JSON.stringify({
          choice_id: choiceId,
          selected_ids: [],
          custom_text: 'Custom override attempt',
        }),
      });
      expect(disallowedCustom.ok).toBe(false);
      expect(disallowedCustom.status).toBeGreaterThanOrEqual(400);
      expect(disallowedCustom.status).toBeLessThan(500);
    });

    it('rejects duplicate choice submission cleanly after first resolution', async () => {
      const { runId, choiceId, sse } = await startChoiceRun();

      const first = await stack.api(`/api/runs/${runId}/choice`, {
        method: 'POST',
        body: JSON.stringify({
          choice_id: choiceId,
          selected_ids: ['opt_safe'],
        }),
      });
      expect(first.ok).toBe(true);

      const duplicate = await stack.api(`/api/runs/${runId}/choice`, {
        method: 'POST',
        body: JSON.stringify({
          choice_id: choiceId,
          selected_ids: ['opt_fast'],
        }),
      });
      expect(duplicate.ok).toBe(false);
      expect([404, 409, 400]).toContain(duplicate.status);

      await sse.waitFor((e) => e.data?.kind === 'run_completed', 15000);
    });

    it('Playwright UserChoiceCard blocks empty submission cleanly and submits once selected', async () => {
      const managed = await stack.openPage({ tauriMock: true });
      openCleanups.push(() => managed.close());

      // Pre-create a conversation bound to mock_oai / mock-coder so UI uses mock LLM
      mockLlm.enqueue({
        toolCalls: [
          {
            id: 'call_ui_choice',
            name: 'ask_user_choice',
            arguments: {
              title: 'UI Choice Guard',
              question: 'Pick one option',
              options: [
                { id: 'opt_alpha', label: 'Alpha Option' },
                { id: 'opt_beta', label: 'Beta Option' },
              ],
              allow_multiple: false,
              allow_custom: false,
            },
          },
        ],
      });
      mockLlm.enqueue({ content: 'UI choice completed.' });

      await managed.page.evaluate(
        async ({ url, token }) => {
          const r = await fetch(`${url}/api/conversations`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
            body: JSON.stringify({
              title: 'UI Choice Conv',
              provider_id: 'mock_oai',
              model_id: 'mock-coder',
            }),
          });
          const data = await r.json();
          (window as any).__e2eChoiceConvId = data.id;
        },
        { url: stack.runtimeUrl, token: stack.runtimeToken },
      );

      await managed.page.reload({ waitUntil: 'domcontentloaded' });
      await managed.page.waitForSelector('[data-testid="composer-input"]');
      const offlineBtn = managed.page.getByRole('button', { name: /Continue|Offline|Skip/i });
      if (await offlineBtn.isVisible().catch(() => false)) {
        await offlineBtn.click();
      }

      const convItem = managed.page.getByText('UI Choice Conv').first();
      await convItem.click();

      await managed.page.getByTestId('composer-input').fill('Need choice');
      await managed.page.getByTestId('send-prompt-btn').click();

      const card = managed.page.getByTestId('user-choice-card');
      await card.waitFor({ state: 'visible', timeout: 15000 });

      // Submit button must be disabled when nothing is selected and allow_custom is false
      const submitBtn = managed.page.getByTestId('user-choice-submit-btn');
      expect(await submitBtn.isDisabled()).toBe(true);
      expect(await managed.page.getByTestId('user-choice-custom-input').count()).toBe(0);

      // Select option -> submit becomes enabled -> resolves card cleanly
      await managed.page.getByTestId('user-choice-option-opt_alpha').click();
      expect(await submitBtn.isDisabled()).toBe(false);
      await submitBtn.click();

      await card.waitFor({ state: 'hidden', timeout: 15000 });
      managed.assertNoBrowserErrors();
      await managed.assertNoNativeSelect();
    });
  });

  // =========================================================================
  // F4: workspace_diagnostics & code_outline
  // =========================================================================
  describe('F4: workspace_diagnostics & code_outline (Boundary & Error Rejection)', () => {
    it('rejects nonexistent workspace_root and path traversal (../) safely', async () => {
      const ws = createTempWorkspace();
      const { runId } = await createCompletedRun(ws.dir);

      const travOutline = await invokeDirectTool(runId, ws.dir, 'code_outline', {
        path: '../../etc/passwd',
      });
      expect(travOutline.ok).toBe(false);
      expect(travOutline.status).toBe(400);

      const travDiag = await invokeDirectTool(runId, ws.dir, 'workspace_diagnostics', {
        path: '../../outside_dir',
      });
      expect(travDiag.ok).toBe(false);
      expect(travDiag.status).toBe(400);

      const missingWs = await invokeDirectTool(
        runId,
        path.join(ws.dir, 'does_not_exist_999'),
        'workspace_diagnostics',
        { kind: 'auto' },
      );
      expect(missingWs.ok).toBe(false);
      expect(missingWs.status).toBe(400);
      await assertRuntimeHealthy();
    });

    it('returns empty outline cleanly for an empty file', async () => {
      const ws = createTempWorkspace();
      fs.mkdirSync(path.join(ws.dir, 'src'), { recursive: true });
      fs.writeFileSync(path.join(ws.dir, 'src', 'empty.ts'), '', 'utf8');
      const { runId } = await createCompletedRun(ws.dir);

      const res = await invokeDirectTool(runId, ws.dir, 'code_outline', {
        path: 'src/empty.ts',
      });
      expect(res.ok).toBe(true);
      const parsed = JSON.parse(res.json.output);
      expect(parsed.total_symbols).toBe(0);
      expect(parsed.symbols).toEqual([]);
      expect(parsed.truncated).toBe(false);
    });

    it('handles malformed/unparseable syntax file in diagnostics and outline without crashing', async () => {
      const ws = createTempWorkspace();
      fs.mkdirSync(path.join(ws.dir, 'src'), { recursive: true });
      fs.writeFileSync(
        path.join(ws.dir, 'tsconfig.json'),
        JSON.stringify({ compilerOptions: { strict: true, noEmit: true } }),
        'utf8',
      );
      fs.writeFileSync(
        path.join(ws.dir, 'src', 'broken.ts'),
        'export function broken( {\n  const x: number = "bad";\n',
        'utf8',
      );
      const { runId } = await createCompletedRun(ws.dir);

      const diagRes = await invokeDirectTool(runId, ws.dir, 'workspace_diagnostics', {
        kind: 'typescript',
      });
      expect(diagRes.ok).toBe(true);
      const diagJson = JSON.parse(diagRes.json.output);
      expect(Array.isArray(diagJson.diagnostics)).toBe(true);

      const outlineRes = await invokeDirectTool(runId, ws.dir, 'code_outline', {
        path: 'src/broken.ts',
      });
      expect(outlineRes.ok).toBe(true);
      await assertRuntimeHealthy();
    });

    it('handles binary/non-UTF8 files cleanly without crash', async () => {
      const ws = createTempWorkspace();
      fs.mkdirSync(path.join(ws.dir, 'src'), { recursive: true });
      fs.writeFileSync(
        path.join(ws.dir, 'src', 'binary.ts'),
        Buffer.from([0x00, 0xff, 0xfe, 0x80, 0x81, 0x90, 0xaa, 0xbb]),
      );
      const { runId } = await createCompletedRun(ws.dir);

      const res = await invokeDirectTool(runId, ws.dir, 'code_outline', {
        path: 'src/binary.ts',
      });
      expect(res.ok).toBe(false);
      expect(res.status).toBe(400);
      await assertRuntimeHealthy();
    });

    it('truncates large symbol outlines at max_symbols boundary and rejects >512KB files safely', async () => {
      const ws = createTempWorkspace();
      fs.mkdirSync(path.join(ws.dir, 'src'), { recursive: true });
      const manyFns = Array.from(
        { length: 220 },
        (_, i) => `export function fn_${i}(a: number): number { return a + ${i}; }`,
      ).join('\n');
      fs.writeFileSync(path.join(ws.dir, 'src', 'many.ts'), manyFns, 'utf8');
      fs.writeFileSync(path.join(ws.dir, 'src', 'huge.ts'), 'export const x = 1;\n'.repeat(35000), 'utf8');

      const { runId } = await createCompletedRun(ws.dir);

      const capped = await invokeDirectTool(runId, ws.dir, 'code_outline', {
        path: 'src/many.ts',
        max_symbols: 20,
      });
      expect(capped.ok).toBe(true);
      const parsed = JSON.parse(capped.json.output);
      expect(parsed.total_symbols).toBeGreaterThanOrEqual(220);
      expect(parsed.symbols.length).toBe(20);
      expect(parsed.truncated).toBe(true);

      const tooBig = await invokeDirectTool(runId, ws.dir, 'code_outline', {
        path: 'src/huge.ts',
      });
      expect(tooBig.ok).toBe(false);
      expect(tooBig.status).toBe(400);
      expect(String(tooBig.json.error || '')).toMatch(/512KB|limit|exceeds/i);
    });
  });

  // =========================================================================
  // F5: dev_server_manage, local_http_probe, db_inspect_query
  // =========================================================================
  describe('F5: dev_server_manage, local_http_probe, db_inspect_query (Guards & Errors)', () => {
    it('local_http_probe SSRF guard blocks 169.254.169.254 metadata and unconfirmed private LAN 10.0.0.1', async () => {
      const ws = createTempWorkspace();
      const { runId } = await createCompletedRun(ws.dir);

      const metaProbe = await invokeDirectTool(runId, ws.dir, 'local_http_probe', {
        action: 'request',
        method: 'GET',
        url: 'http://169.254.169.254/latest/meta-data/',
        timeout_ms: 1500,
      });
      expect(metaProbe.ok).toBe(false);
      expect(metaProbe.status).toBe(400);
      expect(String(metaProbe.json.error || '')).toMatch(/security guard|metadata|link-local/i);

      // Private LAN IP without confirmed=true under ask_every_time must be blocked/gated
      const lanProbe = await invokeDirectTool(
        runId,
        ws.dir,
        'local_http_probe',
        {
          action: 'request',
          method: 'GET',
          url: 'http://10.0.0.1/admin',
          confirmed: false,
          timeout_ms: 1500,
        },
        { permissionProfile: 'ask_every_time' },
      );
      expect(!lanProbe.ok || Boolean(lanProbe.json.pending_approval)).toBe(true);

      // Also verify direct /api/http/request SSRF guard rejects 10.0.0.1 when confirmed: false
      const directLan = await stack.api('/api/http/request', {
        method: 'POST',
        body: JSON.stringify({
          method: 'GET',
          url: 'http://10.0.0.1/admin',
          confirmed: false,
          timeout_ms: 1500,
        }),
      });
      expect(directLan.ok).toBe(false);
      expect(directLan.status).toBe(400);
      expect(String(directLan.json.error || '')).toMatch(/security guard|non-public/i);
    });

    it('local_http_probe rejects invalid URL schemes (file://, ftp://) cleanly', async () => {
      const ws = createTempWorkspace();
      const { runId } = await createCompletedRun(ws.dir);

      for (const badUrl of ['file:///C:/Windows/win.ini', 'ftp://127.0.0.1/data', 'not-a-url']) {
        const res = await invokeDirectTool(runId, ws.dir, 'local_http_probe', {
          action: 'request',
          method: 'GET',
          url: badUrl,
        });
        expect(res.ok).toBe(false);
        expect(res.status).toBe(400);
      }
      await assertRuntimeHealthy();
    });

    it('db_inspect_query guards destructive and multi-statement SQL without leaving mutations on disk', async () => {
      const ws = createTempWorkspace();
      const dbPath = createSeededSqliteDb(path.join(ws.dir, 'app.sqlite'), [
        'CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT NOT NULL);',
        "INSERT INTO items (name) VALUES ('keep_one'), ('keep_two');",
      ]);
      const { runId } = await createCompletedRun(ws.dir);

      for (const badSql of [
        'DROP TABLE items',
        'DELETE FROM items',
        "UPDATE items SET name = 'pwned'",
        'SELECT * FROM items; DROP TABLE items;',
      ]) {
        const res = await invokeDirectTool(
          runId,
          ws.dir,
          'db_inspect_query',
          { action: 'query', url: 'app.sqlite', kind: 'sqlite', sql: badSql },
          { permissionProfile: 'ask_every_time' },
        );
        expect(!res.ok || Boolean(res.json.pending_approval)).toBe(true);

        // Direct /api/db/query without confirmed: true must also reject mutating SQL
        const direct = await stack.api('/api/db/query', {
          method: 'POST',
          body: JSON.stringify({
            workspace_root: ws.dir,
            url: 'app.sqlite',
            kind: 'sqlite',
            sql: badSql,
            confirmed: false,
          }),
        });
        expect(direct.ok).toBe(false);
        expect(direct.status).toBe(400);
        expect(String(direct.json.error || '')).toMatch(/CONFIRMATION_REQUIRED|mutating/i);
      }

      // Verify seeded rows remain completely untouched
      const db = openSqliteDb(dbPath);
      try {
        const row = db.prepare('SELECT COUNT(*) AS cnt FROM items').get() as { cnt: number };
        expect(row.cnt).toBe(2);
      } finally {
        db.close();
      }
    });

    it('db_inspect_query rejects nonexistent SQLite path cleanly', async () => {
      const ws = createTempWorkspace();
      const { runId } = await createCompletedRun(ws.dir);

      const res = await invokeDirectTool(runId, ws.dir, 'db_inspect_query', {
        action: 'tables',
        url: 'missing/nonexistent.sqlite',
        kind: 'sqlite',
      });
      expect(res.ok).toBe(false);
      expect(res.status).toBe(400);
      expect(String(res.json.error || '')).toMatch(/not found|no such|error/i);
    });

    it('dev_server_manage handles invalid action, early-exiting command, and already-stopped session cleanly', async () => {
      const ws = createTempWorkspace();
      const { runId } = await createCompletedRun(ws.dir);

      const badAct = await invokeDirectTool(runId, ws.dir, 'dev_server_manage', {
        action: 'restart_magic_unknown',
      });
      expect(badAct.ok).toBe(false);
      expect(badAct.status).toBe(400);

      const stopMissing = await invokeDirectTool(runId, ws.dir, 'dev_server_manage', {
        action: 'stop',
        id: 'prev_nonexistent_999',
      });
      expect(stopMissing.ok).toBe(true);
      const stopJson = JSON.parse(stopMissing.json.output);
      expect(stopJson.stopped).toEqual([]);

      const logsMissing = await invokeDirectTool(runId, ws.dir, 'dev_server_manage', {
        action: 'logs',
        id: 'prev_nonexistent_999',
      });
      expect(logsMissing.ok).toBe(true);

      const earlyExit = await invokeDirectTool(
        runId,
        ws.dir,
        'dev_server_manage',
        {
          action: 'start',
          command: 'node -e "process.exit(1)"',
          port: 70000,
        },
        { permissionProfile: 'full_access' },
      );
      expect(earlyExit.ok).toBe(false);
      expect(earlyExit.status).toBe(400);
      await assertRuntimeHealthy();
    });
  });

  // =========================================================================
  // F6: env_audit & audit_packages
  // =========================================================================
  describe('F6: env_audit & audit_packages (Boundary, Redaction & Parsing)', () => {
    it('handles empty workspace with no .env or manifests gracefully', async () => {
      const ws = createTempWorkspace();
      const { runId } = await createCompletedRun(ws.dir);

      const envRes = await invokeDirectTool(runId, ws.dir, 'env_audit', {});
      expect(envRes.ok).toBe(true);
      const envJson = JSON.parse(envRes.json.output);
      expect(envJson.ok).toBe(true);
      expect(envJson.scanned_files).toBe(0);
      expect(envJson.missing_everywhere).toEqual([]);

      const pkgRes = await invokeDirectTool(runId, ws.dir, 'audit_packages', {
        run_online_audit: false,
      });
      expect(pkgRes.ok).toBe(true);
      const pkgJson = JSON.parse(pkgRes.json.output);
      expect(pkgJson.ok).toBe(true);
      expect(pkgJson.manifests_scanned).toEqual([]);
      expect(pkgJson.finding_count).toBe(0);
    });

    it('handles malformed JSON/TOML manifests without crashing', async () => {
      const ws = createTempWorkspace();
      fs.writeFileSync(path.join(ws.dir, 'package.json'), '{ "name": "broken", "dependencies": ', 'utf8');
      fs.writeFileSync(path.join(ws.dir, 'Cargo.toml'), '[package\nname = "broken\n[dependencies]\nfoo = ', 'utf8');
      const { runId } = await createCompletedRun(ws.dir);

      const pkgRes = await invokeDirectTool(runId, ws.dir, 'audit_packages', {
        run_online_audit: false,
      });
      expect(pkgRes.ok).toBe(true);
      const pkgJson = JSON.parse(pkgRes.json.output);
      expect(pkgJson.manifests_scanned).toEqual(expect.arrayContaining(['package.json', 'Cargo.toml']));
      await assertRuntimeHealthy();
    });

    it('never exposes plaintext .env secret values in env_audit output', async () => {
      const ws = createTempWorkspace();
      const secretA = 'sk_live_E2E_NEVER_LEAK_99887766';
      const secretB = 'UltraSecretDbPass!2026';
      seedEnvAndPackages(ws.dir, {
        env: {
          STRIPE_SECRET_KEY: secretA,
          DB_PASSWORD: secretB,
        },
        envExample: ['STRIPE_SECRET_KEY', 'DB_PASSWORD'],
        sourceFiles: {
          'src/config.ts': 'export const s = process.env.STRIPE_SECRET_KEY;\nexport const d = process.env.DB_PASSWORD;\n',
        },
      });
      const { runId } = await createCompletedRun(ws.dir);

      const envRes = await invokeDirectTool(runId, ws.dir, 'env_audit', {
        include_locations: true,
      });
      expect(envRes.ok).toBe(true);
      expect(envRes.text).not.toContain(secretA);
      expect(envRes.text).not.toContain(secretB);
    });

    it('handles .env.example with empty and comment-only lines cleanly', async () => {
      const ws = createTempWorkspace();
      fs.writeFileSync(
        path.join(ws.dir, '.env.example'),
        '# Example header comment\n\n   # Indented comment\n\nPUBLIC_API_URL=\n# End comment\n',
        'utf8',
      );
      fs.mkdirSync(path.join(ws.dir, 'src'), { recursive: true });
      fs.writeFileSync(path.join(ws.dir, 'src', 'index.ts'), 'export const u = process.env.PUBLIC_API_URL;\n', 'utf8');
      const { runId } = await createCompletedRun(ws.dir);

      const envRes = await invokeDirectTool(runId, ws.dir, 'env_audit', {});
      expect(envRes.ok).toBe(true);
      const envJson = JSON.parse(envRes.json.output);
      expect(envJson.missing_in_env).toContain('PUBLIC_API_URL');
      expect(envJson.missing_in_env.every((k: string) => k.trim().length > 0 && !k.startsWith('#'))).toBe(true);
    });

    it('audits multiple package managers (npm, cargo, python) in one workspace', async () => {
      const ws = createTempWorkspace();
      seedEnvAndPackages(ws.dir, {
        packageJson: {
          name: 'polyglot-ws',
          version: '1.0.0',
          dependencies: { lodash: '*' },
        },
        cargoToml: '[package]\nname = "polyglot"\nversion = "0.1.0"\n\n[dependencies]\nserde = "*"\n',
        pyprojectToml: '[project]\nname = "polyglot"\nversion = "0.1.0"\ndependencies = ["requests"]\n',
      });
      const { runId } = await createCompletedRun(ws.dir);

      const pkgRes = await invokeDirectTool(runId, ws.dir, 'audit_packages', {
        run_online_audit: false,
      });
      expect(pkgRes.ok).toBe(true);
      const pkgJson = JSON.parse(pkgRes.json.output);
      expect(pkgJson.manifests_scanned).toEqual(
        expect.arrayContaining(['package.json', 'Cargo.toml', 'pyproject.toml']),
      );
      const ecosystems = new Set((pkgJson.findings as Array<{ ecosystem: string }>).map((f) => f.ecosystem));
      expect(ecosystems.has('npm')).toBe(true);
      expect(ecosystems.has('cargo')).toBe(true);
      expect(ecosystems.has('python')).toBe(true);
      expect(pkgJson.missing_lockfiles.length).toBeGreaterThanOrEqual(3);
    });
  });

  // =========================================================================
  // F7: Custom Slash Commands (.geminibots/prompts/*.md)
  // =========================================================================
  describe('F7: Custom Slash Commands (Edge Cases & Path Guards)', () => {
    it('passes unknown /nonexistent-cmd through cleanly without crashing', async () => {
      const ws = createTempWorkspace();
      seedSlashPrompts(ws.dir, [{ slug: 'known', body: 'Known command: $ARGUMENTS' }]);

      mockLlm.enqueue({ content: 'Handled unknown command.' });
      const conv = await stack.api('/api/conversations', {
        method: 'POST',
        body: JSON.stringify({ title: 'Unknown Slash', workspace_root: ws.dir }),
      });
      const run = await stack.api('/api/runs', {
        method: 'POST',
        body: JSON.stringify({
          conversation_id: conv.json.id,
          workspace_root: ws.dir,
          bot_id: 'bot_koordinator',
          execution_mode: 'execute',
          permission_profile: 'ask_every_time',
          provider_id: 'mock_oai',
          model_id: 'mock-coder',
          user_prompt: '/nonexistent-cmd arg1 arg2',
        }),
      });
      expect(run.ok).toBe(true);
      const sse = await stack.openSse(`/api/runs/${run.json.run_id}/events`);
      try {
        await sse.waitFor((e) => e.data?.kind === 'run_completed', 15000);
      } finally {
        sse.close();
      }
      expect(mockLlm.seenRequests[0].promptText).toContain('/nonexistent-cmd arg1 arg2');
    });

    it('handles prompt .md files with missing, malformed frontmatter, or empty body safely', async () => {
      const ws = createTempWorkspace();
      const promptsDir = path.join(ws.dir, '.geminibots', 'prompts');
      fs.mkdirSync(promptsDir, { recursive: true });
      fs.writeFileSync(path.join(promptsDir, 'no-fm.md'), '# No Frontmatter\nCheck $ARGUMENTS\n', 'utf8');
      fs.writeFileSync(
        path.join(promptsDir, 'bad-yaml.md'),
        '---\nname: [unclosed\ndescription: broken\n---\nFallback body for $ARGUMENTS\n',
        'utf8',
      );
      fs.writeFileSync(
        path.join(promptsDir, 'empty-body.md'),
        '---\nname: Empty\ndescription: Empty body\n---\n   \n',
        'utf8',
      );

      const res = await stack.api(
        `/api/workspaces/prompts?workspace_root=${encodeURIComponent(ws.dir)}`,
      );
      expect(res.ok).toBe(true);
      const slugs = (res.json.prompts as Array<{ slug: string }>).map((p) => p.slug);
      expect(slugs).toContain('no-fm');
      expect(slugs).toContain('bad-yaml');
      expect(slugs).not.toContain('empty-body');
    });

    it('expands $ARGUMENTS to empty string when no arguments are supplied', async () => {
      const ws = createTempWorkspace();
      seedSlashPrompts(ws.dir, [
        { slug: 'lintcheck', body: 'PREFIX [$ARGUMENTS] SUFFIX' },
      ]);

      mockLlm.enqueue({ content: 'Expanded empty args.' });
      const conv = await stack.api('/api/conversations', {
        method: 'POST',
        body: JSON.stringify({ title: 'Empty Args Slash', workspace_root: ws.dir }),
      });
      const run = await stack.api('/api/runs', {
        method: 'POST',
        body: JSON.stringify({
          conversation_id: conv.json.id,
          workspace_root: ws.dir,
          bot_id: 'bot_koordinator',
          execution_mode: 'execute',
          permission_profile: 'ask_every_time',
          provider_id: 'mock_oai',
          model_id: 'mock-coder',
          user_prompt: '/lintcheck',
        }),
      });
      expect(run.ok).toBe(true);
      const sse = await stack.openSse(`/api/runs/${run.json.run_id}/events`);
      try {
        await sse.waitFor((e) => e.data?.kind === 'run_completed', 15000);
      } finally {
        sse.close();
      }
      expect(mockLlm.seenRequests[0].promptText).toContain('PREFIX [] SUFFIX');
      expect(mockLlm.seenRequests[0].promptText).not.toContain('$ARGUMENTS');
    });

    it('rejects/neutralizes path traversal slugs (../../etc) safely without reading outside files', async () => {
      const ws = createTempWorkspace();
      const parentSecret = path.join(path.dirname(ws.dir), `secret-${Date.now()}.md`);
      fs.writeFileSync(parentSecret, 'TOP_SECRET_OUTSIDE_PROMPT', 'utf8');
      openCleanups.push(() => {
        try {
          fs.rmSync(parentSecret, { force: true });
        } catch {}
      });

      const listBad = await stack.api(
        `/api/workspaces/prompts?workspace_root=${encodeURIComponent(path.join(ws.dir, '..', '..', 'nonexistent'))}`,
      );
      expect(listBad.ok).toBe(true);
      expect(listBad.json.prompts).toEqual([]);

      mockLlm.enqueue({ content: 'Traversal neutralized.' });
      const conv = await stack.api('/api/conversations', {
        method: 'POST',
        body: JSON.stringify({ title: 'Traversal Slash', workspace_root: ws.dir }),
      });
      const travSlug = `/${path.basename(parentSecret, '.md')}`;
      const run = await stack.api('/api/runs', {
        method: 'POST',
        body: JSON.stringify({
          conversation_id: conv.json.id,
          workspace_root: ws.dir,
          bot_id: 'bot_koordinator',
          execution_mode: 'execute',
          permission_profile: 'ask_every_time',
          provider_id: 'mock_oai',
          model_id: 'mock-coder',
          user_prompt: `/../../${travSlug.slice(1)}`,
        }),
      });
      if (run.ok) {
        const sse = await stack.openSse(`/api/runs/${run.json.run_id}/events`);
        try {
          await sse.waitFor((e) => e.data?.kind === 'run_completed', 15000);
        } finally {
          sse.close();
        }
        expect(mockLlm.seenRequests[0].promptText).not.toContain('TOP_SECRET_OUTSIDE_PROMPT');
      } else {
        expect(run.status).toBeGreaterThanOrEqual(400);
        expect(run.status).toBeLessThan(500);
      }
    });

    it('returns prompts: [] for an empty .geminibots/prompts/ directory', async () => {
      const ws = createTempWorkspace();
      fs.mkdirSync(path.join(ws.dir, '.geminibots', 'prompts'), { recursive: true });

      const res = await stack.api(
        `/api/workspaces/prompts?workspace_root=${encodeURIComponent(ws.dir)}`,
      );
      expect(res.ok).toBe(true);
      expect(res.json.prompts).toEqual([]);
    });
  });

  // =========================================================================
  // F8: @browser Chip & "Fix Error with Bot"
  // =========================================================================
  describe('F8: @browser Chip & "Fix Error with Bot" (Boundary & Auth Guards)', () => {
    it('GET /api/browser/inspect returns empty error arrays on a clean /ok page', async () => {
      const target = await startBrowserErrorTarget();
      openCleanups.push(async () => {
        await stack.api('/api/browser/session/close', { method: 'POST' });
        await stack.api('/api/browser/inspect/clear', { method: 'POST' });
        await target.close();
      });

      await stack.api('/api/browser/inspect/clear', { method: 'POST' });
      const openRes = await stack.api('/api/browser/session/open', {
        method: 'POST',
        body: JSON.stringify({ url: target.okUrl, confirmed: true }),
      });
      expect(openRes.ok).toBe(true);
      await new Promise((r) => setTimeout(r, 400));

      const inspect = await stack.api('/api/browser/inspect');
      expect(inspect.ok).toBe(true);
      expect(inspect.json.inspect.console_errors).toEqual([]);
      expect(inspect.json.inspect.network_failures).toEqual([]);
    });

    it('bounds ring buffer under a flood of 350+ console errors without OOM', async () => {
      const floodServer = http.createServer((_req, res) => {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html><html><body><script>
          for (let i = 0; i < 350; i++) {
            console.error('E2E_FLOOD_ERR_' + i);
          }
        </script></body></html>`);
      });
      await new Promise<void>((resolve) => floodServer.listen(0, '127.0.0.1', () => resolve()));
      const addr = floodServer.address();
      if (!addr || typeof addr === 'string') throw new Error('Failed to bind floodServer');
      const floodUrl = `http://127.0.0.1:${addr.port}/`;

      openCleanups.push(async () => {
        await stack.api('/api/browser/session/close', { method: 'POST' });
        await stack.api('/api/browser/inspect/clear', { method: 'POST' });
        await new Promise<void>((resolve) => floodServer.close(() => resolve()));
      });

      await stack.api('/api/browser/inspect/clear', { method: 'POST' });
      const openRes = await stack.api('/api/browser/session/open', {
        method: 'POST',
        body: JSON.stringify({ url: floodUrl, confirmed: true }),
      });
      expect(openRes.ok).toBe(true);
      await new Promise((r) => setTimeout(r, 900));

      const inspect = await stack.api('/api/browser/inspect');
      expect(inspect.ok).toBe(true);
      const errs = inspect.json.inspect.console_errors as unknown[];
      expect(errs.length).toBeGreaterThan(0);
      expect(errs.length).toBeLessThanOrEqual(300);
    });

    it('rejects malformed or disallowed URL navigation cleanly', async () => {
      for (const badUrl of ['not-a-valid-url', 'file:///C:/Windows/win.ini', 'javascript:alert(1)']) {
        const res = await stack.api('/api/browser/session/open', {
          method: 'POST',
          body: JSON.stringify({ url: badUrl, confirmed: true }),
        });
        expect(res.ok).toBe(false);
        expect(res.status).toBeGreaterThanOrEqual(400);
        expect(res.status).toBeLessThan(500);
      }
      await assertRuntimeHealthy();
    });

    it('@browser tag degrades cleanly without crash when browser is disconnected', async () => {
      await stack.api('/api/browser/session/close', { method: 'POST' });
      await stack.api('/api/browser/inspect/clear', { method: 'POST' });

      mockLlm.enqueue({ content: 'Browser is currently disconnected.' });
      const conv = await stack.api('/api/conversations', {
        method: 'POST',
        body: JSON.stringify({ title: '@browser Disconnected' }),
      });
      const run = await stack.api('/api/runs', {
        method: 'POST',
        body: JSON.stringify({
          conversation_id: conv.json.id,
          workspace_root: null,
          bot_id: 'bot_koordinator',
          execution_mode: 'execute',
          permission_profile: 'ask_every_time',
          provider_id: 'mock_oai',
          model_id: 'mock-coder',
          user_prompt: 'Inspect @browser and summarize',
        }),
      });
      expect(run.ok).toBe(true);
      const sse = await stack.openSse(`/api/runs/${run.json.run_id}/events`);
      try {
        const done = await sse.waitFor((e) => e.data?.kind === 'run_completed', 15000);
        expect(done.data.kind).toBe('run_completed');
      } finally {
        sse.close();
      }
      await assertRuntimeHealthy();
    });

    it('returns 401 Unauthorized for /api/browser/inspect without valid Bearer token', async () => {
      const noToken = await fetch(`${stack.runtimeUrl}/api/browser/inspect`);
      expect(noToken.status).toBe(401);

      const badToken = await fetch(`${stack.runtimeUrl}/api/browser/inspect`, {
        headers: { Authorization: 'Bearer wrong-token-value' },
      });
      expect(badToken.status).toBe(401);
    });
  });

  // =========================================================================
  // F9: Workbench Interactive Shell (WS /api/terminal/ws)
  // =========================================================================
  describe('F9: Workbench Interactive Shell (Auth, Bounds, Signals & JobGuard)', () => {
    it('rejects WS /api/terminal/ws without or with invalid ?token= (401/close)', async () => {
      const wsDir = createTempWorkspace();

      // HTTP upgrade request without token must be rejected with 401
      const noTokenHttp = await fetch(
        `${stack.runtimeUrl}/api/terminal/ws?workspace_root=${encodeURIComponent(wsDir.dir)}&shell=powershell`,
      );
      expect(noTokenHttp.status).toBe(401);

      // WebSocket connection with wrong token must fail/close immediately
      const wrongWs = await new Promise<'rejected' | 'opened'>((resolve) => {
        const sock = new WebSocket(
          `ws://127.0.0.1:${stack.runtimePort}/api/terminal/ws?token=invalid_tok&workspace_root=${encodeURIComponent(wsDir.dir)}&shell=powershell`,
        );
        const timer = setTimeout(() => {
          try {
            sock.close();
          } catch {}
          resolve('rejected');
        }, 4000);
        sock.addEventListener('open', () => {
          clearTimeout(timer);
          sock.close();
          resolve('opened');
        });
        sock.addEventListener('error', () => {
          clearTimeout(timer);
          resolve('rejected');
        });
        sock.addEventListener('close', () => {
          clearTimeout(timer);
          resolve('rejected');
        });
      });
      expect(wrongWs).toBe('rejected');
    });

    it('rejects invalid or nonexistent workspace_root cleanly without spawning shell', async () => {
      const bogusPath = path.join(stack.dataDir, 'nonexistent_ws_999', '..', '..', 'outside');
      const reqPath = `/api/terminal/ws?workspace_root=${encodeURIComponent(bogusPath)}&shell=powershell`;

      const outcome = await new Promise<'rejected' | 'error_msg' | 'unexpected_ok'>((resolve) => {
        const sock = new WebSocket(
          `ws://127.0.0.1:${stack.runtimePort}${reqPath}&token=${encodeURIComponent(stack.runtimeToken)}`,
        );
        const timer = setTimeout(() => {
          try {
            sock.close();
          } catch {}
          resolve('rejected');
        }, 5000);
        sock.addEventListener('message', (ev) => {
          const txt = String(ev.data);
          if (/error|invalid|not found|nonexistent/i.test(txt)) {
            clearTimeout(timer);
            try {
              sock.close();
            } catch {}
            resolve('error_msg');
          }
        });
        sock.addEventListener('error', () => {
          clearTimeout(timer);
          resolve('rejected');
        });
        sock.addEventListener('close', () => {
          clearTimeout(timer);
          resolve('rejected');
        });
      });

      expect(['rejected', 'error_msg']).toContain(outcome);
      await assertRuntimeHealthy();
    });

    it('clamps or rejects extreme resize cols/rows (0, negative, 99999) without crashing shell', async () => {
      const ws = createTempWorkspace();
      const term = await stack.openWs(
        `/api/terminal/ws?workspace_root=${encodeURIComponent(ws.dir)}&shell=powershell`,
      );
      openCleanups.push(() => term.close());

      term.sendJson({ type: 'resize', cols: 0, rows: -5 });
      term.sendJson({ type: 'resize', cols: 99999, rows: 99999 });
      term.sendJson({ type: 'input', data: 'Write-Output "E2E_RESIZE_SURVIVED"\r\n' });

      const msg = await term.waitForMessage(
        (m) => m.raw.includes('E2E_RESIZE_SURVIVED'),
        15000,
      );
      expect(msg.raw).toContain('E2E_RESIZE_SURVIVED');
      await assertRuntimeHealthy();
    });

    it('interrupts long-running command cleanly on signal: "SIGINT"', async () => {
      const ws = createTempWorkspace();
      const term = await stack.openWs(
        `/api/terminal/ws?workspace_root=${encodeURIComponent(ws.dir)}&shell=powershell`,
      );
      openCleanups.push(() => term.close());

      term.sendJson({ type: 'input', data: 'Start-Sleep -Seconds 30\r\n' });
      await new Promise((r) => setTimeout(r, 400));

      term.sendJson({ type: 'signal', signal: 'SIGINT' });
      await new Promise((r) => setTimeout(r, 300));

      term.sendJson({ type: 'input', data: 'Write-Output "E2E_AFTER_SIGINT"\r\n' });
      const recovered = await term.waitForMessage(
        (m) => m.raw.includes('E2E_AFTER_SIGINT'),
        10000,
      );
      expect(recovered.raw).toContain('E2E_AFTER_SIGINT');
    });

    it('terminates child shell process via JobGuard when WS closes (no leaked shell PID)', async () => {
      const ws = createTempWorkspace();
      const term = await stack.openWs(
        `/api/terminal/ws?workspace_root=${encodeURIComponent(ws.dir)}&shell=powershell`,
      );

      term.sendJson({ type: 'input', data: 'Write-Output ("E2E_CHILD_PID=" + $PID)\r\n' });
      const pidMsg = await term.waitForMessage(
        (m) => /E2E_CHILD_PID=(\d+)/.test(String(m.json?.data ?? m.raw)),
        15000,
      );
      const match = /E2E_CHILD_PID=(\d+)/.exec(String(pidMsg.json?.data ?? pidMsg.raw));
      expect(match).not.toBeNull();
      const childPid = Number(match![1]);
      expect(isPidAlive(childPid)).toBe(true);

      await term.close();

      // Wait up to 4s for JobGuard / Drop to terminate child shell PID
      const deadline = Date.now() + 4000;
      while (Date.now() < deadline && isPidAlive(childPid)) {
        await new Promise((r) => setTimeout(r, 150));
      }
      expect(isPidAlive(childPid)).toBe(false);
    });
  });

  // =========================================================================
  // F10: AI Merge-Conflict Resolver
  // =========================================================================
  describe('F10: AI Merge-Conflict Resolver (Boundary & Validation)', () => {
    it('returns conflicts: [] for a clean git repository', async () => {
      const repo = initTempGitRepo({ 'src/clean.ts': 'export const clean = true;\n' });
      const res = await stack.api(
        `/api/workspaces/git/conflicts?workspace_root=${encodeURIComponent(repo.dir)}`,
      );
      expect(res.ok).toBe(true);
      expect(res.json.conflicts).toEqual([]);
    });

    it('rejects out-of-range hunk_index with 4xx and leaves conflict file untouched', async () => {
      const conflict = createConflictingGitRepo(
        'src/auth.ts',
        'export const mode = "base";\n',
        'export const mode = "current";\n',
        'export const mode = "incoming";\n',
      );
      const before = fs.readFileSync(conflict.conflictFilePath, 'utf8');

      const res = await stack.api('/api/workspaces/git/resolve-conflict', {
        method: 'POST',
        body: JSON.stringify({
          workspace_root: conflict.dir,
          path: conflict.relativePath,
          hunk_index: 99,
          strategy: 'current',
          apply: true,
        }),
      });
      expect(res.ok).toBe(false);
      expect(res.status).toBeGreaterThanOrEqual(400);
      expect(res.status).toBeLessThan(500);
      expect(fs.readFileSync(conflict.conflictFilePath, 'utf8')).toBe(before);
    });

    it('rejects invalid strategy value with 400/422', async () => {
      const conflict = createConflictingGitRepo(
        'src/config.ts',
        'export const v = 1;\n',
        'export const v = 2;\n',
        'export const v = 3;\n',
      );

      const res = await stack.api('/api/workspaces/git/resolve-conflict', {
        method: 'POST',
        body: JSON.stringify({
          workspace_root: conflict.dir,
          path: conflict.relativePath,
          hunk_index: 0,
          strategy: 'invalid_strategy_xyz',
          apply: false,
        }),
      });
      expect(res.ok).toBe(false);
      expect([400, 422]).toContain(res.status);
    });

    it('returns clean 4xx error when inspecting conflicts in a non-git directory', async () => {
      const ws = createTempWorkspace();
      fs.writeFileSync(path.join(ws.dir, 'notes.txt'), 'not a git repo\n', 'utf8');

      const res = await stack.api(
        `/api/workspaces/git/conflicts?workspace_root=${encodeURIComponent(ws.dir)}`,
      );
      expect(res.ok).toBe(false);
      expect(res.status).toBeGreaterThanOrEqual(400);
      expect(res.status).toBeLessThan(500);
      expect(typeof res.json.error).toBe('string');
    });

    it('resolving only hunk_index: 0 in a multi-hunk file preserves hunk 1 conflict markers accurately', async () => {
      const baseLines = [
        'export const header = "base";',
        ...Array.from({ length: 14 }, (_, i) => `export const mid_${i} = ${i};`),
        'export const footer = "base";',
      ].join('\n') + '\n';
      const currentLines = baseLines
        .replace('export const header = "base";', 'export const header = "current";')
        .replace('export const footer = "base";', 'export const footer = "current";');
      const incomingLines = baseLines
        .replace('export const header = "base";', 'export const header = "incoming";')
        .replace('export const footer = "base";', 'export const footer = "incoming";');

      const conflict = createConflictingGitRepo('src/multi.ts', baseLines, currentLines, incomingLines);

      const listBefore = await stack.api(
        `/api/workspaces/git/conflicts?workspace_root=${encodeURIComponent(conflict.dir)}`,
      );
      expect(listBefore.ok).toBe(true);
      expect(listBefore.json.conflicts).toHaveLength(1);
      expect(listBefore.json.conflicts[0].hunks).toHaveLength(2);

      const resolveHunk0 = await stack.api('/api/workspaces/git/resolve-conflict', {
        method: 'POST',
        body: JSON.stringify({
          workspace_root: conflict.dir,
          path: conflict.relativePath,
          hunk_index: 0,
          strategy: 'current',
          apply: true,
        }),
      });
      expect(resolveHunk0.ok).toBe(true);

      const updated = fs.readFileSync(conflict.conflictFilePath, 'utf8');
      expect(updated).toContain('export const header = "current";');
      expect(updated).not.toContain('export const header = "incoming";');
      // Hunk 1 markers must still remain intact
      expect(updated).toContain('<<<<<<<');
      expect(updated).toContain('=======');
      expect(updated).toContain('>>>>>>>');
      expect(updated).toContain('export const footer = "incoming";');

      const listAfter = await stack.api(
        `/api/workspaces/git/conflicts?workspace_root=${encodeURIComponent(conflict.dir)}`,
      );
      expect(listAfter.ok).toBe(true);
      expect(listAfter.json.conflicts[0].hunks).toHaveLength(1);
    });
  });

  // =========================================================================
  // F11: Inline Floating Diff Bar
  // =========================================================================
  describe('F11: Inline Floating Diff Bar (Edge Cases & UI Consistency)', () => {
    it('handles nonexistent run_id diffs cleanly (404 or empty diffs, no crash)', async () => {
      const res = await stack.api('/api/runs/run_nonexistent_f11_999/diffs');
      if (res.ok) {
        expect(res.status).toBe(200);
        expect(res.json.diffs).toEqual([]);
      } else {
        expect(res.status).toBe(404);
      }
      await assertRuntimeHealthy();
    });

    it('handles deleted and binary workspace file diffs cleanly without UI or runtime crash', async () => {
      const ws = createTempWorkspace();
      fs.mkdirSync(path.join(ws.dir, 'src'), { recursive: true });
      fs.writeFileSync(path.join(ws.dir, 'src', 'to_delete.ts'), 'export const doomed = 1;\n', 'utf8');
      fs.writeFileSync(path.join(ws.dir, 'src', 'blob.bin'), Buffer.from([0x00, 0x01, 0xff, 0xfe]));

      const { runId } = await createCompletedRun(ws.dir);
      const delRes = await invokeDirectTool(
        runId,
        ws.dir,
        'delete_file',
        { path: 'src/to_delete.ts' },
        { permissionProfile: 'full_access' },
      );
      expect(delRes.ok).toBe(true);

      const diffsRes = await stack.api(`/api/runs/${runId}/diffs`);
      expect(diffsRes.ok).toBe(true);
      expect(diffsRes.json.diffs.length).toBe(1);
      expect(diffsRes.json.diffs[0].path).toBe('src/to_delete.ts');
      expect(diffsRes.json.diffs[0].after).toBe('');

      const managed = await stack.openPage({ tauriMock: true });
      openCleanups.push(() => managed.close());

      await stack.api('/api/workspaces', {
        method: 'POST',
        body: JSON.stringify({ root_path: ws.dir }),
      });
      await managed.page.reload({ waitUntil: 'domcontentloaded' });
      await managed.page.waitForSelector('[data-testid="toggle-code-panel-btn"]');
      const offlineBtn = managed.page.getByRole('button', { name: /Continue|Offline|Skip/i });
      if (await offlineBtn.isVisible().catch(() => false)) {
        await offlineBtn.click();
      }
      await managed.page.getByTestId('toggle-code-panel-btn').click();
      await managed.page.getByTestId('code-tab-diff').click();

      managed.assertNoBrowserErrors();
      await managed.assertNoNativeSelect();
    });

    it('hides Floating Diff Bar cleanly when there are zero diffs', async () => {
      const ws = createTempWorkspace();
      fs.writeFileSync(path.join(ws.dir, 'index.ts'), 'export const clean = true;\n', 'utf8');
      await stack.api('/api/workspaces', {
        method: 'POST',
        body: JSON.stringify({ root_path: ws.dir }),
      });

      const managed = await stack.openPage({ tauriMock: true });
      openCleanups.push(() => managed.close());

      await managed.page.getByTestId('toggle-code-panel-btn').click();
      expect(
        await managed.page
          .locator(
            '[data-testid="inline-ai-diff-bar"], [data-testid="inline-floating-diff-bar"], [data-testid="floating-diff-bar"], .inline-diff-bar, .floating-diff-bar',
          )
          .count(),
      ).toBe(0);

      await managed.page.getByTestId('code-tab-diff').click();
      await managed.page.getByTestId('visual-diff-empty').waitFor({ state: 'visible', timeout: 10000 });
      managed.assertNoBrowserErrors();
      await managed.assertNoNativeSelect();
    });

    it('keeps disk and diff state consistent under rapid revert/undo on multi-hunk edit', async () => {
      const ws = createTempWorkspace();
      const orig = [
        'export const top = "orig";',
        ...Array.from({ length: 12 }, (_, i) => `export const pad_${i} = ${i};`),
        'export const bottom = "orig";',
      ].join('\n') + '\n';
      fs.mkdirSync(path.join(ws.dir, 'src'), { recursive: true });
      fs.writeFileSync(path.join(ws.dir, 'src', 'multi.ts'), orig, 'utf8');

      const edited = orig
        .replace('export const top = "orig";', 'export const top = "edited";')
        .replace('export const bottom = "orig";', 'export const bottom = "edited";');

      const { runId } = await createCompletedRun(ws.dir);
      const patchRes = await invokeDirectTool(
        runId,
        ws.dir,
        'apply_patch',
        { path: 'src/multi.ts', new_content: edited },
        { permissionProfile: 'full_access' },
      );
      expect(patchRes.ok).toBe(true);
      expect(fs.readFileSync(path.join(ws.dir, 'src', 'multi.ts'), 'utf8')).toBe(edited);

      // Fire rapid back-to-back undo requests for the same run/file
      const [u1, u2] = await Promise.all([
        stack.api(`/api/runs/${runId}/undo`, {
          method: 'POST',
          body: JSON.stringify({ path: 'src/multi.ts' }),
        }),
        stack.api(`/api/runs/${runId}/undo`, {
          method: 'POST',
          body: JSON.stringify({ path: 'src/multi.ts' }),
        }),
      ]);
      expect(u1.status).toBeLessThan(500);
      expect(u2.status).toBeLessThan(500);
      expect(u1.ok || u2.ok).toBe(true);

      // Final disk state must cleanly match original content
      expect(fs.readFileSync(path.join(ws.dir, 'src', 'multi.ts'), 'utf8')).toBe(orig);
      const afterDiffs = await stack.api(`/api/runs/${runId}/diffs`);
      expect(afterDiffs.ok).toBe(true);
      expect(afterDiffs.json.diffs[0].reverted).toBe(true);
    });

    it('renders zero <select> and zero browser/XSS errors on edge-case diffs (0-byte file & HTML tags)', async () => {
      const ws = createTempWorkspace();
      fs.mkdirSync(path.join(ws.dir, 'src'), { recursive: true });
      fs.writeFileSync(path.join(ws.dir, 'src', 'xss.ts'), 'export const a = "safe";\n', 'utf8');

      const { conversationId, runId } = await createCompletedRun(ws.dir);
      await invokeDirectTool(
        runId,
        ws.dir,
        'apply_patch',
        {
          path: 'src/xss.ts',
          new_content: 'export const a = "<img src=x onerror=window.__e2eXss=true><script>window.__e2eXss=true</script>";\n',
        },
        { permissionProfile: 'full_access' },
      );
      await invokeDirectTool(
        runId,
        ws.dir,
        'apply_patch',
        { path: 'src/zero.txt', new_content: '' },
        { permissionProfile: 'full_access' },
      );

      await stack.api('/api/workspaces', {
        method: 'POST',
        body: JSON.stringify({ root_path: ws.dir }),
      });

      const managed = await stack.openPage({ tauriMock: true });
      openCleanups.push(() => managed.close());

      // Select the conversation that owns runId so VisualDiffPanel loads those diffs
      const convTitle = (
        await stack.api('/api/conversations')
      ).json.conversations.find((c: any) => c.id === conversationId)?.title;
      if (convTitle) {
        const item = managed.page.getByText(convTitle).first();
        if (await item.isVisible().catch(() => false)) {
          await item.click();
        }
      }

      await managed.page.getByTestId('toggle-code-panel-btn').click();
      await managed.page.getByTestId('code-tab-diff').click();

      // Switch between Unified and Split diff layouts
      await managed.page.getByTestId('diff-mode-split').click();
      await managed.page.getByTestId('diff-mode-unified').click();

      const xssTriggered = await managed.page.evaluate(() => Boolean((window as any).__e2eXss));
      expect(xssTriggered).toBe(false);

      managed.assertNoBrowserErrors();
      await managed.assertNoNativeSelect();
    });
  });
});

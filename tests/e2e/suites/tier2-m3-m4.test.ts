import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  cleanupAllTempWorkspaces,
  createMinimalWavBase64,
  createTempWorkspace,
  initTempGitRepo,
  parsePngDimensions,
} from '../helpers/fixtures.ts';
import {
  startIsolatedStack,
  type IsolatedStack,
  type SseEventRecord,
} from '../helpers/harness.ts';
import { startMockConnectorServer, type MockConnectorServer } from '../helpers/mock-connector.ts';
import { startMockLlmServer, type MockLlmServer } from '../helpers/mock-llm.ts';
import { startAuthMcpServer, type AuthMcpServer } from '../helpers/mock-mcp.ts';
import { emitTauriEvent } from '../helpers/tauri-mock.ts';

function uid(prefix: string): string {
  return `${prefix}_${crypto.randomBytes(5).toString('hex')}`;
}

function assertNoNonFiniteJsonNumbers(value: unknown, label = 'payload'): void {
  const serialized = JSON.stringify(value);
  expect(serialized, `${label} serialized JSON`).not.toMatch(/\b(NaN|Infinity|-Infinity)\b/);
  const visit = (v: unknown, trail: string) => {
    if (typeof v === 'number') {
      expect(Number.isFinite(v), `${trail} should be finite, got ${v}`).toBe(true);
      return;
    }
    if (Array.isArray(v)) {
      v.forEach((item, idx) => visit(item, `${trail}[${idx}]`));
      return;
    }
    if (v && typeof v === 'object') {
      for (const [k, child] of Object.entries(v)) {
        visit(child, `${trail}.${k}`);
      }
    }
  };
  visit(value, label);
}

async function setupMockProvider(stack: IsolatedStack, mockLlm: MockLlmServer): Promise<void> {
  const reg = await stack.registerMockLlm(mockLlm.url);
  expect(reg.ok).toBe(true);
  await stack.api('/api/models/refresh', {
    method: 'POST',
    body: JSON.stringify({ provider_id: 'mock_oai' }),
  });
}

async function createConv(
  stack: IsolatedStack,
  opts: { title?: string; workspaceRoot?: string | null; botId?: string; modelId?: string } = {},
): Promise<string> {
  const res = await stack.api('/api/conversations', {
    method: 'POST',
    body: JSON.stringify({
      title: opts.title ?? uid('conv'),
      workspace_root: opts.workspaceRoot ?? null,
    }),
  });
  expect(res.ok).toBe(true);
  const id = String(res.json.id);
  await stack.api(`/api/conversations/${id}`, {
    method: 'PATCH',
    body: JSON.stringify({
      provider_id: 'mock_oai',
      model_id: opts.modelId ?? 'mock-coder',
      bot_id: opts.botId ?? 'bot_koordinator',
      ...(opts.workspaceRoot !== undefined ? { workspace_root: opts.workspaceRoot } : {}),
    }),
  });
  return id;
}

async function startRunAndCollectSse(
  stack: IsolatedStack,
  body: Record<string, unknown>,
  timeoutMs = 20000,
): Promise<{
  runId: string;
  events: SseEventRecord[];
  terminalEvent: SseEventRecord;
  runSnapshot: any;
}> {
  const startRes = await stack.api('/api/runs', {
    method: 'POST',
    body: JSON.stringify({
      execution_mode: 'execute',
      permission_profile: 'full_access',
      provider_id: 'mock_oai',
      model_id: 'mock-coder',
      bot_id: 'bot_koordinator',
      async_mode: true,
      ...body,
    }),
  });
  expect(startRes.ok, `POST /api/runs failed (${startRes.status}): ${startRes.text}`).toBe(true);
  const runId = String(startRes.json.run_id);
  expect(runId).toBeTruthy();

  const sse = await stack.openSse(`/api/runs/${runId}/events`, { queryToken: true });
  try {
    const terminalEvent = await sse.waitFor(
      (ev) =>
        ev.event === 'run_completed' ||
        ev.event === 'run_failed' ||
        ev.event === 'run_canceled' ||
        ev.data?.kind === 'run_completed' ||
        ev.data?.kind === 'run_failed' ||
        ev.data?.kind === 'run_canceled',
      timeoutMs,
    );
    const snap = await stack.api(`/api/runs/${runId}`);
    return {
      runId,
      events: [...sse.events],
      terminalEvent,
      runSnapshot: snap.json,
    };
  } finally {
    sse.close();
  }
}

function getEventKind(ev: SseEventRecord): string {
  return String(ev.data?.kind ?? ev.event ?? '');
}

function runGitCmd(cwd: string, args: string[]): { status: number; stdout: string; stderr: string } {
  const res = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
  });
  return {
    status: res.status ?? -1,
    stdout: res.stdout ?? '',
    stderr: res.stderr ?? '',
  };
}

let sharedUiMockLlm: MockLlmServer | null = null;
let sharedUiStack: IsolatedStack | null = null;

async function ensureUiStack(): Promise<{ stack: IsolatedStack; mockLlm: MockLlmServer }> {
  if (!sharedUiMockLlm) {
    sharedUiMockLlm = await startMockLlmServer();
  }
  if (!sharedUiStack) {
    sharedUiStack = await startIsolatedStack({ needVite: true });
    await setupMockProvider(sharedUiStack, sharedUiMockLlm);
  }
  sharedUiMockLlm.reset();
  return { stack: sharedUiStack, mockLlm: sharedUiMockLlm };
}

afterAll(async () => {
  await sharedUiStack?.stop();
  sharedUiStack = null;
  await sharedUiMockLlm?.close();
  sharedUiMockLlm = null;
}, 90000);

// ============================================================================
// F12 — ThinkingDrawer Telemetry (Tier 2 Boundary & Corner Cases)
// ============================================================================
describe('Tier 2 [F12] ThinkingDrawer Telemetry — Boundary & Error Cases', () => {
  let mockLlm: MockLlmServer;
  let stack: IsolatedStack;

  beforeAll(async () => {
    mockLlm = await startMockLlmServer();
    stack = await startIsolatedStack({ needVite: false });
    await setupMockProvider(stack, mockLlm);
  }, 90000);

  beforeEach(() => {
    mockLlm.reset();
  });

  afterEach(() => {
    cleanupAllTempWorkspaces();
  });

  afterAll(async () => {
    await stack?.stop();
    await mockLlm?.close();
  });

  it('F12.1: run with zero thinking / empty reasoning_content produces finite telemetry without NaN or Infinity tok/s', async () => {
    mockLlm.enqueue({
      reasoningContent: '',
      content: 'Concise direct answer with no reasoning trace.',
      usage: { prompt_tokens: 24, completion_tokens: 12, total_tokens: 36 },
    });

    const convId = await createConv(stack);
    const { events, terminalEvent } = await startRunAndCollectSse(stack, {
      conversation_id: convId,
      user_prompt: 'Reply directly without reasoning.',
    });

    expect(getEventKind(terminalEvent)).toBe('run_completed');
    const telemetryEvents = events.filter((ev) =>
      ['turn_thinking', 'step_completed', 'run_completed'].includes(getEventKind(ev)),
    );
    expect(telemetryEvents.length).toBeGreaterThanOrEqual(1);

    for (const ev of telemetryEvents) {
      assertNoNonFiniteJsonNumbers(ev.data, `event:${getEventKind(ev)}`);
      const payload = ev.data?.payload ?? ev.data ?? {};
      if (payload.tokens_per_sec !== undefined && payload.tokens_per_sec !== null) {
        expect(typeof payload.tokens_per_sec).toBe('number');
        expect(Number.isFinite(payload.tokens_per_sec)).toBe(true);
        expect(payload.tokens_per_sec).toBeGreaterThanOrEqual(0);
      }
      for (const timingKey of ['ttft_ms', 'thinking_ms', 'llm_ms', 'tool_ms', 'total_ms']) {
        if (payload[timingKey] !== undefined && payload[timingKey] !== null) {
          expect(Number.isFinite(payload[timingKey])).toBe(true);
          expect(payload[timingKey]).toBeGreaterThanOrEqual(0);
        }
      }
    }
  });

  it('F12.2: run with 0 completion tokens avoids divide-by-zero (tokens_per_sec is 0 or null)', async () => {
    mockLlm.enqueue({
      reasoningContent: '',
      content: '',
      usage: { prompt_tokens: 18, completion_tokens: 0, total_tokens: 18 },
    });

    const convId = await createConv(stack);
    const { events, terminalEvent } = await startRunAndCollectSse(stack, {
      conversation_id: convId,
      user_prompt: 'Edge case zero completion tokens.',
    });

    const kind = getEventKind(terminalEvent);
    expect(['run_completed', 'run_failed']).toContain(kind);

    const stepOrDone = events.filter((ev) =>
      ['step_completed', 'run_completed'].includes(getEventKind(ev)),
    );
    expect(stepOrDone.length).toBeGreaterThanOrEqual(1);

    for (const ev of stepOrDone) {
      assertNoNonFiniteJsonNumbers(ev.data, 'zero-token-telemetry');
      const payload = ev.data?.payload ?? ev.data ?? {};
      if (payload.tokens_per_sec !== undefined) {
        expect(payload.tokens_per_sec === null || payload.tokens_per_sec === 0).toBe(true);
      }
    }
  });

  it('F12.3: failed/errored LLM step records latency breakdown cleanly without NaN or Infinity', async () => {
    mockLlm.enqueue({
      status: 500,
      delayMs: 35,
      errorBody: { error: { message: 'Simulated upstream 500 error for telemetry test' } },
    });

    const convId = await createConv(stack);
    const { events, terminalEvent, runSnapshot } = await startRunAndCollectSse(stack, {
      conversation_id: convId,
      user_prompt: 'Trigger upstream LLM 500 failure.',
    });

    expect(getEventKind(terminalEvent)).toBe('run_failed');
    expect(runSnapshot.run?.status).toBe('failed');

    for (const ev of events) {
      assertNoNonFiniteJsonNumbers(ev.data, `failed-run-ev:${getEventKind(ev)}`);
      const payload = ev.data?.payload ?? ev.data ?? {};
      for (const timingKey of ['ttft_ms', 'thinking_ms', 'llm_ms', 'tool_ms', 'total_ms']) {
        if (payload[timingKey] !== undefined && payload[timingKey] !== null) {
          expect(Number.isFinite(payload[timingKey])).toBe(true);
          expect(payload[timingKey]).toBeGreaterThanOrEqual(0);
        }
      }
    }
  });

  it('F12.4: multi-step tool + final turn sums cumulative usage accurately across step_completed and run_completed', async () => {
    const ws = createTempWorkspace();
    fs.writeFileSync(path.join(ws.dir, 'notes.txt'), 'line 1\nline 2\n', 'utf8');

    mockLlm.enqueue({
      delayMs: 15,
      reasoningContent: 'Step 1: reading workspace file.',
      toolCalls: [
        {
          id: 'call_f12_read',
          name: 'read_file_range',
          arguments: { path: 'notes.txt', start_line: 1, end_line: 10 },
        },
      ],
      usage: { prompt_tokens: 45, completion_tokens: 15, total_tokens: 60 },
    });
    mockLlm.enqueue({
      delayMs: 15,
      reasoningContent: 'Step 2: synthesizing final answer.',
      content: 'Read notes.txt successfully.',
      usage: { prompt_tokens: 90, completion_tokens: 30, total_tokens: 120 },
    });

    const convId = await createConv(stack, { workspaceRoot: ws.dir });
    const { events, terminalEvent } = await startRunAndCollectSse(stack, {
      conversation_id: convId,
      workspace_root: ws.dir,
      user_prompt: 'Read notes.txt and summarize.',
    });

    expect(getEventKind(terminalEvent)).toBe('run_completed');
    const stepEvents = events.filter((ev) => getEventKind(ev) === 'step_completed');
    expect(stepEvents.length).toBeGreaterThanOrEqual(2);

    const payload = terminalEvent.data?.payload ?? terminalEvent.data ?? {};
    assertNoNonFiniteJsonNumbers(payload, 'run_completed.payload');
    const usage = payload.usage ?? payload.cumulative_usage;
    expect(usage, 'run_completed should include cumulative usage').toBeDefined();
    expect(usage.prompt_tokens).toBe(135);
    expect(usage.completion_tokens).toBe(45);
    expect(usage.total_tokens).toBe(180);
  });

  it('F12.5: Playwright ThinkingDrawer handles long unbroken step logs and empty reasoning without overflow or console errors', async () => {
    const { stack: uiStack, mockLlm: uiMockLlm } = await ensureUiStack();
    const longReasoning = 'LONG_TRACE_' + 'X'.repeat(4000);
    uiMockLlm.enqueue({
      reasoningContent: longReasoning,
      content: 'Completed long-trace response.',
      usage: { prompt_tokens: 50, completion_tokens: 120, total_tokens: 170 },
    });

    const convId = await createConv(uiStack, { title: 'F12 Drawer Overflow Check' });
    const managed = await uiStack.openPage({ viewport: { width: 1280, height: 800 }, tauriMock: true });
    try {
      await managed.page.getByTestId(`conv-row-${convId}`).click();
      await managed.page.getByTestId('composer-input').fill('Test long ThinkingDrawer rendering');
      await managed.page.getByTestId('composer-input').press('Enter');

      const drawer = managed.page.getByTestId('thinking-drawer').first();
      await drawer.waitFor({ state: 'visible', timeout: 20000 });
      await managed.page.waitForFunction(
        () => document.body.innerText.includes('Completed long-trace response.'),
        null,
        { timeout: 20000 },
      );

      // Verify zero horizontal overflow on page and ThinkingDrawer
      const overflowCheck = await managed.page.evaluate(() => {
        const docOverflow = document.documentElement.scrollWidth > window.innerWidth + 2;
        const drawerEl = document.querySelector('[data-testid="thinking-drawer"]') as HTMLElement | null;
        const drawerOverflow = drawerEl ? drawerEl.scrollWidth > drawerEl.clientWidth + 4 : false;
        return { docOverflow, drawerOverflow };
      });
      expect(overflowCheck.docOverflow).toBe(false);
      expect(overflowCheck.drawerOverflow).toBe(false);

      // Collapse & expand toggle remains interactive
      const toggleBtn = drawer.locator('button').first();
      await toggleBtn.click();
      await toggleBtn.click();
      expect(await managed.page.getByTestId('thinking-drawer-body').first().isVisible()).toBe(true);

      managed.assertNoBrowserErrors();
      await managed.assertNoNativeSelect();
    } finally {
      await managed.close();
    }
  });
});

// ============================================================================
// F13 — Per-Bot Thinking & Adaptive Mode (Tier 2 Boundary & Error Cases)
// ============================================================================
describe('Tier 2 [F13] Per-Bot Thinking & Adaptive Mode — Boundary & Error Cases', () => {
  let mockLlm: MockLlmServer;
  let stack: IsolatedStack;

  beforeAll(async () => {
    mockLlm = await startMockLlmServer();
    stack = await startIsolatedStack({ needVite: false });
    await setupMockProvider(stack, mockLlm);
  }, 90000);

  beforeEach(() => {
    mockLlm.reset();
  });

  afterEach(() => {
    cleanupAllTempWorkspaces();
  });

  afterAll(async () => {
    await stack?.stop();
    await mockLlm?.close();
  });

  it('F13.1: invalid reasoning_effort value ("ultra") rejected with 4xx on bot create and update', async () => {
    const badCreate = await stack.api('/api/bots', {
      method: 'POST',
      body: JSON.stringify({
        name: uid('InvalidEffortBot'),
        role: 'specialist',
        system_prompt: 'Test bot',
        model_policy: 'balanced',
        enabled_skills: [],
        reasoning_effort: 'ultra',
      }),
    });
    expect(badCreate.status).toBeGreaterThanOrEqual(400);
    expect(badCreate.status).toBeLessThan(500);

    // Create a valid bot first, then verify invalid PUT leaves valid setting intact
    const validCreate = await stack.api('/api/bots', {
      method: 'POST',
      body: JSON.stringify({
        name: uid('ValidEffortBot'),
        role: 'specialist',
        system_prompt: 'Valid bot',
        model_policy: 'balanced',
        enabled_skills: [],
        reasoning_effort: 'medium',
      }),
    });
    expect(validCreate.ok).toBe(true);
    const botId = String(validCreate.json.bot.id);

    const badUpdate = await stack.api(`/api/bots/${botId}`, {
      method: 'PUT',
      body: JSON.stringify({
        name: validCreate.json.bot.name,
        role: 'specialist',
        system_prompt: 'Valid bot',
        model_policy: 'balanced',
        enabled_skills: [],
        reasoning_effort: 'ultra',
      }),
    });
    expect(badUpdate.status).toBeGreaterThanOrEqual(400);
    expect(badUpdate.status).toBeLessThan(500);

    const listRes = await stack.api('/api/bots');
    const persisted = (listRes.json.bots as any[]).find((b) => b.id === botId);
    expect(persisted?.reasoning_effort).toBe('medium');
  });

  it('F13.2: Adaptive bot on direct non-tool answer uses "medium" without unnecessary "low" step', async () => {
    const createBot = await stack.api('/api/bots', {
      method: 'POST',
      body: JSON.stringify({
        name: uid('AdaptiveDirectBot'),
        role: 'coordinator',
        system_prompt: 'Answer directly when no tools are needed.',
        model_policy: 'balanced',
        enabled_skills: [],
        reasoning_effort: 'adaptive',
      }),
    });
    expect(createBot.ok).toBe(true);
    const botId = String(createBot.json.bot.id);

    mockLlm.enqueue({
      content: 'Direct synthesis answer without tools.',
    });

    const convId = await createConv(stack, { botId });
    const { terminalEvent } = await startRunAndCollectSse(stack, {
      conversation_id: convId,
      bot_id: botId,
      user_prompt: 'What is 2 + 2? Answer directly.',
    });

    expect(getEventKind(terminalEvent)).toBe('run_completed');
    expect(mockLlm.seenRequests).toHaveLength(1);
    expect(mockLlm.seenRequests[0].reasoningEffort).toBe('medium');
  });

  it('F13.3: Adaptive bot across 3+ tool steps stays "low" during tool calls until final synthesis "medium"', async () => {
    const ws = createTempWorkspace();
    fs.writeFileSync(path.join(ws.dir, 'a.txt'), 'alpha\n', 'utf8');
    fs.writeFileSync(path.join(ws.dir, 'b.txt'), 'beta\n', 'utf8');
    fs.writeFileSync(path.join(ws.dir, 'c.txt'), 'gamma\n', 'utf8');

    const createBot = await stack.api('/api/bots', {
      method: 'POST',
      body: JSON.stringify({
        name: uid('AdaptiveMultiStepBot'),
        role: 'builder',
        system_prompt: 'Inspect files step-by-step then summarize.',
        model_policy: 'coding_strong',
        enabled_skills: [],
        reasoning_effort: 'adaptive',
      }),
    });
    expect(createBot.ok).toBe(true);
    const botId = String(createBot.json.bot.id);

    for (const file of ['a.txt', 'b.txt', 'c.txt']) {
      mockLlm.enqueue({
        reasoningContent: `Reading ${file}`,
        toolCalls: [
          {
            id: uid('call_read'),
            name: 'read_file_range',
            arguments: { path: file, start_line: 1, end_line: 10 },
          },
        ],
      });
    }
    mockLlm.enqueue({
      reasoningContent: 'Final synthesis over all 3 files.',
      content: 'All 3 files read: alpha, beta, gamma.',
    });

    const convId = await createConv(stack, { botId, workspaceRoot: ws.dir });
    const { terminalEvent } = await startRunAndCollectSse(stack, {
      conversation_id: convId,
      workspace_root: ws.dir,
      bot_id: botId,
      user_prompt: 'Read a.txt, b.txt, and c.txt then summarize.',
    });

    expect(getEventKind(terminalEvent)).toBe('run_completed');
    expect(mockLlm.seenRequests.length).toBeGreaterThanOrEqual(4);

    const toolTurns = mockLlm.seenRequests.slice(0, -1);
    const finalTurn = mockLlm.seenRequests[mockLlm.seenRequests.length - 1];
    for (const req of toolTurns) {
      expect(req.reasoningEffort).toBe('low');
    }
    expect(finalTurn.reasoningEffort).toBe('medium');
  });

  it('F13.4: explicit "high" bot does NOT downgrade to "low" during tool steps', async () => {
    const ws = createTempWorkspace();
    fs.writeFileSync(path.join(ws.dir, 'target.txt'), 'important content\n', 'utf8');

    const createBot = await stack.api('/api/bots', {
      method: 'POST',
      body: JSON.stringify({
        name: uid('HighEffortBot'),
        role: 'reviewer',
        system_prompt: 'Always think thoroughly.',
        model_policy: 'reasoning',
        enabled_skills: [],
        reasoning_effort: 'high',
      }),
    });
    expect(createBot.ok).toBe(true);
    const botId = String(createBot.json.bot.id);

    mockLlm.enqueue({
      toolCalls: [
        {
          id: 'call_high_1',
          name: 'read_file_range',
          arguments: { path: 'target.txt', start_line: 1, end_line: 10 },
        },
      ],
    });
    mockLlm.enqueue({
      toolCalls: [
        {
          id: 'call_high_2',
          name: 'read_file_range',
          arguments: { path: 'target.txt', start_line: 1, end_line: 10 },
        },
      ],
    });
    mockLlm.enqueue({
      content: 'Thoroughly inspected target.txt.',
    });

    const convId = await createConv(stack, { botId, workspaceRoot: ws.dir });
    const { terminalEvent } = await startRunAndCollectSse(stack, {
      conversation_id: convId,
      workspace_root: ws.dir,
      bot_id: botId,
      user_prompt: 'Inspect target.txt at high effort.',
    });

    expect(getEventKind(terminalEvent)).toBe('run_completed');
    expect(mockLlm.seenRequests.length).toBe(3);
    for (const req of mockLlm.seenRequests) {
      expect(req.reasoningEffort).toBe('high');
    }
  });

  it('F13.5: updating or deleting one bot preserves other bots reasoning_effort and settings', async () => {
    const resA = await stack.api('/api/bots', {
      method: 'POST',
      body: JSON.stringify({
        name: uid('IsolationBotA'),
        role: 'builder',
        system_prompt: 'Prompt A',
        model_policy: 'coding_strong',
        enabled_skills: [],
        reasoning_effort: 'high',
      }),
    });
    const resB = await stack.api('/api/bots', {
      method: 'POST',
      body: JSON.stringify({
        name: uid('IsolationBotB'),
        role: 'researcher',
        system_prompt: 'Prompt B',
        model_policy: 'balanced',
        enabled_skills: [],
        reasoning_effort: 'adaptive',
      }),
    });
    expect(resA.ok && resB.ok).toBe(true);
    const botA = resA.json.bot;
    const botB = resB.json.bot;

    // Update Bot A
    const updA = await stack.api(`/api/bots/${botA.id}`, {
      method: 'PUT',
      body: JSON.stringify({
        name: `${botA.name}-Updated`,
        role: 'reviewer',
        system_prompt: 'Updated Prompt A',
        model_policy: 'fast_low_cost',
        enabled_skills: [],
        reasoning_effort: 'low',
      }),
    });
    expect(updA.ok).toBe(true);

    // Optionally delete Bot A if DELETE /api/bots/:id is supported
    const delA = await stack.api(`/api/bots/${botA.id}`, { method: 'DELETE' });
    if (delA.ok) {
      const afterDel = await stack.api('/api/bots');
      expect((afterDel.json.bots as any[]).some((b) => b.id === botA.id)).toBe(false);
    }

    // Verify Bot B was completely unaffected
    const botsAfter = await stack.api('/api/bots');
    const persistedB = (botsAfter.json.bots as any[]).find((b) => b.id === botB.id);
    expect(persistedB).toBeDefined();
    expect(persistedB.name).toBe(botB.name);
    expect(persistedB.system_prompt).toBe('Prompt B');
    expect(persistedB.model_policy).toBe('balanced');
    expect(persistedB.reasoning_effort).toBe('adaptive');
  });
});

// ============================================================================
// F14 — /compare A/B Model Arena (Tier 2 Boundary & Error Cases)
// ============================================================================
describe('Tier 2 [F14] /compare A/B Model Arena — Boundary & Error Cases', () => {
  let mockLlm: MockLlmServer;
  let stack: IsolatedStack;

  beforeAll(async () => {
    mockLlm = await startMockLlmServer();
    stack = await startIsolatedStack({ needVite: false });
    await setupMockProvider(stack, mockLlm);
  }, 90000);

  beforeEach(() => {
    mockLlm.reset();
  });

  afterEach(() => {
    cleanupAllTempWorkspaces();
  });

  afterAll(async () => {
    await stack?.stop();
    await mockLlm?.close();
  });

  it('F14.1: empty, whitespace-only, or identical candidates compare request rejected cleanly with 400', async () => {
    const emptyPromptRes = await stack.api('/api/runs/compare', {
      method: 'POST',
      body: JSON.stringify({
        prompt: '',
        candidate_a: { provider_id: 'mock_oai', model_id: 'mock-coder', reasoning_effort: 'low' },
        candidate_b: { provider_id: 'mock_oai', model_id: 'mock-thorough', reasoning_effort: 'high' },
      }),
    });
    expect(emptyPromptRes.status).toBe(400);

    const wsPromptRes = await stack.api('/api/runs/compare', {
      method: 'POST',
      body: JSON.stringify({
        prompt: '   \n\t  ',
        candidate_a: { provider_id: 'mock_oai', model_id: 'mock-coder', reasoning_effort: 'low' },
        candidate_b: { provider_id: 'mock_oai', model_id: 'mock-thorough', reasoning_effort: 'high' },
      }),
    });
    expect(wsPromptRes.status).toBe(400);

    const identicalRes = await stack.api('/api/runs/compare', {
      method: 'POST',
      body: JSON.stringify({
        prompt: 'Compare identical configs',
        candidate_a: { provider_id: 'mock_oai', model_id: 'mock-coder', reasoning_effort: 'medium' },
        candidate_b: { provider_id: 'mock_oai', model_id: 'mock-coder', reasoning_effort: 'medium' },
      }),
    });
    expect(identicalRes.status).toBe(400);
  });

  it('F14.2: one candidate failing (HTTP 500 from Mock LLM) still returns partial arena comparison with error status on failed candidate', async () => {
    mockLlm.addRule({
      match: { model: 'mock-coder' },
      handler: {
        content: 'Candidate A completed successfully.',
        usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 },
      },
    });
    mockLlm.addRule({
      match: { model: 'mock-fast' },
      handler: {
        status: 500,
        errorBody: { error: { message: 'Candidate B simulated outage' } },
      },
    });

    const convId = await createConv(stack);
    const res = await stack.api('/api/runs/compare', {
      method: 'POST',
      body: JSON.stringify({
        conversation_id: convId,
        prompt: 'Explain async cancellation.',
        candidate_a: { provider_id: 'mock_oai', model_id: 'mock-coder', reasoning_effort: 'low' },
        candidate_b: { provider_id: 'mock_oai', model_id: 'mock-fast', reasoning_effort: 'medium' },
      }),
    });

    expect(res.ok).toBe(true);
    expect(res.json.arena_id).toBeTruthy();
    expect(Array.isArray(res.json.results)).toBe(true);
    expect(res.json.results).toHaveLength(2);

    const [resA, resB] = res.json.results as any[];
    expect(resA.status).toBe('completed');
    expect(String(resA.output ?? resA.content ?? resA.response ?? '')).toContain('Candidate A completed');
    expect(['failed', 'error']).toContain(String(resB.status).toLowerCase());
    expect(Boolean(resB.error || resB.error_message)).toBe(true);
  });

  it('F14.3: apply-winner with invalid winner ("c") or unknown arena_id rejected with 4xx', async () => {
    mockLlm.enqueue({ content: 'Winner A output' });
    mockLlm.enqueue({ content: 'Candidate B output' });

    const convId = await createConv(stack);
    const cmpRes = await stack.api('/api/runs/compare', {
      method: 'POST',
      body: JSON.stringify({
        conversation_id: convId,
        prompt: 'Compare two models.',
        candidate_a: { provider_id: 'mock_oai', model_id: 'mock-coder', reasoning_effort: 'low' },
        candidate_b: { provider_id: 'mock_oai', model_id: 'mock-thorough', reasoning_effort: 'high' },
      }),
    });
    expect(cmpRes.ok).toBe(true);
    const arenaId = String(cmpRes.json.arena_id);

    const invalidWinner = await stack.api(`/api/runs/compare/${arenaId}/apply-winner`, {
      method: 'POST',
      body: JSON.stringify({ winner: 'c', conversation_id: convId }),
    });
    expect(invalidWinner.status).toBeGreaterThanOrEqual(400);
    expect(invalidWinner.status).toBeLessThan(500);

    const unknownArena = await stack.api('/api/runs/compare/arena_does_not_exist_999/apply-winner', {
      method: 'POST',
      body: JSON.stringify({ winner: 'a', conversation_id: convId }),
    });
    expect(unknownArena.status).toBe(404);
  });

  it('F14.4: applying winner when winner had no file edits handles gracefully without error', async () => {
    const ws = createTempWorkspace();
    fs.writeFileSync(path.join(ws.dir, 'untouched.txt'), 'stay intact\n', 'utf8');

    mockLlm.addRule({
      match: { model: 'mock-coder' },
      handler: { content: 'Text-only response A with zero file edits.' },
    });
    mockLlm.addRule({
      match: { model: 'mock-thorough' },
      handler: { content: 'Text-only response B with zero file edits.' },
    });

    const convId = await createConv(stack, { workspaceRoot: ws.dir });
    const cmpRes = await stack.api('/api/runs/compare', {
      method: 'POST',
      body: JSON.stringify({
        conversation_id: convId,
        workspace_root: ws.dir,
        prompt: 'Answer a question without modifying files.',
        candidate_a: { provider_id: 'mock_oai', model_id: 'mock-coder', reasoning_effort: 'low' },
        candidate_b: { provider_id: 'mock_oai', model_id: 'mock-thorough', reasoning_effort: 'medium' },
      }),
    });
    expect(cmpRes.ok).toBe(true);

    const applyRes = await stack.api(`/api/runs/compare/${cmpRes.json.arena_id}/apply-winner`, {
      method: 'POST',
      body: JSON.stringify({ winner: 'a', conversation_id: convId }),
    });
    expect(applyRes.ok).toBe(true);
    expect(applyRes.json.ok).toBe(true);
    expect(Array.isArray(applyRes.json.applied_files)).toBe(true);
    expect(applyRes.json.applied_files).toHaveLength(0);
    expect(fs.readFileSync(path.join(ws.dir, 'untouched.txt'), 'utf8')).toBe('stay intact\n');
  });

  it('F14.5: concurrent and repeat apply-winner calls are handled safely without corruption or 500', async () => {
    const ws = createTempWorkspace();
    fs.writeFileSync(path.join(ws.dir, 'target.txt'), 'original\n', 'utf8');

    mockLlm.addRule({
      match: { model: 'mock-coder' },
      handler: (req) => {
        const hasToolResult = req.messages.some((m) => m.role === 'tool');
        if (!hasToolResult) {
          return {
            toolCalls: [
              {
                id: 'call_cmp_a',
                name: 'apply_patch',
                arguments: { path: 'target.txt', new_content: 'winner-a-edit\n' },
              },
            ],
          };
        }
        return { content: 'Applied A.' };
      },
    });
    mockLlm.addRule({
      match: { model: 'mock-fast' },
      handler: { content: 'B text only.' },
    });

    const convId = await createConv(stack, { workspaceRoot: ws.dir });
    const cmpRes = await stack.api('/api/runs/compare', {
      method: 'POST',
      body: JSON.stringify({
        conversation_id: convId,
        workspace_root: ws.dir,
        prompt: 'Update target.txt.',
        candidate_a: { provider_id: 'mock_oai', model_id: 'mock-coder', reasoning_effort: 'low' },
        candidate_b: { provider_id: 'mock_oai', model_id: 'mock-fast', reasoning_effort: 'medium' },
      }),
    });
    expect(cmpRes.ok).toBe(true);
    const arenaId = String(cmpRes.json.arena_id);

    const [r1, r2] = await Promise.all([
      stack.api(`/api/runs/compare/${arenaId}/apply-winner`, {
        method: 'POST',
        body: JSON.stringify({ winner: 'a', conversation_id: convId }),
      }),
      stack.api(`/api/runs/compare/${arenaId}/apply-winner`, {
        method: 'POST',
        body: JSON.stringify({ winner: 'a', conversation_id: convId }),
      }),
    ]);

    expect(r1.status).toBeLessThan(500);
    expect(r2.status).toBeLessThan(500);
    expect(r1.ok || r2.ok).toBe(true);
    for (const r of [r1, r2]) {
      if (!r.ok) {
        expect([400, 409]).toContain(r.status);
      }
    }
    expect(fs.readFileSync(path.join(ws.dir, 'target.txt'), 'utf8')).toBe('winner-a-edit\n');
  });
});

// ============================================================================
// F15 — "Save Workflow as Skill" (Tier 2 Boundary & Error Cases)
// ============================================================================
describe('Tier 2 [F15] Save Workflow as Skill — Boundary & Error Cases', () => {
  let mockLlm: MockLlmServer;
  let stack: IsolatedStack;

  beforeAll(async () => {
    mockLlm = await startMockLlmServer();
    stack = await startIsolatedStack({ needVite: false });
    await setupMockProvider(stack, mockLlm);
  }, 90000);

  beforeEach(() => {
    mockLlm.reset();
  });

  afterEach(() => {
    cleanupAllTempWorkspaces();
  });

  afterAll(async () => {
    await stack?.stop();
    await mockLlm?.close();
  });

  it('F15.1: empty or path-traversal skill name ("" or "../../bad") rejected safely without writing outside skills dir', async () => {
    const ws = createTempWorkspace();
    mockLlm.enqueue({ content: 'Workflow completed cleanly.' });
    const convId = await createConv(stack, { workspaceRoot: ws.dir });
    await startRunAndCollectSse(stack, {
      conversation_id: convId,
      workspace_root: ws.dir,
      user_prompt: 'Run sample workflow.',
    });

    const emptyName = await stack.api('/api/workflows/save-skill', {
      method: 'POST',
      body: JSON.stringify({
        conversation_id: convId,
        name: '',
        description: 'Empty name check',
        scope: 'workspace',
        workspace_root: ws.dir,
      }),
    });
    expect(emptyName.status).toBeGreaterThanOrEqual(400);
    expect(emptyName.status).toBeLessThan(500);

    const traversalName = await stack.api('/api/workflows/save-skill', {
      method: 'POST',
      body: JSON.stringify({
        conversation_id: convId,
        name: '../../bad',
        description: 'Path traversal check',
        scope: 'workspace',
        workspace_root: ws.dir,
      }),
    });
    expect(traversalName.status).toBeGreaterThanOrEqual(400);
    expect(traversalName.status).toBeLessThan(500);
    expect(fs.existsSync(path.resolve(ws.dir, '..', '..', 'bad', 'SKILL.md'))).toBe(false);
    expect(fs.existsSync(path.resolve(ws.dir, 'bad', 'SKILL.md'))).toBe(false);
  });

  it('F15.2: nonexistent conversation_id rejected with 404', async () => {
    const ws = createTempWorkspace();
    const res = await stack.api('/api/workflows/save-skill', {
      method: 'POST',
      body: JSON.stringify({
        conversation_id: 'conv_nonexistent_f15_999',
        name: 'valid-skill-name',
        description: 'Should fail on missing conversation',
        scope: 'workspace',
        workspace_root: ws.dir,
      }),
    });
    expect(res.status).toBe(404);
  });

  it('F15.3: invalid cron_expr when create_schedule=true rejected without writing partial orphan skill or schedule', async () => {
    const ws = createTempWorkspace();
    mockLlm.enqueue({ content: 'Workflow step done.' });
    const convId = await createConv(stack, { workspaceRoot: ws.dir });
    await startRunAndCollectSse(stack, {
      conversation_id: convId,
      workspace_root: ws.dir,
      user_prompt: 'Run workflow before saving.',
    });

    const skillName = uid('orphan-check');
    const beforeSchedules = await stack.api('/api/schedules');
    const beforeCount = Array.isArray(beforeSchedules.json.schedules)
      ? beforeSchedules.json.schedules.length
      : 0;

    const res = await stack.api('/api/workflows/save-skill', {
      method: 'POST',
      body: JSON.stringify({
        conversation_id: convId,
        name: skillName,
        description: 'Should fail atomically on bad cron',
        scope: 'workspace',
        workspace_root: ws.dir,
        create_schedule: true,
        cron_expr: 'invalid * cron expr ???',
        timezone: 'UTC',
      }),
    });
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(res.status).toBeLessThan(500);

    const expectedSkillMd = path.join(ws.dir, '.geminibots', 'skills', skillName, 'SKILL.md');
    expect(fs.existsSync(expectedSkillMd)).toBe(false);

    const skillsRes = await stack.api<{ skills: Array<{ name: string }> }>(
      `/api/skills?workspace_root=${encodeURIComponent(ws.dir)}`,
    );
    expect(skillsRes.ok).toBe(true);
    expect((skillsRes.json.skills ?? []).some((s) => s.name === skillName)).toBe(false);

    const afterSchedules = await stack.api('/api/schedules');
    const afterCount = Array.isArray(afterSchedules.json.schedules)
      ? afterSchedules.json.schedules.length
      : 0;
    expect(afterCount).toBe(beforeCount);
  });

  it('F15.4: duplicate skill name collision handled cleanly (versioned/overwritten or 409) without corrupting SKILL.md', async () => {
    const ws = createTempWorkspace();
    mockLlm.enqueue({ content: 'Workflow for duplicate check.' });
    const convId = await createConv(stack, { workspaceRoot: ws.dir });
    await startRunAndCollectSse(stack, {
      conversation_id: convId,
      workspace_root: ws.dir,
      user_prompt: 'Prepare workflow.',
    });

    const skillName = uid('dup-skill');
    const first = await stack.api('/api/workflows/save-skill', {
      method: 'POST',
      body: JSON.stringify({
        conversation_id: convId,
        name: skillName,
        description: 'First version',
        scope: 'workspace',
        workspace_root: ws.dir,
      }),
    });
    expect(first.ok).toBe(true);
    expect(first.json.ok).toBe(true);
    expect(fs.existsSync(String(first.json.skill_path))).toBe(true);

    const second = await stack.api('/api/workflows/save-skill', {
      method: 'POST',
      body: JSON.stringify({
        conversation_id: convId,
        name: skillName,
        description: 'Second version',
        scope: 'workspace',
        workspace_root: ws.dir,
      }),
    });
    expect(second.status).toBeLessThan(500);
    if (second.ok) {
      expect(second.json.ok).toBe(true);
      const savedPath = String(second.json.skill_path);
      expect(fs.existsSync(savedPath)).toBe(true);
      const rawMd = fs.readFileSync(savedPath, 'utf8');
      expect(rawMd.trimStart().startsWith('---')).toBe(true);
    } else {
      expect(second.status).toBe(409);
    }

    const skillsRes = await stack.api(`/api/skills?workspace_root=${encodeURIComponent(ws.dir)}`);
    expect(skillsRes.ok).toBe(true);
  });

  it('F15.5: Playwright Save Workflow as Skill modal validates required fields before submit without browser errors', async () => {
    const { stack: uiStack, mockLlm: uiMockLlm } = await ensureUiStack();
    const ws = createTempWorkspace();
    uiMockLlm.enqueue({ content: 'Completed workflow ready to save.' });
    const convId = await createConv(uiStack, { title: 'F15 Modal Validation', workspaceRoot: ws.dir });
    await startRunAndCollectSse(uiStack, {
      conversation_id: convId,
      workspace_root: ws.dir,
      user_prompt: 'Execute workflow step.',
    });

    const managed = await uiStack.openPage({ viewport: { width: 1280, height: 800 }, tauriMock: true });
    try {
      let saveSkillPosts = 0;
      await managed.page.route('**/api/workflows/save-skill', async (route) => {
        saveSkillPosts += 1;
        await route.continue();
      });

      await managed.page.getByTestId(`conv-row-${convId}`).click();
      if (!(await managed.page.getByTestId('save-workflow-skill-btn').isVisible().catch(() => false))) {
        await managed.page.getByTestId('right-tools-toggle-btn').click();
      }
      const triggerBtn = managed.page.getByTestId('save-workflow-skill-btn');
      await triggerBtn.waitFor({ state: 'visible', timeout: 15000 });
      await triggerBtn.click();

      const modal = managed.page.getByTestId('save-skill-modal');
      await modal.waitFor({ state: 'visible', timeout: 10000 });

      const nameInput = modal.getByTestId('save-skill-name-input');
      await nameInput.fill('');

      const submitBtn = modal.getByTestId('save-skill-submit-btn');
      const isDisabled = await submitBtn.isDisabled();
      if (!isDisabled) {
        await submitBtn.click();
      }
      expect(saveSkillPosts).toBe(0);
      expect(await modal.isVisible()).toBe(true);

      managed.assertNoBrowserErrors();
      await managed.assertNoNativeSelect();
    } finally {
      await managed.close();
    }
  });
});

// ============================================================================
// F16 — Token, Speed & Error Analytics Dashboard (Tier 2 Boundary & Error Cases)
// ============================================================================
describe('Tier 2 [F16] Token, Speed & Error Analytics Dashboard — Boundary & Error Cases', () => {
  let mockLlm: MockLlmServer;
  let stack: IsolatedStack;

  beforeAll(async () => {
    mockLlm = await startMockLlmServer();
    stack = await startIsolatedStack({ needVite: false });
    await setupMockProvider(stack, mockLlm);
  }, 90000);

  beforeEach(() => {
    mockLlm.reset();
  });

  afterEach(() => {
    cleanupAllTempWorkspaces();
  });

  afterAll(async () => {
    await stack?.stop();
    await mockLlm?.close();
  });

  it('F16.1: fresh empty DB returns zeroed summary and empty arrays without 500 or NaN', async () => {
    const freshStack = await startIsolatedStack({ needVite: false });
    try {
      const res = await freshStack.api('/api/analytics?days=7');
      expect(res.status).toBe(200);
      expect(res.ok).toBe(true);
      assertNoNonFiniteJsonNumbers(res.json, 'empty-analytics');

      expect(res.json.summary).toBeDefined();
      expect(res.json.summary.total_runs).toBe(0);
      expect(res.json.summary.total_tokens ?? 0).toBe(0);
      expect(res.json.summary.error_count ?? 0).toBe(0);
      expect(res.json.summary.error_rate ?? 0).toBe(0);
      expect(Array.isArray(res.json.by_model)).toBe(true);
      expect(res.json.by_model).toHaveLength(0);
      expect(Array.isArray(res.json.by_project)).toBe(true);
      expect(res.json.by_project).toHaveLength(0);
      expect(Array.isArray(res.json.daily_series)).toBe(true);
    } finally {
      await freshStack.stop();
    }
  });

  it('F16.2: invalid days query parameter (0, -5, 9999, non-numeric) clamped or rejected cleanly without 500', async () => {
    for (const daysVal of ['0', '-5', '9999', 'not_a_number']) {
      const res = await stack.api(`/api/analytics?days=${encodeURIComponent(daysVal)}`);
      expect(res.status, `days=${daysVal} must not 500`).toBeLessThan(500);
      if (res.ok) {
        assertNoNonFiniteJsonNumbers(res.json, `analytics?days=${daysVal}`);
        expect(res.json.summary).toBeDefined();
        expect(Array.isArray(res.json.by_model)).toBe(true);
        expect(Array.isArray(res.json.by_project)).toBe(true);
        expect(Array.isArray(res.json.daily_series)).toBe(true);
      } else {
        expect(res.status).toBeGreaterThanOrEqual(400);
        expect(res.status).toBeLessThan(500);
      }
    }
  });

  it('F16.3: workspace_root filter matching no runs returns empty by_project and zeroed summary', async () => {
    const wsActual = createTempWorkspace();
    mockLlm.enqueue({
      content: 'Success in actual workspace.',
      usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 },
    });
    const convId = await createConv(stack, { workspaceRoot: wsActual.dir });
    await startRunAndCollectSse(stack, {
      conversation_id: convId,
      workspace_root: wsActual.dir,
      user_prompt: 'Seed analytics metric in wsActual.',
    });

    const missingWs = path.join(wsActual.dir, 'nonexistent_project_filter_999');
    const res = await stack.api(`/api/analytics?days=7&workspace_root=${encodeURIComponent(missingWs)}`);
    expect(res.ok).toBe(true);
    assertNoNonFiniteJsonNumbers(res.json, 'filtered-analytics');
    expect(res.json.summary.total_runs).toBe(0);
    expect(res.json.by_project).toEqual([]);
  });

  it('F16.4: error runs increment error rate accurately without inflating tokens_per_sec', async () => {
    const isolated = await startIsolatedStack({ needVite: false });
    const localMock = await startMockLlmServer();
    try {
      await setupMockProvider(isolated, localMock);

      // 1 succeeded run
      localMock.enqueue({
        delayMs: 20,
        content: 'Valid completion.',
        usage: { prompt_tokens: 30, completion_tokens: 20, total_tokens: 50 },
      });
      const convOk = await createConv(isolated);
      await startRunAndCollectSse(isolated, {
        conversation_id: convOk,
        user_prompt: 'Run 1 ok',
      });

      // 1 failed run
      localMock.enqueue({
        status: 500,
        delayMs: 20,
        errorBody: { error: { message: 'Run 2 failure' } },
      });
      const convErr = await createConv(isolated);
      await startRunAndCollectSse(isolated, {
        conversation_id: convErr,
        user_prompt: 'Run 2 error',
      });

      const res = await isolated.api('/api/analytics?days=7');
      expect(res.ok).toBe(true);
      assertNoNonFiniteJsonNumbers(res.json, 'error-rate-analytics');

      const summary = res.json.summary;
      expect(summary.total_runs).toBe(2);
      expect(summary.error_count).toBe(1);
      // Support either fractional (0.5) or percentage (50) error_rate representations
      const errRate = Number(summary.error_rate);
      expect(errRate === 0.5 || errRate === 50).toBe(true);

      const avgTps = summary.avg_tokens_per_sec ?? summary.tokens_per_sec ?? 0;
      expect(Number.isFinite(avgTps)).toBe(true);
      expect(avgTps).toBeGreaterThanOrEqual(0);
      expect(avgTps).toBeLessThan(100_000);
    } finally {
      await isolated.stop();
      await localMock.close();
    }
  });

  it('F16.5: unauthorized GET /api/analytics without or with wrong Bearer token returns 401', async () => {
    const noAuth = await fetch(`${stack.runtimeUrl}/api/analytics`);
    expect(noAuth.status).toBe(401);

    const wrongAuth = await fetch(`${stack.runtimeUrl}/api/analytics`, {
      headers: { Authorization: 'Bearer wrong-token-f16' },
    });
    expect(wrongAuth.status).toBe(401);
  });
});

// ============================================================================
// F17 — git worktree Parallel Chat Isolation (Tier 2 Boundary & Error Cases)
// ============================================================================
describe('Tier 2 [F17] git worktree Parallel Chat Isolation — Boundary & Error Cases', () => {
  let mockLlm: MockLlmServer;
  let stack: IsolatedStack;

  beforeAll(async () => {
    mockLlm = await startMockLlmServer();
    stack = await startIsolatedStack({ needVite: false });
    await setupMockProvider(stack, mockLlm);
  }, 90000);

  beforeEach(() => {
    mockLlm.reset();
  });

  afterEach(() => {
    cleanupAllTempWorkspaces();
  });

  afterAll(async () => {
    await stack?.stop();
    await mockLlm?.close();
  });

  it('F17.1: isolate_worktree=true on non-git workspace fails gracefully with clear error', async () => {
    const nonGitWs = createTempWorkspace();
    fs.writeFileSync(path.join(nonGitWs.dir, 'plain.txt'), 'not a git repo\n', 'utf8');

    const convId = await createConv(stack, { workspaceRoot: nonGitWs.dir });
    const startRes = await stack.api('/api/runs', {
      method: 'POST',
      body: JSON.stringify({
        conversation_id: convId,
        workspace_root: nonGitWs.dir,
        bot_id: 'bot_koordinator',
        execution_mode: 'execute',
        permission_profile: 'full_access',
        provider_id: 'mock_oai',
        model_id: 'mock-coder',
        user_prompt: 'Edit plain.txt inside isolated worktree.',
        isolate_worktree: true,
        async_mode: true,
      }),
    });

    if (!startRes.ok) {
      expect(startRes.status).toBeGreaterThanOrEqual(400);
      expect(startRes.status).toBeLessThan(500);
      expect(String(startRes.json.error ?? startRes.text).toLowerCase()).toMatch(/git|worktree/);
    } else {
      const sse = await stack.openSse(`/api/runs/${startRes.json.run_id}/events`, { queryToken: true });
      try {
        const term = await sse.waitFor(
          (ev) => ['run_failed', 'run_completed'].includes(getEventKind(ev)),
          15000,
        );
        expect(getEventKind(term)).toBe('run_failed');
        const snap = await stack.api(`/api/runs/${startRes.json.run_id}`);
        expect(String(snap.json.run?.error_message ?? '').toLowerCase()).toMatch(/git|worktree/);
      } finally {
        sse.close();
      }
    }
  });

  it('F17.2: dirty uncommitted main workspace is preserved cleanly without clobbering uncommitted edits or untracked files', async () => {
    const repo = initTempGitRepo({ 'app.ts': 'export const v = 1;\n' });
    const dirtyContent = 'export const v = 1; // DIRTY_UNCOMMITTED_USER_EDIT\n';
    fs.writeFileSync(path.join(repo.dir, 'app.ts'), dirtyContent, 'utf8');
    fs.writeFileSync(path.join(repo.dir, 'untracked_notes.txt'), 'keep untracked\n', 'utf8');

    mockLlm.enqueue({
      toolCalls: [
        {
          id: 'call_wt_patch',
          name: 'apply_patch',
          arguments: { path: 'app.ts', new_content: 'export const v = 2; // WORKTREE_BOT_EDIT\n' },
        },
      ],
    });
    mockLlm.enqueue({
      content: 'Edited app.ts in isolated worktree.',
    });

    const convId = await createConv(stack, { workspaceRoot: repo.dir });
    const { terminalEvent } = await startRunAndCollectSse(stack, {
      conversation_id: convId,
      workspace_root: repo.dir,
      user_prompt: 'Modify app.ts in isolated worktree.',
      isolate_worktree: true,
    });

    expect(getEventKind(terminalEvent)).toBe('run_completed');
    expect(fs.readFileSync(path.join(repo.dir, 'app.ts'), 'utf8')).toBe(dirtyContent);
    expect(fs.readFileSync(path.join(repo.dir, 'untracked_notes.txt'), 'utf8')).toBe('keep untracked\n');
  });

  it('F17.3: merge conflict during worktrees/merge returns structured conflict info rather than corrupting main branch', async () => {
    const repo = initTempGitRepo({ 'conflict.txt': 'base\n' });

    mockLlm.enqueue({
      toolCalls: [
        {
          id: 'call_wt_conflict',
          name: 'apply_patch',
          arguments: { path: 'conflict.txt', new_content: 'worktree-branch-edit\n' },
        },
      ],
    });
    mockLlm.enqueue({ content: 'Edited conflict.txt in worktree.' });

    const convId = await createConv(stack, { workspaceRoot: repo.dir });
    const { terminalEvent } = await startRunAndCollectSse(stack, {
      conversation_id: convId,
      workspace_root: repo.dir,
      user_prompt: 'Edit conflict.txt in isolated worktree.',
      isolate_worktree: true,
    });
    expect(getEventKind(terminalEvent)).toBe('run_completed');

    const wtList = await stack.api(
      `/api/workspaces/worktrees?workspace_root=${encodeURIComponent(repo.dir)}`,
    );
    expect(wtList.ok).toBe(true);
    const worktrees = wtList.json.worktrees as any[];
    expect(worktrees.length).toBeGreaterThanOrEqual(1);
    const wt = worktrees[0];
    const wtPath = wt.worktree_path ?? wt.path;
    expect(wtPath).toBeTruthy();

    // Commit a conflicting change on main branch
    fs.writeFileSync(path.join(repo.dir, 'conflict.txt'), 'main-branch-edit\n', 'utf8');
    expect(runGitCmd(repo.dir, ['add', 'conflict.txt']).status).toBe(0);
    expect(runGitCmd(repo.dir, ['commit', '-m', 'Conflicting main commit']).status).toBe(0);

    const mergeRes = await stack.api('/api/workspaces/worktrees/merge', {
      method: 'POST',
      body: JSON.stringify({
        workspace_root: repo.dir,
        worktree_id: wt.id,
        worktree_path: wtPath,
      }),
    });

    expect(mergeRes.status).toBeLessThan(500);
    const hasStructuredConflict =
      mergeRes.status === 409 ||
      mergeRes.json.has_conflicts === true ||
      Array.isArray(mergeRes.json.conflicts) ||
      Array.isArray(mergeRes.json.conflict_files);
    expect(hasStructuredConflict).toBe(true);

    // Git repo main branch HEAD must remain valid
    const headCheck = runGitCmd(repo.dir, ['rev-parse', '--verify', 'HEAD']);
    expect(headCheck.status).toBe(0);
  });

  it('F17.4: deleting nonexistent worktree_id returns 404', async () => {
    const repo = initTempGitRepo({ 'README.md': '# repo\n' });
    const res = await stack.api(
      `/api/workspaces/worktrees/wt_nonexistent_999?workspace_root=${encodeURIComponent(repo.dir)}`,
      { method: 'DELETE' },
    );
    expect(res.status).toBe(404);
  });

  it('F17.5: deleting active worktree cleans up both directory on disk and git worktree list entry', async () => {
    const repo = initTempGitRepo({ 'index.ts': 'export const ok = true;\n' });
    mockLlm.enqueue({
      toolCalls: [
        {
          id: 'call_wt_del',
          name: 'apply_patch',
          arguments: { path: 'temp_wt.txt', new_content: 'worktree file\n' },
        },
      ],
    });
    mockLlm.enqueue({ content: 'Done in worktree.' });

    const convId = await createConv(stack, { workspaceRoot: repo.dir });
    const { terminalEvent } = await startRunAndCollectSse(stack, {
      conversation_id: convId,
      workspace_root: repo.dir,
      user_prompt: 'Create temp_wt.txt in isolated worktree.',
      isolate_worktree: true,
    });
    expect(getEventKind(terminalEvent)).toBe('run_completed');

    const listBefore = await stack.api(
      `/api/workspaces/worktrees?workspace_root=${encodeURIComponent(repo.dir)}`,
    );
    expect(listBefore.ok).toBe(true);
    const wt = (listBefore.json.worktrees as any[])[0];
    expect(wt).toBeDefined();
    const wtPath = wt.worktree_path ?? wt.path;
    expect(wtPath).toBeTruthy();
    expect(fs.existsSync(String(wtPath))).toBe(true);

    const gitBefore = runGitCmd(repo.dir, ['worktree', 'list', '--porcelain']);
    expect(gitBefore.stdout.toLowerCase()).toContain(path.basename(String(wtPath)).toLowerCase());

    const delRes = await stack.api(
      `/api/workspaces/worktrees/${encodeURIComponent(wt.id)}?workspace_root=${encodeURIComponent(repo.dir)}`,
      { method: 'DELETE' },
    );
    expect(delRes.ok).toBe(true);
    expect(fs.existsSync(String(wtPath))).toBe(false);

    const gitAfter = runGitCmd(repo.dir, ['worktree', 'list', '--porcelain']);
    expect(gitAfter.stdout.toLowerCase()).not.toContain(path.basename(String(wtPath)).toLowerCase());
  });
});

// ============================================================================
// F18 — Service Connector -> MCP Auto-Linking (Tier 2 Boundary & Error Cases)
// ============================================================================
describe('Tier 2 [F18] Service Connector -> MCP Auto-Linking — Boundary & Error Cases', () => {
  let stack: IsolatedStack;
  let mcp: AuthMcpServer;
  let connServer: MockConnectorServer;

  beforeAll(async () => {
    stack = await startIsolatedStack({ needVite: false });
    mcp = await startAuthMcpServer({ expectedToken: 'ghp_valid_e2e_token_123' });
    connServer = await startMockConnectorServer({
      validTokens: {
        github: 'ghp_valid_e2e_token_123',
        linear: 'lin_valid_e2e_token_123',
      },
    });
  }, 90000);

  afterEach(async () => {
    await stack.api('/api/connectors/github', { method: 'DELETE' }).catch(() => {});
    mcp.setExpectedToken('ghp_valid_e2e_token_123');
    cleanupAllTempWorkspaces();
  });

  afterAll(async () => {
    await stack?.stop();
    await mcp?.close();
    await connServer?.close();
  });

  it('F18.1: unauthenticated MCP server without secret_id fails with 401 (baseline negative proof)', async () => {
    const beforeUnauth = mcp.getUnauthorizedCount();
    const addRes = await stack.api('/api/mcp/servers', {
      method: 'POST',
      body: JSON.stringify({
        name: uid('unauth-mcp'),
        transport: 'streamable_http',
        command_or_url: mcp.url,
        auto_link_connector: false,
      }),
    });
    expect(addRes.ok).toBe(true);
    expect(addRes.json.connected).toBe(false);
    expect(mcp.getUnauthorizedCount()).toBeGreaterThan(beforeUnauth);
    const errStr = String(addRes.json.last_status ?? addRes.json.error ?? '');
    expect(errStr).toMatch(/401|unauth/i);
  });

  it('F18.2: wrong or revoked connector token yields 401 surfaced cleanly in MCP status', async () => {
    const connRes = await stack.api('/api/connectors/github/connect', {
      method: 'POST',
      body: JSON.stringify({
        token: 'ghp_valid_e2e_token_123',
        api_base: connServer.url,
      }),
    });
    expect(connRes.ok).toBe(true);

    const addRes = await stack.api('/api/mcp/servers', {
      method: 'POST',
      body: JSON.stringify({
        name: uid('linked-gh-mcp'),
        transport: 'streamable_http',
        command_or_url: mcp.url,
        secret_id: 'conn_github',
      }),
    });
    expect(addRes.ok).toBe(true);
    expect(addRes.json.connected).toBe(true);
    const mcpId = String(addRes.json.id);

    // Revoke / rotate token on MCP server side
    const beforeUnauth = mcp.getUnauthorizedCount();
    mcp.setExpectedToken('ghp_revoked_rotated_token_999');

    const reconnRes = await stack.api(`/api/mcp/servers/${mcpId}/reconnect`, { method: 'POST' });
    expect(reconnRes.status).toBeLessThan(500);
    expect(mcp.getUnauthorizedCount()).toBeGreaterThan(beforeUnauth);

    const listRes = await stack.api('/api/mcp/servers');
    const srv = (listRes.json.servers as any[]).find((s) => s.id === mcpId);
    expect(srv).toBeDefined();
    expect(srv.connected).toBe(false);
    expect(String(srv.last_error ?? srv.last_status ?? '')).toMatch(/401|unauth/i);
  });

  it('F18.3: SSRF guard on api_base_url blocks http://169.254.169.254 and private IPs while allowing http://127.0.0.1', async () => {
    const metadataAttempt = await stack.api('/api/connectors/github/connect', {
      method: 'POST',
      body: JSON.stringify({
        token: 'ghp_valid_e2e_token_123',
        api_base: 'http://169.254.169.254/latest/meta-data/',
      }),
    });
    expect(metadataAttempt.status).toBeGreaterThanOrEqual(400);
    expect(metadataAttempt.status).toBeLessThan(500);
    expect(String(metadataAttempt.json.error ?? '').toLowerCase()).toMatch(/security|blocked|metadata/);

    const privateIpAttempt = await stack.api('/api/connectors/github/connect', {
      method: 'POST',
      body: JSON.stringify({
        token: 'ghp_valid_e2e_token_123',
        api_base: 'http://10.0.0.1/api',
      }),
    });
    expect(privateIpAttempt.status).toBeGreaterThanOrEqual(400);
    expect(privateIpAttempt.status).toBeLessThan(500);

    const loopbackAllowed = await stack.api('/api/connectors/github/connect', {
      method: 'POST',
      body: JSON.stringify({
        token: 'ghp_valid_e2e_token_123',
        api_base: connServer.url,
      }),
    });
    expect(loopbackAllowed.ok).toBe(true);
    expect(loopbackAllowed.json.connector?.status).toBe('connected');
  });

  it('F18.4: disconnecting connector updates linked_mcp_preset and sets preset connected=false', async () => {
    const connRes = await stack.api('/api/connectors/github/connect', {
      method: 'POST',
      body: JSON.stringify({
        token: 'ghp_valid_e2e_token_123',
        api_base: connServer.url,
      }),
    });
    expect(connRes.ok).toBe(true);

    const presetsBefore = await stack.api('/api/connectors/presets');
    const ghPresetBefore = (presetsBefore.json.presets as any[]).find((p) => p.id === 'github-mcp');
    expect(ghPresetBefore?.connected).toBe(true);
    expect(ghPresetBefore?.suggested_secret_id).toBe('conn_github');

    const connectorsBefore = await stack.api('/api/connectors');
    const ghConnBefore = (connectorsBefore.json.connectors as any[]).find((c) => c.provider === 'github');
    expect(ghConnBefore?.linked_mcp_preset).toBe('github-mcp');

    const delRes = await stack.api('/api/connectors/github', { method: 'DELETE' });
    expect(delRes.ok).toBe(true);

    const presetsAfter = await stack.api('/api/connectors/presets');
    const ghPresetAfter = (presetsAfter.json.presets as any[]).find((p) => p.id === 'github-mcp');
    expect(ghPresetAfter?.connected).toBe(false);
    expect(ghPresetAfter?.suggested_secret_id ?? null).toBeNull();

    const connectorsAfter = await stack.api('/api/connectors');
    const ghConnAfter = (connectorsAfter.json.connectors as any[]).find((c) => c.provider === 'github');
    expect(!ghConnAfter || ghConnAfter.status !== 'connected').toBe(true);
  });

  it('F18.5: installing unknown MCP preset ID returns 404', async () => {
    const res = await stack.api('/api/mcp/presets/unknown-preset-f18-999/install', {
      method: 'POST',
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(404);
  });
});

// ============================================================================
// F19 — Region Snip + Pet Quick Macros (Tier 2 Boundary & Error Cases)
// ============================================================================
describe('Tier 2 [F19] Region Snip + Pet Quick Macros — Boundary & Error Cases', () => {
  let stack: IsolatedStack;

  beforeAll(async () => {
    stack = await startIsolatedStack({ needVite: false });
  }, 90000);

  afterEach(() => {
    cleanupAllTempWorkspaces();
  });

  afterAll(async () => {
    await stack?.stop();
  });

  it('F19.1: zero-width or zero-height region (width=0 or height=0) rejected cleanly with 400', async () => {
    const zeroW = await stack.api('/api/computer/capture', {
      method: 'POST',
      body: JSON.stringify({ region: { x: 10, y: 10, width: 0, height: 80 } }),
    });
    expect(zeroW.status).toBe(400);

    const zeroH = await stack.api('/api/computer/capture', {
      method: 'POST',
      body: JSON.stringify({ region: { x: 10, y: 10, width: 80, height: 0 } }),
    });
    expect(zeroH.status).toBe(400);
  });

  it('F19.2: negative coordinates (x=-50, y=-50) clamped or rejected cleanly without 500', async () => {
    const negCoords = await stack.api('/api/computer/capture', {
      method: 'POST',
      body: JSON.stringify({ region: { x: -50, y: -50, width: 120, height: 80 } }),
    });
    expect(negCoords.status).toBeLessThan(500);
    if (negCoords.ok) {
      const dims = parsePngDimensions(String(negCoords.json.data_url));
      expect(dims.width).toBeGreaterThan(0);
      expect(dims.height).toBeGreaterThan(0);
    } else {
      expect(negCoords.status).toBe(400);
    }

    const negWidth = await stack.api('/api/computer/capture', {
      method: 'POST',
      body: JSON.stringify({ region: { x: 0, y: 0, width: -20, height: 80 } }),
    });
    expect(negWidth.status).toBe(400);
  });

  it('F19.3: oversized region beyond screen bounds clamped or rejected cleanly without crash', async () => {
    const oversized = await stack.api('/api/computer/capture', {
      method: 'POST',
      body: JSON.stringify({ region: { x: 0, y: 0, width: 99999, height: 99999 } }),
    });
    expect(oversized.status).toBeLessThan(500);
    if (oversized.ok) {
      const dims = parsePngDimensions(String(oversized.json.data_url));
      expect(dims.width).toBeGreaterThan(0);
      expect(dims.height).toBeGreaterThan(0);
      expect(dims.width).toBeLessThanOrEqual(16384);
      expect(dims.height).toBeLessThanOrEqual(16384);
    } else {
      expect(oversized.status).toBe(400);
    }
  });

  it('F19.4: unauthorized POST /api/computer/capture without Bearer token returns 401', async () => {
    const noAuth = await fetch(`${stack.runtimeUrl}/api/computer/capture`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ region: { x: 0, y: 0, width: 100, height: 100 } }),
    });
    expect(noAuth.status).toBe(401);
  });

  it('F19.5: Pet quick macro click when runtime is unavailable shows graceful error state without uncaught pageerror', async () => {
    const { stack: uiStack } = await ensureUiStack();
    const managed = await uiStack.openPage({
      urlPath: '/?window=pet',
      viewport: { width: 420, height: 420 },
      tauriMock: true,
    });
    try {
      await managed.page.route('**/api/computer/capture*', (route) =>
        route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: 'Runtime unavailable' }) }),
      );
      await managed.page.route('**/api/clipboard/read*', (route) =>
        route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: 'Runtime unavailable' }) }),
      );
      await managed.page.route('**/api/runs*', (route) =>
        route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: 'Runtime unavailable' }) }),
      );

      // Prefer a Pet quick macro button if present, or fallback to Analyze Clipboard Pet macro
      const macroBtn = managed.page
        .locator('[data-testid^="pet-macro-"], [data-testid="pet-snip-btn"], [data-testid="pet-analyze-clipboard-btn"]')
        .first();
      await macroBtn.waitFor({ state: 'visible', timeout: 10000 });
      await macroBtn.click();

      // Verify Pet renders graceful error state/feedback and throws zero uncaught pageErrors
      await managed.page.waitForFunction(
        () => {
          const stage = document.querySelector('[data-testid="pet-companion-stage"]');
          const mood = stage?.getAttribute('data-mood') ?? '';
          const txt = document.body.innerText.toLowerCase();
          return mood === 'error' || txt.includes('unavailable') || txt.includes('error') || txt.includes('denied');
        },
        null,
        { timeout: 10000 },
      );

      expect(managed.pageErrors).toEqual([]);
      await managed.assertNoNativeSelect();
    } finally {
      await managed.close();
    }
  });
});

// ============================================================================
// F20 — Global Hotkey Ctrl+Shift+Space Voice + Pet (Tier 2 Boundary & Error Cases)
// ============================================================================
describe('Tier 2 [F20] Global Hotkey Voice + Pet — Boundary & Error Cases', () => {
  let mockLlm: MockLlmServer;
  let stack: IsolatedStack;

  beforeAll(async () => {
    mockLlm = await startMockLlmServer();
    stack = await startIsolatedStack({ needVite: false });
    await setupMockProvider(stack, mockLlm);
  }, 90000);

  beforeEach(() => {
    mockLlm.reset();
  });

  afterEach(() => {
    cleanupAllTempWorkspaces();
  });

  afterAll(async () => {
    await stack?.stop();
    await mockLlm?.close();
  });

  it('F20.1: /api/voice/transcribe with empty or corrupt non-WAV base64 returns 4xx error without crashing', async () => {
    const emptyRes = await stack.api('/api/voice/transcribe', {
      method: 'POST',
      body: JSON.stringify({ audio_base64: '', format: 'wav' }),
    });
    expect(emptyRes.status).toBeGreaterThanOrEqual(400);
    expect(emptyRes.status).toBeLessThan(500);

    const badB64Res = await stack.api('/api/voice/transcribe', {
      method: 'POST',
      body: JSON.stringify({ audio_base64: '!!!not-valid-base64!!!', format: 'wav' }),
    });
    expect(badB64Res.status).toBeGreaterThanOrEqual(400);
    expect(badB64Res.status).toBeLessThan(500);

    const nonWavB64 = Buffer.from('NOT_A_RIFF_WAVE_CONTAINER_BYTES_123456').toString('base64');
    const nonWavRes = await stack.api('/api/voice/transcribe', {
      method: 'POST',
      body: JSON.stringify({ audio_base64: nonWavB64, format: 'wav' }),
    });
    expect(nonWavRes.status).toBeGreaterThanOrEqual(400);
    expect(nonWavRes.status).toBeLessThan(500);

    // Ensure valid WAV header isn't broken in fixtures
    expect(createMinimalWavBase64(150).length).toBeGreaterThan(44);
  });

  it('F20.2: /api/voice/tts with empty or whitespace-only text rejected cleanly with 400', async () => {
    const emptyTts = await stack.api('/api/voice/tts', {
      method: 'POST',
      body: JSON.stringify({ text: '' }),
    });
    expect(emptyTts.status).toBe(400);

    const wsTts = await stack.api('/api/voice/tts', {
      method: 'POST',
      body: JSON.stringify({ text: '   \n\t  ' }),
    });
    expect(wsTts.status).toBe(400);
  });

  it('F20.3: duplicate rapid pet-handsfree-trigger events debounced/handled without overlapping corrupted state', async () => {
    const { stack: uiStack, mockLlm: uiMockLlm } = await ensureUiStack();
    const managed = await uiStack.openPage({
      urlPath: '/?window=pet',
      viewport: { width: 420, height: 420 },
      tauriMock: true,
    });
    try {
      let transcribeCalls = 0;
      await managed.page.route('**/api/voice/transcribe', async (route) => {
        transcribeCalls += 1;
        await new Promise((r) => setTimeout(r, 150));
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            transcript: { text: 'Summarize status', model_used: 'mock-stt', upstream: 'mock' },
          }),
        });
      });
      await managed.page.route('**/api/voice/tts', async (route) => {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            tts: {
              model: 'mock-tts',
              voice: 'noelle',
              mime_type: 'audio/wav',
              audio_base64: createMinimalWavBase64(120),
              data_url: `data:audio/wav;base64,${createMinimalWavBase64(120)}`,
              byte_len: 100,
              upstream: 'mock',
            },
          }),
        });
      });

      uiMockLlm.enqueue({ content: 'All systems nominal.' });

      await emitTauriEvent(managed.page, 'pet-handsfree-trigger', { hotkey: 'Ctrl+Shift+Space' });
      await emitTauriEvent(managed.page, 'pet-handsfree-trigger', { hotkey: 'Ctrl+Shift+Space' });
      await emitTauriEvent(managed.page, 'pet-handsfree-trigger', { hotkey: 'Ctrl+Shift+Space' });

      await managed.page.waitForTimeout(600);
      expect(transcribeCalls).toBeLessThanOrEqual(1);
      expect(await managed.page.getByTestId('pet-companion-stage').isVisible()).toBe(true);
      managed.assertNoBrowserErrors();
      await managed.assertNoNativeSelect();
    } finally {
      await managed.close();
    }
  });

  it('F20.4: microphone permission denied in getUserMedia mock surfaces graceful UI error in Pet without pageerror', async () => {
    const { stack: uiStack } = await ensureUiStack();
    const managed = await uiStack.openPage({
      urlPath: '/?window=pet',
      viewport: { width: 420, height: 420 },
      tauriMock: true,
    });
    try {
      await managed.page.evaluate(() => {
        navigator.mediaDevices.getUserMedia = async () => {
          throw new DOMException('Microphone permission denied by user', 'NotAllowedError');
        };
      });

      await emitTauriEvent(managed.page, 'pet-handsfree-trigger', { hotkey: 'Ctrl+Shift+Space' });

      await managed.page.waitForFunction(
        () => {
          const stage = document.querySelector('[data-testid="pet-companion-stage"]');
          const mood = stage?.getAttribute('data-mood') ?? '';
          const txt = document.body.innerText.toLowerCase();
          return (
            mood === 'error' ||
            txt.includes('permission') ||
            txt.includes('microphone') ||
            txt.includes('denied') ||
            txt.includes('error')
          );
        },
        null,
        { timeout: 10000 },
      );

      expect(managed.pageErrors).toEqual([]);
      await managed.assertNoNativeSelect();
    } finally {
      await managed.close();
    }
  });

  it('F20.5: LLM run error during hands-free mode recovers Pet out of busy listening/working state', async () => {
    const { stack: uiStack } = await ensureUiStack();
    const managed = await uiStack.openPage({
      urlPath: '/?window=pet',
      viewport: { width: 420, height: 420 },
      tauriMock: true,
    });
    try {
      await managed.page.route('**/api/voice/transcribe', async (route) => {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            transcript: { text: 'Run failing command', model_used: 'mock-stt', upstream: 'mock' },
          }),
        });
      });
      await managed.page.route('**/api/runs', async (route) => {
        if (route.request().method() === 'POST') {
          await route.fulfill({
            status: 500,
            contentType: 'application/json',
            body: JSON.stringify({ error: 'Simulated LLM run error during hands-free' }),
          });
          return;
        }
        await route.continue();
      });

      await emitTauriEvent(managed.page, 'pet-handsfree-trigger', { hotkey: 'Ctrl+Shift+Space' });

      // Pet must recover out of permanent listening/working state (into error or idle)
      await managed.page.waitForFunction(
        () => {
          const stage = document.querySelector('[data-testid="pet-companion-stage"]');
          const mood = stage?.getAttribute('data-mood') ?? '';
          return mood === 'error' || mood === 'idle';
        },
        null,
        { timeout: 12000 },
      );

      expect(managed.pageErrors).toEqual([]);
      await managed.assertNoNativeSelect();
    } finally {
      await managed.close();
    }
  });
});

// ============================================================================
// F21 — Named Snapshot Checkpoints & External Edit Watcher (Tier 2 Boundary & Error Cases)
// ============================================================================
describe('Tier 2 [F21] Named Snapshot Checkpoints & External Edit Watcher — Boundary & Error Cases', () => {
  let stack: IsolatedStack;

  beforeAll(async () => {
    stack = await startIsolatedStack({ needVite: false });
  }, 90000);

  afterEach(() => {
    cleanupAllTempWorkspaces();
  });

  afterAll(async () => {
    await stack?.stop();
  });

  it('F21.1: empty checkpoint name or nonexistent workspace_root rejected cleanly with 4xx', async () => {
    const ws = createTempWorkspace();
    fs.writeFileSync(path.join(ws.dir, 'main.ts'), 'export const x = 1;\n', 'utf8');

    const emptyName = await stack.api('/api/workspaces/checkpoints', {
      method: 'POST',
      body: JSON.stringify({ workspace_root: ws.dir, name: '' }),
    });
    expect(emptyName.status).toBeGreaterThanOrEqual(400);
    expect(emptyName.status).toBeLessThan(500);

    const wsName = await stack.api('/api/workspaces/checkpoints', {
      method: 'POST',
      body: JSON.stringify({ workspace_root: ws.dir, name: '   ' }),
    });
    expect(wsName.status).toBeGreaterThanOrEqual(400);
    expect(wsName.status).toBeLessThan(500);

    const badWs = await stack.api('/api/workspaces/checkpoints', {
      method: 'POST',
      body: JSON.stringify({
        workspace_root: path.join(ws.dir, 'missing_dir_999'),
        name: 'Valid Checkpoint',
      }),
    });
    expect(badWs.status).toBeGreaterThanOrEqual(400);
    expect(badWs.status).toBeLessThan(500);
  });

  it('F21.2: diffing, restoring, or deleting nonexistent checkpoint_id returns 404', async () => {
    const ws = createTempWorkspace();
    const diffRes = await stack.api(
      `/api/workspaces/checkpoints/cp_nonexistent_999/diff?workspace_root=${encodeURIComponent(ws.dir)}`,
    );
    expect(diffRes.status).toBe(404);

    const restoreRes = await stack.api('/api/workspaces/checkpoints/cp_nonexistent_999/restore', {
      method: 'POST',
      body: JSON.stringify({ workspace_root: ws.dir }),
    });
    expect(restoreRes.status).toBe(404);

    const delRes = await stack.api(
      `/api/workspaces/checkpoints/cp_nonexistent_999?workspace_root=${encodeURIComponent(ws.dir)}`,
      { method: 'DELETE' },
    );
    expect(delRes.status).toBe(404);
  });

  it('F21.3: restoring checkpoint reverts modified files, removes newly added files, and restores deleted files', async () => {
    const ws = createTempWorkspace();
    const keepPath = path.join(ws.dir, 'keep.txt');
    const delPath = path.join(ws.dir, 'to_delete.txt');
    const addedPath = path.join(ws.dir, 'added_later.txt');

    fs.writeFileSync(keepPath, 'original keep\n', 'utf8');
    fs.writeFileSync(delPath, 'restore me\n', 'utf8');

    const cpRes = await stack.api('/api/workspaces/checkpoints', {
      method: 'POST',
      body: JSON.stringify({ workspace_root: ws.dir, name: 'Before Auth Refactor' }),
    });
    expect(cpRes.ok).toBe(true);
    const cpId = String(cpRes.json.checkpoint?.id ?? cpRes.json.id);
    expect(cpId).toBeTruthy();

    // Mutate workspace: edit keep.txt, delete to_delete.txt, add added_later.txt
    fs.writeFileSync(keepPath, 'mutated keep\n', 'utf8');
    fs.unlinkSync(delPath);
    fs.writeFileSync(addedPath, 'should be removed on restore\n', 'utf8');

    const restoreRes = await stack.api(`/api/workspaces/checkpoints/${cpId}/restore`, {
      method: 'POST',
      body: JSON.stringify({ workspace_root: ws.dir }),
    });
    expect(restoreRes.ok).toBe(true);
    expect(fs.readFileSync(keepPath, 'utf8')).toBe('original keep\n');
    expect(fs.existsSync(delPath)).toBe(true);
    expect(fs.readFileSync(delPath, 'utf8')).toBe('restore me\n');
    expect(fs.existsSync(addedPath)).toBe(false);
  });

  it('F21.4: runtime own file write and apply_patch do NOT falsely trigger external-edits while real external write is detected', async () => {
    const ws = createTempWorkspace();
    const internalFile = path.join(ws.dir, 'internal.ts');
    const externalFile = path.join(ws.dir, 'vscode_edit.ts');
    fs.writeFileSync(internalFile, 'export const n = 1;\n', 'utf8');
    fs.writeFileSync(externalFile, 'export const ext = 1;\n', 'utf8');

    // Establish baseline watcher state
    const basePoll = await stack.api(
      `/api/workspaces/external-edits?workspace_root=${encodeURIComponent(ws.dir)}`,
    );
    expect(basePoll.ok).toBe(true);

    // Runtime's own file write
    const writeRes = await stack.api('/api/workspaces/file/write', {
      method: 'POST',
      body: JSON.stringify({
        workspace_root: ws.dir,
        path: 'internal.ts',
        content: 'export const n = 2;\n',
      }),
    });
    expect(writeRes.ok).toBe(true);

    // Runtime's own apply_patch
    const prep = await stack.api('/api/tools/patch/prepare', {
      method: 'POST',
      body: JSON.stringify({
        workspace_root: ws.dir,
        path: 'internal.ts',
        new_content: 'export const n = 3;\n',
      }),
    });
    expect(prep.ok).toBe(true);
    const apply = await stack.api('/api/tools/patch/apply', {
      method: 'POST',
      body: JSON.stringify({
        workspace_root: ws.dir,
        path: 'internal.ts',
        expected_base_sha256: prep.json.proposal.base_sha256,
        new_content: 'export const n = 3;\n',
      }),
    });
    expect(apply.ok).toBe(true);

    await new Promise((r) => setTimeout(r, 300));
    const afterInternal = await stack.api(
      `/api/workspaces/external-edits?workspace_root=${encodeURIComponent(ws.dir)}`,
    );
    expect(afterInternal.ok).toBe(true);
    const internalEdits = (afterInternal.json.edits ?? afterInternal.json.changes ?? []) as any[];
    expect(internalEdits.some((e) => String(e.path ?? '').includes('internal.ts'))).toBe(false);

    // Simulate external editor (e.g. VS Code) modifying vscode_edit.ts directly on disk
    await new Promise((r) => setTimeout(r, 50));
    fs.writeFileSync(externalFile, 'export const ext = 99; // edited in VS Code\n', 'utf8');
    await new Promise((r) => setTimeout(r, 350));

    const afterExternal = await stack.api(
      `/api/workspaces/external-edits?workspace_root=${encodeURIComponent(ws.dir)}`,
    );
    expect(afterExternal.ok).toBe(true);
    const extEdits = (afterExternal.json.edits ?? afterExternal.json.changes ?? []) as any[];
    expect(extEdits.some((e) => String(e.path ?? '').includes('vscode_edit.ts'))).toBe(true);
  });

  it('F21.5: acknowledging external-edits clears pending list cleanly', async () => {
    const ws = createTempWorkspace();
    const target = path.join(ws.dir, 'watched.ts');
    fs.writeFileSync(target, 'export const w = 1;\n', 'utf8');

    const initRes = await stack.api(
      `/api/workspaces/external-edits?workspace_root=${encodeURIComponent(ws.dir)}`,
    );
    expect(initRes.ok).toBe(true);

    await new Promise((r) => setTimeout(r, 50));
    fs.writeFileSync(target, 'export const w = 2; // external edit\n', 'utf8');
    await new Promise((r) => setTimeout(r, 350));

    const detected = await stack.api(
      `/api/workspaces/external-edits?workspace_root=${encodeURIComponent(ws.dir)}`,
    );
    expect(detected.ok).toBe(true);
    const detectedEdits = (detected.json.edits ?? detected.json.changes ?? []) as any[];
    expect(detectedEdits.length).toBeGreaterThanOrEqual(1);

    const ackRes = await stack.api('/api/workspaces/external-edits/ack', {
      method: 'POST',
      body: JSON.stringify({ workspace_root: ws.dir }),
    });
    expect(ackRes.ok).toBe(true);

    const cleared = await stack.api(
      `/api/workspaces/external-edits?workspace_root=${encodeURIComponent(ws.dir)}`,
    );
    expect(cleared.ok).toBe(true);
    const remaining = (cleared.json.edits ?? cleared.json.changes ?? []) as any[];
    expect(remaining).toHaveLength(0);
  });
});

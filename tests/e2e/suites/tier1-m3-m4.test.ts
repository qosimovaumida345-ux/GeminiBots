import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  cleanupAllTempWorkspaces,
  createMinimalWavBase64,
  createTempWorkspace,
  initTempGitRepo,
  openSqliteDb,
  parsePngDimensions,
} from '../helpers/fixtures.ts';
import {
  startIsolatedStack,
  type IsolatedStack,
  type ManagedPage,
  type SseEventRecord,
} from '../helpers/harness.ts';
import { startMockConnectorServer } from '../helpers/mock-connector.ts';
import { startMockLlmServer, type MockLlmServer } from '../helpers/mock-llm.ts';
import { startAuthMcpServer } from '../helpers/mock-mcp.ts';
import { emitTauriEvent, getSpokenLog, getTauriInvokeLog } from '../helpers/tauri-mock.ts';

interface StackBundle {
  stack: IsolatedStack;
  mockLlm: MockLlmServer;
}

describe('Tier 1 — Feature Coverage (M3–M4: F12–F21)', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop();
      if (fn) {
        await fn();
      }
    }
    cleanupAllTempWorkspaces();
  });

  async function bootStack(opts: { needVite?: boolean } = {}): Promise<StackBundle> {
    const mockLlm = await startMockLlmServer();
    cleanups.push(() => mockLlm.close());

    const stack = await startIsolatedStack({ needVite: opts.needVite ?? false });
    cleanups.push(() => stack.stop());

    const reg = await stack.registerMockLlm(mockLlm.url);
    expect(reg.ok).toBe(true);
    return { stack, mockLlm };
  }

  async function createMockConversation(
    stack: IsolatedStack,
    opts: {
      title?: string;
      workspaceRoot?: string | null;
      botId?: string;
      modelId?: string;
      providerId?: string;
    } = {},
  ): Promise<string> {
    const res = await stack.api<{ id: string }>('/api/conversations', {
      method: 'POST',
      body: JSON.stringify({
        title: opts.title ?? `E2E Chat ${Date.now()}`,
        workspace_root: opts.workspaceRoot ?? null,
        bot_id: opts.botId ?? 'bot_koordinator',
        provider_id: opts.providerId ?? 'mock_oai',
        model_id: opts.modelId ?? 'mock-coder',
      }),
    });
    expect(res.ok).toBe(true);
    expect(res.json.id).toBeTruthy();
    return res.json.id;
  }

  async function runAndCollectSse(
    stack: IsolatedStack,
    payload: {
      conversation_id: string;
      workspace_root?: string | null;
      bot_id?: string;
      provider_id?: string;
      model_id?: string;
      user_prompt: string;
      reasoning_effort?: string;
      permission_profile?: string;
      execution_mode?: string;
      attachments?: Array<Record<string, unknown>>;
      isolate_worktree?: boolean;
      worktree_path?: string;
    },
    timeoutMs = 25000,
  ): Promise<{ runId: string; events: SseEventRecord[] }> {
    const startRes = await stack.api<{ run_id: string }>('/api/runs', {
      method: 'POST',
      body: JSON.stringify({
        conversation_id: payload.conversation_id,
        workspace_root: payload.workspace_root ?? null,
        bot_id: payload.bot_id ?? 'bot_koordinator',
        execution_mode: payload.execution_mode ?? 'execute',
        permission_profile: payload.permission_profile ?? 'full_access',
        provider_id: payload.provider_id ?? 'mock_oai',
        model_id: payload.model_id ?? 'mock-coder',
        user_prompt: payload.user_prompt,
        async_mode: true,
        ...(payload.reasoning_effort !== undefined
          ? { reasoning_effort: payload.reasoning_effort }
          : {}),
        ...(payload.attachments ? { attachments: payload.attachments } : {}),
        ...(payload.isolate_worktree !== undefined
          ? { isolate_worktree: payload.isolate_worktree }
          : {}),
        ...(payload.worktree_path !== undefined
          ? { worktree_path: payload.worktree_path }
          : {}),
      }),
    });
    expect(startRes.ok).toBe(true);
    const runId = startRes.json.run_id;
    expect(runId).toBeTruthy();

    const sse = await stack.openSse(`/api/runs/${encodeURIComponent(runId)}/events?last_seq=0`);
    try {
      await sse.waitFor((ev) => {
        const k = String(ev.data?.kind ?? ev.event ?? '');
        return k === 'run_completed' || k === 'run_failed' || k === 'run_canceled';
      }, timeoutMs);
      return { runId, events: [...sse.events] };
    } finally {
      sse.close();
    }
  }

  async function selectConversationInUi(managed: ManagedPage, convId: string): Promise<void> {
    const row = managed.page.locator(`[data-testid="conv-row-${convId}"] button`).first();
    await row.waitFor({ state: 'visible', timeout: 15000 });
    await row.click();
  }

  async function attachWorkspaceInUi(managed: ManagedPage, dir: string): Promise<void> {
    await managed.page.getByTestId('pick-workspace-btn').click();
    await managed.page.getByTestId('project-folder-input').fill(dir);
    await managed.page.getByTestId('confirm-project-folder-btn').click();
    await managed.page.getByTestId('project-folder-modal').waitFor({ state: 'hidden', timeout: 10000 });
  }

  // =========================================================================
  // F12 — ThinkingDrawer Telemetry
  // =========================================================================
  describe('F12: ThinkingDrawer Telemetry', () => {
    it('emits SSE turn_thinking and step_completed telemetry fields', async () => {
      const { stack, mockLlm } = await bootStack();
      const ws = createTempWorkspace();
      fs.writeFileSync(path.join(ws.dir, 'notes.txt'), 'telemetry-check', 'utf8');

      mockLlm.enqueue({
        delayMs: 30,
        chunkDelayMs: 15,
        reasoningContent: 'Inspecting notes.txt via read_file.',
        toolCalls: [
          {
            name: 'read_file',
            arguments: { path: 'notes.txt' },
          },
        ],
        usage: { prompt_tokens: 110, completion_tokens: 32, total_tokens: 142 },
      });
      mockLlm.enqueue({
        delayMs: 30,
        chunkDelayMs: 15,
        reasoningContent: 'Synthesizing final telemetry summary.',
        content: 'Read notes.txt successfully.',
        usage: { prompt_tokens: 150, completion_tokens: 24, total_tokens: 174 },
      });

      const convId = await createMockConversation(stack, { workspaceRoot: ws.dir });
      const { events } = await runAndCollectSse(stack, {
        conversation_id: convId,
        workspace_root: ws.dir,
        user_prompt: 'Read notes.txt and summarize',
        reasoning_effort: 'medium',
      });

      const thinkingEvents = events.filter((e) => e.data?.kind === 'turn_thinking');
      const stepEvents = events.filter((e) => e.data?.kind === 'step_completed');
      expect(thinkingEvents.length).toBeGreaterThanOrEqual(1);
      expect(stepEvents.length).toBeGreaterThanOrEqual(1);

      const firstThinking = thinkingEvents[0].data.payload;
      expect(firstThinking.step_index).toBeDefined();
      expect(firstThinking.model).toBe('mock-coder');
      expect(firstThinking.reasoning_effort).toBe('medium');

      const stepPayload = stepEvents[stepEvents.length - 1].data.payload;
      expect(typeof stepPayload.step_index).toBe('number');
      expect(stepPayload.model).toBe('mock-coder');
      expect(stepPayload.reasoning_effort).toBe('medium');
      expect(typeof stepPayload.tokens_per_sec).toBe('number');
      expect(typeof stepPayload.ttft_ms).toBe('number');
      expect(typeof stepPayload.thinking_ms).toBe('number');
      expect(typeof stepPayload.llm_ms).toBe('number');
      expect(typeof stepPayload.tool_ms).toBe('number');
      expect(typeof stepPayload.total_ms).toBe('number');
      expect(stepPayload.usage).toBeDefined();
      expect(stepPayload.usage.total_tokens).toBeGreaterThan(0);
    });

    it('reports cumulative usage and Run Latency Breakdown in SSE run_completed', async () => {
      const { stack, mockLlm } = await bootStack();
      const ws = createTempWorkspace();
      fs.writeFileSync(path.join(ws.dir, 'index.ts'), 'export const ok = true;\n', 'utf8');

      mockLlm.enqueue({
        delayMs: 40,
        reasoningContent: 'Step 1 tool invocation.',
        toolCalls: [{ name: 'read_file', arguments: { path: 'index.ts' } }],
        usage: { prompt_tokens: 100, completion_tokens: 25, total_tokens: 125 },
      });
      mockLlm.enqueue({
        delayMs: 40,
        reasoningContent: 'Step 2 final answer.',
        content: 'Index verified.',
        usage: { prompt_tokens: 140, completion_tokens: 35, total_tokens: 175 },
      });

      const convId = await createMockConversation(stack, { workspaceRoot: ws.dir });
      const { events } = await runAndCollectSse(stack, {
        conversation_id: convId,
        workspace_root: ws.dir,
        user_prompt: 'Verify index.ts',
        reasoning_effort: 'high',
      });

      const completed = events.find((e) => e.data?.kind === 'run_completed');
      expect(completed).toBeDefined();
      const payload = completed!.data.payload;
      expect(payload.model).toBe('mock-coder');
      expect(payload.reasoning_effort).toBe('high');
      expect(typeof payload.tokens_per_sec).toBe('number');
      expect(payload.tokens_per_sec).toBeGreaterThan(0);
      expect(typeof payload.ttft_ms).toBe('number');
      expect(typeof payload.thinking_ms).toBe('number');
      expect(typeof payload.llm_ms).toBe('number');
      expect(typeof payload.tool_ms).toBe('number');
      expect(typeof payload.total_ms).toBe('number');
      expect(payload.total_ms).toBeGreaterThanOrEqual(payload.llm_ms);
      expect(payload.usage).toBeDefined();
      expect(payload.usage.prompt_tokens).toBe(240);
      expect(payload.usage.completion_tokens).toBe(60);
      expect(payload.usage.total_tokens).toBe(300);
    });

    it('renders live elapsed seconds timer in Playwright ThinkingDrawer while streaming', async () => {
      const { stack, mockLlm } = await bootStack({ needVite: true });
      mockLlm.enqueue({
        delayMs: 600,
        chunkDelayMs: 350,
        reasoningChunks: ['Analyzing architecture ', 'constraints ', 'carefully.'],
        contentChunks: ['Streaming ', 'complete.'],
        usage: { prompt_tokens: 60, completion_tokens: 30, total_tokens: 90 },
      });

      const convId = await createMockConversation(stack, { title: 'Live Timer Chat' });
      const managed = await stack.openPage();
      try {
        await selectConversationInUi(managed, convId);
        await managed.page.getByTestId('composer-input').fill('Analyze architecture');
        await managed.page.getByTestId('send-prompt-btn').click();

        const drawer = managed.page.getByTestId('thinking-drawer');
        await drawer.waitFor({ state: 'visible', timeout: 15000 });

        await managed.page.waitForFunction(
          () => {
            const el = document.querySelector('[data-testid="thinking-drawer"]');
            return el ? /Thinking\s+\d+\.\ds/i.test(el.textContent || '') : false;
          },
          null,
          { timeout: 15000 },
        );

        const t1 = await drawer.innerText();
        expect(t1).toMatch(/Thinking\s+\d+\.\ds/i);

        await managed.page.getByText('Streaming complete.').waitFor({ state: 'visible', timeout: 20000 });
        managed.assertNoBrowserErrors();
        await managed.assertNoNativeSelect();
      } finally {
        await managed.close();
      }
    });

    it('renders per-step model badge, reasoning_effort badge, and tok/s in Playwright ThinkingDrawer', async () => {
      const { stack, mockLlm } = await bootStack({ needVite: true });
      mockLlm.enqueue({
        delayMs: 50,
        chunkDelayMs: 25,
        reasoningContent: 'Checking edge cases with mock-coder.',
        content: 'Edge cases verified.',
        usage: { prompt_tokens: 80, completion_tokens: 45, total_tokens: 125 },
      });

      const convId = await createMockConversation(stack, { title: 'Badge Telemetry Chat' });
      const managed = await stack.openPage();
      try {
        await selectConversationInUi(managed, convId);
        await managed.page.getByTestId('composer-input').fill('Check edge cases');
        await managed.page.getByTestId('send-prompt-btn').click();

        await managed.page.getByText('Edge cases verified.').waitFor({ state: 'visible', timeout: 20000 });
        const drawer = managed.page.getByTestId('thinking-drawer');
        await drawer.waitFor({ state: 'visible', timeout: 10000 });

        const drawerText = await drawer.innerText();
        expect(drawerText.toLowerCase()).toMatch(/mock[- ]coder/);
        expect(drawerText.toLowerCase()).toMatch(/low|medium|high|adaptive/);
        expect(drawerText).toMatch(/\d+(\.\d+)?\s*tok\/s/i);

        managed.assertNoBrowserErrors();
        await managed.assertNoNativeSelect();
      } finally {
        await managed.close();
      }
    });

    it('renders Run Latency Breakdown in Playwright ThinkingDrawer after multi-step tool run', async () => {
      const { stack, mockLlm } = await bootStack({ needVite: true });
      const ws = createTempWorkspace();
      fs.writeFileSync(path.join(ws.dir, 'alpha.ts'), 'export const alpha = 42;\n', 'utf8');

      mockLlm.enqueue({
        delayMs: 40,
        reasoningContent: 'Reading alpha.ts first.',
        toolCalls: [{ name: 'read_file', arguments: { path: 'alpha.ts' } }],
        usage: { prompt_tokens: 70, completion_tokens: 20, total_tokens: 90 },
      });
      mockLlm.enqueue({
        delayMs: 40,
        reasoningContent: 'Reporting alpha value.',
        content: 'Alpha is 42.',
        usage: { prompt_tokens: 110, completion_tokens: 18, total_tokens: 128 },
      });

      const convId = await createMockConversation(stack, {
        title: 'Latency Breakdown Chat',
        workspaceRoot: ws.dir,
      });
      const managed = await stack.openPage();
      try {
        await selectConversationInUi(managed, convId);
        await managed.page.getByTestId('composer-input').fill('Read alpha.ts');
        await managed.page.getByTestId('send-prompt-btn').click();

        await managed.page.getByText('Alpha is 42.').waitFor({ state: 'visible', timeout: 20000 });
        const drawer = managed.page.getByTestId('thinking-drawer');
        await drawer.waitFor({ state: 'visible', timeout: 10000 });

        const text = await drawer.innerText();
        expect(text).toMatch(/TTFT|Latency Breakdown|LLM|Tool|Total/i);
        expect(text).toMatch(/\d+\s*ms|\d+\.\d+s/i);

        managed.assertNoBrowserErrors();
        await managed.assertNoNativeSelect();
      } finally {
        await managed.close();
      }
    });
  });

  // =========================================================================
  // F13 — Per-Bot Thinking & Adaptive Mode
  // =========================================================================
  describe('F13: Per-Bot Thinking & Adaptive Mode', () => {
    it('persists reasoning_effort (low, medium, high, adaptive) via POST/GET /api/bots', async () => {
      const { stack } = await bootStack();
      const levels = ['low', 'medium', 'high', 'adaptive'] as const;

      const createdIds: Record<string, string> = {};
      for (const level of levels) {
        const res = await stack.api<{ bot: { id: string; reasoning_effort: string } }>('/api/bots', {
          method: 'POST',
          body: JSON.stringify({
            name: `Bot ${level}`,
            role: 'builder',
            model_policy: 'balanced',
            reasoning_effort: level,
            system_prompt: `Test bot for ${level}`,
          }),
        });
        expect(res.ok).toBe(true);
        expect(res.json.bot.reasoning_effort).toBe(level);
        createdIds[level] = res.json.bot.id;
      }

      const listRes = await stack.api<{ bots: Array<{ id: string; reasoning_effort: string }> }>('/api/bots');
      expect(listRes.ok).toBe(true);
      for (const level of levels) {
        const found = listRes.json.bots.find((b) => b.id === createdIds[level]);
        expect(found).toBeDefined();
        expect(found!.reasoning_effort).toBe(level);
      }
    });

    it('updates per-bot reasoning_effort via PUT /api/bots/:id and persists across GET', async () => {
      const { stack } = await bootStack();
      const createRes = await stack.api<{ bot: { id: string } }>('/api/bots', {
        method: 'POST',
        body: JSON.stringify({
          name: 'Mutable Thinking Bot',
          role: 'specialist',
          model_policy: 'balanced',
          reasoning_effort: 'low',
        }),
      });
      expect(createRes.ok).toBe(true);
      const botId = createRes.json.bot.id;

      const putAdaptive = await stack.api<{ ok: boolean; bot: { reasoning_effort: string } }>(
        `/api/bots/${encodeURIComponent(botId)}`,
        {
          method: 'PUT',
          body: JSON.stringify({
            name: 'Mutable Thinking Bot',
            role: 'specialist',
            model_policy: 'balanced',
            system_prompt: 'Updated prompt',
            enabled_skills: [],
            reasoning_effort: 'adaptive',
          }),
        },
      );
      expect(putAdaptive.ok).toBe(true);
      expect(putAdaptive.json.bot.reasoning_effort).toBe('adaptive');

      const getRes = await stack.api<{ bots: Array<{ id: string; reasoning_effort: string }> }>('/api/bots');
      expect(getRes.ok).toBe(true);
      expect(getRes.json.bots.find((b) => b.id === botId)?.reasoning_effort).toBe('adaptive');
    });

    it('routes Adaptive mode to low on tool-calling turn and medium on final synthesis turn', async () => {
      const { stack, mockLlm } = await bootStack();
      const ws = createTempWorkspace();
      fs.writeFileSync(path.join(ws.dir, 'target.txt'), 'adaptive-payload', 'utf8');

      const botRes = await stack.api<{ bot: { id: string } }>('/api/bots', {
        method: 'POST',
        body: JSON.stringify({
          name: 'Adaptive Router Bot',
          role: 'builder',
          model_policy: 'balanced',
          reasoning_effort: 'adaptive',
        }),
      });
      expect(botRes.ok).toBe(true);
      const botId = botRes.json.bot.id;

      mockLlm.enqueue({
        toolCalls: [{ name: 'read_file', arguments: { path: 'target.txt' } }],
      });
      mockLlm.enqueue({
        content: 'Final synthesis using medium effort.',
      });

      const convId = await createMockConversation(stack, {
        workspaceRoot: ws.dir,
        botId,
      });
      await runAndCollectSse(stack, {
        conversation_id: convId,
        workspace_root: ws.dir,
        bot_id: botId,
        user_prompt: 'Inspect target.txt and synthesize',
      });

      expect(mockLlm.seenRequests.length).toBeGreaterThanOrEqual(2);
      expect(mockLlm.seenRequests[0].reasoningEffort).toBe('low');
      const finalReq = mockLlm.seenRequests[mockLlm.seenRequests.length - 1];
      expect(finalReq.reasoningEffort).toBe('medium');
    });

    it('executes two bots with independent reasoning_effort settings', async () => {
      const { stack, mockLlm } = await bootStack();
      const botLow = await stack.api<{ bot: { id: string } }>('/api/bots', {
        method: 'POST',
        body: JSON.stringify({
          name: 'Fast Bot Low',
          role: 'builder',
          model_policy: 'fast_low_cost',
          reasoning_effort: 'low',
        }),
      });
      const botHigh = await stack.api<{ bot: { id: string } }>('/api/bots', {
        method: 'POST',
        body: JSON.stringify({
          name: 'Deep Bot High',
          role: 'reviewer',
          model_policy: 'reasoning',
          reasoning_effort: 'high',
        }),
      });
      expect(botLow.ok && botHigh.ok).toBe(true);

      const convA = await createMockConversation(stack, { botId: botLow.json.bot.id });
      await runAndCollectSse(stack, {
        conversation_id: convA,
        bot_id: botLow.json.bot.id,
        user_prompt: 'Quick task',
      });

      const convB = await createMockConversation(stack, { botId: botHigh.json.bot.id });
      await runAndCollectSse(stack, {
        conversation_id: convB,
        bot_id: botHigh.json.bot.id,
        user_prompt: 'Deep audit task',
      });

      const reqA = mockLlm.seenRequests.find((r) => r.promptText.includes('Quick task'));
      const reqB = mockLlm.seenRequests.find((r) => r.promptText.includes('Deep audit task'));
      expect(reqA?.reasoningEffort).toBe('low');
      expect(reqB?.reasoningEffort).toBe('high');
    });

    it('configures and persists per-bot Thinking mode in Bot Studio UI without native <select>', async () => {
      const { stack } = await bootStack({ needVite: true });
      const managed = await stack.openPage();
      try {
        await managed.page.getByRole('button', { name: 'Bot Studio', exact: true }).click();
        await managed.page.getByTestId('create-bot-btn').click();
        await managed.page.getByTestId('bot-studio-name-input').fill('Adaptive UI Bot');

        // Select Adaptive via custom control (pill/button or StudioSelect, zero native <select>)
        const adaptiveBtn = managed.page.getByTestId('bot-thinking-pill-adaptive');
        if (await adaptiveBtn.isVisible().catch(() => false)) {
          await adaptiveBtn.click();
        } else {
          const thinkingSelect = managed.page.getByRole('button', { name: /Thinking|Reasoning/i }).first();
          await thinkingSelect.click();
          await managed.page.getByRole('option', { name: /Adaptive/i }).first().click();
        }

        await managed.page.getByRole('button', { name: /Create Bot/i }).click();
        await managed.page.getByText(/Created new bot: Adaptive UI Bot/i).waitFor({ state: 'visible', timeout: 10000 });

        await managed.assertNoNativeSelect();
        await managed.page.reload({ waitUntil: 'domcontentloaded' });
        await managed.page.getByTestId('composer-input').waitFor({ state: 'visible', timeout: 20000 });
        await managed.page.getByRole('button', { name: 'Bot Studio', exact: true }).click();
        await managed.page.locator('.bot-studio-list-item').filter({ hasText: 'Adaptive UI Bot' }).click();

        const botsRes = await stack.api<{ bots: Array<{ name: string; reasoning_effort: string }> }>('/api/bots');
        expect(botsRes.json.bots.find((b) => b.name === 'Adaptive UI Bot')?.reasoning_effort).toBe('adaptive');

        await managed.assertNoNativeSelect();
        managed.assertNoBrowserErrors();
      } finally {
        await managed.close();
      }
    });
  });

  // =========================================================================
  // F14 — /compare A/B Model Arena
  // =========================================================================
  describe('F14: /compare A/B Model Arena', () => {
    it('POST /api/runs/compare returns arena_id and two ArenaVariantResults', async () => {
      const { stack, mockLlm } = await bootStack();
      mockLlm.addRule({
        match: { model: 'mock-fast' },
        handler: { content: 'Candidate A answer from mock-fast.' },
      });
      mockLlm.addRule({
        match: { model: 'mock-thorough' },
        handler: { content: 'Candidate B answer from mock-thorough.' },
      });

      const res = await stack.api<{
        arena_id: string;
        results: Array<{
          variant: string;
          model_id: string;
          reasoning_effort: string;
          content: string;
        }>;
      }>('/api/runs/compare', {
        method: 'POST',
        body: JSON.stringify({
          prompt: 'Compare error handling strategies',
          candidate_a: { provider_id: 'mock_oai', model_id: 'mock-fast', reasoning_effort: 'low' },
          candidate_b: { provider_id: 'mock_oai', model_id: 'mock-thorough', reasoning_effort: 'high' },
        }),
      });

      expect(res.ok).toBe(true);
      expect(res.json.arena_id).toBeTruthy();
      expect(Array.isArray(res.json.results)).toBe(true);
      expect(res.json.results).toHaveLength(2);
      expect(res.json.results[0].content).toContain('Candidate A');
      expect(res.json.results[1].content).toContain('Candidate B');
      expect(mockLlm.seenRequests.some((r) => r.model === 'mock-fast' && r.reasoningEffort === 'low')).toBe(true);
      expect(mockLlm.seenRequests.some((r) => r.model === 'mock-thorough' && r.reasoningEffort === 'high')).toBe(true);
    });

    it('compares distinct tok/s and thinking times across candidates', async () => {
      const { stack, mockLlm } = await bootStack();
      mockLlm.addRule({
        match: { model: 'mock-fast' },
        handler: {
          delayMs: 25,
          reasoningContent: 'Fast plan.',
          content: 'Fast implementation complete.',
          usage: { prompt_tokens: 40, completion_tokens: 80, total_tokens: 120 },
        },
      });
      mockLlm.addRule({
        match: { model: 'mock-thorough' },
        handler: {
          delayMs: 320,
          chunkDelayMs: 60,
          reasoningChunks: ['Deep check 1 ', 'Deep check 2 ', 'Deep check 3'],
          content: 'Thorough implementation complete.',
          usage: { prompt_tokens: 40, completion_tokens: 30, total_tokens: 70 },
        },
      });

      const res = await stack.api<{
        arena_id: string;
        results: Array<{
          model_id: string;
          tokens_per_sec: number;
          thinking_ms: number;
          total_ms: number;
        }>;
      }>('/api/runs/compare', {
        method: 'POST',
        body: JSON.stringify({
          prompt: 'Benchmark two models',
          candidate_a: { provider_id: 'mock_oai', model_id: 'mock-fast', reasoning_effort: 'low' },
          candidate_b: { provider_id: 'mock_oai', model_id: 'mock-thorough', reasoning_effort: 'high' },
        }),
      });

      expect(res.ok).toBe(true);
      const [a, b] = res.json.results;
      expect(a.tokens_per_sec).toBeGreaterThan(0);
      expect(b.tokens_per_sec).toBeGreaterThan(0);
      expect(a.total_ms).toBeLessThan(b.total_ms);
      expect(a.tokens_per_sec).toBeGreaterThan(b.tokens_per_sec);
      expect(typeof a.thinking_ms).toBe('number');
      expect(typeof b.thinking_ms).toBe('number');
    });

    it('captures distinct file diffs per candidate without prematurely mutating main workspace', async () => {
      const { stack, mockLlm } = await bootStack();
      const repo = initTempGitRepo({ 'src/config.ts': 'export const version = 0;\n' });

      mockLlm.addRule({
        match: { model: 'mock-fast' },
        handler: (req) => {
          const hasToolRes = req.messages.some((m) => m.role === 'tool');
          if (!hasToolRes) {
            return {
              toolCalls: [
                {
                  name: 'write_file',
                  arguments: { path: 'src/config.ts', content: 'export const version = 1;\n' },
                },
              ],
            };
          }
          return { content: 'Updated config to version 1.' };
        },
      });

      mockLlm.addRule({
        match: { model: 'mock-thorough' },
        handler: (req) => {
          const hasToolRes = req.messages.some((m) => m.role === 'tool');
          if (!hasToolRes) {
            return {
              toolCalls: [
                {
                  name: 'write_file',
                  arguments: { path: 'src/config.ts', content: 'export const version = 2;\n' },
                },
              ],
            };
          }
          return { content: 'Updated config to version 2.' };
        },
      });

      const res = await stack.api<{
        arena_id: string;
        results: Array<{
          diff_preview?: string;
          diffs?: Array<{ path: string; unified_diff?: string; diff?: string }>;
        }>;
      }>('/api/runs/compare', {
        method: 'POST',
        body: JSON.stringify({
          workspace_root: repo.dir,
          prompt: 'Bump version in src/config.ts',
          candidate_a: { provider_id: 'mock_oai', model_id: 'mock-fast', reasoning_effort: 'low' },
          candidate_b: { provider_id: 'mock_oai', model_id: 'mock-thorough', reasoning_effort: 'medium' },
        }),
      });

      expect(res.ok).toBe(true);
      const [a, b] = res.json.results;
      const diffA = a.diff_preview || JSON.stringify(a.diffs || []);
      const diffB = b.diff_preview || JSON.stringify(b.diffs || []);
      expect(diffA).toContain('version = 1');
      expect(diffB).toContain('version = 2');
      // Main workspace stays untouched until Apply Winner
      expect(fs.readFileSync(path.join(repo.dir, 'src/config.ts'), 'utf8')).toBe('export const version = 0;\n');
    });

    it('POST /api/runs/compare/:id/apply-winner applies selected winner changes to workspace', async () => {
      const { stack, mockLlm } = await bootStack();
      const repo = initTempGitRepo({ 'src/feature.ts': 'export const flag = "init";\n' });

      mockLlm.addRule({
        match: { model: 'mock-fast' },
        handler: (req) =>
          req.messages.some((m) => m.role === 'tool')
            ? { content: 'Done A' }
            : {
                toolCalls: [
                  {
                    name: 'write_file',
                    arguments: { path: 'src/feature.ts', content: 'export const flag = "winner-a";\n' },
                  },
                ],
              },
      });
      mockLlm.addRule({
        match: { model: 'mock-thorough' },
        handler: (req) =>
          req.messages.some((m) => m.role === 'tool')
            ? { content: 'Done B' }
            : {
                toolCalls: [
                  {
                    name: 'write_file',
                    arguments: { path: 'src/feature.ts', content: 'export const flag = "winner-b";\n' },
                  },
                ],
              },
      });

      const cmpRes = await stack.api<{ arena_id: string }>('/api/runs/compare', {
        method: 'POST',
        body: JSON.stringify({
          workspace_root: repo.dir,
          prompt: 'Set feature flag',
          candidate_a: { provider_id: 'mock_oai', model_id: 'mock-fast', reasoning_effort: 'low' },
          candidate_b: { provider_id: 'mock_oai', model_id: 'mock-thorough', reasoning_effort: 'high' },
        }),
      });
      expect(cmpRes.ok).toBe(true);

      const applyRes = await stack.api<{ ok: boolean; applied_files: string[]; message: string }>(
        `/api/runs/compare/${encodeURIComponent(cmpRes.json.arena_id)}/apply-winner`,
        {
          method: 'POST',
          body: JSON.stringify({ winner: 'b' }),
        },
      );
      expect(applyRes.ok).toBe(true);
      expect(applyRes.json.ok).toBe(true);
      expect(applyRes.json.applied_files.some((f) => f.includes('feature.ts'))).toBe(true);
      expect(fs.readFileSync(path.join(repo.dir, 'src/feature.ts'), 'utf8')).toBe('export const flag = "winner-b";\n');
    });

    it('renders Playwright /compare Arena view and applies selected winner via Apply Winner button', async () => {
      const { stack, mockLlm } = await bootStack({ needVite: true });
      const repo = initTempGitRepo({ 'src/arena.ts': 'export const impl = "original";\n' });

      mockLlm.addRule({
        match: { model: 'mock-fast' },
        handler: (req) =>
          req.messages.some((m) => m.role === 'tool')
            ? { content: 'Variant A output ready.' }
            : {
                toolCalls: [
                  {
                    name: 'write_file',
                    arguments: { path: 'src/arena.ts', content: 'export const impl = "variant-a";\n' },
                  },
                ],
              },
      });
      mockLlm.addRule({
        match: { model: 'mock-thorough' },
        handler: (req) =>
          req.messages.some((m) => m.role === 'tool')
            ? { content: 'Variant B output ready.' }
            : {
                toolCalls: [
                  {
                    name: 'write_file',
                    arguments: { path: 'src/arena.ts', content: 'export const impl = "variant-b";\n' },
                  },
                ],
              },
      });

      const convId = await createMockConversation(stack, {
        title: 'Compare UI Chat',
        workspaceRoot: repo.dir,
      });
      const managed = await stack.openPage();
      try {
        await selectConversationInUi(managed, convId);
        await managed.page.getByTestId('composer-input').fill('/compare Refactor src/arena.ts');
        await managed.page.getByTestId('send-prompt-btn').click();

        // Arena view opens with two comparison panels and Apply Winner buttons
        const applyBtns = managed.page.getByRole('button', { name: /Apply Winner/i });
        await applyBtns.first().waitFor({ state: 'visible', timeout: 25000 });
        expect(await applyBtns.count()).toBeGreaterThanOrEqual(2);

        const bodyText = await managed.page.locator('body').innerText();
        expect(bodyText).toMatch(/tok\/s/i);

        await applyBtns.nth(1).click();
        await expect
          .poll(() => fs.readFileSync(path.join(repo.dir, 'src/arena.ts'), 'utf8'), {
            timeout: 10000,
          })
          .toContain('variant-');
        await managed.assertNoNativeSelect();
        managed.assertNoBrowserErrors();
      } finally {
        await managed.close();
      }
    });
  });

  // =========================================================================
  // F15 — "Save Workflow as Skill"
  // =========================================================================
  describe('F15: Save Workflow as Skill', () => {
    it('POST /api/workflows/save-skill with scope=workspace creates .geminibots/skills/<slug>/SKILL.md', async () => {
      const { stack, mockLlm } = await bootStack();
      const ws = createTempWorkspace();
      mockLlm.enqueue({ content: 'Auth smoke checks passed cleanly.' });

      const convId = await createMockConversation(stack, { workspaceRoot: ws.dir });
      const { runId } = await runAndCollectSse(stack, {
        conversation_id: convId,
        workspace_root: ws.dir,
        user_prompt: 'Run auth smoke verification',
      });

      const res = await stack.api<{ ok: boolean; skill_path: string }>('/api/workflows/save-skill', {
        method: 'POST',
        body: JSON.stringify({
          conversation_id: convId,
          run_id: runId,
          name: 'Auth Smoke Check',
          description: 'Verify authentication endpoints and token validation',
          scope: 'workspace',
          workspace_root: ws.dir,
        }),
      });

      expect(res.ok).toBe(true);
      expect(res.json.ok).toBe(true);
      expect(res.json.skill_path).toMatch(/\.geminibots[\\/]+skills[\\/]+auth-smoke-check[\\/]+SKILL\.md$/i);
      expect(fs.existsSync(res.json.skill_path)).toBe(true);

      const skillsRes = await stack.api<{ skills: Array<{ name: string; source_scope: string }> }>(
        `/api/skills?workspace_root=${encodeURIComponent(ws.dir)}`,
      );
      expect(skillsRes.ok).toBe(true);
      expect(
        skillsRes.json.skills.some((s) => s.name === 'auth-smoke-check' && s.source_scope === 'workspace'),
      ).toBe(true);
    });

    it('POST /api/workflows/save-skill with scope=global creates a global skill', async () => {
      const { stack, mockLlm } = await bootStack();
      mockLlm.enqueue({ content: 'Global lint steps completed.' });

      const convId = await createMockConversation(stack);
      const { runId } = await runAndCollectSse(stack, {
        conversation_id: convId,
        user_prompt: 'Run lint and typecheck workflow',
      });

      const res = await stack.api<{ ok: boolean; skill_path: string }>('/api/workflows/save-skill', {
        method: 'POST',
        body: JSON.stringify({
          conversation_id: convId,
          run_id: runId,
          name: 'Global Lint Workflow',
          description: 'Run linter and strict typecheck across repos',
          scope: 'global',
        }),
      });

      expect(res.ok).toBe(true);
      expect(res.json.ok).toBe(true);
      expect(fs.existsSync(res.json.skill_path)).toBe(true);

      const skillsRes = await stack.api<{ skills: Array<{ name: string; source_scope: string }> }>('/api/skills');
      expect(
        skillsRes.json.skills.some((s) => s.name === 'global-lint-workflow' && s.source_scope === 'global'),
      ).toBe(true);
    });

    it('creates an active schedule when create_schedule=true and cron_expr are supplied', async () => {
      const { stack, mockLlm } = await bootStack();
      const ws = createTempWorkspace();
      mockLlm.enqueue({ content: 'Dependency audit done.' });

      const convId = await createMockConversation(stack, { workspaceRoot: ws.dir });
      const { runId } = await runAndCollectSse(stack, {
        conversation_id: convId,
        workspace_root: ws.dir,
        user_prompt: 'Audit dependencies daily',
      });

      const res = await stack.api<{
        ok: boolean;
        skill_path: string;
        schedule?: { id: string; cron_expr: string; name: string };
      }>('/api/workflows/save-skill', {
        method: 'POST',
        body: JSON.stringify({
          conversation_id: convId,
          run_id: runId,
          name: 'Daily Dep Audit',
          description: 'Scheduled dependency audit',
          scope: 'workspace',
          workspace_root: ws.dir,
          create_schedule: true,
          cron_expr: '0 9 * * 1-5',
          timezone: 'UTC',
        }),
      });

      expect(res.ok).toBe(true);
      expect(res.json.schedule).toBeDefined();
      expect(res.json.schedule?.cron_expr).toBe('0 9 * * 1-5');

      const schedList = await stack.api<{ schedules: Array<{ id: string; cron_expr: string; status: string }> }>(
        '/api/schedules',
      );
      expect(schedList.ok).toBe(true);
      expect(
        schedList.json.schedules.some(
          (s) => s.cron_expr === '0 9 * * 1-5' && s.status === 'active',
        ),
      ).toBe(true);
    });

    it('writes valid YAML frontmatter and markdown workflow instructions readable by /api/skills/detail', async () => {
      const { stack, mockLlm } = await bootStack();
      const ws = createTempWorkspace();
      fs.writeFileSync(path.join(ws.dir, 'package.json'), '{"name":"demo","version":"1.0.0"}\n', 'utf8');

      mockLlm.enqueue({
        toolCalls: [{ name: 'read_file', arguments: { path: 'package.json' } }],
      });
      mockLlm.enqueue({
        content: 'Verified package.json manifest.',
      });

      const convId = await createMockConversation(stack, { workspaceRoot: ws.dir });
      const { runId } = await runAndCollectSse(stack, {
        conversation_id: convId,
        workspace_root: ws.dir,
        user_prompt: 'Check package.json manifest',
      });

      const res = await stack.api<{ ok: boolean; skill_path: string }>('/api/workflows/save-skill', {
        method: 'POST',
        body: JSON.stringify({
          conversation_id: convId,
          run_id: runId,
          name: 'Manifest Checker',
          description: 'Inspect package.json and verify dependencies',
          scope: 'workspace',
          workspace_root: ws.dir,
          instructions: '# Manifest Checker\n\n1. Read `package.json`.\n2. Verify dependencies.',
        }),
      });
      expect(res.ok).toBe(true);

      const rawMd = fs.readFileSync(res.json.skill_path, 'utf8');
      expect(rawMd.startsWith('---\n')).toBe(true);
      expect(rawMd).toContain('name: manifest-checker');
      expect(rawMd).toContain('description: Inspect package.json and verify dependencies');
      expect(rawMd).toContain('# Manifest Checker');

      const detailRes = await stack.api<{
        skill: { metadata: { name: string }; instructions_markdown: string };
      }>('/api/skills/detail', {
        method: 'POST',
        body: JSON.stringify({ source_path: res.json.skill_path }),
      });
      expect(detailRes.ok).toBe(true);
      expect(detailRes.json.skill.metadata.name).toBe('manifest-checker');
      expect(detailRes.json.skill.instructions_markdown).toContain('Read `package.json`');
    });

    it('completes Playwright Save Workflow as Skill modal flow cleanly', async () => {
      const { stack, mockLlm } = await bootStack({ needVite: true });
      const ws = createTempWorkspace();
      mockLlm.enqueue({ content: 'Workflow step 1 & 2 succeeded.' });

      const convId = await createMockConversation(stack, {
        title: 'Save Skill UI Chat',
        workspaceRoot: ws.dir,
      });
      const managed = await stack.openPage();
      try {
        await selectConversationInUi(managed, convId);
        await managed.page.getByTestId('composer-input').fill('Execute repeatable release check');
        await managed.page.getByTestId('send-prompt-btn').click();

        await managed.page.getByText('Workflow step 1 & 2 succeeded.').waitFor({ state: 'visible', timeout: 20000 });

        if (!(await managed.page.getByTestId('save-workflow-skill-btn').isVisible().catch(() => false))) {
          await managed.page.getByTestId('right-tools-toggle-btn').click();
        }
        const saveSkillBtn = managed.page.getByTestId('save-workflow-skill-btn');
        await saveSkillBtn.waitFor({ state: 'visible', timeout: 10000 });
        await saveSkillBtn.click();

        const dialog = managed.page.getByRole('dialog');
        await dialog.waitFor({ state: 'visible', timeout: 10000 });

        const nameInput = dialog.locator('input').first();
        await nameInput.fill('Release Check UI');

        const submitBtn = dialog.getByRole('button', { name: /Save Skill|Create Skill/i }).first();
        await submitBtn.click();
        await dialog.waitFor({ state: 'hidden', timeout: 10000 });

        const skillsRes = await stack.api<{ skills: Array<{ name: string }> }>(
          `/api/skills?workspace_root=${encodeURIComponent(ws.dir)}`,
        );
        expect(skillsRes.json.skills.some((s) => s.name === 'release-check-ui')).toBe(true);

        await managed.assertNoNativeSelect();
        managed.assertNoBrowserErrors();
      } finally {
        await managed.close();
      }
    });
  });

  // =========================================================================
  // F16 — Token, Speed & Error Analytics Dashboard
  // =========================================================================
  describe('F16: Token, Speed & Error Analytics Dashboard', () => {
    it('persists run_metrics after run completion', async () => {
      const { stack, mockLlm } = await bootStack();
      mockLlm.enqueue({
        delayMs: 35,
        content: 'Metrics persisted check.',
        usage: { prompt_tokens: 120, completion_tokens: 60, total_tokens: 180 },
      });

      const convId = await createMockConversation(stack);
      const { runId } = await runAndCollectSse(stack, {
        conversation_id: convId,
        user_prompt: 'Persist metrics for this run',
      });

      const db = openSqliteDb(path.join(stack.dataDir, 'studio.db'));
      try {
        const row = db
          .prepare('SELECT run_id, model_id, prompt_tokens, completion_tokens, total_tokens FROM run_metrics WHERE run_id = ?')
          .get(runId) as
          | {
              run_id: string;
              model_id: string;
              prompt_tokens: number;
              completion_tokens: number;
              total_tokens: number;
            }
          | undefined;
        expect(row).toBeDefined();
        expect(row!.model_id).toBe('mock-coder');
        expect(row!.total_tokens).toBe(180);
      } finally {
        db.close();
      }
    });

    it('GET /api/analytics?days=7 returns summary and daily_series across success and failed runs', async () => {
      const { stack, mockLlm } = await bootStack();
      mockLlm.enqueue({
        content: 'Run 1 ok.',
        usage: { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 },
      });
      mockLlm.enqueue({
        status: 500,
        errorBody: { error: { message: 'Simulated provider 500 failure' } },
      });

      const conv1 = await createMockConversation(stack);
      await runAndCollectSse(stack, { conversation_id: conv1, user_prompt: 'Success run' });

      const conv2 = await createMockConversation(stack);
      await runAndCollectSse(stack, { conversation_id: conv2, user_prompt: 'Failing run' });

      const res = await stack.api<{
        summary: {
          total_runs: number;
          total_tokens: number;
          error_count: number;
          avg_tokens_per_sec: number;
        };
        daily_series: Array<{ date: string; runs: number; total_tokens: number; errors: number }>;
      }>('/api/analytics?days=7');

      expect(res.ok).toBe(true);
      expect(res.json.summary).toBeDefined();
      expect(res.json.summary.total_runs).toBeGreaterThanOrEqual(2);
      expect(res.json.summary.total_tokens).toBeGreaterThanOrEqual(150);
      expect(res.json.summary.error_count).toBeGreaterThanOrEqual(1);
      expect(Array.isArray(res.json.daily_series)).toBe(true);
      expect(res.json.daily_series.length).toBeGreaterThanOrEqual(1);
    });

    it('breaks down by_model with per-model tok/s, tokens, and errors', async () => {
      const { stack, mockLlm } = await bootStack();
      mockLlm.addRule({
        match: { model: 'mock-coder' },
        handler: {
          delayMs: 25,
          content: 'Coder succeeded.',
          usage: { prompt_tokens: 90, completion_tokens: 60, total_tokens: 150 },
        },
      });
      mockLlm.addRule({
        match: { model: 'mock-thorough' },
        handler: {
          status: 500,
          errorBody: { error: { message: 'Model thorough error' } },
        },
      });

      const c1 = await createMockConversation(stack, { modelId: 'mock-coder' });
      await runAndCollectSse(stack, {
        conversation_id: c1,
        model_id: 'mock-coder',
        user_prompt: 'Run coder',
      });

      const c2 = await createMockConversation(stack, { modelId: 'mock-thorough' });
      await runAndCollectSse(stack, {
        conversation_id: c2,
        model_id: 'mock-thorough',
        user_prompt: 'Run thorough',
      });

      const res = await stack.api<{
        by_model: Array<{
          model_id: string;
          runs: number;
          total_tokens: number;
          error_count: number;
          avg_tokens_per_sec: number;
        }>;
      }>('/api/analytics?days=7');

      expect(res.ok).toBe(true);
      const coderRow = res.json.by_model.find((m) => m.model_id === 'mock-coder');
      const thoroughRow = res.json.by_model.find((m) => m.model_id === 'mock-thorough');
      expect(coderRow).toBeDefined();
      expect(coderRow!.total_tokens).toBe(150);
      expect(coderRow!.error_count).toBe(0);
      expect(coderRow!.avg_tokens_per_sec).toBeGreaterThan(0);

      expect(thoroughRow).toBeDefined();
      expect(thoroughRow!.error_count).toBeGreaterThanOrEqual(1);
    });

    it('breaks down by_project and filters accurately by workspace_root', async () => {
      const { stack, mockLlm } = await bootStack();
      const wsA = createTempWorkspace('geminibots-e2e-proj-a-');
      const wsB = createTempWorkspace('geminibots-e2e-proj-b-');

      mockLlm.enqueue({
        content: 'Proj A complete.',
        usage: { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 },
      });
      mockLlm.enqueue({
        content: 'Proj B complete.',
        usage: { prompt_tokens: 200, completion_tokens: 100, total_tokens: 300 },
      });

      const cA = await createMockConversation(stack, { workspaceRoot: wsA.dir });
      await runAndCollectSse(stack, {
        conversation_id: cA,
        workspace_root: wsA.dir,
        user_prompt: 'Run in project A',
      });

      const cB = await createMockConversation(stack, { workspaceRoot: wsB.dir });
      await runAndCollectSse(stack, {
        conversation_id: cB,
        workspace_root: wsB.dir,
        user_prompt: 'Run in project B',
      });

      const allRes = await stack.api<{
        summary: { total_tokens: number };
        by_project: Array<{ workspace_root: string; runs: number; total_tokens: number }>;
      }>('/api/analytics?days=30');
      expect(allRes.ok).toBe(true);
      expect(allRes.json.by_project.length).toBeGreaterThanOrEqual(2);
      expect(allRes.json.summary.total_tokens).toBe(450);

      const filteredRes = await stack.api<{
        summary: { total_runs: number; total_tokens: number };
        by_project: Array<{ workspace_root: string; runs: number; total_tokens: number }>;
      }>(`/api/analytics?days=30&workspace_root=${encodeURIComponent(wsA.dir)}`);
      expect(filteredRes.ok).toBe(true);
      expect(filteredRes.json.summary.total_runs).toBe(1);
      expect(filteredRes.json.summary.total_tokens).toBe(150);
    });

    it('renders Playwright AnalyticsView charts and tables without <select> or console errors', async () => {
      const { stack, mockLlm } = await bootStack({ needVite: true });
      const ws = createTempWorkspace();
      mockLlm.enqueue({
        content: 'Analytics seed run.',
        usage: { prompt_tokens: 120, completion_tokens: 80, total_tokens: 200 },
      });
      const convId = await createMockConversation(stack, { workspaceRoot: ws.dir });
      await runAndCollectSse(stack, {
        conversation_id: convId,
        workspace_root: ws.dir,
        user_prompt: 'Seed analytics dashboard',
      });

      const managed = await stack.openPage();
      try {
        const navBtn = managed.page.getByRole('button', { name: /Analytics/i }).first();
        await navBtn.waitFor({ state: 'visible', timeout: 10000 });
        await navBtn.click();

        await managed.page.getByText(/mock-coder/i).first().waitFor({ state: 'visible', timeout: 15000 });
        const bodyText = await managed.page.locator('body').innerText();
        expect(bodyText).toMatch(/tok\/s|Tokens|Latency|Analytics/i);
        expect(bodyText).toMatch(/200/);

        const btn30d = managed.page.getByRole('button', { name: /30\s*d/i }).first();
        if (await btn30d.isVisible().catch(() => false)) {
          await btn30d.click();
        }

        await managed.assertNoNativeSelect();
        managed.assertNoBrowserErrors();
      } finally {
        await managed.close();
      }
    });
  });

  // =========================================================================
  // F17 — git worktree Parallel Chat Isolation
  // =========================================================================
  describe('F17: git worktree Parallel Chat Isolation', () => {
    it('POST /api/runs with isolate_worktree=true isolates edits without modifying main checkout', async () => {
      const { stack, mockLlm } = await bootStack();
      const repo = initTempGitRepo({ 'src/main.ts': 'export const value = 1;\n' });

      mockLlm.enqueue({
        toolCalls: [
          {
            name: 'write_file',
            arguments: { path: 'src/main.ts', content: 'export const value = 99;\n' },
          },
        ],
      });
      mockLlm.enqueue({ content: 'Edited src/main.ts inside isolated worktree.' });

      const convId = await createMockConversation(stack, { workspaceRoot: repo.dir });
      await runAndCollectSse(stack, {
        conversation_id: convId,
        workspace_root: repo.dir,
        user_prompt: 'Set value to 99 in src/main.ts',
        isolate_worktree: true,
      });

      // Main checkout remains untouched
      expect(fs.readFileSync(path.join(repo.dir, 'src/main.ts'), 'utf8')).toBe('export const value = 1;\n');

      const wtRes = await stack.api<{
        worktrees: Array<{ id: string; worktree_path?: string; path?: string; conversation_id: string }>;
      }>(`/api/workspaces/worktrees?workspace_root=${encodeURIComponent(repo.dir)}`);
      expect(wtRes.ok).toBe(true);
      const wt = wtRes.json.worktrees.find((w) => w.conversation_id === convId);
      expect(wt).toBeDefined();
      const wtPath = wt!.worktree_path ?? wt!.path;
      expect(wtPath).toBeTruthy();
      expect(fs.readFileSync(path.join(wtPath!, 'src/main.ts'), 'utf8')).toBe(
        'export const value = 99;\n',
      );
    });

    it('GET /api/workspaces/worktrees lists active worktrees with branch and path metadata', async () => {
      const { stack, mockLlm } = await bootStack();
      const repo = initTempGitRepo({ 'README.md': '# Base\n' });
      mockLlm.enqueue({ content: 'Worktree initialized.' });

      const convId = await createMockConversation(stack, { workspaceRoot: repo.dir });
      await runAndCollectSse(stack, {
        conversation_id: convId,
        workspace_root: repo.dir,
        user_prompt: 'Inspect README',
        isolate_worktree: true,
      });

      const listRes = await stack.api<{
        worktrees: Array<{ id: string; worktree_path?: string; path?: string; branch: string; conversation_id: string }>;
      }>(`/api/workspaces/worktrees?workspace_root=${encodeURIComponent(repo.dir)}`);
      expect(listRes.ok).toBe(true);
      expect(listRes.json.worktrees.length).toBeGreaterThanOrEqual(1);
      const item = listRes.json.worktrees[0];
      expect(item.id).toBeTruthy();
      const itemPath = item.worktree_path ?? item.path;
      expect(itemPath).toBeTruthy();
      expect(fs.existsSync(itemPath!)).toBe(true);
      expect(item.branch).toBeTruthy();
    });

    it('isolates two parallel runs in separate worktrees without cross-contamination', async () => {
      const { stack, mockLlm } = await bootStack();
      const repo = initTempGitRepo({ 'base.txt': 'base\n' });

      mockLlm.addRule({
        match: { promptIncludes: 'Task Alpha' },
        handler: (req) =>
          req.messages.some((m) => m.role === 'tool')
            ? { content: 'Alpha done.' }
            : {
                toolCalls: [
                  { name: 'write_file', arguments: { path: 'alpha.txt', content: 'from-alpha\n' } },
                ],
              },
      });
      mockLlm.addRule({
        match: { promptIncludes: 'Task Beta' },
        handler: (req) =>
          req.messages.some((m) => m.role === 'tool')
            ? { content: 'Beta done.' }
            : {
                toolCalls: [
                  { name: 'write_file', arguments: { path: 'beta.txt', content: 'from-beta\n' } },
                ],
              },
      });

      const convA = await createMockConversation(stack, { workspaceRoot: repo.dir });
      const convB = await createMockConversation(stack, { workspaceRoot: repo.dir });

      await Promise.all([
        runAndCollectSse(stack, {
          conversation_id: convA,
          workspace_root: repo.dir,
          user_prompt: 'Task Alpha: create alpha.txt',
          isolate_worktree: true,
        }),
        runAndCollectSse(stack, {
          conversation_id: convB,
          workspace_root: repo.dir,
          user_prompt: 'Task Beta: create beta.txt',
          isolate_worktree: true,
        }),
      ]);

      const wtRes = await stack.api<{
        worktrees: Array<{ worktree_path?: string; path?: string; conversation_id: string }>;
      }>(`/api/workspaces/worktrees?workspace_root=${encodeURIComponent(repo.dir)}`);
      expect(wtRes.ok).toBe(true);
      const wtA = wtRes.json.worktrees.find((w) => w.conversation_id === convA);
      const wtB = wtRes.json.worktrees.find((w) => w.conversation_id === convB);
      expect(wtA && wtB).toBeTruthy();
      const pathA = wtA!.worktree_path ?? wtA!.path;
      const pathB = wtB!.worktree_path ?? wtB!.path;
      expect(pathA).toBeTruthy();
      expect(pathB).toBeTruthy();
      expect(pathA).not.toBe(pathB);
      expect(fs.existsSync(path.join(pathA!, 'alpha.txt'))).toBe(true);
      expect(fs.existsSync(path.join(pathA!, 'beta.txt'))).toBe(false);
      expect(fs.existsSync(path.join(pathB!, 'beta.txt'))).toBe(true);
      expect(fs.existsSync(path.join(pathB!, 'alpha.txt'))).toBe(false);
      expect(fs.existsSync(path.join(repo.dir, 'alpha.txt'))).toBe(false);
      expect(fs.existsSync(path.join(repo.dir, 'beta.txt'))).toBe(false);
    });

    it('POST /api/workspaces/worktrees/merge merges isolated changes cleanly into main checkout', async () => {
      const { stack, mockLlm } = await bootStack();
      const repo = initTempGitRepo({ 'src/lib.ts': 'export const v = 1;\n' });

      mockLlm.enqueue({
        toolCalls: [
          {
            name: 'write_file',
            arguments: { path: 'src/merged.ts', content: 'export const merged = true;\n' },
          },
        ],
      });
      mockLlm.enqueue({ content: 'Created src/merged.ts in worktree.' });

      const convId = await createMockConversation(stack, { workspaceRoot: repo.dir });
      await runAndCollectSse(stack, {
        conversation_id: convId,
        workspace_root: repo.dir,
        user_prompt: 'Create src/merged.ts',
        isolate_worktree: true,
      });

      const listRes = await stack.api<{ worktrees: Array<{ id: string; conversation_id: string }> }>(
        `/api/workspaces/worktrees?workspace_root=${encodeURIComponent(repo.dir)}`,
      );
      const wt = listRes.json.worktrees.find((w) => w.conversation_id === convId)!;
      expect(wt).toBeDefined();

      const mergeRes = await stack.api<{ ok: boolean }>('/api/workspaces/worktrees/merge', {
        method: 'POST',
        body: JSON.stringify({
          workspace_root: repo.dir,
          worktree_id: wt.id,
        }),
      });
      expect(mergeRes.ok).toBe(true);
      expect(mergeRes.json.ok).toBe(true);
      expect(fs.readFileSync(path.join(repo.dir, 'src/merged.ts'), 'utf8')).toBe(
        'export const merged = true;\n',
      );
    });

    it('DELETE /api/workspaces/worktrees/:id discards worktree and UI toggle/badge works without <select>', async () => {
      const { stack, mockLlm } = await bootStack({ needVite: true });
      const repo = initTempGitRepo({ 'app.ts': 'export const ok = 1;\n' });

      mockLlm.enqueue({
        toolCalls: [
          {
            name: 'write_file',
            arguments: { path: 'discard-me.txt', content: 'temp\n' },
          },
        ],
      });
      mockLlm.enqueue({ content: 'Worktree edit complete.' });

      const convId = await createMockConversation(stack, {
        title: 'Worktree UI Chat',
        workspaceRoot: repo.dir,
      });
      const managed = await stack.openPage();
      try {
        await selectConversationInUi(managed, convId);
        if (!(await managed.page.getByTestId('worktree-isolate-toggle-btn').isVisible().catch(() => false))) {
          await managed.page.getByTestId('right-tools-toggle-btn').click();
        }
        const toggleBtn = managed.page.getByTestId('worktree-isolate-toggle-btn');
        await toggleBtn.waitFor({ state: 'visible', timeout: 10000 });
        await toggleBtn.click();

        const permSelect = managed.page.getByTestId('permission-profile-select');
        await permSelect.click();
        const fullAccessOpt = managed.page.getByRole('option', { name: /Full Access/i }).first();
        await fullAccessOpt.waitFor({ state: 'visible', timeout: 5000 });
        await fullAccessOpt.click();

        await managed.page.getByTestId('composer-input').fill('Create discard-me.txt in worktree');
        await managed.page.getByTestId('send-prompt-btn').click();
        await managed.page.getByText('Worktree edit complete.').waitFor({ state: 'visible', timeout: 20000 });

        const listRes = await stack.api<{ worktrees: Array<{ id: string; worktree_path: string }> }>(
          `/api/workspaces/worktrees?workspace_root=${encodeURIComponent(repo.dir)}`,
        );
        expect(listRes.json.worktrees.length).toBeGreaterThanOrEqual(1);
        const wt = listRes.json.worktrees[0];

        const delRes = await stack.api<{ ok: boolean }>(
          `/api/workspaces/worktrees/${encodeURIComponent(wt.id)}?workspace_root=${encodeURIComponent(repo.dir)}`,
          { method: 'DELETE' },
        );
        expect(delRes.ok).toBe(true);

        const afterRes = await stack.api<{ worktrees: Array<{ id: string }> }>(
          `/api/workspaces/worktrees?workspace_root=${encodeURIComponent(repo.dir)}`,
        );
        expect(afterRes.json.worktrees.some((x) => x.id === wt.id)).toBe(false);
        expect(fs.existsSync(path.join(repo.dir, 'discard-me.txt'))).toBe(false);

        await managed.assertNoNativeSelect();
        managed.assertNoBrowserErrors();
      } finally {
        await managed.close();
      }
    });
  });

  // =========================================================================
  // F18 — Service Connector -> MCP Auto-Linking
  // =========================================================================
  describe('F18: Service Connector -> MCP Auto-Linking', () => {
    it('connects mock GitHub connector and exposes linked_mcp_preset in GET /api/connectors', async () => {
      const { stack } = await bootStack();
      const mockConn = await startMockConnectorServer({ defaultToken: 'ghp_e2e_connector_token_1' });
      cleanups.push(() => mockConn.close());

      const connRes = await stack.api<{ ok: boolean; connector: { id: string; status: string } }>(
        '/api/connectors/github/pat',
        {
          method: 'POST',
          body: JSON.stringify({
            token: 'ghp_e2e_connector_token_1',
            api_base: mockConn.url,
          }),
        },
      );
      expect(connRes.ok).toBe(true);
      expect(connRes.json.connector.id).toBe('conn_github');
      expect(connRes.json.connector.status).toBe('connected');

      const listRes = await stack.api<{
        connectors: Array<{ id: string; provider: string; status: string; linked_mcp_preset?: string }>;
      }>('/api/connectors');
      expect(listRes.ok).toBe(true);
      const gh = listRes.json.connectors.find((c) => c.provider === 'github');
      expect(gh).toBeDefined();
      expect(gh!.linked_mcp_preset).toBe('github-mcp');
    });

    it('GET /api/connectors/presets returns connected=true and suggested_secret_id after connector auth', async () => {
      const { stack } = await bootStack();
      const mockConn = await startMockConnectorServer({ defaultToken: 'ghp_e2e_preset_token_2' });
      cleanups.push(() => mockConn.close());

      const beforeRes = await stack.api<{
        presets: Array<{ id: string; provider_id?: string; connected?: boolean; suggested_secret_id?: string | null }>;
      }>('/api/connectors/presets');
      expect(beforeRes.ok).toBe(true);
      const ghBefore = beforeRes.json.presets.find((p) => p.id === 'github-mcp');
      expect(ghBefore).toBeDefined();
      expect(ghBefore!.provider_id).toBe('github');
      expect(ghBefore!.connected).toBe(false);

      await stack.api('/api/connectors/github/pat', {
        method: 'POST',
        body: JSON.stringify({
          token: 'ghp_e2e_preset_token_2',
          api_base: mockConn.url,
        }),
      });

      const afterRes = await stack.api<{
        presets: Array<{ id: string; provider_id?: string; connected?: boolean; suggested_secret_id?: string | null }>;
      }>('/api/connectors/presets');
      expect(afterRes.ok).toBe(true);
      const ghAfter = afterRes.json.presets.find((p) => p.id === 'github-mcp');
      expect(ghAfter!.connected).toBe(true);
      expect(ghAfter!.suggested_secret_id).toBe('conn_github');
    });

    it('auto-links conn_github secret_id so auth-enforcing MCP transitions from 401 to 200 tools/list', async () => {
      const token = 'ghp_e2e_mcp_bearer_777';
      const { stack } = await bootStack();
      const mockConn = await startMockConnectorServer({ defaultToken: token });
      const authMcp = await startAuthMcpServer({ expectedToken: token });
      cleanups.push(() => mockConn.close());
      cleanups.push(() => authMcp.close());

      // Unauthenticated MCP attempt fails with 401
      const unauthAdd = await stack.api<{ id: string; connected: boolean }>('/api/mcp/servers', {
        method: 'POST',
        body: JSON.stringify({
          name: 'Unauth MCP',
          transport: 'streamable_http',
          command_or_url: authMcp.url,
        }),
      });
      expect(unauthAdd.ok).toBe(true);
      expect(unauthAdd.json.connected).toBe(false);
      expect(authMcp.getUnauthorizedCount()).toBeGreaterThanOrEqual(1);

      // Connect GitHub service connector, then add MCP with secret_id=conn_github
      await stack.api('/api/connectors/github/pat', {
        method: 'POST',
        body: JSON.stringify({ token, api_base: mockConn.url }),
      });

      const authAdd = await stack.api<{ id: string; connected: boolean; tools_count: number }>(
        '/api/mcp/servers',
        {
          method: 'POST',
          body: JSON.stringify({
            name: 'GitHub Auth MCP',
            transport: 'streamable_http',
            command_or_url: authMcp.url,
            secret_id: 'conn_github',
            auto_link_connector: true,
          }),
        },
      );
      expect(authAdd.ok).toBe(true);
      expect(authAdd.json.connected).toBe(true);
      expect(authAdd.json.tools_count).toBeGreaterThanOrEqual(1);
      expect(authMcp.seenAuthHeaders).toContain(`Bearer ${token}`);
    });

    it('POST /api/mcp/presets/:id/install auto-binds conn_<provider> and attaches Bearer token', async () => {
      const token = 'lin_e2e_auto_install_999';
      const { stack } = await bootStack();
      const mockConn = await startMockConnectorServer({ defaultToken: token });
      const authMcp = await startAuthMcpServer({ expectedToken: token });
      cleanups.push(() => mockConn.close());
      cleanups.push(() => authMcp.close());

      const connRes = await stack.api('/api/connectors/linear/connect', {
        method: 'POST',
        body: JSON.stringify({ token, api_base: mockConn.url }),
      });
      expect(connRes.ok).toBe(true);

      const installRes = await stack.api<{
        ok: boolean;
        connected: boolean;
        secret_id?: string;
        tools_count: number;
      }>('/api/mcp/presets/linear-mcp/install', {
        method: 'POST',
        body: JSON.stringify({
          command_or_url: authMcp.url,
        }),
      });
      expect(installRes.ok).toBe(true);
      expect(installRes.json.secret_id).toBe('conn_linear');
      expect(installRes.json.connected).toBe(true);
      expect(authMcp.seenAuthHeaders).toContain(`Bearer ${token}`);
    });

    it('completes Playwright Skills & MCP -> Connectors auto-link UI flow without 401', async () => {
      const token = 'ghp_e2e_ui_autolink_555';
      const { stack } = await bootStack({ needVite: true });
      const mockConn = await startMockConnectorServer({ defaultToken: token });
      const authMcp = await startAuthMcpServer({ expectedToken: token });
      cleanups.push(() => mockConn.close());
      cleanups.push(() => authMcp.close());

      await stack.api('/api/connectors/github/pat', {
        method: 'POST',
        body: JSON.stringify({ token, api_base: mockConn.url }),
      });

      const managed = await stack.openPage();
      try {
        await managed.page.getByRole('button', { name: /Skills & MCP/i }).click();
        await managed.page.getByTestId('ext-tab-mcp').click();

        const ghCard = managed.page.getByTestId('service-connector-github');
        await ghCard.waitFor({ state: 'visible', timeout: 10000 });
        expect(await ghCard.innerText()).toContain('e2e-octocat');

        await managed.page.getByRole('button', { name: /Add Custom Connector/i }).click();
        await managed.page.getByPlaceholder(/Server name/i).fill('GitHub Local MCP');
        await managed.page.getByRole('button', { name: /MCP Transport/i }).click();
        await managed.page.getByRole('option', { name: /Streamable HTTP/i }).click();
        await managed.page.getByPlaceholder(/https:\/\/\.\.\.\/mcp/i).fill(authMcp.url);

        // Select suggested connected GitHub token if shown in custom UI
        const tokenChoice = managed.page.getByRole('button', { name: /GitHub|conn_github/i }).first();
        if (await tokenChoice.isVisible().catch(() => false)) {
          await tokenChoice.click();
        } else {
          const secretSelect = managed.page.getByRole('button', { name: /Linked Token|Secret|Connector Token/i }).first();
          if (await secretSelect.isVisible().catch(() => false)) {
            await secretSelect.click();
            await managed.page.getByRole('option', { name: /GitHub|conn_github/i }).first().click();
          }
        }

        await managed.page.getByRole('button', { name: /^Save$/i }).click();
        await managed.page.getByText(/Connected.*1 tools/i).first().waitFor({ state: 'visible', timeout: 15000 });
        expect(authMcp.seenAuthHeaders).toContain(`Bearer ${token}`);

        await managed.assertNoNativeSelect();
        managed.assertNoBrowserErrors();
      } finally {
        await managed.close();
      }
    });
  });

  // =========================================================================
  // F19 — Region Snip + Pet Quick Macros
  // =========================================================================
  describe('F19: Region Snip + Pet Quick Macros', () => {
    it('POST /api/computer/capture with region {x, y, width, height} returns exact PNG dimensions', async () => {
      const { stack } = await bootStack();
      const res = await stack.api<{ ok: boolean; data_url: string; width: number; height: number }>(
        '/api/computer/capture',
        {
          method: 'POST',
          body: JSON.stringify({
            region: { x: 24, y: 36, width: 240, height: 160 },
          }),
        },
      );

      expect(res.ok).toBe(true);
      expect(res.json.ok).toBe(true);
      expect(res.json.data_url).toMatch(/^data:image\/png;base64,/);
      const dims = parsePngDimensions(res.json.data_url);
      expect(dims.width).toBe(240);
      expect(dims.height).toBe(160);
    });

    it('attaches a Region Snip PNG directly into a chat run', async () => {
      const { stack, mockLlm } = await bootStack();
      const capRes = await stack.api<{ data_url: string }>('/api/computer/capture', {
        method: 'POST',
        body: JSON.stringify({ region: { x: 10, y: 10, width: 160, height: 120 } }),
      });
      expect(capRes.ok).toBe(true);
      const dims = parsePngDimensions(capRes.json.data_url);

      mockLlm.enqueue({ content: 'Analyzed attached region snip image.' });
      const convId = await createMockConversation(stack);
      const { events } = await runAndCollectSse(stack, {
        conversation_id: convId,
        user_prompt: 'Inspect this snipped screen region',
        attachments: [
          {
            name: 'region-snip.png',
            size: dims.byteLength,
            kind: 'image',
            mime_type: 'image/png',
            content: capRes.json.data_url,
          },
        ],
      });

      expect(events.some((e) => e.data?.kind === 'run_completed')).toBe(true);
      expect(mockLlm.seenRequests).toHaveLength(1);
      const rawReq = JSON.stringify(mockLlm.seenRequests[0].messages);
      expect(rawReq).toMatch(/region-snip|image_url|Snipped|image/i);
    });

    it('Playwright Region Snip overlay selection attaches PNG preview pill to composer', async () => {
      const { stack } = await bootStack({ needVite: true });
      const managed = await stack.openPage({ tauriMock: true });
      try {
        if (!(await managed.page.getByTestId('region-snip-btn').isVisible().catch(() => false))) {
          await managed.page.getByTestId('right-tools-toggle-btn').click();
        }
        const regionBtn = managed.page.getByTestId('region-snip-btn');
        await regionBtn.waitFor({ state: 'visible', timeout: 10000 });
        await regionBtn.click();

        const overlay = managed.page.locator('[data-testid="region-snip-overlay"]').first();
        await overlay.waitFor({ state: 'visible', timeout: 10000 });
        const box = await overlay.boundingBox();
        expect(box).not.toBeNull();

        await managed.page.mouse.move(box!.x + 40, box!.y + 40);
        await managed.page.mouse.down();
        await managed.page.mouse.move(box!.x + 240, box!.y + 180, { steps: 5 });
        await managed.page.mouse.up();

        const confirmBtn = managed.page.getByTestId('region-snip-capture-btn');
        if (await confirmBtn.isVisible().catch(() => false)) {
          await confirmBtn.click();
        }

        await managed.page.locator('.attachment-pill img').first().waitFor({ state: 'visible', timeout: 10000 });
        await managed.assertNoNativeSelect();
        managed.assertNoBrowserErrors();
      } finally {
        await managed.close();
      }
    });

    it('Playwright Pet Companion (?window=pet) renders quick macro controls', async () => {
      const { stack } = await bootStack({ needVite: true });
      const petPage = await stack.openPage({
        urlPath: '/?window=pet',
        viewport: { width: 420, height: 420 },
        tauriMock: true,
      });
      try {
        const stage = petPage.page.getByTestId('pet-companion-stage');
        await stage.waitFor({ state: 'visible', timeout: 15000 });

        const macrosContainer = petPage.page.locator('[data-testid="pet-quick-macros"]');
        await macrosContainer.waitFor({ state: 'visible', timeout: 10000 });
        const macroButtons = macrosContainer.locator('button');
        expect(await macroButtons.count()).toBeGreaterThanOrEqual(2);

        await petPage.assertNoNativeSelect();
        petPage.assertNoBrowserErrors();
      } finally {
        await petPage.close();
      }
    });

    it('Playwright invoking a Pet quick macro dispatches a real runtime action or run', async () => {
      const { stack, mockLlm } = await bootStack({ needVite: true });
      mockLlm.enqueue({ content: 'Quick macro executed cleanly.' });

      const petPage = await stack.openPage({
        urlPath: '/?window=pet',
        viewport: { width: 420, height: 420 },
        tauriMock: true,
      });
      try {
        const macrosContainer = petPage.page.locator('[data-testid="pet-quick-macros"]');
        await macrosContainer.waitFor({ state: 'visible', timeout: 10000 });

        let observedApiCall = false;
        petPage.page.on('request', (req) => {
          const url = req.url();
          if (
            req.method() === 'POST' &&
            (url.includes('/api/runs') ||
              url.includes('/api/computer/capture') ||
              url.includes('/api/clipboard/read'))
          ) {
            observedApiCall = true;
          }
        });

        await macrosContainer.locator('button').first().click();
        await petPage.page.waitForTimeout(800);
        const invokes = await getTauriInvokeLog(petPage.page);
        expect(observedApiCall || invokes.some((i) => i.cmd === 'open_main_window')).toBe(true);

        await petPage.assertNoNativeSelect();
        petPage.assertNoBrowserErrors();
      } finally {
        await petPage.close();
      }
    });
  });

  // =========================================================================
  // F20 — Global Hotkey Ctrl+Shift+Space Voice + Pet
  // =========================================================================
  describe('F20: Global Hotkey Ctrl+Shift+Space Voice + Pet', () => {
    it('POST /api/voice/transcribe accepts valid minimal WAV base64', async () => {
      const { stack } = await bootStack();
      const wavB64 = createMinimalWavBase64(300);

      const res = await stack.api<{
        transcript: { text: string; model_used: string };
      }>('/api/voice/transcribe', {
        method: 'POST',
        body: JSON.stringify({
          audio_base64: wavB64,
          format: 'wav',
          hint_lang: 'en',
        }),
      });

      expect(res.ok).toBe(true);
      expect(res.json.transcript).toBeDefined();
      expect(typeof res.json.transcript.text).toBe('string');
      expect(res.json.transcript.text.trim().length).toBeGreaterThan(0);
    });

    it('POST /api/voice/tts synthesizes text and returns audio payload', async () => {
      const { stack } = await bootStack();
      const res = await stack.api<{
        tts: {
          mime_type: string;
          audio_base64: string;
          data_url: string;
          byte_len: number;
        };
      }>('/api/voice/tts', {
        method: 'POST',
        body: JSON.stringify({
          text: 'Tests passed and build is green.',
          voice: 'noelle',
        }),
      });

      expect(res.ok).toBe(true);
      expect(res.json.tts).toBeDefined();
      expect(res.json.tts.audio_base64.length).toBeGreaterThan(0);
      expect(res.json.tts.data_url).toMatch(/^data:audio\/(wav|mpeg|mp3|pcm);base64,/);
      expect(res.json.tts.byte_len).toBeGreaterThan(0);
    });

    it('Playwright ?window=pet listens for pet-handsfree-trigger and enters listening state', async () => {
      const { stack } = await bootStack({ needVite: true });
      const petPage = await stack.openPage({
        urlPath: '/?window=pet',
        viewport: { width: 420, height: 420 },
        tauriMock: true,
      });
      try {
        await petPage.page.route('**/api/voice/transcribe', async (route) => {
          await route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({
              transcript: { text: 'Summarize status', model_used: 'gemini-4-voice-stt', upstream: 'gemini_cloud' },
            }),
          });
        });

        const wavB64 = createMinimalWavBase64(150);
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
                upstream: 'gemini_cloud',
              },
            }),
          });
        });

        await emitTauriEvent(petPage.page, 'pet-handsfree-trigger', { hotkey: 'Ctrl+Shift+Space' });
        await petPage.page.waitForFunction(
          () => {
            const st = document.querySelector('[data-testid="pet-companion-stage"]');
            const mood = st?.getAttribute('data-mood') || '';
            return mood === 'listening' || mood === 'working' || mood === 'thinking' || mood === 'happy';
          },
          null,
          { timeout: 10000 },
        );

        await petPage.assertNoNativeSelect();
        petPage.assertNoBrowserErrors();
      } finally {
        await petPage.close();
      }
    });

    it('executes Pet hands-free STT -> Mock LLM run -> TTS spoken report logged in getSpokenLog', async () => {
      const { stack, mockLlm } = await bootStack({ needVite: true });
      mockLlm.enqueue({
        content: 'Hands-free check finished cleanly.',
      });

      const petPage = await stack.openPage({
        urlPath: '/?window=pet',
        viewport: { width: 420, height: 420 },
        tauriMock: true,
      });
      try {
        let capturedWavBase64 = '';
        let capturedTtsText = '';
        const replyWavB64 = createMinimalWavBase64(150);

        await petPage.page.route('**/api/voice/transcribe', async (route) => {
          const post = route.request().postDataJSON() as { audio_base64?: string };
          capturedWavBase64 = post?.audio_base64 || '';
          await route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({
              transcript: {
                text: 'Run quick status verification',
                model_used: 'gemini-4-voice-stt',
                upstream: 'gemini_cloud',
              },
            }),
          });
        });

        await petPage.page.route('**/api/voice/tts', async (route) => {
          const post = route.request().postDataJSON() as { text?: string };
          capturedTtsText = post?.text || '';
          await route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({
              tts: {
                model: 'heygen/heygen-voice-1-turbo',
                voice: 'noelle',
                mime_type: 'audio/wav',
                audio_base64: replyWavB64,
                data_url: `data:audio/wav;base64,${replyWavB64}`,
                byte_len: Buffer.from(replyWavB64, 'base64').length,
                upstream: 'gemini_cloud',
              },
            }),
          });
        });

        await emitTauriEvent(petPage.page, 'pet-handsfree-trigger', { hotkey: 'Ctrl+Shift+Space' });

        // Wait for capture, STT, run completion, and audio playback
        await petPage.page.waitForFunction(
          () => Array.isArray((window as any).__e2eSpokenLog) && (window as any).__e2eSpokenLog.length > 0,
          null,
          { timeout: 25000 },
        );

        expect(capturedWavBase64.length).toBeGreaterThan(20);
        const rawWav = Buffer.from(capturedWavBase64, 'base64');
        expect(rawWav.subarray(0, 4).toString('ascii')).toBe('RIFF');
        expect(capturedTtsText.length).toBeGreaterThan(0);

        const spoken = await getSpokenLog(petPage.page);
        expect(spoken.some((s) => s.type === 'audioPlay')).toBe(true);
        petPage.assertNoBrowserErrors();
      } finally {
        await petPage.close();
      }
    });

    it('uses runtime TTS audio playback without falling back to window.speechSynthesis.speak', async () => {
      const { stack, mockLlm } = await bootStack({ needVite: true });
      mockLlm.enqueue({ content: 'Spoken via runtime TTS only.' });

      const petPage = await stack.openPage({
        urlPath: '/?window=pet',
        viewport: { width: 420, height: 420 },
        tauriMock: true,
      });
      try {
        const replyWavB64 = createMinimalWavBase64(150);
        await petPage.page.route('**/api/voice/transcribe', async (route) => {
          await route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({
              transcript: { text: 'Confirm runtime TTS only', model_used: 'gemini-4-voice-stt', upstream: 'gemini_cloud' },
            }),
          });
        });
        await petPage.page.route('**/api/voice/tts', async (route) => {
          await route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({
              tts: {
                model: 'heygen/heygen-voice-1-turbo',
                voice: 'noelle',
                mime_type: 'audio/wav',
                audio_base64: replyWavB64,
                data_url: `data:audio/wav;base64,${replyWavB64}`,
                byte_len: Buffer.from(replyWavB64, 'base64').length,
                upstream: 'gemini_cloud',
              },
            }),
          });
        });

        await emitTauriEvent(petPage.page, 'pet-handsfree-trigger', { hotkey: 'Ctrl+Shift+Space' });
        await petPage.page.waitForFunction(
          () => Array.isArray((window as any).__e2eSpokenLog) && (window as any).__e2eSpokenLog.length > 0,
          null,
          { timeout: 25000 },
        );

        const spoken = await getSpokenLog(petPage.page);
        expect(spoken.some((s) => s.type === 'audioPlay')).toBe(true);
        expect(spoken.some((s) => s.type === 'speechSynthesis')).toBe(false);
        petPage.assertNoBrowserErrors();
      } finally {
        await petPage.close();
      }
    });
  });

  // =========================================================================
  // F21 — Named Snapshot Checkpoints & External Edit Watcher
  // =========================================================================
  describe('F21: Named Snapshot Checkpoints & External Edit Watcher', () => {
    it('POST /api/workspaces/checkpoints creates named checkpoint listed by GET', async () => {
      const { stack } = await bootStack();
      const ws = createTempWorkspace();
      fs.mkdirSync(path.join(ws.dir, 'src'), { recursive: true });
      fs.writeFileSync(path.join(ws.dir, 'src/auth.ts'), 'export const auth = "v1";\n', 'utf8');

      const createRes = await stack.api<{ checkpoint: { id: string; name: string; created_at: string } }>(
        '/api/workspaces/checkpoints',
        {
          method: 'POST',
          body: JSON.stringify({
            workspace_root: ws.dir,
            name: 'Before Auth Refactor',
          }),
        },
      );
      expect(createRes.ok).toBe(true);
      expect(createRes.json.checkpoint.name).toBe('Before Auth Refactor');
      expect(createRes.json.checkpoint.id).toBeTruthy();

      const listRes = await stack.api<{ checkpoints: Array<{ id: string; name: string }> }>(
        `/api/workspaces/checkpoints?workspace_root=${encodeURIComponent(ws.dir)}`,
      );
      expect(listRes.ok).toBe(true);
      expect(listRes.json.checkpoints.some((c) => c.name === 'Before Auth Refactor')).toBe(true);
    });

    it('GET /api/workspaces/checkpoints/:id/diff reports subsequent workspace modifications', async () => {
      const { stack } = await bootStack();
      const ws = createTempWorkspace();
      fs.mkdirSync(path.join(ws.dir, 'src'), { recursive: true });
      fs.writeFileSync(path.join(ws.dir, 'src/auth.ts'), 'export const mode = "old";\n', 'utf8');

      const cpRes = await stack.api<{ checkpoint: { id: string } }>('/api/workspaces/checkpoints', {
        method: 'POST',
        body: JSON.stringify({ workspace_root: ws.dir, name: 'Diff Baseline' }),
      });
      expect(cpRes.ok).toBe(true);
      const cpId = cpRes.json.checkpoint.id;

      fs.writeFileSync(path.join(ws.dir, 'src/auth.ts'), 'export const mode = "new";\n', 'utf8');
      fs.writeFileSync(path.join(ws.dir, 'src/added.ts'), 'export const added = 1;\n', 'utf8');

      const diffRes = await stack.api<{
        diffs: Array<{ path: string; unified_diff?: string; diff?: string }>;
        unified_diff?: string;
      }>(`/api/workspaces/checkpoints/${encodeURIComponent(cpId)}/diff?workspace_root=${encodeURIComponent(ws.dir)}`);
      expect(diffRes.ok).toBe(true);
      const raw = JSON.stringify(diffRes.json);
      expect(raw).toContain('auth.ts');
      expect(raw).toContain('added.ts');
    });

    it('POST /api/workspaces/checkpoints/:id/restore restores files and DELETE removes checkpoint', async () => {
      const { stack } = await bootStack();
      const ws = createTempWorkspace();
      const targetFile = path.join(ws.dir, 'config.json');
      fs.writeFileSync(targetFile, '{"port":3000}\n', 'utf8');

      const cpRes = await stack.api<{ checkpoint: { id: string } }>('/api/workspaces/checkpoints', {
        method: 'POST',
        body: JSON.stringify({ workspace_root: ws.dir, name: 'Before Config Break' }),
      });
      expect(cpRes.ok).toBe(true);
      const cpId = cpRes.json.checkpoint.id;

      fs.writeFileSync(targetFile, '{"port":9999,"broken":true}\n', 'utf8');
      const restoreRes = await stack.api<{ ok: boolean }>(
        `/api/workspaces/checkpoints/${encodeURIComponent(cpId)}/restore`,
        {
          method: 'POST',
          body: JSON.stringify({ workspace_root: ws.dir }),
        },
      );
      expect(restoreRes.ok).toBe(true);
      expect(restoreRes.json.ok).toBe(true);
      expect(fs.readFileSync(targetFile, 'utf8')).toBe('{"port":3000}\n');

      const delRes = await stack.api<{ ok: boolean }>(
        `/api/workspaces/checkpoints/${encodeURIComponent(cpId)}?workspace_root=${encodeURIComponent(ws.dir)}`,
        { method: 'DELETE' },
      );
      expect(delRes.ok).toBe(true);

      const listAfter = await stack.api<{ checkpoints: Array<{ id: string }> }>(
        `/api/workspaces/checkpoints?workspace_root=${encodeURIComponent(ws.dir)}`,
      );
      expect(listAfter.json.checkpoints.some((c) => c.id === cpId)).toBe(false);
    });

    it('detects external fs.writeFileSync edits in GET /api/workspaces/external-edits while suppressing runtime edits', async () => {
      const { stack, mockLlm } = await bootStack();
      const ws = createTempWorkspace();
      fs.mkdirSync(path.join(ws.dir, 'src'), { recursive: true });
      fs.writeFileSync(path.join(ws.dir, 'src/runtime-owned.ts'), 'export const a = 1;\n', 'utf8');
      fs.writeFileSync(path.join(ws.dir, 'src/external-vscode.ts'), 'export const b = 1;\n', 'utf8');

      // Select workspace so watcher starts tracking it
      const selRes = await stack.api('/api/workspaces', {
        method: 'POST',
        body: JSON.stringify({ root_path: ws.dir }),
      });
      expect(selRes.ok).toBe(true);

      // Runtime's own edit via Mock LLM tool call
      mockLlm.enqueue({
        toolCalls: [
          {
            name: 'write_file',
            arguments: { path: 'src/runtime-owned.ts', content: 'export const a = 2;\n' },
          },
        ],
      });
      mockLlm.enqueue({ content: 'Updated runtime-owned.ts.' });

      const convId = await createMockConversation(stack, { workspaceRoot: ws.dir });
      await runAndCollectSse(stack, {
        conversation_id: convId,
        workspace_root: ws.dir,
        user_prompt: 'Edit src/runtime-owned.ts',
      });

      // External edit simulating VS Code saving a file
      await new Promise((r) => setTimeout(r, 250));
      fs.writeFileSync(path.join(ws.dir, 'src/external-vscode.ts'), 'export const b = 42;\n', 'utf8');
      await new Promise((r) => setTimeout(r, 500));

      const extRes = await stack.api<{
        edits: Array<{ path: string; relative_path?: string }>;
      }>(`/api/workspaces/external-edits?workspace_root=${encodeURIComponent(ws.dir)}`);
      expect(extRes.ok).toBe(true);
      const paths = extRes.json.edits.map((e) => (e.relative_path || e.path).replace(/\\/g, '/'));
      expect(paths.some((p) => p.endsWith('src/external-vscode.ts'))).toBe(true);
      expect(paths.some((p) => p.endsWith('src/runtime-owned.ts'))).toBe(false);
    });

    it('renders Playwright CheckpointsDrawer and external-edit banner UI cleanly', async () => {
      const { stack } = await bootStack({ needVite: true });
      const ws = createTempWorkspace();
      fs.mkdirSync(path.join(ws.dir, 'src'), { recursive: true });
      fs.writeFileSync(path.join(ws.dir, 'src/app.ts'), 'export const app = 1;\n', 'utf8');

      const managed = await stack.openPage();
      try {
        await attachWorkspaceInUi(managed, ws.dir);

        // Open CheckpointsDrawer and create a named checkpoint
        if (!(await managed.page.getByTestId('checkpoints-drawer-toggle-btn').isVisible().catch(() => false))) {
          await managed.page.getByTestId('right-tools-toggle-btn').click();
        }
        const cpOpenBtn = managed.page.getByTestId('checkpoints-drawer-toggle-btn');
        await cpOpenBtn.waitFor({ state: 'visible', timeout: 10000 });
        await cpOpenBtn.click();

        const drawer = managed.page.locator('[data-testid="checkpoints-drawer"]').first();
        await drawer.waitFor({ state: 'visible', timeout: 10000 });

        await drawer.locator('input').first().fill('UI Checkpoint 1');
        await drawer.getByRole('button', { name: /Create|Save Checkpoint/i }).first().click();
        await drawer.locator('[data-testid^="checkpoint-item-"]').filter({ hasText: 'UI Checkpoint 1' }).first().waitFor({ state: 'visible', timeout: 10000 });

        // Trigger external edit on disk and verify banner appears
        fs.writeFileSync(path.join(ws.dir, 'src/app.ts'), 'export const app = 2;\n', 'utf8');
        const banner = managed.page
          .locator('[data-testid="external-edits-banner"], [data-testid="external-edit-banner"]')
          .first();
        await banner.waitFor({ state: 'visible', timeout: 15000 });
        expect(await banner.innerText()).toContain('app.ts');

        await managed.assertNoNativeSelect();
        managed.assertNoBrowserErrors();
      } finally {
        await managed.close();
      }
    });
  });
});

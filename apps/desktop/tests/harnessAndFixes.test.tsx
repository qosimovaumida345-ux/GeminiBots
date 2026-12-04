import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { AnalyticsView } from '../src/components/AnalyticsView';
import { ScreenAnnotateOverlay } from '../src/components/ScreenAnnotateOverlay';
import { translate } from '../src/lib/i18n';
import { RuntimeApiClient } from '../src/lib/runtime';
import { computePeakAmplitude, normalizeSoftVoiceSamples } from '../src/lib/voiceRecorder';

describe('v1.0.7 Agent Harness 2.0, Self-Improvement & Voice/Annotate Fixes', () => {
  it('boosts quiet laptop microphone PCM samples cleanly without clipping', () => {
    const quiet = new Float32Array([0.0, 0.004, -0.008, 0.012, -0.005]);
    expect(computePeakAmplitude(quiet)).toBeCloseTo(0.012, 5);
    const boosted = normalizeSoftVoiceSamples(quiet);
    const boostedPeak = computePeakAmplitude(boosted);
    expect(boostedPeak).toBeGreaterThan(0.2);
    expect(boostedPeak).toBeLessThanOrEqual(0.95);
    // Already loud input should remain unclipped
    const loud = new Float32Array([0.5, -0.7, 0.4]);
    const same = normalizeSoftVoiceSamples(loud);
    expect(computePeakAmplitude(same)).toBeCloseTo(0.7, 4);
  });

  it('renders ScreenAnnotateOverlay with transparent backdrop rather than forced black fallback', () => {
    const html = renderToStaticMarkup(<ScreenAnnotateOverlay />);
    expect(html).toContain('screen-annotate-overlay');
    expect(html).not.toContain('#09090b');
    expect(html).not.toContain('rgb(9, 9, 11)');
  });

  it('provides Harness & Self-Improvement i18n keys in EN/UZ/RU', () => {
    expect(translate('en', 'harness.tabHarness')).toContain('Harness 2.0');
    expect(translate('uz', 'harness.tabHarness')).toContain('Rivojlantirish');
    expect(translate('ru', 'harness.tabHarness')).toContain('Самообучение');
  });

  it('renders AnalyticsView with Metrics and Harness 2.0 tabs intact', () => {
    const client = new RuntimeApiClient({ baseUrl: 'http://127.0.0.1:43120', token: 'tok' });
    const html = renderToStaticMarkup(
      <AnalyticsView client={client} workspaceRoot="C:\\repo" />,
    );
    expect(html).toContain('data-testid="analytics-tab-overview"');
    expect(html).toContain('data-testid="analytics-tab-harness"');
    expect(html).toContain('data-testid="analytics-kpis"');
  });

  it('wires RuntimeApiClient Harness 2.0 & Self-Improvement endpoints accurately', async () => {
    const calls: Array<{ url: string; method: string; body?: string }> = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method || 'GET';
      const body = typeof init?.body === 'string' ? init.body : undefined;
      calls.push({ url, method, body });
      return new Response(
        JSON.stringify({
          ok: true,
          hooks: [],
          instincts: [],
          bg_shells: [],
          self_audit: {
            audited_at: '2026-12-04T00:00:00Z',
            runs: { total: 4, completed: 4, failed: 0, success_rate_pct: 100 },
            feedback: { up: 2, down: 0 },
            top_failing_tools: [],
            instinct_count: 1,
            promotion_candidates: [],
            low_confidence_count: 0,
          },
          instinct: { id: 'inst_1' },
          audit: { instinct_count: 1 },
          has_changes: true,
          proposed_prompt: 'Updated prompt',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    });
    vi.stubGlobal('fetch', fetchMock);

    try {
      const client = new RuntimeApiClient({ baseUrl: 'http://127.0.0.1:43120', token: 'tok' });
      await client.getHarnessSummary('C:\\proj');
      await client.recordMessageFeedback('msg_1', { vote: 'down', note: 'check types' });
      await client.addHarnessInstinct({ trigger_pattern: 'tsc', lesson: 'Run tsc' });
      await client.promoteInstinctToSkill('inst_1', 'C:\\proj');
      await client.runHarnessSelfAudit('C:\\proj');
      await client.upsertHarnessHook({ stage: 'post_edit', name: 'lint', enabled: true });
      await client.getBotEvolutionProposal('bot_1', 'C:\\proj');
      await client.applyBotEvolutionProposal('bot_1', 'New system prompt');
      await client.stopBackgroundShell('bgs_123');

      expect(calls[0].url).toBe('http://127.0.0.1:43120/api/harness/summary?workspace_root=C%3A%5Cproj');
      expect(calls[1]).toMatchObject({ url: expect.stringContaining('/api/messages/msg_1/feedback'), method: 'POST' });
      expect(calls[2]).toMatchObject({ url: expect.stringContaining('/api/harness/instincts'), method: 'POST' });
      expect(calls[3]).toMatchObject({ url: expect.stringContaining('/api/harness/instincts/inst_1/promote'), method: 'POST' });
      expect(calls[4]).toMatchObject({ url: expect.stringContaining('/api/harness/self-audit'), method: 'POST' });
      expect(calls[5]).toMatchObject({ url: expect.stringContaining('/api/harness/hooks'), method: 'POST' });
      expect(calls[6].url).toContain('/api/bots/bot_1/evolution-proposal');
      expect(calls[7]).toMatchObject({ url: expect.stringContaining('/api/bots/bot_1/evolution-apply'), method: 'POST' });
      expect(calls[8]).toMatchObject({ url: expect.stringContaining('/api/harness/bg-shells/bgs_123/stop'), method: 'POST' });
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

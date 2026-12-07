import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import {
  UserChoiceCard,
  canSubmitUserChoice,
  isQuestionAnswered,
  toggleChoiceSelection,
} from '../src/components/UserChoiceCard';
import { ArtifactReviewPanel } from '../src/components/ArtifactReviewPanel';
import { ActivityVisualizer } from '../src/components/ActivityVisualizer';
import { MissionControlView } from '../src/components/MissionControlView';
import {
  RuntimeApiClient,
  type BatchQuestionItem,
  type WorkspaceArtifactRecord,
} from '../src/lib/runtime';

describe('Phase 2 Agentic IDE Components & Client Contracts', () => {
  it('supports both single-question and multi-question batch clarifier SSR & selection helpers', () => {
    const q1: BatchQuestionItem = {
      id: 'db_kind',
      question: 'Which database should we target?',
      allow_multiple: false,
      allow_custom: true,
      options: [
        { id: 'pg', label: 'PostgreSQL', description: 'Production relational' },
        { id: 'sqlite', label: 'SQLite', description: 'Local zero-config' },
      ],
    };
    const q2: BatchQuestionItem = {
      id: 'features',
      question: 'Enable extras?',
      allow_multiple: true,
      allow_custom: false,
      options: [
        { id: 'sse', label: 'SSE Streaming' },
        { id: 'tests', label: 'Integration Tests' },
      ],
    };

    expect(isQuestionAnswered(q1, [], '')).toBe(false);
    expect(isQuestionAnswered(q1, ['pg'], '')).toBe(true);
    expect(isQuestionAnswered(q1, [], 'MySQL')).toBe(true);
    expect(isQuestionAnswered(q2, [], 'Custom')).toBe(false);
    expect(toggleChoiceSelection([], 'sse', true)).toEqual(['sse']);
    expect(toggleChoiceSelection(['sse'], 'tests', true)).toEqual(['sse', 'tests']);
    expect(
      canSubmitUserChoice(
        {
          choice_id: 'c1',
          run_id: 'r1',
          title: 'Choice',
          question: 'Pick one',
          options: [{ id: 'a', label: 'A' }],
          allow_multiple: false,
          allow_custom: false,
        },
        ['a'],
        '',
      ),
    ).toBe(true);

    const html = renderToStaticMarkup(
      <UserChoiceCard
        choice={{
          choice_id: 'ch_batch_1',
          run_id: 'run_1',
          title: 'Setup Choices',
          question: q1.question,
          options: q1.options,
          questions: [q1, q2],
        }}
        onSubmit={() => {}}
      />,
    );

    expect(html).toContain('data-testid="user-choice-batch-card"');
    expect(html).toContain('0/2 answered');
    expect(html).toContain('Which database should we target?');
    expect(html).toContain('Enable extras?');
    expect(html).toContain('Submit All Answers');
  });

  it('renders ArtifactReviewPanel markdown, version pill, status badge, and review controls', () => {
    const artifact: WorkspaceArtifactRecord = {
      id: 'art_plan_1',
      conversation_id: 'conv_1',
      run_id: 'run_1',
      workspace_scope: '/demo',
      artifact_type: 'plan',
      title: 'Auth Overhaul Implementation Plan',
      summary: 'Upgrade JWT middleware and add tests',
      content_md: '### Steps\n- Add token rotation\n- Verify tests',
      status: 'pending_review',
      request_feedback: true,
      version: 2,
      created_at: '2026-12-07T10:00:00Z',
      updated_at: '2026-12-07T10:05:00Z',
    };

    const html = renderToStaticMarkup(
      <ArtifactReviewPanel artifact={artifact} onReview={() => {}} />,
    );

    expect(html).toContain('Auth Overhaul Implementation Plan');
    expect(html).toContain('Pending Approval');
    expect(html).toContain('v2');
    expect(html).toContain('Add token rotation');
    expect(html).toContain('Approve &amp; Proceed');
    expect(html).toContain('Request Changes');
  });

  it('renders Live Focus Pill and step progress counter inside ActivityVisualizer', () => {
    const html = renderToStaticMarkup(
      <ActivityVisualizer
        state="running"
        statusText="Executing changes"
        recentEvents={[]}
        focusText="Wiring Phase 2 routes"
        planSteps={[
          { title: 'Add DB tables', status: 'done' },
          { title: 'Wire endpoints', status: 'in_progress' },
          { title: 'Verify suite', status: 'pending' },
        ]}
      />,
    );

    expect(html).toContain('data-testid="live-focus-pill"');
    expect(html).toContain('Wiring Phase 2 routes');
    expect(html).toContain('1/3');
  });

  it('renders MissionControlView shell via SSR and wires all Phase 2 RuntimeApiClient endpoints', async () => {
    const html = renderToStaticMarkup(
      <MissionControlView client={{} as unknown as RuntimeApiClient} workspaceRoot="C:/repo/demo" />,
    );
    expect(html).toContain('data-testid="mission-control-view"');
    expect(html).toContain('Mission Control');
    expect(html).toContain('mission-kpi-grid');
    expect(html).toContain('mission-tab-runs');
    expect(html).toContain('mission-tab-shells');
    expect(html).toContain('mission-tab-artifacts');
    expect(html).toContain('mission-tab-knowledge');
    expect(html).toContain('mission-tab-ci');

    const fetchMock = vi.fn().mockImplementation(
      async () =>
        new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
    );
    const prevFetch = globalThis.fetch;
    globalThis.fetch = fetchMock as any;
    try {
      const api = new RuntimeApiClient('http://127.0.0.1:43111');
      await api.getMissionControl('C:/repo');
      await api.reviewWorkspaceArtifact('art_1', 'approve', 'Ship it');
      await api.distillAgentsMd('C:/repo');
      await api.runWorkflow({ workspace_root: 'C:/repo', name: 'CI', stages: [] });
      await api.inspectMedia({ workspace_root: 'C:/repo', path: 'shot.png' });
      await api.triggerCiWatch({ workspace_root: 'C:/repo', branch: 'main' });

      const urls = fetchMock.mock.calls.map((c) => String(c[0]));
      expect(urls.some((u) => u.includes('/api/mission-control'))).toBe(true);
      expect(urls.some((u) => u.includes('/api/workspace-artifacts/art_1/review'))).toBe(true);
      expect(urls.some((u) => u.includes('/api/knowledge/distill'))).toBe(true);
      expect(urls.some((u) => u.includes('/api/workflows/run'))).toBe(true);
      expect(urls.some((u) => u.includes('/api/media/inspect'))).toBe(true);
      expect(urls.some((u) => u.includes('/api/ci/watch'))).toBe(true);
    } finally {
      globalThis.fetch = prevFetch;
    }
  });
});

import { afterEach, describe, expect, it, vi } from 'vitest';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  RuntimeApiClient,
  type UserChoiceRequestPayload,
  type WorkspacePromptCommand,
} from '../src/lib/runtime';
import {
  UserChoiceCard,
  canSubmitUserChoice,
  toggleChoiceSelection,
} from '../src/components/UserChoiceCard';
import {
  buildSlashPaletteItems,
  parseComposerSlashModes,
  resolveBackgroundRunStatus,
  type SlashParseDefaults,
} from '../src/App';

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
  vi.restoreAllMocks();
});

function mockFetchSequence(
  handlers: Array<{
    status?: number;
    body: unknown;
    assert?: (url: string, init: RequestInit) => void;
  }>,
) {
  let idx = 0;
  const calls: Array<{ url: string; init: RequestInit }> = [];
  globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = String(input);
    calls.push({ url, init });
    const h = handlers[Math.min(idx, handlers.length - 1)];
    idx += 1;
    h.assert?.(url, init);
    return new Response(JSON.stringify(h.body), {
      status: h.status ?? 200,
      headers: { 'Content-Type': 'application/json' },
    });
  }) as any;
  return calls;
}

const SLASH_DEFAULTS: SlashParseDefaults = {
  executionMode: 'execute',
  permissionProfile: 'ask_every_time',
  goalMode: false,
  boostMode: false,
  teamworkMode: false,
  swarmMode: false,
  councilMode: false,
  nightshiftMode: false,
  browserMode: false,
  computerMode: false,
  autoVerify: false,
};

describe('M1 UserChoiceCard & ask_user_choice helpers', () => {
  const baseChoice: UserChoiceRequestPayload = {
    choice_id: 'choice_1',
    run_id: 'run_1',
    title: 'Database Engine',
    question: 'Choose a database backend for this service.',
    options: [
      { id: 'sqlite', label: 'SQLite', description: 'Embedded local file' },
      { id: 'pg', label: 'PostgreSQL', description: 'Managed server DB' },
    ],
    allow_multiple: false,
    allow_custom: false,
  };

  it('renders single-select, multi-select, and custom-input variants with zero native <select> tags', () => {
    const htmlSingle = renderToStaticMarkup(
      React.createElement(UserChoiceCard, {
        choice: baseChoice,
        onSubmit: () => {},
      }),
    );
    expect(htmlSingle).toContain('data-testid="user-choice-card"');
    expect(htmlSingle).toContain('data-testid="user-choice-option-sqlite"');
    expect(htmlSingle).toContain('data-testid="user-choice-option-pg"');
    expect(htmlSingle).toContain('Single choice');
    expect(htmlSingle).not.toContain('user-choice-custom-input');
    expect(htmlSingle.toLowerCase()).not.toContain('<select');

    const htmlMultiCustom = renderToStaticMarkup(
      React.createElement(UserChoiceCard, {
        choice: { ...baseChoice, allow_multiple: true, allow_custom: true },
        onSubmit: () => {},
      }),
    );
    expect(htmlMultiCustom).toContain('Multi-select');
    expect(htmlMultiCustom).toContain('data-testid="user-choice-custom-input"');
    expect(htmlMultiCustom).toContain('data-testid="user-choice-submit-btn"');
    expect(htmlMultiCustom.toLowerCase()).not.toContain('<select');
  });

  it('toggles single vs multi-select options and validates submission readiness', () => {
    expect(toggleChoiceSelection([], 'sqlite', false)).toEqual(['sqlite']);
    expect(toggleChoiceSelection(['sqlite'], 'pg', false)).toEqual(['pg']);
    expect(toggleChoiceSelection(['sqlite'], 'sqlite', false)).toEqual([]);

    expect(toggleChoiceSelection([], 'sqlite', true)).toEqual(['sqlite']);
    expect(toggleChoiceSelection(['sqlite'], 'pg', true)).toEqual(['sqlite', 'pg']);
    expect(toggleChoiceSelection(['sqlite', 'pg'], 'sqlite', true)).toEqual(['pg']);

    expect(canSubmitUserChoice(baseChoice, [], '')).toBe(false);
    expect(canSubmitUserChoice(baseChoice, ['sqlite'], '')).toBe(true);
    expect(canSubmitUserChoice(baseChoice, [], 'custom text')).toBe(false);
    expect(canSubmitUserChoice({ ...baseChoice, allow_custom: true }, [], '  custom  ')).toBe(true);
  });

  it('preserves waiting_choice status when backgrounding a conversation', () => {
    expect(
      resolveBackgroundRunStatus({
        hasPendingHandover: false,
        hasPendingChoice: true,
        hasPendingApproval: false,
      }),
    ).toBe('waiting_choice');
    expect(
      resolveBackgroundRunStatus({
        hasPendingHandover: true,
        hasPendingChoice: true,
        hasPendingApproval: true,
      }),
    ).toBe('waiting_handover');
    expect(
      resolveBackgroundRunStatus({
        hasPendingHandover: false,
        hasPendingChoice: false,
        hasPendingApproval: true,
      }),
    ).toBe('waiting_approval');
    expect(
      resolveBackgroundRunStatus({
        hasPendingHandover: false,
        hasPendingChoice: false,
        hasPendingApproval: false,
      }),
    ).toBe('running');
  });
});

describe('M1 Custom Slash Commands (.geminibots/prompts/*.md)', () => {
  const workspacePrompts: WorkspacePromptCommand[] = [
    {
      name: 'review-pr',
      slug: 'review-pr',
      description: 'Security PR review',
      argument_hint: '<scope>',
      body: 'Audit $ARGUMENTS',
      path: '.geminibots/prompts/review-pr.md',
    },
    {
      name: 'fix_2',
      slug: 'fix_2',
      description: 'Fix lint & tests',
      argument_hint: null,
      body: 'Run cargo check {{input}}',
      path: '.geminibots/prompts/fix_2.md',
    },
    {
      name: 'plan',
      slug: 'plan',
      description: 'Should not shadow builtin /plan',
      argument_hint: null,
      body: 'Shadow',
      path: '.geminibots/prompts/plan.md',
    },
  ];

  it('merges custom prompts with built-ins and supports hyphens, underscores, and digits', () => {
    const revRes = buildSlashPaletteItems({ draft: '/rev', workspacePrompts });
    expect(revRes).not.toBeNull();
    expect(revRes?.items.some((i) => i.label === '/review-pr')).toBe(true);

    const fixRes = buildSlashPaletteItems({ draft: 'check /fix_2', workspacePrompts });
    expect(fixRes).not.toBeNull();
    expect(fixRes?.token).toBe('/fix_2');
    expect(fixRes?.items.some((i) => i.label === '/fix_2')).toBe(true);

    // Built-in commands appear first and reserved names are not duplicated
    const planRes = buildSlashPaletteItems({ draft: '/pl', workspacePrompts });
    expect(planRes?.items.filter((i) => i.label === '/plan')).toHaveLength(1);
    expect(planRes?.items[0].key).toBe('/plan');
  });

  it('preserves custom slash prompt tokens in parseComposerSlashModes while stripping built-in mode flags', () => {
    const parsed = parseComposerSlashModes('/plan /review-pr check auth', SLASH_DEFAULTS);
    expect(parsed.executionMode).toBe('plan_only');
    expect(parsed.cleanedPrompt).toBe('/review-pr check auth');
  });
});

describe('M1 RuntimeApiClient choice & prompt endpoints', () => {
  it('calls POST /api/runs/:id/choice and GET /api/workspaces/prompts with Bearer auth', async () => {
    const calls = mockFetchSequence([
      {
        body: { ok: true },
        assert: (url, init) => {
          expect(url).toBe('http://127.0.0.1:43111/api/runs/run_1/choice');
          expect(init.method).toBe('POST');
          expect((init.headers as Record<string, string>).Authorization).toBe('Bearer tok_m1');
          expect(JSON.parse(String(init.body))).toEqual({
            choice_id: 'choice_1',
            selected_ids: ['opt_1'],
            custom_text: 'note',
          });
        },
      },
      {
        body: { prompts: [] },
        assert: (url, init) => {
          expect(url).toBe(
            'http://127.0.0.1:43111/api/workspaces/prompts?workspace_root=C%3A%2Frepo',
          );
          expect((init.headers as Record<string, string>).Authorization).toBe('Bearer tok_m1');
        },
      },
    ]);

    const client = new RuntimeApiClient({
      baseUrl: 'http://127.0.0.1:43111',
      token: 'tok_m1',
    });

    const choiceRes = await client.submitUserChoice('run_1', {
      choice_id: 'choice_1',
      selected_ids: ['opt_1'],
      custom_text: 'note',
    });
    expect(choiceRes.ok).toBe(true);

    const promptRes = await client.getWorkspacePrompts('C:/repo');
    expect(promptRes.prompts).toEqual([]);
    expect(calls).toHaveLength(2);
  });
});

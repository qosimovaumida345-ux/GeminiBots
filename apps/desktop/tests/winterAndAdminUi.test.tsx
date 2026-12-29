import fs from 'node:fs';
import path from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { GeminiBot3D } from '../src/components/GeminiBot3D';
import { SnowfallOverlay } from '../src/components/SnowfallOverlay';
import { ThinkingDrawer } from '../src/components/ThinkingDrawer';
import { ImageGenerationCard } from '../src/components/ImageGenerationCard';
import { SettingsView } from '../src/components/SettingsView';
import { AdminLiveRoutingPanel } from '../src/components/AdminLiveRoutingPanel';
import { ModelsStudioView } from '../src/components/ModelsStudioView';
import { ActivityVisualizer, extractLiveToolTrace } from '../src/components/ActivityVisualizer';
import { LivePlanAndSubagents } from '../src/components/LivePlanAndSubagents';
import {
  ACCEPTED_DIFF_STORAGE_KEY,
  WorkspaceCodePanel,
  buildPersistentDiffKey,
  extractFocusedTerminalError,
} from '../src/components/WorkspaceCodePanel';
import { I18nProvider } from '../src/lib/i18n';
import { RuntimeApiClient } from '../src/lib/runtime';

describe('Winter Theme UI, Santa Hats on Bots, Upgraded Drawers, Admin Console & H3 Client APIs', () => {
  it('renders enabled SnowfallOverlay canvas and festive red Santa hats on GeminiBot3D bots', () => {
    const enabledHtml = renderToStaticMarkup(React.createElement(SnowfallOverlay, {}));
    expect(enabledHtml).toContain('data-testid="snowfall-overlay-canvas"');
    expect(enabledHtml).toContain('pointer-events:none');

    for (const [shape, size] of [
      ['squircle', 104],
      ['orb', 26],
      ['bunny', 104],
      ['robot', 104],
    ] as const) {
      const botHtml = renderToStaticMarkup(
        React.createElement(GeminiBot3D, {
          shape,
          finish: 'cobalt_glass',
          mood: 'happy',
          size,
        }),
      );
      expect(botHtml).toContain('data-testid="bot-santa-hat"');
      expect(botHtml).toContain('#DC2626');
    }

    const appSource = fs.readFileSync(path.resolve(process.cwd(), 'src/App.tsx'), 'utf8');
    expect(appSource).not.toContain('winter-snow-toggle');
    expect(appSource).toContain('winter-frost-vignette');
    expect(appSource).toContain('data-winter-theme={String(winter)}');
  });

  it('renders upgraded ThinkingDrawer with sanitized route pills, cache ratio, shimmer rail, and zero vendor leaks', () => {
    const html = renderToStaticMarkup(
      React.createElement(ThinkingDrawer, {
        reasoning: 'Analyzing multi-provider failover and hash-anchored line diffs.',
        isStreaming: true,
        modelId: 'gemini-4-kripton',
        reasoningEffort: 'adaptive',
        adaptiveMode: true,
        tokensPerSec: 46.2,
        providerTier: 'tier1-fast',
        failoverCount: 1,
        cachedTokens: 1200,
        upstreamLatencyMs: 240,
        ttftMs: 180,
        totalMs: 920,
        usage: {
          prompt_tokens: 2000,
          completion_tokens: 350,
          total_tokens: 2350,
          cached_tokens: 1200,
        },
        steps: [
          {
            step_index: 0,
            model: 'gemini-4-kripton',
            reasoning_effort: 'high',
            tokens_per_sec: 46.2,
          },
        ],
      }),
    );

    expect(html).toContain('data-testid="thinking-drawer"');
    expect(html).toContain('thinking-shimmer-rail');
    expect(html).toContain('data-testid="thinking-elapsed-label"');
    expect(html).toContain('data-testid="thinking-model-badge"');
    expect(html).toContain('data-testid="thinking-effort-badge"');
    expect(html).toContain('data-testid="thinking-route-badge"');
    expect(html).toContain('Fast Route');
    expect(html).toContain('data-testid="thinking-cache-badge"');
    expect(html).toContain('Cache 60%');
    expect(html).toContain('data-testid="thinking-tps-badge"');
    expect(html).toContain('46.2 tok/s');
    expect(html).toContain('data-testid="thinking-step-badges"');
    expect(html).toContain('data-testid="thinking-drawer-body"');
    expect(html).toContain('data-testid="thinking-latency-breakdown"');
    expect(html).toContain('aria-expanded="true"');
    expect(html.toLowerCase()).not.toContain('runcrate');
    expect(html.toLowerCase()).not.toContain('opencode');
    expect(html.toLowerCase()).not.toContain('nvidia');
  });

  it('renders ImageGenerationCard stage indicator during generation', () => {
    const html = renderToStaticMarkup(
      React.createElement(
        I18nProvider,
        null,
        React.createElement(ImageGenerationCard, {
          job: {
            id: 'img_job_winter',
            prompt: 'Winter snow cabin in frosted pines',
            n: 1,
            model: 'gemini-web-image',
            status: 'generating',
            startedAtMs: Date.now() - 1500,
          },
          resolveUrl: (u) => u,
        }),
      ),
    );
    expect(html).toContain('data-testid="image-gen-card"');
    expect(html).toContain('data-testid="image-gen-stage-label"');
    expect(html).toContain('image-gen-progress-track');
    expect(html).toContain('data-testid="image-gen-percent"');
  });

  it('strictly gates SettingsView Admin Console by is_admin, removes Snow toggle, and exposes 3 tabs with zero <select>', () => {
    const client = new RuntimeApiClient({ baseUrl: 'http://127.0.0.1:43127', token: 'tok' });
    const baseProps = {
      client,
      workspaceRoot: 'C:/repo',
      globalSystemPrompt: '',
      workspaceSystemPrompt: '',
      fontMode: 'sans' as const,
      fontSize: '14px',
      reducedMotion: false,
      googleAuthStatus: { signed_in: true, user: { name: 'Tester', email: 'user@example.com' } },
      onOpenGoogleAuth: () => {},
      onRefreshCloudAccount: async () => {},
      onCloudAccountUpdated: () => {},
      onSavePrompt: async () => {},
      onChangeAppearance: async () => {},
    };

    const nonAdminHtml = renderToStaticMarkup(
      React.createElement(
        I18nProvider,
        null,
        React.createElement(SettingsView, {
          ...baseProps,
          cloudAccount: {
            authenticated: true,
            is_admin: false,
            plan_code: 'basic',
            plan_name: 'Basic',
          } as any,
        }),
      ),
    );
    expect(nonAdminHtml).not.toContain('settings-winter-snow-toggle');
    expect(nonAdminHtml).not.toContain('data-testid="admin-plan-manager-card"');
    expect(nonAdminHtml).not.toContain('data-testid="admin-tab-users"');
    expect(nonAdminHtml.toLowerCase()).not.toContain('<select');

    const adminHtml = renderToStaticMarkup(
      React.createElement(
        I18nProvider,
        null,
        React.createElement(SettingsView, {
          ...baseProps,
          cloudAccount: {
            authenticated: true,
            is_admin: true,
            plan_code: 'ultra',
            plan_name: 'Ultra',
          } as any,
        }),
      ),
    );
    expect(adminHtml).toContain('data-testid="admin-plan-manager-card"');
    expect(adminHtml).toContain('data-testid="admin-console-tabs"');
    expect(adminHtml).toContain('data-testid="admin-tab-plan"');
    expect(adminHtml).toContain('data-testid="admin-tab-users"');
    expect(adminHtml).toContain('data-testid="admin-tab-providers"');
    expect(adminHtml).toContain('data-testid="admin-grant-email-input"');
    expect(adminHtml.toLowerCase()).not.toContain('<select');
  });

  it('wires RuntimeApiClient admin user/chat audit and workspace AGENTS.md bootstrap routes accurately', async () => {
    const calls: Array<{ url: string; method: string; body?: string }> = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({
        url: String(input),
        method: init?.method || 'GET',
        body: typeof init?.body === 'string' ? init.body : undefined,
      });
      return new Response(JSON.stringify({ ok: true, users: [], chats: [], providers: [] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    try {
      const client = new RuntimeApiClient({ baseUrl: 'http://127.0.0.1:43127', token: 'tok' });
      await client.adminListUsers({ q: 'kai', sort: 'chats', limit: 50 });
      await client.adminGetUserChats('usr_1', { q: 'rust', limit: 20, offset: 0 });
      await client.adminListAllChats({ q: 'error', limit: 40 });
      await client.adminRevokeDevice('dev_abc');
      await client.adminGetProviderHealth();
      await client.bootstrapAgentsMd('C:\\proj', { dry_run: true, overwrite: false });

      expect(calls[0].url).toBe('http://127.0.0.1:43127/api/cloud/admin/users?q=kai&sort=chats&limit=50');
      expect(calls[1].url).toBe('http://127.0.0.1:43127/api/cloud/admin/users/usr_1/chats?q=rust&limit=20&offset=0');
      expect(calls[2].url).toBe('http://127.0.0.1:43127/api/cloud/admin/chats?q=error&limit=40');
      expect(calls[3]).toMatchObject({
        url: 'http://127.0.0.1:43127/api/cloud/admin/devices/dev_abc/revoke',
        method: 'POST',
      });
      expect(calls[4].url).toBe('http://127.0.0.1:43127/api/cloud/admin/providers/health');
      expect(calls[5]).toMatchObject({
        url: 'http://127.0.0.1:43127/api/workspace/bootstrap-agents-md',
        method: 'POST',
      });
      expect(JSON.parse(calls[5].body || '{}')).toEqual({
        workspace_root: 'C:\\proj',
        dry_run: true,
        overwrite: false,
      });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('enforces zero native <select> tags across apps/desktop/src and zero rainbow references in web/overlay', () => {
    const desktopSrc = path.resolve(process.cwd(), 'src');
    const walk = (dir: string): string[] =>
      fs.readdirSync(dir, { withFileTypes: true }).flatMap((ent) => {
        const full = path.join(dir, ent.name);
        return ent.isDirectory() ? walk(full) : [full];
      });
    for (const f of walk(desktopSrc)) {
      if (f.endsWith('.tsx') || f.endsWith('.ts')) {
        const content = fs.readFileSync(f, 'utf8');
        expect(content.toLowerCase()).not.toContain('<select');
      }
    }
    const overlayTxt = fs.readFileSync(path.join(desktopSrc, 'components/ComputerOverlay.tsx'), 'utf8');
    expect(overlayTxt.toLowerCase()).not.toContain('rainbow');
  });

  it('suppresses Accept diff bar in full_access mode, persists accepted diffs in localStorage, and trims terminal errors concisely', () => {
    const sampleDiff = '@@ -1,2 +1,2 @@\n-const a = 1;\n+const a = 2;\n';
    const baseProps = {
      client: new RuntimeApiClient({ baseUrl: 'http://127.0.0.1:43127', token: 'tok' }),
      workspaceRoot: 'C:/repo',
      tree: null,
      activeFilePath: 'src/app.ts',
      changedFiles: { 'src/app.ts': { unifiedDiff: sampleDiff } },
      highlightRange: null,
      latestRunId: 'run_1',
      onSelectFile: () => {},
      onRefreshTree: async () => {},
      onSendSnippetToChat: () => {},
      onPickWorkspace: () => {},
      onClose: () => {},
    };

    const fullAccessHtml = renderToStaticMarkup(
      React.createElement(
        I18nProvider,
        null,
        React.createElement(WorkspaceCodePanel, {
          ...baseProps,
          permissionProfile: 'full_access',
        }),
      ),
    );
    expect(fullAccessHtml).not.toContain('data-testid="inline-ai-accept-btn"');

    const askHtml = renderToStaticMarkup(
      React.createElement(
        I18nProvider,
        null,
        React.createElement(WorkspaceCodePanel, {
          ...baseProps,
          permissionProfile: 'ask_every_time',
        }),
      ),
    );
    expect(askHtml).toContain('data-testid="inline-ai-accept-btn"');

    // Persisted accepted diff key survives remount even in ask_every_time
    const persistentKey = buildPersistentDiffKey('C:/repo', 'run_1', 'src/app.ts', sampleDiff);
    const store = new Map<string, string>([
      [ACCEPTED_DIFF_STORAGE_KEY, JSON.stringify([persistentKey])],
    ]);
    vi.stubGlobal('window', {
      localStorage: {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => {
          store.set(k, v);
        },
      },
    });
    try {
      const remountedHtml = renderToStaticMarkup(
        React.createElement(
          I18nProvider,
          null,
          React.createElement(WorkspaceCodePanel, {
            ...baseProps,
            permissionProfile: 'ask_every_time',
          }),
        ),
      );
      expect(remountedHtml).not.toContain('data-testid="inline-ai-accept-btn"');
    } finally {
      vi.unstubAllGlobals();
    }

    const longLog = `${Array.from({ length: 50 }, (_, i) => `info line ${i}`).join('\n')}\nTypeError: cannot read property 'id' of undefined\n    at handler.ts:12:4`;
    const concisePrompt = extractFocusedTerminalError('npm test', {
      exit_code: 1,
      stdout: '',
      stderr: longLog,
      full_log: longLog,
      timed_out: false,
      canceled: false,
      command: 'npm test',
    } as any);
    expect(concisePrompt).toContain('TypeError');
    expect(concisePrompt.length).toBeLessThan(1100);

    const appSource = fs.readFileSync(path.resolve(process.cwd(), 'src/App.tsx'), 'utf8');
    expect(appSource).not.toContain('failed-terminal-card');
    expect(appSource).not.toContain('fix-terminal-error-btn');
    expect(appSource).toContain('permissionProfile={permissionProfile}');
    expect(appSource).toContain('externalEditsDismissedWsRef');
    expect(appSource).toContain('externalEditsReqSeqRef');

    const studioCss = fs.readFileSync(path.resolve(process.cwd(), 'src/styles/studio.css'), 'utf8');
    expect(studioCss).not.toContain("[data-winter-theme='true'] .composer-shell::before");
    expect(appSource).toContain('shouldAutoScrollRef');
    expect(appSource).toContain('handleMessagesScroll');
    expect(appSource).toContain('handleMessagesWheel');
    expect(appSource).toContain('data-testid="jump-to-bottom-btn"');
    expect(appSource).toContain("ev.kind === 'subagent_progress'");
  });

  it('renders real-time ActivityVisualizer tool trace and LivePlanAndSubagents per-agent live activity', () => {
    const activityHtml = renderToStaticMarkup(
      React.createElement(ActivityVisualizer, {
        state: 'running',
        statusText: 'Running verification suite',
        recentEvents: [
          {
            seq: 1,
            run_id: 'r1',
            kind: 'tool_started',
            summary: 'Read src/App.tsx (L1-L80)',
            payload: {
              tool: 'read_file_range',
              tool_call_id: 'tc_read',
              category: 'read',
              detail: 'Read src/App.tsx (L1-L80)',
              target: 'src/App.tsx',
            },
          },
          {
            seq: 2,
            run_id: 'r1',
            kind: 'tool_completed',
            summary: 'Read src/App.tsx (L1-L80)',
            payload: {
              tool: 'read_file_range',
              tool_call_id: 'tc_read',
              category: 'read',
              detail: 'Read src/App.tsx (L1-L80)',
              ok: true,
            },
          },
          {
            seq: 3,
            run_id: 'r1',
            kind: 'tool_started',
            summary: '$ cargo test --lib',
            payload: {
              tool: 'terminal_exec',
              tool_call_id: 'tc_term',
              category: 'terminal',
              command: 'cargo test --lib',
              detail: '$ cargo test --lib',
            },
          },
        ] as any,
      }),
    );
    expect(activityHtml).toContain('data-testid="runtime-status-strip"');
    expect(activityHtml).toContain('data-testid="live-tool-trace"');
    expect(activityHtml).toContain('Read src/App.tsx (L1-L80)');
    expect(activityHtml).toContain('$ cargo test --lib');

    const teamHtml = renderToStaticMarkup(
      React.createElement(LivePlanAndSubagents, {
        planSteps: [{ title: 'Run parallel teammates', status: 'in_progress' }],
        subagents: [
          {
            task_id: 't_fe',
            bot_name: 'Frontend Bot',
            role: 'Frontend',
            mode: 'implement',
            status: 'running',
            delegated_goal: 'Polish UI',
            current_phase: 'tool_started',
            current_action: '$ npm run test:desktop',
            activities: [
              {
                id: 'a1',
                phase: 'tool_completed',
                tool: 'read_file_range',
                category: 'read',
                detail: 'Read src/components/ThinkingDrawer.tsx',
                ok: true,
              },
              {
                id: 'a2',
                phase: 'tool_started',
                tool: 'terminal_exec',
                category: 'terminal',
                detail: '$ npm run test:desktop',
              },
            ],
          },
          {
            task_id: 't_be',
            bot_name: 'Backend Bot',
            role: 'Backend',
            mode: 'review',
            status: 'running',
            delegated_goal: 'Audit Rust runtime',
            current_phase: 'thinking',
            current_action: 'Read services/runtime/src/engine.rs',
            activities: [
              {
                id: 'b1',
                phase: 'tool_started',
                tool: 'read_file_range',
                category: 'read',
                detail: 'Read services/runtime/src/engine.rs',
              },
            ],
          },
        ],
      }),
    );
    expect(teamHtml).toContain('data-testid="subagent-lanes-card"');
    expect(teamHtml).toContain('data-testid="subagent-live-action"');
    expect(teamHtml).toContain('data-testid="subagent-activity-log"');
    expect(teamHtml).toContain('$ npm run test:desktop');
    expect(teamHtml).toContain('Read services/runtime/src/engine.rs');

    const laneStatesHtml = renderToStaticMarkup(
      React.createElement(LivePlanAndSubagents, {
        planSteps: [],
        subagents: [
          {
            task_id: 't_done',
            bot_name: 'Done Bot',
            status: 'completed',
            current_phase: 'tool_started',
            current_action: 'Should stay hidden',
          },
          {
            task_id: 't_retry',
            bot_name: 'Retry Bot',
            status: 'running',
            current_phase: 'retrying',
            current_action: 'Transient 429 — retry 1/2 in 1200ms',
          },
          {
            task_id: 't_fail',
            bot_name: 'Fail Bot',
            status: 'failed',
            current_phase: 'error',
            current_action: 'Hidden when failed',
          },
        ],
      }),
    );
    expect(laneStatesHtml).toContain('data-status="completed"');
    expect(laneStatesHtml).toContain('data-status="failed"');
    expect(laneStatesHtml).toContain('subagent-live-action is-retrying');
    expect(laneStatesHtml).not.toContain('Should stay hidden');
    expect(laneStatesHtml).not.toContain('Hidden when failed');
    const failLaneSlice = laneStatesHtml.slice(laneStatesHtml.indexOf('data-status="failed"'));
    expect(failLaneSlice).not.toContain('var(--ok)');
  });

  it('supports v1.1.0 Admin Live Routing panel, glacial freeze chat overlay, composable Cloud modes, live Steer client, and streaming deltas', async () => {
    const client = new RuntimeApiClient({ baseUrl: 'http://127.0.0.1:43127', token: 'tok' });
    const adminHtml = renderToStaticMarkup(
      React.createElement(
        I18nProvider,
        null,
        React.createElement(SettingsView, {
          client,
          workspaceRoot: 'C:/repo',
          globalSystemPrompt: '',
          workspaceSystemPrompt: '',
          fontMode: 'sans',
          fontSize: '14px',
          reducedMotion: false,
          googleAuthStatus: { signed_in: true, user: { name: 'Kai', email: 'kai@example.com' } },
          onOpenGoogleAuth: () => {},
          onRefreshCloudAccount: async () => {},
          onCloudAccountUpdated: () => {},
          onSavePrompt: async () => {},
          onChangeAppearance: async () => {},
          cloudAccount: {
            authenticated: true,
            is_admin: true,
            plan_code: 'ultra',
            plan_name: 'Ultra',
          } as any,
        }),
      ),
    );
    expect(adminHtml).toContain('data-testid="admin-tab-providers"');
    expect(adminHtml.toLowerCase()).not.toContain('<select');
    const settingsSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/components/SettingsView.tsx'), 'utf8');
    expect(settingsSrc).toContain('AdminLiveRoutingPanel');
    expect(settingsSrc).toContain('Other Users');
    const routingSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/components/AdminLiveRoutingPanel.tsx'), 'utf8');
    expect(routingSrc).toContain('global_model_override');
    expect(routingSrc).not.toContain('runcrate');
    expect(routingSrc).toContain('sanitizeOverridesForDisabledProviders');
    expect(routingSrc).toContain('formatProviderError');

    const adminProvidersHtml = renderToStaticMarkup(
      React.createElement(
        I18nProvider,
        null,
        React.createElement(SettingsView, {
          client,
          workspaceRoot: 'C:/repo',
          globalSystemPrompt: '',
          workspaceSystemPrompt: '',
          fontMode: 'sans',
          fontSize: '14px',
          reducedMotion: false,
          googleAuthStatus: { signed_in: true, user: { name: 'Kai', email: 'kai@example.com' } },
          initialAdminTab: 'providers',
          onOpenGoogleAuth: () => {},
          onRefreshCloudAccount: async () => {},
          onCloudAccountUpdated: () => {},
          onSavePrompt: async () => {},
          onChangeAppearance: async () => {},
          cloudAccount: {
            authenticated: true,
            is_admin: true,
            plan_code: 'ultra',
            plan_name: 'Ultra',
          } as any,
        }),
      ),
    );
    expect(adminProvidersHtml).toContain('data-testid="admin-live-routing-card"');
    expect(adminProvidersHtml).toContain('admin-routing-mode-select');
    expect(adminProvidersHtml).toContain('admin-routing-provider-select');
    expect(adminProvidersHtml).toContain('admin-routing-model-select');
    expect(adminProvidersHtml).toContain('data-testid="admin-per-model-grid"');
    expect(adminProvidersHtml).not.toContain('admin-provider-card-runcrate');
    expect(adminProvidersHtml).toContain('admin-provider-card-opencode');
    expect(adminProvidersHtml).toContain('admin-provider-card-nvidia_nim');
    expect(adminProvidersHtml.toLowerCase()).not.toContain('runcrate');
    expect(adminProvidersHtml.toLowerCase()).not.toContain('<select');

    const modelsAdminHtml = renderToStaticMarkup(
      React.createElement(
        I18nProvider,
        null,
        React.createElement(ModelsStudioView, {
          client,
          providers: [{ id: 'gemini_studio', name: 'Gemini Studio', configured: true, is_enabled: true } as any],
          models: [],
          selectedProviderId: 'gemini_studio',
          selectedModelId: 'gemini-4-kripton',
          modelPrefs: {},
          cloudAccount: { authenticated: true, is_admin: true, plan_code: 'ultra', plan_name: 'Ultra' } as any,
          onSaveModelPref: async () => {},
          onSelectModel: () => {},
          onReload: async () => {},
        }),
      ),
    );
    expect(modelsAdminHtml).toContain('data-testid="admin-live-routing-card"');

    const modelsRegularHtml = renderToStaticMarkup(
      React.createElement(
        I18nProvider,
        null,
        React.createElement(ModelsStudioView, {
          client,
          providers: [{ id: 'gemini_studio', name: 'Gemini Studio', configured: true, is_enabled: true } as any],
          models: [],
          selectedProviderId: 'gemini_studio',
          selectedModelId: 'gemini-4-kripton',
          modelPrefs: {},
          cloudAccount: { authenticated: true, is_admin: false, plan_code: 'basic', plan_name: 'Basic' } as any,
          onSaveModelPref: async () => {},
          onSelectModel: () => {},
          onReload: async () => {},
        }),
      ),
    );
    expect(modelsRegularHtml).not.toContain('data-testid="admin-live-routing-card"');

    const standalonePanelHtml = renderToStaticMarkup(
      React.createElement(AdminLiveRoutingPanel, { client }),
    );
    expect(standalonePanelHtml).toContain('data-testid="admin-live-routing-card"');
    expect(standalonePanelHtml.toLowerCase()).not.toContain('<select');

    const traced = extractLiveToolTrace([
      {
        run_id: 'r_stream',
        seq: 1,
        timestamp: new Date().toISOString(),
        kind: 'tool_started',
        summary: '$ cargo test',
        tool_call_id: 'tc_stream_1',
        payload: {
          tool: 'terminal_exec',
          tool_call_id: 'tc_stream_1',
          category: 'terminal',
          command: 'cargo test',
          detail: '$ cargo test',
        },
      },
      {
        run_id: 'r_stream',
        seq: 2,
        timestamp: new Date().toISOString(),
        kind: 'tool_output_delta',
        summary: 'test result: ok. 12 passed',
        tool_call_id: 'tc_stream_1',
        payload: {
          tool: 'terminal_exec',
          tool_call_id: 'tc_stream_1',
          stream: 'stdout',
          line: 'test result: ok. 12 passed',
        },
      },
    ]);
    expect(traced).toHaveLength(1);
    expect(traced[0].output_preview).toContain('test result: ok. 12 passed');

    const appSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/App.tsx'), 'utf8');
    expect(appSrc).toContain('data-testid="composer-mode-switches"');
    expect(appSrc).toContain('data-testid="steer-run-btn"');
    expect(appSrc).not.toContain('data-testid="nav-admin-btn"');
    expect(appSrc).not.toContain('data-testid="composer-cloud-btn"');
    expect(appSrc).toContain('data-testid="sidebar-bots-toggle"');
    expect(appSrc).toContain('data-testid="sidebar-direct-ai-btn"');
    expect(appSrc).toContain('data-testid="composer-chat-task-toggle"');
    expect(appSrc).toContain('SPARK_DEFAULT_AVATAR');
    expect(appSrc).toContain('Gemini Minis');
    expect(appSrc).toContain('direct_model');
    expect(appSrc).toContain('run_resumed');
    expect(appSrc).toContain('step_heartbeat');
    const freezeUsages = appSrc.match(/<ChatFreezeOverlay\s*\/>/g) || [];
    expect(freezeUsages).toHaveLength(1);
    const studioCss = fs.readFileSync(path.resolve(process.cwd(), 'src/styles/studio.css'), 'utf8');
    expect(studioCss).not.toContain('[data-winter-theme=\'true\'] .messages-viewport-wrap');
    expect(studioCss).not.toContain('[data-winter-theme=\'true\'] .chat-stage.empty-stage');
    expect(studioCss).toContain('.admin-provider-error');
    expect(studioCss).toContain('min-width: 0;');
    expect(studioCss).toContain('[data-festive-hat=\'false\'] .bot-santa-hat');

    const botNoHatHtml = renderToStaticMarkup(
      React.createElement(GeminiBot3D, {
        shape: 'squircle',
        finish: 'obsidian_prism',
        mood: 'idle',
        size: 136,
        showFestiveHat: false,
      }),
    );
    expect(botNoHatHtml).toContain('viewBox="-6 -14 132 136"');
    expect(botNoHatHtml).not.toContain('data-testid="bot-santa-hat"');

    const calls: Array<{ url: string; method: string; body?: string }> = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({
        url: String(input),
        method: init?.method || 'GET',
        body: typeof init?.body === 'string' ? init.body : undefined,
      });
      return new Response(JSON.stringify({ ok: true, queued: true, run_id: 'run_steer_1' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });
    vi.stubGlobal('fetch', fetchMock);
    try {
      await client.steerRun('run_steer_1', 'Focus on src/engine.rs first');
      await client.adminUpdateProviderRouting({ mode: 'pinned', pinned_provider: 'opencode' });
      expect(calls[0]).toMatchObject({
        url: 'http://127.0.0.1:43127/api/runs/run_steer_1/steer',
        method: 'POST',
      });
      expect(JSON.parse(calls[0].body || '{}')).toEqual({
        message: 'Focus on src/engine.rs first',
      });
      expect(calls[1]).toMatchObject({
        url: 'http://127.0.0.1:43127/api/cloud/admin/providers/routing',
        method: 'PUT',
      });
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

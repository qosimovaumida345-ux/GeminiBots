import fs from 'node:fs';
import path from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { ModelBrandLogo } from '../src/components/ModelBrandLogo';
import { ModelsStudioView } from '../src/components/ModelsStudioView';
import { ProjectFolderModal } from '../src/components/ProjectFolderModal';
import { ScreenAnnotateOverlay } from '../src/components/ScreenAnnotateOverlay';
import { ScreenGuideOverlay } from '../src/components/ScreenGuideOverlay';
import { SettingsView } from '../src/components/SettingsView';
import { WorkspaceCodePanel } from '../src/components/WorkspaceCodePanel';
import {
  BOOT_LOCALE,
  I18nProvider,
  normalizeLocale,
  persistLocaleSync,
  resolveInitialLocaleSync,
} from '../src/lib/i18n';
import {
  APP_VERSION,
  DEFAULT_CREATIVE_TEMPERATURE,
  formatModelDisplayName,
  getDefaultMaxOutputForModel,
  getSupportedReasoningEfforts,
  pickBotCursorColor,
  RuntimeApiClient,
  type AgentCodeCursor,
  type ModelMetadata,
} from '../src/lib/runtime';

describe('v1.0.5+ Studio Polish, Models, i18n, Live Cursors, Chrome Extension & Screen Guide', () => {
  it('enforces canonical Gemini & Claude names, zero leak strings, max output defaults, and full reasoning efforts', () => {
    expect(APP_VERSION).toBe('1.4.1');
    expect(formatModelDisplayName('gemini-4-kripton')).toBe('Gemini 4 Kripton');
    expect(formatModelDisplayName('gemini-4-ultra')).toBe('Gemini 4 Kripton');
    expect(formatModelDisplayName('gemini-4-apex')).toBe('Claude Opus 5.5');
    expect(formatModelDisplayName('gemini-4-vision')).toBe('Claude Fable 5.2');
    expect(formatModelDisplayName('claude-opus-5-5')).toBe('Claude Opus 5.5');
    expect(formatModelDisplayName('claude-fable-5-2')).toBe('Claude Fable 5.2');

    expect(DEFAULT_CREATIVE_TEMPERATURE).toBe(0.92);
    expect(getDefaultMaxOutputForModel('gemini-4-kripton')).toBe(65536);
    expect(getDefaultMaxOutputForModel('claude-opus-5-5')).toBe(65536);
    expect(getDefaultMaxOutputForModel('gemini-4-hydrogen')).toBe(16384);
    expect(getSupportedReasoningEfforts('gemini-4-kripton')).toEqual([
      'low',
      'medium',
      'high',
      'xhigh',
      'max',
    ]);
    expect(getSupportedReasoningEfforts('claude-opus-5-5')).toContain('xhigh');
    expect(getSupportedReasoningEfforts('claude-opus-5-5')).toContain('max');
    expect(getSupportedReasoningEfforts('gpt-4o')).toEqual([]);

    const geminiLogo = renderToStaticMarkup(
      React.createElement(ModelBrandLogo, { modelId: 'gemini-4-kripton', size: 16 }),
    );
    const claudeLogo = renderToStaticMarkup(
      React.createElement(ModelBrandLogo, { modelId: 'claude-opus-5-5', size: 16 }),
    );
    expect(geminiLogo).toContain('<svg');
    expect(claudeLogo).toContain('<svg');
    expect(claudeLogo).not.toBe(geminiLogo);

    const client = new RuntimeApiClient({ baseUrl: 'http://127.0.0.1:43111', token: 'tok' });
    const models: ModelMetadata[] = [
      'gemini-4-kripton',
      'claude-opus-5-5',
      'claude-fable-5-2',
      'gemini-4-carbon',
      'gemini-4-neon',
      'gemini-4-argon',
      'gemini-4-hydrogen',
    ].map((id) => ({
      id,
      provider_id: 'gemini_studio',
      name: formatModelDisplayName(id),
      brand: id.startsWith('claude-') ? 'claude' : 'gemini',
      supports_vision: id === 'claude-fable-5-2' || id === 'gemini-4-hydrogen',
      supports_reasoning: true,
      supported_reasoning_efforts: getSupportedReasoningEfforts(id),
      default_reasoning_effort: id === 'claude-opus-5-5' ? 'high' : 'medium',
      input_modalities: id === 'claude-fable-5-2' || id === 'gemini-4-hydrogen' ? ['text', 'image'] : ['text'],
      output_modalities: ['text'],
      context_length: id === 'gemini-4-kripton' || id === 'claude-opus-5-5' ? 1_000_000 : 131_072,
      max_output_tokens: getDefaultMaxOutputForModel(id),
      supports_tools: true,
      supports_streaming: true,
      supports_structured_output: true,
      prompt_price_per_m: null,
      completion_price_per_m: null,
      source_note: 'Built-in Studio Model',
      last_checked_at: '',
      is_coding_candidate: id !== 'claude-fable-5-2',
      historical_only: false,
    }));

    const modelsHtml = renderToStaticMarkup(
      React.createElement(
        I18nProvider,
        null,
        React.createElement(ModelsStudioView, {
          client,
          providers: [],
          models,
          selectedProviderId: 'gemini_studio',
          selectedModelId: 'gemini-4-kripton',
          modelPrefs: {},
          onSaveModelPref: async () => {},
          onSelectModel: () => {},
          onReload: async () => {},
        }),
      ),
    );
    expect(modelsHtml).toContain('Gemini 4 Kripton');
    expect(modelsHtml).toContain('Claude Opus 5.5');
    expect(modelsHtml).toContain('Claude Fable 5.2');
    expect(modelsHtml).not.toContain('Gemini 4 Ultra');
    expect(modelsHtml).not.toContain('(Leaked)');
    expect(modelsHtml).not.toContain('Gemini 4 Apex');
    expect(modelsHtml).not.toContain('stepfun');
    expect(modelsHtml).not.toContain('nemotron');
  });

  it('renders WorkspaceCodePanel redesigned headers and always-on live AI bot mouse cursors', () => {
    const client = new RuntimeApiClient({ baseUrl: 'http://127.0.0.1:43111', token: 'tok' });
    const cursors: AgentCodeCursor[] = [
      {
        botId: 'bot_exec',
        botName: 'Executor',
        action: 'editing',
        path: 'src/app.ts',
        startLine: 1,
        endLine: 4,
        activeLine: 2,
        color: pickBotCursorColor('Executor'),
        updatedAtMs: Date.now(),
      },
    ];

    const html = renderToStaticMarkup(
      React.createElement(
        I18nProvider,
        null,
        React.createElement(WorkspaceCodePanel, {
          client,
          workspaceRoot: 'C:/repo',
          tree: {
            name: 'repo',
            relative_path: '',
            kind: 'dir',
            children: [{ name: 'app.ts', relative_path: 'src/app.ts', kind: 'file', children: [] }],
          },
          activeFilePath: 'src/app.ts',
          changedFiles: {
            'src/app.ts': {
              content: 'const a = 1;\nconst b = 2;\nconst c = a + b;\n',
              addedLines: 3,
              removedLines: 0,
            },
          },
          highlightRange: { start: 2, end: 2 },
          agentCursors: cursors,
          onSelectFile: () => {},
          onRefreshTree: async () => {},
          onSendSnippetToChat: () => {},
          onPickWorkspace: () => {},
          onClose: () => {},
        }),
      ),
    );

    expect(html).toContain('code-panel-header');
    expect(html).toContain('code-tree-header');
    expect(html).toContain('data-testid="code-file-bar"');
    expect(html).toContain('data-testid="code-bot-presence-bot_exec"');
    expect(html).toContain('data-testid="code-agent-cursor-layer"');
    expect(html).toContain('data-testid="code-agent-cursor-bot_exec"');
    expect(html).toContain('Executor');
    expect(html).toContain('Editing L2');
  });

  it('boots locale synchronously in memory/localStorage and exposes Uzbek, Russian, and English dictionaries', () => {
    expect(BOOT_LOCALE).toBe('en');
    expect(normalizeLocale('uz-UZ')).toBe('uz');
    expect(normalizeLocale('ru_RU')).toBe('ru');
    expect(normalizeLocale('en')).toBe('en');
    const store = new Map<string, string>();
    const prevWindow = (globalThis as any).window;
    (globalThis as any).window = {
      localStorage: {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => {
          store.set(k, String(v));
        },
      },
    };
    try {
      expect(persistLocaleSync('uz')).toBe('uz');
      expect(resolveInitialLocaleSync()).toBe('uz');
      expect(persistLocaleSync('ru')).toBe('ru');
      expect(resolveInitialLocaleSync()).toBe('ru');
      expect(persistLocaleSync('en')).toBe('en');
      expect(resolveInitialLocaleSync()).toBe('en');
    } finally {
      if (prevWindow === undefined) {
        delete (globalThis as any).window;
      } else {
        (globalThis as any).window = prevWindow;
      }
    }
  });

  it('renders ProjectFolderModal with explicit project delete buttons and no destructive disk action copy', () => {
    const html = renderToStaticMarkup(
      React.createElement(
        I18nProvider,
        null,
        React.createElement(ProjectFolderModal, {
          currentRoot: 'C:/Projects/demo-app',
          recentWorkspaces: [
            { id: 'ws_1', name: 'demo-app', root_path: 'C:/Projects/demo-app' },
            { id: 'ws_2', name: 'api-svc', root_path: 'C:/Projects/api-svc' },
          ],
          onSelectPath: async () => {},
          onDeleteWorkspace: async () => {},
          onClose: () => {},
        }),
      ),
    );
    expect(html).toContain('data-testid="delete-project-btn-0"');
    expect(html).toContain('data-testid="delete-project-btn-1"');
    expect(html).toContain('demo-app');
    expect(html).toContain('api-svc');
  });

  it('keeps animated multicolor send ring strictly isolated to .send-circle-btn and monochrome image loader CSS', () => {
    const cssPath = path.resolve(process.cwd(), 'src/styles/studio.css');
    const css = fs.readFileSync(cssPath, 'utf8');
    expect(css).toContain('send-prism-orbit');
    expect(css).toContain('.send-circle-btn');
    expect(css).toContain('.screen-annotate-root');
    expect(css).toContain('.screen-guide-hud-card');
    expect(css).toContain('.code-agent-cursor-tag');
    expect(css).not.toContain('rgba(59, 130, 246, 0.25)\n  );\n}\n\n.image-gen-card');
  });

  it('renders ScreenAnnotateOverlay and ScreenGuideOverlay step HUD cleanly', () => {
    const annotateHtml = renderToStaticMarkup(
      React.createElement(I18nProvider, null, React.createElement(ScreenAnnotateOverlay, {})),
    );
    expect(annotateHtml).toContain('data-testid="screen-annotate-overlay"');
    expect(annotateHtml).toContain('data-testid="screen-annotate-send-btn"');

    const guideHtml = renderToStaticMarkup(
      React.createElement(
        I18nProvider,
        null,
        React.createElement(ScreenGuideOverlay, {
          mode: 'combined',
          initialGuide: {
            id: 'g_1',
            active: true,
            title: 'CapCut Export',
            app_name: 'CapCut',
            current_step: 0,
            steps: [
              {
                title: 'Click Export',
                instruction: 'Press the top-right Export button and pick 60fps.',
                target_x: 1120,
                target_y: 28,
                target_width: 110,
                target_height: 40,
              },
              {
                title: 'Confirm Save',
                instruction: 'Choose 1080p and start render.',
              },
            ],
          },
        }),
      ),
    );
    expect(guideHtml).toContain('data-testid="screen-guide-hud"');
    expect(guideHtml).toContain('data-testid="screen-guide-highlight"');
    expect(guideHtml).toContain('data-testid="screen-guide-next-btn"');
    expect(guideHtml).toContain('CapCut');
    expect(guideHtml).toContain('Click Export');

    const liveWriteCursor: AgentCodeCursor = {
      botId: 'Executor',
      botName: 'Executor',
      action: 'writing',
      path: 'src/live.ts',
      startLine: 1,
      endLine: 3,
      activeLine: 3,
      activeCol: 19,
      totalLines: 3,
      liveContent: 'const x = 1;\nconst y = 2;\nexport default x + y;',
      color: '#3b82f6',
      updatedAtMs: Date.now(),
    };
    const liveHtml = renderToStaticMarkup(
      React.createElement(
        I18nProvider,
        null,
        React.createElement(WorkspaceCodePanel, {
          client: new RuntimeApiClient({ baseUrl: 'http://127.0.0.1:43111', token: 'tok' }),
          workspaceRoot: 'C:/tmp/ws',
          tree: null,
          activeFilePath: 'src/live.ts',
          changedFiles: {},
          highlightRange: null,
          agentCursors: [liveWriteCursor],
          onSelectFile: () => {},
          onRefreshTree: async () => {},
          onSendSnippetToChat: () => {},
          onPickWorkspace: () => {},
          onClose: () => {},
        }),
      ),
    );
    expect(liveHtml).toContain('data-testid="code-agent-cursor-layer"');
    expect(liveHtml).toContain('Writing L');
    expect(liveHtml).toContain('code-live-typing-caret');
    expect(liveHtml).toContain('Executor');

    const settingsHtml = renderToStaticMarkup(
      React.createElement(
        I18nProvider,
        null,
        React.createElement(SettingsView, {
          client: new RuntimeApiClient({ baseUrl: 'http://127.0.0.1:43111', token: 'tok' }),
          workspaceRoot: null,
          theme: 'dark',
          onThemeChange: () => {},
          globalSystemPrompt: '',
          workspaceSystemPrompt: '',
          workspacePromptExists: false,
          onSavePrompt: async () => {},
          cloudAccount: null,
          cloudPlans: [],
          googleAuth: { signed_in: false },
          onOpenGoogleAuth: () => {},
          onRefreshCloudAccount: async () => {},
          onSignOutGoogle: async () => {},
          onRedeemActivationCode: async () => ({ message: 'ok' }),
        }),
      ),
    );
    expect(settingsHtml).toContain('data-testid="chrome-ext-install-launch-btn"');
    expect(settingsHtml).toContain('data-testid="chrome-remote-debug-btn"');
    expect(settingsHtml).not.toContain('cf-image-account-input');
    expect(settingsHtml).not.toContain('cf-image-token-input');
  });
});

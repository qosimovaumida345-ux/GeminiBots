import fs from 'node:fs';
import path from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { ThinkingDrawer } from '../src/components/ThinkingDrawer';
import { DeepDiveWindow } from '../src/components/DeepDiveWindow';
import { DeepDiveSetup } from '../src/components/DeepDiveSetup';
import { SettingsView } from '../src/components/SettingsView';
import { ModelsStudioView } from '../src/components/ModelsStudioView';
import { I18nProvider } from '../src/lib/i18n';

describe('Skydive UI parity, honest effort badges, passive Chrome connect & BYOK section', () => {
  it('renders ThinkingDrawer honest effort states (mapped and unsupported) and Ctx/Relay chips', () => {
    const unsupportedHtml = renderToStaticMarkup(
      <ThinkingDrawer
        modelId="gemini-4-neon"
        reasoningEffort="medium"
        effortStatus="unsupported"
        contextBuildMs={42}
        routingMs={180}
        ttftMs={920}
        totalMs={2100}
      />,
    );
    expect(unsupportedHtml).toContain('data-testid="thinking-effort-unsupported-badge"');
    expect(unsupportedHtml).toContain('medium (unsupported)');
    expect(unsupportedHtml).toContain('Ctx 42ms');
    expect(unsupportedHtml).toContain('Relay 180ms');

    const mappedHtml = renderToStaticMarkup(
      <ThinkingDrawer
        modelId="gemini-4-kripton"
        reasoningEffort="max"
        effortStatus="mapped"
        effortApplied="high"
      />,
    );
    expect(mappedHtml).toContain('max → high');
  });

  it('renders collapsed Skydive floating pill with Pause and circular white Stop button when executing or paused', () => {
    const executingHtml = renderToStaticMarkup(
      <I18nProvider>
        <DeepDiveWindow
          initialState={{ id: 't1', phase: 'executing', orb_state: 'action', status_label: 'Working' }}
          initialExpanded={false}
        />
      </I18nProvider>,
    );
    expect(executingHtml).toContain('data-testid="deepdive-orb-pill"');
    expect(executingHtml).toContain('data-testid="deepdive-pill-pause"');
    expect(executingHtml).toContain('data-testid="deepdive-pill-stop"');
    expect(executingHtml).toContain('dd-stop-circle');

    const pausedHtml = renderToStaticMarkup(
      <I18nProvider>
        <DeepDiveWindow
          initialState={{ id: 't2', phase: 'paused', orb_state: 'idle', status_label: 'Paused' }}
          initialExpanded={false}
        />
      </I18nProvider>,
    );
    expect(pausedHtml).toContain('data-orb-state="paused"');
    expect(pausedHtml).toContain('data-testid="deepdive-pill-pause"');
    expect(pausedHtml).toContain('data-testid="deepdive-pill-stop"');
  });

  it('renders DeepDiveSetup speaker filter strictness selector and honest heuristic disclaimer', () => {
    const html = renderToStaticMarkup(
      <DeepDiveSetup locale="en" initial={null} onAccept={() => {}} onClose={() => {}} />,
    );
    expect(html).toContain('data-testid="dd-speaker-strictness-off"');
    expect(html).toContain('data-testid="dd-speaker-strictness-balanced"');
    expect(html).toContain('data-testid="dd-speaker-strictness-strict"');
    expect(html).toContain('local acoustic heuristic');
    expect(html).toContain('not a security guarantee');
    expect(html).not.toContain('data-testid="dd-reset-voice-profile"');
  });

  it('never parks/hides floating controls during executing, keeps Resume/Stop visible when paused with reason=paused, and supports voice profile reset', () => {
    // 1. parkOrb must stay false so Pause/Stop stay clickable while executing or clicking.
    const windowSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'src/components/DeepDiveWindow.tsx'),
      'utf8',
    );
    expect(windowSrc).toContain('const parkOrb = false;');
    expect(windowSrc).toContain("const shouldPause = state.phase === 'approval' || state.phase === 'paused';");
    expect(windowSrc).toContain('onClearVoiceProfile={clearVoiceProfile}');
    expect(windowSrc).toContain("voice_profile_clear");

    // 2. Collapsed pill during paused with reason: 'paused' shows Resume/Stop, NOT deepdive-note.
    const pausedWithReasonHtml = renderToStaticMarkup(
      <I18nProvider>
        <DeepDiveWindow
          initialState={{ id: 't-paused', phase: 'paused', reason: 'paused', orb_state: 'idle' }}
          initialExpanded={false}
        />
      </I18nProvider>,
    );
    expect(pausedWithReasonHtml).toContain('data-testid="deepdive-orb-pill"');
    expect(pausedWithReasonHtml).toContain('data-testid="deepdive-pill-pause"');
    expect(pausedWithReasonHtml).toContain('aria-label="Resume"');
    expect(pausedWithReasonHtml).toContain('data-testid="deepdive-pill-stop"');
    expect(pausedWithReasonHtml).not.toContain('data-testid="deepdive-note"');

    // 3. DeepDiveSetup renders localized Reset voice profile button when hasVoiceProfile=true and invokes callback on click.
    const onClearSpy = vi.fn();
    const uzHtml = renderToStaticMarkup(
      <DeepDiveSetup locale="uz" initial={null} hasVoiceProfile={true} onClearVoiceProfile={onClearSpy} onAccept={() => {}} onClose={() => {}} />,
    );
    expect(uzHtml).toContain('data-testid="dd-reset-voice-profile"');
    expect(uzHtml).toContain('Ovoz profilini o‘chirish');

    const enHtml = renderToStaticMarkup(
      <DeepDiveSetup locale="en" initial={null} hasVoiceProfile={true} onClearVoiceProfile={onClearSpy} onAccept={() => {}} onClose={() => {}} />,
    );
    expect(enHtml).toContain('Reset voice profile');

    const ruHtml = renderToStaticMarkup(
      <DeepDiveSetup locale="ru" initial={null} hasVoiceProfile={true} onClearVoiceProfile={onClearSpy} onAccept={() => {}} onClose={() => {}} />,
    );
    expect(ruHtml).toContain('Сбросить профиль голоса');

    const useStateSpy = vi.spyOn(React, 'useState').mockImplementation(((init: unknown) => [
      typeof init === 'function' ? (init as () => unknown)() : init,
      vi.fn(),
    ]) as typeof React.useState);
    try {
      const tree = DeepDiveSetup({
        locale: 'en',
        initial: null,
        hasVoiceProfile: true,
        onClearVoiceProfile: onClearSpy,
        onAccept: vi.fn(),
        onClose: vi.fn(),
      });
      const findByTestId = (node: unknown, id: string): React.ReactElement<any> | null => {
        if (!node || typeof node !== 'object') return null;
        if (Array.isArray(node)) {
          for (const item of node) {
            const found = findByTestId(item, id);
            if (found) return found;
          }
          return null;
        }
        const el = node as React.ReactElement<any>;
        if (el.props?.['data-testid'] === id) return el;
        return findByTestId(el.props?.children, id);
      };
      const resetBtn = findByTestId(tree, 'dd-reset-voice-profile');
      expect(resetBtn).not.toBeNull();
      resetBtn?.props.onClick();
      expect(onClearSpy).toHaveBeenCalledTimes(1);
    } finally {
      useStateSpy.mockRestore();
    }
  });

  it('removes Alt+X shortcut/button completely, localizes uipi_blocked with auto-expand, and renders dd_showcase=1 board', () => {
    // 1. No Alt+X button or keydown handler left in App / ScreenAnnotateOverlay / i18n
    const appSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/App.tsx'), 'utf8');
    expect(appSrc).not.toContain('topbar-screen-guide-btn');
    expect(appSrc).not.toContain('topbar.altX');
    expect(appSrc).not.toContain('Alt+X');
    expect(appSrc).not.toMatch(/e\.altKey\s*&&[\s\S]{0,120}=== 'x'/i);

    const annotateSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'src/components/ScreenAnnotateOverlay.tsx'),
      'utf8',
    );
    expect(annotateSrc).not.toContain('Alt+X');
    expect(annotateSrc).toContain('Retry screen capture.');
    expect(annotateSrc).toContain('No screen capture available — check runtime connection.');

    const i18nSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/lib/i18n.tsx'), 'utf8');
    expect(i18nSrc).not.toContain('topbar.altX');
    expect(i18nSrc).not.toContain('Alt+X');
    expect(i18nSrc).toContain("'guide.annotateBadge': 'Screen Annotate'");
    expect(i18nSrc).toContain("'guide.annotateBadge': 'Ekranni belgilash'");
    expect(i18nSrc).toContain("'guide.annotateBadge': 'Разметка экрана'");

    // Simulate firing Alt+X keydown through App.tsx's actual keydown handler logic
    const listeners: Array<(e: any) => void> = [];
    const globalKeyMatch = appSrc.match(/const onGlobalKey = \(e: KeyboardEvent\) => \{([\s\S]*?)\n    \};/);
    expect(globalKeyMatch).not.toBeNull();
    const fnBody = globalKeyMatch![1];
    const runGlobalKey = new Function(
      'e',
      'setWindowSnapOpen',
      'setShowContextModal',
      'setConfirmDeleteConv',
      'setShowOnboarding',
      'setCommandPaletteOpen',
      'setSidebarOpen',
      'setCommandPaletteQuery',
      'setCommandPaletteIdx',
      fnBody,
    );
    const preventDefault = vi.fn();
    const mockEvent = {
      key: 'x',
      altKey: true,
      ctrlKey: false,
      metaKey: false,
      shiftKey: false,
      preventDefault,
    };
    listeners.push((ev) => runGlobalKey(ev, vi.fn(), vi.fn(), vi.fn(), vi.fn(), vi.fn(), vi.fn(), vi.fn(), vi.fn()));
    listeners.forEach((l) => l(mockEvent));
    expect(preventDefault).not.toHaveBeenCalled();

    // 2. uipi_blocked auto-expands and shows clear localized feedback
    const windowSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'src/components/DeepDiveWindow.tsx'),
      'utf8',
    );
    expect(windowSrc).toContain("'uipi_blocked'");
    expect(windowSrc).toContain('Blocked by Windows Administrator protection (UIPI).');
    expect(windowSrc).toContain('Windows Administrator himoyasi (UIPI) blokladi.');
    expect(windowSrc).toContain('Заблокировано защитой администратора Windows (UIPI).');

    const uipiHtml = renderToStaticMarkup(
      <I18nProvider>
        <DeepDiveWindow
          initialState={{ id: 't-uipi', phase: 'ready', reason: 'uipi_blocked' }}
          initialExpanded={true}
        />
      </I18nProvider>,
    );
    expect(uipiHtml).toContain('data-testid="deepdive-note"');
    expect(uipiHtml).toContain('data-reason="uipi_blocked"');
    expect(uipiHtml).toContain('Blocked by Windows Administrator protection (UIPI)');

    // 3. ?window=skydive&dd_showcase=1 renders isolated emblem & surface showcase board
    const prevWindow = (globalThis as any).window;
    (globalThis as any).window = {
      location: { search: '?window=skydive&dd_showcase=1' },
    };
    try {
      const showcaseHtml = renderToStaticMarkup(
        <I18nProvider>
          <DeepDiveWindow />
        </I18nProvider>,
      );
      expect(showcaseHtml).toContain('data-testid="deepdive-showcase"');
      expect(showcaseHtml).toContain('data-brand="deepdive"');
      expect(showcaseHtml).toContain('width="160"');
      expect(showcaseHtml).toContain('width="54"');
      expect(showcaseHtml).toContain('width="28"');
      expect(showcaseHtml).toContain('width="22"');
      expect(showcaseHtml).toContain('data-state="idle"');
      expect(showcaseHtml).toContain('data-state="listening"');
      expect(showcaseHtml).toContain('data-state="model"');
      expect(showcaseHtml).toContain('data-state="action"');
    } finally {
      if (prevWindow === undefined) delete (globalThis as any).window;
      else (globalThis as any).window = prevWindow;
    }
  });

  it('SettingsView never auto-calls connectChromeRemoteDebugging on render', () => {
    const connectSpy = vi.fn(async () => ({ ok: true }));
    const mockClient: any = {
      req: async () => ({ bots: [] }),
      getVoiceModels: async () => ({ models: [] }),
      listMemories: async () => ({ memories: [] }),
      listBrowserProfiles: async () => ({ profiles: [] }),
      listAllBrowserPermissions: async () => ({ permissions: [] }),
      getChromeExtensionStatus: async () => ({
        ok: true,
        installed: false,
        extension_dir: '',
        runtime_port: 0,
        bridge: { connected: false },
        remote_debugging: { connected: false, available: true, requires_connect: true, port: 9222 },
      }),
      connectChromeRemoteDebugging: connectSpy,
    };
    renderToStaticMarkup(
      <I18nProvider>
        <SettingsView
          client={mockClient}
          workspaceRoot={null}
          globalSystemPrompt=""
          workspaceSystemPrompt=""
          fontMode="sans"
          fontSize="14px"
          reducedMotion={false}
          onSavePrompt={async () => {}}
          onChangeAppearance={() => {}}
          cloudAccount={null}
          onOpenGoogleAuth={() => {}}
          onRefreshCloudAccount={async () => {}}
          onCloudAccountUpdated={() => {}}
        />
      </I18nProvider>,
    );
    expect(connectSpy).not.toHaveBeenCalled();
  });

  it('ModelsStudioView includes collapsible BYOK section without pre-configured secrets', () => {
    const mockClient: any = { getImagesHealth: async () => ({ ready: false }) };
    const html = renderToStaticMarkup(
      <I18nProvider>
        <ModelsStudioView
          client={mockClient}
          providers={[
            {
              id: 'gemini_studio', name: 'Gemini 4 Studio', kind: 'gemini_studio', base_url: 'internal://gemini-4-studio',
              status: 'Verified', is_custom: false, requires_key: false, has_key: false, default_model: 'gemini-4-kripton',
              privacy_note: 'Managed', last_checked_at: null,
            },
            {
              id: 'nvidia_nim_byok', name: 'NVIDIA NIM (BYOK)', kind: 'nvidia_nim', base_url: 'https://integrate.api.nvidia.com/v1',
              status: 'Key required', is_custom: false, requires_key: true, has_key: false, default_model: 'thinkingmachines/inkling-2-mini',
              privacy_note: 'Prototype warning', last_checked_at: null,
            },
          ]}
          models={[]}
          selectedProviderId="gemini_studio"
          selectedModelId="gemini-4-kripton"
          modelPrefs={{}}
          onSaveModelPref={async () => {}}
          onSelectModel={() => {}}
          onReload={async () => {}}
        />
      </I18nProvider>,
    );
    expect(html).toContain('data-testid="models-byok-section"');
    expect(html).toContain('data-testid="models-byok-toggle-btn"');
    expect(html).toContain('zero bundled secrets');
  });
});

import fs from 'node:fs';
import path from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { ChatComposer } from '../src/components/ChatComposer';
import { BrowserDockBar } from '../src/components/BrowserDockBar';
import { DeepDiveOverlay } from '../src/components/DeepDiveOverlay';
import { DeepDiveWindow, runDeepDiveVoiceTurn } from '../src/components/DeepDiveWindow';
import { SettingsView } from '../src/components/SettingsView';
import { TraceExplorerPanel } from '../src/components/TraceExplorerPanel';
import { I18nProvider } from '../src/lib/i18n';
import { isNoiseTranscript } from '../src/lib/deepDive';
import { APP_VERSION, RuntimeApiClient, checkForUpdateUnified } from '../src/lib/runtime';
import {
  THEME_STORAGE_KEY,
  applyThemeToDocument,
  normalizeThemePref,
  persistTheme,
  readStoredTheme,
  resolveTheme,
} from '../src/lib/theme';
import { startLiveVadCapture, type RecordedVoiceClip } from '../src/lib/voiceRecorder';
import { buildVoiceProfile, extractVoiceFeatures, verifySpeakerAgainstProfile } from '../src/lib/voiceProfile';

describe('v1.7.0 Opal Design System, Performance, Updater, Chrome Permissions & Voice Regressions', () => {
  it('syncs APP_VERSION dynamically from apps/desktop/package.json and avoids GitHub API fallback when Tauri check() returns null', async () => {
    const pkg = JSON.parse(
      fs.readFileSync(path.resolve(process.cwd(), 'package.json'), 'utf8'),
    ) as { version: string };
    expect(APP_VERSION).toBe(pkg.version);

    const origWin = (globalThis as any).window;
    const checkMock = vi.fn(async () => null);
    const getVersionMock = vi.fn(async () => '1.6.3');
    const httpCheckMock = vi.fn(async () => {
      throw new Error('HTTP updater fallback must NOT be called when Tauri check() returns null');
    });

    vi.doMock('@tauri-apps/plugin-updater', () => ({ check: checkMock }));
    vi.doMock('@tauri-apps/api/app', () => ({ getVersion: getVersionMock }));
    (globalThis as any).window = { __TAURI_INTERNALS__: {} };
    try {
      const client = { checkUpdates: httpCheckMock } as unknown as RuntimeApiClient;
      const res = await checkForUpdateUnified(client);
      expect(res).toEqual({
        current_version: '1.6.3',
        latest_version: '1.6.3',
        has_update: false,
      });
      expect(checkMock).toHaveBeenCalledTimes(1);
      expect(httpCheckMock).not.toHaveBeenCalled();
    } finally {
      vi.doUnmock('@tauri-apps/plugin-updater');
      vi.doUnmock('@tauri-apps/api/app');
      if (origWin === undefined) delete (globalThis as any).window;
      else (globalThis as any).window = origWin;
    }
  });

  it('defaults Opal theme to light, persists light|dark|system cleanly, and removes all dark locks', () => {
    const attrs = new Map<string, string>();
    const store = new Map<string, string>();
    const origDoc = (globalThis as any).document;
    const origWin = (globalThis as any).window;
    (globalThis as any).document = {
      documentElement: {
        setAttribute: (k: string, v: string) => attrs.set(k, v),
      },
    };
    (globalThis as any).window = {
      localStorage: {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => store.set(k, v),
      },
      matchMedia: (q: string) => ({
        matches: q.includes('dark'),
        addEventListener: () => {},
        removeEventListener: () => {},
      }),
    };
    try {
      expect(normalizeThemePref('unknown')).toBe('light');
      expect(readStoredTheme()).toBe('light');
      expect(applyThemeToDocument('light')).toBe('light');
      expect(attrs.get('data-theme')).toBe('light');

      expect(persistTheme('dark')).toBe('dark');
      expect(store.get(THEME_STORAGE_KEY)).toBe('dark');
      expect(attrs.get('data-theme')).toBe('dark');

      expect(persistTheme('system')).toBe('dark');
      expect(resolveTheme('system')).toBe('dark');
      expect(attrs.get('data-theme-pref')).toBe('system');
    } finally {
      if (origDoc === undefined) delete (globalThis as any).document;
      else (globalThis as any).document = origDoc;
      if (origWin === undefined) delete (globalThis as any).window;
      else (globalThis as any).window = origWin;
    }

    const indexHtml = fs.readFileSync(path.resolve(process.cwd(), 'index.html'), 'utf8');
    expect(indexHtml).not.toContain('data-theme="dark"');
    expect(indexHtml.toLowerCase()).not.toContain('<script>');
    const mainSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/main.tsx'), 'utf8');
    expect(mainSrc).toContain('applyThemeToDocument(readStoredTheme())');

    const appSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/App.tsx'), 'utf8');
    expect(appSrc).not.toContain("setAttribute('data-theme', 'dark')");
    expect(appSrc).toContain('applyThemeToDocument');
    expect(appSrc).toContain('idempotency_key');
    expect(appSrc).toContain("ev.kind === 'model_switched'");
    expect(appSrc).toContain('if (!commandPaletteOpen) return [];');
  });

  it('keeps ChatComposer isolated and SnowfallOverlay disconnecting ResizeObserver safely', () => {
    const html = renderToStaticMarkup(
      React.createElement(ChatComposer, {
        convId: 'c1',
        initialDraft: '/goal Ship it',
        placeholder: 'Ask anything',
        computePalette: () => ({
          token: '/goal',
          items: [{ kind: 'slash', key: '/goal', label: '/goal', subtitle: 'Autonomous loop' }],
        }),
        onSubmitDraft: () => {},
      }),
    );
    expect(html).toContain('data-testid="composer-input"');
    expect(html).toContain('data-testid="slash-command-menu"');
    expect(html).toContain('/goal');

    const snowSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'src/components/SnowfallOverlay.tsx'),
      'utf8',
    );
    expect(snowSrc).toContain('composerObserver?.disconnect();');
    expect(snowSrc).toContain('composerObserver = null;');
    expect(snowSrc).toContain('scrollPausedUntil');

    const appSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/App.tsx'), 'utf8');
    expect(appSrc).toContain("localStorage.getItem('minis.winter') === 'on'");
    expect(appSrc).toContain('animateSmall={false}');
    expect(appSrc).toContain('if (!client || Boolean(activeRunId)) return;');
  });

  it('renders TraceExplorerPanel empty state with zero fake rows and populated real rows', () => {
    const client = new RuntimeApiClient({ baseUrl: 'http://127.0.0.1:43127', token: 'tok' });
    const emptyHtml = renderToStaticMarkup(
      React.createElement(TraceExplorerPanel, {
        client,
        initialTraces: [],
        initialLoaded: true,
      }),
    );
    expect(emptyHtml).toContain('data-testid="trace-explorer-empty"');
    expect(emptyHtml).toContain('No traces recorded yet');
    expect(emptyHtml).not.toContain('demo-trace');

    const filledHtml = renderToStaticMarkup(
      React.createElement(TraceExplorerPanel, {
        client,
        initialLoaded: true,
        initialTraces: [
          {
            trace_id: 'tr_real_42',
            component: 'engine',
            status: 'completed',
            requested_model: 'gemini-4-kripton',
            effective_model_id: 'gemini-4-kripton',
            provider_ttft_ms: 412,
            total_ms: 1920,
          },
        ],
      }),
    );
    expect(filledHtml).toContain('data-testid="trace-row-tr_real_42"');
    expect(filledHtml).toContain('412ms');
    expect(filledHtml).toContain('1.92s');
    expect(filledHtml.toLowerCase()).not.toContain('<select');
  });

  it('renders searchable SettingsView categories, theme switcher, and passes active bot_id from BrowserDockBar', () => {
    const client = new RuntimeApiClient({ baseUrl: 'http://127.0.0.1:43127', token: 'tok' });
    const html = renderToStaticMarkup(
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
          updateInfo: { current_version: '1.6.3', latest_version: '1.7.0', has_update: false },
          googleAuthStatus: { signed_in: true, user: { name: 'Kai', email: 'kai@example.com' } },
          cloudAccount: { authenticated: true, is_admin: false, plan_code: 'basic', plan_name: 'Basic' } as any,
          onOpenGoogleAuth: () => {},
          onRefreshCloudAccount: async () => {},
          onCloudAccountUpdated: () => {},
          onSavePrompt: async () => {},
          onChangeAppearance: async () => {},
        }),
      ),
    );
    expect(html).toContain('data-testid="settings-search-input"');
    expect(html).toContain('data-testid="settings-theme-switcher"');
    expect(html).toContain('data-testid="settings-theme-light"');
    expect(html).toContain('data-testid="settings-theme-dark"');
    expect(html).toContain('data-testid="settings-theme-system"');
    expect(html).not.toContain('permanent-dark-badge');
    expect(html).toContain('v1.7.0');
    expect(html).not.toContain('settings-cat-providers');

    const dockSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'src/components/BrowserDockBar.tsx'),
      'utf8',
    );
    expect(dockSrc).toContain('activeBotId?: string | null;');
    expect(dockSrc).toContain("const resolvedBotId = (activeBotId || '').trim() || 'direct_model';");
    expect(dockSrc).toContain('bot_id: resolvedBotId,');
    const dockHtml = renderToStaticMarkup(
      React.createElement(
        I18nProvider,
        null,
        React.createElement(BrowserDockBar, {
          client,
          workspaceRoot: 'C:/repo',
          activeBotId: 'bot_researcher',
        }),
      ),
    );
    expect(dockHtml).toBeTruthy();
  });

  it('recovers from stale response once in runDeepDiveVoiceTurn packet path and accepts conversational endings', async () => {
    expect(isNoiseTranscript('thanks')).toBe(false);
    expect(isNoiseTranscript('thank you')).toBe(false);
    expect(isNoiseTranscript('bye')).toBe(false);
    expect(isNoiseTranscript('Thanks for watching.')).toBe(true);

    const calls: Array<{ op: string; id?: string }> = [];
    const mockClient = {
      deepDive: async (op: string, payload: Record<string, unknown> = {}) => {
        calls.push({ op, id: payload.id as string | undefined });
        if (op === 'voice_turn' && payload.id === 'old-pkt') {
          return { reason: 'stale_before_upload', phase: 'error' };
        }
        if (op === 'status') {
          return { id: 'fresh-pkt', phase: 'ready' };
        }
        if (op === 'voice_turn' && payload.id === 'fresh-pkt') {
          return { id: 'fresh-pkt', phase: 'thinking', heard_text: 'thanks' };
        }
        return { phase: 'error', reason: 'unexpected' };
      },
    } as unknown as RuntimeApiClient;

    let heard = '';
    const outcome = await runDeepDiveVoiceTurn({
      client: mockClient,
      id: 'old-pkt',
      consent: { microphone: true, languages: ['uz'] },
      lang: 'uz',
      wavBase64: 'AA==',
      hwnd: 0,
      profile: '',
      packet: {
        audio: 'AA==',
        format: 'ogg',
        vad_ms: 10,
        gate_ms: 5,
        encode_ms: 2,
        ended_age_ms: 15,
        trailing_trim_ms: 0,
      },
      onTranscript: (text) => {
        heard = text;
      },
    });
    expect(outcome.kind).toBe('submitted');
    expect(heard).toBe('thanks');
    expect(calls).toEqual([
      { op: 'voice_turn', id: 'old-pkt' },
      { op: 'status', id: undefined },
      { op: 'voice_turn', id: 'fresh-pkt' },
    ]);
  });

  it('commits 11s+ continuous DeepDive speech instead of discarding and renders mint cloud HUD states', async () => {
    let now = 50_000;
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => now);
    const origNav = globalThis.navigator;
    const origWin = (globalThis as any).window;
    let onAudio: ((ev: { inputBuffer: { getChannelData: (ch: number) => Float32Array } }) => void) | null = null;
    class FakeAudioCtx {
      sampleRate = 16000;
      state = 'running';
      destination = {};
      resume = vi.fn(async () => {});
      close = vi.fn(async () => {});
      createMediaStreamSource = () => ({ connect: () => {}, disconnect: () => {} });
      createAnalyser = () => ({ fftSize: 1024, connect: () => {}, disconnect: () => {} });
      createGain = () => ({ gain: { value: 0 }, connect: () => {}, disconnect: () => {} });
      createScriptProcessor = () => ({
        connect: () => {},
        disconnect: () => {},
        set onaudioprocess(fn: typeof onAudio) {
          onAudio = fn;
        },
        get onaudioprocess() {
          return onAudio;
        },
      });
    }
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: {
        mediaDevices: {
          getUserMedia: vi.fn(async () => ({
            getAudioTracks: () => [{ readyState: 'live', stop: vi.fn(), onended: null }],
            getTracks: () => [{ readyState: 'live', stop: vi.fn(), onended: null }],
          })),
        },
      },
    });
    (globalThis as any).window = { AudioContext: FakeAudioCtx };

    const commits: RecordedVoiceClip[] = [];
    const frame = (amp: number) => ({
      inputBuffer: {
        getChannelData: () => {
          const b = new Float32Array(2048);
          // A DC offset is stationary noise. Simulate a sustained voiced
          // syllable with a fundamental, harmonics and a moving envelope.
          for (let i = 0; i < b.length; i++) {
            const t = i / 16000;
            b[i] = amp * (0.8 + 0.2 * Math.sin(45 * t))
              * (Math.sin(960 * t) + 0.44 * Math.sin(2850 * t));
          }
          return b;
        },
      },
    });
    try {
      const ctrl = await startLiveVadCapture({
        oneTurn: false,
        localOnly: () => false,
        silenceThreshold: 0.01,
        minSpeechMs: 200,
        onSpeechCommit: (clip) => {
          commits.push(clip);
        },
      });
      for (let i = 0; i < 40; i += 1) {
        now += 400; // reaches 16s > 15s continuous DeepDive cap
        onAudio?.(frame(0.04));
      }
      expect(commits.length).toBeGreaterThanOrEqual(1);
      await ctrl.stop();
    } finally {
      nowSpy.mockRestore();
      Object.defineProperty(globalThis, 'navigator', { configurable: true, value: origNav });
      if (origWin === undefined) delete (globalThis as any).window;
      else (globalThis as any).window = origWin;
    }

    // Verify octave-doubled / short-command tolerance in voiceProfile
    const sample = (f0: number, amp: number) => {
      const out = new Float32Array(8000);
      for (let i = 0; i < out.length; i += 1) {
        out[i] = amp * Math.sin((2 * Math.PI * f0 * i) / 16000);
      }
      return out;
    };
    const prof = buildVoiceProfile(0.002, [extractVoiceFeatures(sample(130, 0.08))]);
    const shortCmd = { ...extractVoiceFeatures(sample(135, 0.05)), durationMs: 380 };
    expect(
      verifySpeakerAgainstProfile(shortCmd, prof, { durationMs: 380, strictness: 'strict' }).accepted,
    ).toBe(true);

    // Verify DeepDive mint cloud HUD states
    const collapsed = renderToStaticMarkup(
      React.createElement(
        I18nProvider,
        null,
        React.createElement(DeepDiveWindow, {
          initialState: { id: 'hud-1', phase: 'executing', orb_state: 'action' },
          initialExpanded: false,
        }),
      ),
    );
    expect(collapsed).toContain('#6BE5C0');
    expect(collapsed).toContain('#0A2220');
    expect(collapsed).toContain('data-testid="deepdive-orb-pill"');

    const overlayArrow = renderToStaticMarkup(
      React.createElement(DeepDiveOverlay, {
        viewport: { width: 1280, height: 720, scaleFactor: 1 },
        initialPayload: {
          id: 'ov-1',
          orb: true,
          orb_state: 'action',
          annotations: [{ kind: 'arrow', x: 200, y: 200, x2: 400, y2: 300, text: 'Open Display' }],
        },
      }),
    );
    expect(overlayArrow).toContain('#10B981');
    expect(overlayArrow).toContain('Open Display');
  });

  it('exposes client before /healthz polling and renders SettingsView immediately on fresh load when offline', () => {
    const appSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/App.tsx'), 'utf8');
    const bootIdx = appSrc.indexOf('const bootStudio = async () =>');
    const bootSlice = appSrc.slice(bootIdx, bootIdx + 800);
    const setClientIdx = bootSlice.indexOf('setClient(api)');
    const pollIdx = bootSlice.indexOf('for (let i = 0; i < 30; i++)');
    expect(setClientIdx).toBeGreaterThan(-1);
    expect(pollIdx).toBeGreaterThan(-1);
    expect(setClientIdx).toBeLessThan(pollIdx);
    expect(appSrc).toContain('data-testid="view-connecting-fallback"');

    const freshClient = new RuntimeApiClient({ baseUrl: 'http://127.0.0.1:43111', token: '' });
    const freshHtml = renderToStaticMarkup(
      React.createElement(
        I18nProvider,
        null,
        React.createElement(SettingsView, {
          client: freshClient,
          workspaceRoot: null,
          globalSystemPrompt: '',
          workspaceSystemPrompt: '',
          fontMode: 'sans',
          fontSize: '14px',
          reducedMotion: false,
          updateInfo: null,
          googleAuthStatus: null,
          cloudAccount: null,
          onOpenGoogleAuth: () => {},
          onRefreshCloudAccount: async () => {},
          onCloudAccountUpdated: () => {},
          onSavePrompt: async () => {},
          onChangeAppearance: async () => {},
        }),
      ),
    );
    expect(freshHtml).toContain('data-testid="settings-search-input"');
    expect(freshHtml).toContain('data-testid="settings-quota-card"');
    expect(freshHtml).toContain('data-testid="settings-theme-switcher"');
    expect(freshHtml).toContain('data-testid="settings-updates-card"');
    expect(freshHtml.length).toBeGreaterThan(2000);
  });
});

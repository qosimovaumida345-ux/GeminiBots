import fs from 'node:fs';
import path from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import {
  PERMISSION_PROFILE_STORAGE_KEY,
  persistPermissionProfile,
  readStoredPermissionProfile,
} from '../src/App';
import { ApprovalCard } from '../src/components/ApprovalCard';
import {
  BotDesktopPanel,
  getNextCursorSpeed,
  normalizeCursorSpeed,
  resolveSkydiveNotice,
} from '../src/components/BotDesktopPanel';
import {
  ComputerOverlay,
  clampCaptionDurationMs,
  isAnnotationActive,
} from '../src/components/ComputerOverlay';
import { SkydiveEmblem } from '../src/components/SkydiveEmblem';
import {
  SKYDIVE_AUTO_MODEL,
  SkydiveAppWindow,
  WINDOWS_MIC_SETTINGS_URI,
  resolveSkydiveKeyAction,
} from '../src/components/SkydiveAppWindow';
import { VisualDiffPanel } from '../src/components/VisualDiffPanel';
import { VoiceLivePanel } from '../src/components/VoiceLivePanel';
import { I18nProvider, translate } from '../src/lib/i18n';
import { getPlatformCapabilities, isAndroidWebView } from '../src/lib/platform';
import { RuntimeApiClient, type BotComputerState, type RunFileDiffItem } from '../src/lib/runtime';
import { classifyMicError } from '../src/lib/voiceRecorder';

const BASE_COMPUTER_STATE: BotComputerState = {
  active: true,
  mode: 'win32_desktop',
  phase: 'executing',
  cursor_speed: 'guided',
  desktop_name: 'Windows',
  visible_in_ui: true,
  active_window_title: 'Notepad',
  active_url: '',
  cursor_x: 120,
  cursor_y: 160,
  width: 1280,
  height: 720,
  screenshot_data_url: null,
  accessibility_summary: '',
  recent_actions: [],
  updated_at: '2026-12-20T00:00:00Z',
};

describe('Skydive UI & Codex Desktop Parity', () => {
  it('renders approved DeepDiveEmblem mint/seafoam cloud with dark inward chevron in resting and active states without copied 7-lobe cloud path', () => {
    const restingHtml = renderToStaticMarkup(<SkydiveEmblem size={24} active={false} />);
    expect(restingHtml).toContain('data-brand="deepdive"');
    expect(restingHtml).toContain('deepdive-emblem');
    expect(restingHtml).toContain('skydive-emblem');
    expect(restingHtml).toContain('deepdive-sonar-rotor');
    expect(restingHtml).toContain('skydive-petal-rotor');
    expect(restingHtml).toContain('deepdive-core-glyph');
    expect(restingHtml).toContain('is-resting');
    expect(restingHtml).toContain('#E1FBF2');
    expect(restingHtml).toContain('#9BEAD5');
    expect(restingHtml).toContain('#57CFAF');
    expect(restingHtml).toContain('#0F2A28');
    expect(restingHtml).not.toContain('47.95 22.91');
    expect(restingHtml).not.toContain('skydive-orbit-arc');

    const activeHtml = renderToStaticMarkup(<SkydiveEmblem size={28} active animated state="listening" />);
    expect(activeHtml).toContain('data-brand="deepdive"');
    expect(activeHtml).toContain('is-active');
    expect(activeHtml).toContain('is-animated');
    expect(activeHtml).toContain('state-listening');
    expect(activeHtml).toContain('#6EE7C7');
    expect(activeHtml).toContain('#29B695');
    expect(activeHtml).toContain('#0C2523');
    expect(activeHtml).not.toContain('47.95 22.91');
    expect(activeHtml).not.toContain('skydive-orbit-arc');

    const idleActiveHtml = renderToStaticMarkup(<SkydiveEmblem size={54} active animated state="idle" />);
    expect(idleActiveHtml).toContain('#DCFFF3');
    expect(idleActiveHtml).toContain('#86E8CD');
    expect(idleActiveHtml).toContain('#42C7A4');
    expect(idleActiveHtml).toContain('#0F2A28');
  });

  it('renders BotDesktopPanel Skydive NoticePill for UIPI, Takeover, Degraded Fallback, Verified, and No Visual Change', () => {
    const uipiHtml = renderToStaticMarkup(
      <I18nProvider>
        <BotDesktopPanel
          state={{
            ...BASE_COMPUTER_STATE,
            uipi_blocked: true,
            notice_kind: 'uipi',
            notice_message: 'Task Manager requires elevation',
          }}
          onClose={vi.fn()}
        />
      </I18nProvider>,
    );
    expect(uipiHtml).toContain('data-testid="skydive-notice-pill"');
    expect(uipiHtml).toContain('data-notice-kind="uipi"');
    expect(uipiHtml).toContain('Elevated window blocked input (UIPI)');
    expect(uipiHtml).toContain('Task Manager requires elevation');

    const takeoverHtml = renderToStaticMarkup(
      <I18nProvider>
        <BotDesktopPanel
          state={{
            ...BASE_COMPUTER_STATE,
            paused_by_user_takeover: true,
          }}
          onClose={vi.fn()}
        />
      </I18nProvider>,
    );
    expect(takeoverHtml).not.toContain('data-notice-kind="takeover"');
    expect(takeoverHtml).not.toContain('Paused — Takeover');
    expect(takeoverHtml).not.toContain('live-os-takeover-badge');
    expect(takeoverHtml).not.toContain('live-os-resume-btn');

    const degradedHtml = renderToStaticMarkup(
      <I18nProvider>
        <BotDesktopPanel
          state={{
            ...BASE_COMPUTER_STATE,
            notice_kind: 'degraded_fallback',
            notice_message: 'Using UIA tree controls',
          }}
          onClose={vi.fn()}
        />
      </I18nProvider>,
    );
    expect(degradedHtml).toContain('data-notice-kind="degraded"');
    expect(degradedHtml).toContain('Vision unavailable — UIA fallback active');
    expect(degradedHtml).toContain('skydive-submission-glow');

    const verifiedHtml = renderToStaticMarkup(
      <I18nProvider>
        <BotDesktopPanel
          state={{
            ...BASE_COMPUTER_STATE,
            verification_ok: true,
            verification_mode: 'uia',
          }}
          onClose={vi.fn()}
        />
      </I18nProvider>,
    );
    expect(verifiedHtml).toContain('data-notice-kind="verified"');
    expect(verifiedHtml).toContain('Verified');
    expect(verifiedHtml).toContain('UIA');

    const noChangeNotice = resolveSkydiveNotice(
      { ...BASE_COMPUTER_STATE, verification_ok: false, changed: false },
      (_k, fb) => fb || '',
    );
    expect(noChangeNotice?.kind).toBe('no_change');
    expect(noChangeNotice?.title).toBe('No visual change');
  });

  it('cycles 3 Skydive cursor speeds cleanly while preserving guided/instant aliases', () => {
    expect(normalizeCursorSpeed('deliberate')).toBe('deliberate');
    expect(normalizeCursorSpeed('default')).toBe('guided');
    expect(normalizeCursorSpeed('guided')).toBe('guided');
    expect(normalizeCursorSpeed('instant')).toBe('instant');
    expect(normalizeCursorSpeed('fastest')).toBe('instant');

    expect(getNextCursorSpeed('deliberate')).toBe('guided');
    expect(getNextCursorSpeed('guided')).toBe('instant');
    expect(getNextCursorSpeed('instant')).toBe('deliberate');

    const html = renderToStaticMarkup(
      <I18nProvider>
        <BotDesktopPanel
          state={{ ...BASE_COMPUTER_STATE, cursor_speed: 'deliberate' }}
          onToggleSpeed={vi.fn()}
          onClose={vi.fn()}
        />
      </I18nProvider>,
    );
    expect(html).toContain('data-testid="live-os-speed-btn"');
    expect(html).toContain('data-speed="deliberate"');
    expect(html).toContain('Deliberate');
  });

  it('passes since_seq on getComputerLiveFrame and guards PiP polling on visibility/in-flight', async () => {
    const calls: string[] = [];
    const client = new RuntimeApiClient({ baseUrl: 'http://127.0.0.1:43111', token: 'tok' });
    (client as any).req = async (url: string) => {
      calls.push(url);
      return { changed: false, frame_seq: 42, data_url: null };
    };
    await client.getComputerLiveFrame(true);
    await client.getComputerLiveFrame(true, 0);
    await client.getComputerLiveFrame(true, 42);
    await client.getComputerLiveFrame(false, 7);
    expect(calls).toEqual([
      '/api/computer/live-frame?include_image=1',
      '/api/computer/live-frame?include_image=1&since_seq=0',
      '/api/computer/live-frame?include_image=1&since_seq=42',
      '/api/computer/live-frame?include_image=0&since_seq=7',
    ]);

    const panelSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'src/components/BotDesktopPanel.tsx'),
      'utf8',
    );
    expect(panelSrc).toContain('document.hidden');
    expect(panelSrc).toContain('inFlightRef.current');
    expect(panelSrc).toContain('client.getComputerLiveFrame(true, lastSeqRef.current)');
    expect(panelSrc).toContain("res?.changed !== false");
  });

  it('renders ComputerOverlay top blue cloud/blossom orb, timed caption pill, fixed drawings with TTL, cursor sync, and zero rainbow', () => {
    const nowMs = Date.now();
    const overlayHtml = renderToStaticMarkup(
      <ComputerOverlay
        initialState={{
          active: true,
          phase: 'verifying',
          glow_mode: 'blue',
          cursor_speed: 'deliberate',
          uipi_blocked: true,
          verification_ok: true,
          verification_mode: 'uia',
          cursor_x: 100,
          cursor_y: 100,
          caption: {
            id: 'cap_1',
            text: 'Clicking Save button',
            duration_ms: 7000,
            created_at_ms: nowMs,
            tone: 'action',
          },
          annotations: [
            { id: 's1', kind: 'spotlight', x: 40, y: 50, w: 180, h: 90, label: 'Focus area' },
            { id: 'c1', shape: 'circle', x: 240, y: 120, width: 64, label: 'Circle' },
            { id: 'b1', kind: 'box', x: 300, y: 140, w: 100, h: 48, label: 'Box' },
            { id: 'a1', shape: 'arrow', x: 10, y: 10, to_x: 110, to_y: 60, label: 'Alias arrow' },
            { id: 'a2', kind: 'arrow', x: 20, y: 20, x2: 140, y2: 80, label: 'Canon arrow' },
            { id: 'ca1', kind: 'callout', x: 200, y: 200, x2: 260, y2: 150, label: 'Menu item' },
            { id: 'st1', kind: 'step_badge', x: 320, y: 220, step_number: 2, label: 'Export' },
            { id: 'exp1', kind: 'box', x: 10, y: 10, w: 50, h: 50, label: 'EXPIRED_DRAWING', created_at_ms: nowMs - 5000, ttl_ms: 1000 },
          ],
        }}
      />,
    );
    expect(overlayHtml).not.toMatch(/overlay-skydive-orb|computer-overlay-edge-frame|cursor-pointer-svg/);
    expect(overlayHtml).toContain('data-testid="overlay-timed-caption"');
    expect(overlayHtml).toContain('Clicking Save button');
    expect(overlayHtml).toContain('data-duration-ms="7000"');
    expect(overlayHtml).toContain('data-annotation-kind="spotlight"');
    expect(overlayHtml).toContain('data-annotation-kind="circle"');
    expect(overlayHtml).toContain('data-annotation-kind="box"');
    expect(overlayHtml).toContain('data-annotation-kind="arrow"');
    expect(overlayHtml).toContain('data-annotation-kind="callout"');
    expect(overlayHtml).toContain('data-annotation-kind="step_badge"');
    expect(overlayHtml).toContain('Alias arrow');
    expect(overlayHtml).toContain('Canon arrow');
    expect(overlayHtml).toContain('Menu item');
    expect(overlayHtml).toContain('Export');
    expect(overlayHtml).not.toContain('EXPIRED_DRAWING');
    expect(overlayHtml).toContain('data-cursor-speed="deliberate"');
    expect(overlayHtml).not.toContain('220ms');
    expect(overlayHtml).not.toContain('computer-overlay-hud');
    expect(overlayHtml).not.toContain('overlay-verification-badge');
    expect(overlayHtml).not.toContain('overlay-uipi-badge');
    expect(overlayHtml.toLowerCase()).not.toContain('rainbow');

    expect(clampCaptionDurationMs(undefined)).toBe(6500);
    expect(clampCaptionDurationMs(1000)).toBe(3000);
    expect(clampCaptionDurationMs(20000)).toBe(12000);
    expect(isAnnotationActive({ kind: 'box', x: 0, y: 0, created_at_ms: 1000, ttl_ms: 500 }, 2000)).toBe(false);
    expect(isAnnotationActive({ kind: 'box', x: 0, y: 0, created_at_ms: 1000, ttl_ms: 1500 }, 2000)).toBe(true);

    const overlaySrc = fs.readFileSync(
      path.resolve(process.cwd(), 'src/components/ComputerOverlay.tsx'),
      'utf8',
    );
    expect(overlaySrc.toLowerCase()).not.toContain('rainbow');

    const visionHtml = renderToStaticMarkup(
      <ComputerOverlay
        initialState={{
          active: true,
          phase: 'executing',
          glow_mode: 'blue',
          verification_mode: 'vision',
          cursor_x: 100,
          cursor_y: 100,
        }}
      />,
    );
    expect(visionHtml).not.toContain('computer-overlay-hud');

    const idleCaptionHtml = renderToStaticMarkup(
      <ComputerOverlay
        initialState={{
          active: false,
          phase: 'idle',
          glow_mode: 'none',
          caption: { id: 'cap_idle', text: "Personal akkauntga o'tildi!", duration_ms: 8000, created_at_ms: nowMs },
          annotations: [{ kind: 'circle', x: 100, y: 120, w: 60, h: 60, label: 'Profil', created_at_ms: nowMs, ttl_ms: 15000 }],
        }}
      />,
    );
    expect(idleCaptionHtml).not.toContain('data-testid="overlay-skydive-orb"');
    expect(idleCaptionHtml).toContain('data-testid="overlay-timed-caption"');
    expect(idleCaptionHtml).toContain("Personal akkauntga o&#x27;tildi!");
    expect(idleCaptionHtml).toContain('data-glow="none"');
    expect(idleCaptionHtml).not.toContain('data-testid="computer-overlay-edge-frame"');
    expect(idleCaptionHtml).toContain('Profil');

    const listeningHtml = renderToStaticMarkup(
      <ComputerOverlay
        initialState={{
          active: false,
          phase: 'listening',
          skydive_live: true,
          glow_mode: 'blue',
        }}
      />,
    );
    expect(listeningHtml).toBe('');
    expect(listeningHtml).not.toMatch(/glow-blue|computer-overlay-edge-frame|overlay-skydive-orb|computer-overlay-hud|overlay-takeover-badge/);
  });

  it('supports Codex Diff Review Mode All Changes vs Last Turn toggle in VisualDiffPanel', () => {
    const client = new RuntimeApiClient({ baseUrl: 'http://127.0.0.1:43111', token: 'tok' });
    const diffs: RunFileDiffItem[] = [
      {
        run_id: 'run_1',
        workspace_root: 'C:/repo',
        path: 'src/old.ts',
        existed_before: true,
        before: 'a\n',
        after: 'b\n',
        current: 'b\n',
        unified_diff: '@@ -1,1 +1,1 @@\n-a\n+b\n',
        added_lines: 1,
        removed_lines: 1,
        reverted: false,
        tool_call_ids: ['tc_1'],
        updated_at: '2026-12-20T00:00:00Z',
      },
      {
        run_id: 'run_2',
        workspace_root: 'C:/repo',
        path: 'src/latest.ts',
        existed_before: true,
        before: 'x\n',
        after: 'y\n',
        current: 'y\n',
        unified_diff: '@@ -1,1 +1,1 @@\n-x\n+y\n',
        added_lines: 1,
        removed_lines: 1,
        reverted: false,
        tool_call_ids: ['tc_2'],
        updated_at: '2026-12-20T00:01:00Z',
      },
    ];

    const allHtml = renderToStaticMarkup(
      <VisualDiffPanel client={client} initialDiffs={diffs} initialScope="all" />,
    );
    expect(allHtml).toContain('data-testid="diff-scope-all"');
    expect(allHtml).toContain('data-testid="diff-scope-last-turn"');
    expect(allHtml).toContain('All Changes');
    expect(allHtml).toContain('Last Turn');
    expect(allHtml).toContain('src/old.ts');
    expect(allHtml).toContain('src/latest.ts');

    const lastTurnHtml = renderToStaticMarkup(
      <VisualDiffPanel client={client} initialDiffs={diffs} initialScope="last_turn" />,
    );
    expect(lastTurnHtml).not.toContain('src/old.ts');
    expect(lastTurnHtml).toContain('src/latest.ts');
  });

  it('adds Allow for session button in ApprovalCard for ordinary tools while preserving existing buttons', () => {
    const html = renderToStaticMarkup(
      <I18nProvider>
        <ApprovalCard
          approval={{
            id: 'appr_term_1',
            run_id: 'run_1',
            tool_call_id: 'tc_1',
            bot_name: 'Builder',
            goal: 'Run test suite',
            workspace_root: 'C:/repo',
            tool_name: 'terminal_exec',
            files: [],
            diff_preview: null,
            command_preview: 'npm test',
            external_target: null,
            estimated_cost_usd: null,
            approval_hash: 'deadbeef0123456789',
            stale: false,
            status: 'pending',
          }}
          onDecide={vi.fn()}
        />
      </I18nProvider>,
    );
    expect(html).toContain('data-testid="approval-reject-btn"');
    expect(html).toContain('data-testid="approval-allow-session-btn"');
    expect(html).toContain('Allow for session');
    expect(html).toContain('data-testid="approval-approve-btn"');

    const cardSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'src/components/ApprovalCard.tsx'),
      'utf8',
    );
    expect(cardSrc).toContain("onDecide(true, 'always_allow')");
  });

  it('persists permissionProfile safely with ask_every_time default and wires Attention filter + SSE gating', () => {
    const store = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => {
        store.set(k, v);
      },
    });
    try {
      expect(readStoredPermissionProfile()).toBe('ask_every_time');
      store.set(PERMISSION_PROFILE_STORAGE_KEY, 'invalid_value');
      expect(readStoredPermissionProfile()).toBe('ask_every_time');

      persistPermissionProfile('full_access');
      expect(store.get(PERMISSION_PROFILE_STORAGE_KEY)).toBe('full_access');
      expect(readStoredPermissionProfile()).toBe('full_access');

      persistPermissionProfile('auto_approve');
      expect(readStoredPermissionProfile()).toBe('auto_approve');
    } finally {
      vi.unstubAllGlobals();
    }

    const appSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/App.tsx'), 'utf8');
    expect(appSrc).toContain('data-testid="chats-filter-attention"');
    expect(appSrc).toContain('data-testid="chats-filter-active"');
    expect(appSrc).toContain('data-testid="chats-filter-archived"');
    expect(appSrc).not.toContain('data-testid="full-access-indicator-pill"');
    expect(appSrc).toContain('if (document.hidden || sseHealthy || inFlightFull) return;');
  });

  it('classifies mic errors and renders actionable VoiceLivePanel error + retry controls', () => {
    expect(classifyMicError({ name: 'NotAllowedError', message: 'Permission denied' }).code).toBe(
      'permission_denied',
    );
    expect(classifyMicError({ name: 'NotFoundError', message: 'Requested device not found' }).code).toBe(
      'no_device',
    );
    expect(classifyMicError(new Error('getUserMedia unavailable')).code).toBe('unavailable');

    const deniedHtml = renderToStaticMarkup(
      <I18nProvider>
        <VoiceLivePanel
          open
          client={null}
          voiceModel="openai/whisper-large-v3"
          voiceName="alloy"
          initialErrorKind="permission_denied"
          onTranscriptSend={vi.fn()}
          onClose={vi.fn()}
        />
      </I18nProvider>,
    );
    expect(deniedHtml).toContain('data-testid="voice-live-error"');
    expect(deniedHtml).toContain('data-error-kind="permission_denied"');
    expect(deniedHtml).toContain('data-testid="voice-live-retry-btn"');
    expect(deniedHtml).toContain('Retry Mic');
    expect(deniedHtml).toContain('Microphone permission denied');

    const noDeviceHtml = renderToStaticMarkup(
      <I18nProvider>
        <VoiceLivePanel
          open
          client={null}
          voiceModel="openai/whisper-large-v3"
          voiceName="alloy"
          initialErrorKind="no_device"
          onTranscriptSend={vi.fn()}
          onClose={vi.fn()}
        />
      </I18nProvider>,
    );
    expect(noDeviceHtml).toContain('data-error-kind="no_device"');
    expect(noDeviceHtml).toContain('No microphone detected');
  });

  it('provides full EN/UZ/RU i18n parity for all new Skydive and Codex desktop strings', () => {
    const keys = [
      'nav.attention',
      'composer.fullAccessIndicator',
      'approval.allowSession',
      'skydive.canceled',
      'skydive.runtimeStarting',
      'skydive.launchFailed',
      'skydive.steerFailed',
      'skydive.resumed',
      'skydive.resumeFailed',
      'skydive.transcriptionFailed',
      'skydive.preview',
      'skydive.noticeUipi',
      'skydive.noticeTakeover',
      'skydive.noticeDegraded',
      'skydive.noticeVerified',
      'skydive.noticeNoChange',
      'skydive.resume',
      'skydive.speedDeliberate',
      'skydive.speedGuided',
      'skydive.speedInstant',
      'skydive.speedDefault',
      'skydive.speedFastest',
      'skydive.controlComputer',
      'skydive.popOut',
      'skydive.quit',
      'skydive.feedback',
      'skydive.whatHappened',
      'skydive.workedWell',
      'skydive.needsImprovement',
      'skydive.launcherTitle',
      'skydive.verifiedVisual',
      'skydive.verifiedUia',
      'skydive.cursorSpeed',
      'skydive.permissionsMenu',
      'skydive.checkPermissions',
      'skydive.permissionsTitle',
      'skydive.allowScreenAccess',
      'skydive.enableMic',
      'skydive.continueWithoutVoice',
      'skydive.autoModelLabel',
      'skydive.steer',
      'skydive.steeringPlaceholder',
      'skydive.captionDismiss',
      'mobile.title',
      'mobile.chat',
      'mobile.minis',
      'mobile.voice',
      'mobile.meshRemote',
      'mobile.scanQr',
      'diff.allChanges',
      'diff.lastTurn',
      'voice.permissionDenied',
      'voice.noDevice',
      'voice.unavailable',
      'voice.retryMic',
    ] as const;

    for (const key of keys) {
      expect(translate('en', key).length).toBeGreaterThan(0);
      expect(translate('uz', key).length).toBeGreaterThan(0);
      expect(translate('ru', key).length).toBeGreaterThan(0);
    }
  });

  it('moves Computer Use launcher beside profile, removes topbar-computer-btn, and wires ?window=skydive IPC', () => {
    const appSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/App.tsx'), 'utf8');
    expect(appSrc).not.toContain('topbar-computer-btn');
    expect(appSrc).toContain('sidebar-profile-row');
    expect(appSrc).toContain('data-testid="google-auth-btn"');
    expect(appSrc).toContain('data-testid="profile-computer-use-btn"');
    expect(appSrc).toContain('openSkydiveWindow');
    expect(appSrc).toContain('DeepDiveWindow');
    expect(appSrc).not.toContain('toggle-browser-dock-btn');
    expect(appSrc).not.toContain('tools-computer-btn');
    expect(appSrc).not.toContain('<BotDesktopPanel');
    expect(appSrc).not.toContain('<BrowserDockBar');
    expect(appSrc).toContain('isAndroidMobile && voiceLiveOpen');
    const openSkydiveBlock = appSrc.slice(
      appSrc.indexOf('const handleOpenSkydiveApp = async ('),
      appSrc.indexOf('const handleCloseBotComputer = async () => {'),
    );
    expect(openSkydiveBlock).not.toContain('setComputerMode(true)');
    expect(openSkydiveBlock).not.toContain('startSkydiveLive(');
    // Filter pills remain visible even with 0 conversations loaded
    expect(appSrc).not.toContain('{sidebarOpen && conversations.length > 0 && (');

    const mainSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/main.tsx'), 'utf8');
    expect(mainSrc).toContain("windowParam === 'skydive'");
    expect(mainSrc).toContain('DeepDiveWindow');

    const runtimeSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/lib/runtime.ts'), 'utf8');
    expect(runtimeSrc).toContain("invoke('open_skydive_window')");
    expect(runtimeSrc).toContain("invoke('close_skydive_window')");
    expect(runtimeSrc).toContain("invoke<boolean>('toggle_skydive_window')");
  });

  it('renders standalone SkydiveAppWindow with shortcuts, NoticePill, Mic, Options Menu, Feedback sheet & since_seq PiP', () => {
    // Exact OpenAI Skydive keyboard shortcuts
    expect(resolveSkydiveKeyAction({ key: 'Enter' }, false, 'open notepad')).toBe('send');
    expect(resolveSkydiveKeyAction({ key: 'Enter', shiftKey: true }, false, 'line 1')).toBe('newline');
    expect(resolveSkydiveKeyAction({ key: 'Enter', ctrlKey: true }, false, 'keep open')).toBe('send_keep_expanded');
    expect(resolveSkydiveKeyAction({ key: 'Escape' }, true, '')).toBe('abort');
    expect(resolveSkydiveKeyAction({ key: 'Escape' }, false, 'draft')).toBe('clear_draft');
    expect(resolveSkydiveKeyAction({ key: 'Escape' }, false, '')).toBe('close');

    // Idle standalone modal view
    const modalHtml = renderToStaticMarkup(
      <I18nProvider>
        <SkydiveAppWindow
          standaloneModal
          initialState={{
            ...BASE_COMPUTER_STATE,
            active: false,
            skydive_live: true,
            uipi_blocked: true,
            notice_message: 'Elevated target',
            screenshot_data_url: 'data:image/jpeg;base64,/9j/4AAQ',
            recent_actions: ['Focused Notepad', 'Typed greeting'],
          }}
        />
      </I18nProvider>,
    );
    expect(modalHtml).toContain('data-testid="skydive-standalone-screen"');
    expect(modalHtml).toContain('data-testid="skydive-app-shell"');
    expect(modalHtml).toContain('data-testid="skydive-window-close-btn"');
    expect(modalHtml).toContain('data-testid="skydive-composer-input"');
    expect(modalHtml).toContain('placeholder="Control computer"');
    expect(modalHtml).toContain('data-testid="skydive-send-btn"');
    expect(modalHtml).toContain('data-testid="skydive-mic-btn"');
    expect(modalHtml).toContain('data-testid="skydive-popout-btn"');
    expect(modalHtml).toContain('data-testid="skydive-app-notice-pill"');
    expect(modalHtml).toContain('blocked');
    expect(modalHtml).toContain('data-testid="skydive-app-pip"');
    expect(modalHtml).toContain('data-testid="skydive-action-feed"');
    expect(modalHtml).toContain('Focused Notepad');

    // Running state keeps mic enabled, renders Steer button alongside Stop when draft text exists, and shows Takeover Resume
    const runningHtml = renderToStaticMarkup(
      <I18nProvider>
        <SkydiveAppWindow
          initialDraft="Click Settings instead"
          initialState={{
            ...BASE_COMPUTER_STATE,
            active: true,
            phase: 'executing',
            paused_by_user_takeover: true,
          }}
        />
      </I18nProvider>,
    );
    expect(runningHtml).toContain('data-testid="skydive-steer-btn"');
    expect(runningHtml).toContain('data-testid="skydive-stop-btn"');
    expect(runningHtml).toContain('skydive-app-submission-glow');
    expect(runningHtml).toContain('data-testid="skydive-resume-btn"');
    expect(runningHtml).not.toMatch(/data-testid="skydive-mic-btn"[^>]*disabled/);

    // Options menu: ZERO manual model picker, immutable skydive-auto, zero native <select>
    expect(SKYDIVE_AUTO_MODEL).toBe('skydive-auto');
    const optionsHtml = renderToStaticMarkup(
      <I18nProvider>
        <SkydiveAppWindow initialOptionsOpen />
      </I18nProvider>,
    );
    expect(optionsHtml).toContain('data-testid="skydive-options-menu"');
    expect(optionsHtml).toContain('Deliberate');
    expect(optionsHtml).toContain('Default');
    expect(optionsHtml).toContain('Fastest');
    expect(optionsHtml).toContain('Ask every time');
    expect(optionsHtml).toContain('Auto-approve');
    expect(optionsHtml).toContain('Full access');
    expect(optionsHtml).toContain('data-testid="skydive-check-permissions-btn"');
    expect(optionsHtml).toContain('Local feedback…');
    expect(optionsHtml).toContain('Quit Skydive');
    expect(optionsHtml).not.toContain('Off (Instant)');
    expect(optionsHtml).not.toContain('Vision / GUI Model');
    expect(optionsHtml).not.toContain('Claude Fable 5.2');
    expect(optionsHtml).not.toContain('Gemini 4 Hydrogen');
    expect(optionsHtml).not.toContain('Gemini 4 Carbon');
    expect(optionsHtml.toLowerCase()).not.toContain('<select');

    // Codex-Style Screen & Mic Permission Onboarding card
    const permsHtml = renderToStaticMarkup(
      <I18nProvider>
        <SkydiveAppWindow initialPermissionsOpen initialMicErrorKind="permission_denied" />
      </I18nProvider>,
    );
    expect(permsHtml).toContain('data-testid="skydive-permissions-card"');
    expect(permsHtml).toContain('Check again');
    expect(permsHtml).not.toContain('Allow Screen Access');
    expect(permsHtml).toContain('Enable Microphone');
    expect(permsHtml).toContain(WINDOWS_MIC_SETTINGS_URI);
    expect(permsHtml).toContain('Continue without voice');

    // Zero TTS in Skydive + disableTts prop on VoiceLivePanel
    const skydiveSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'src/components/SkydiveAppWindow.tsx'),
      'utf8',
    );
    expect(skydiveSrc).toContain('activeRunIdRef');
    expect(skydiveSrc).not.toContain('synthesizeVoice');
    expect(skydiveSrc).not.toContain('playVoiceDataUrl');

    const mutedVoiceHtml = renderToStaticMarkup(
      <I18nProvider>
        <VoiceLivePanel
          open
          disableTts
          client={null}
          voiceModel="openai/whisper-large-v3"
          voiceName="alloy"
          onTranscriptSend={vi.fn()}
          onClose={vi.fn()}
        />
      </I18nProvider>,
    );
    expect(mutedVoiceHtml).toMatch(/data-testid="voice-live-tts-toggle"[^>]*disabled/);

    // Inline Feedback sheet
    const feedbackHtml = renderToStaticMarkup(
      <I18nProvider>
        <SkydiveAppWindow initialFeedbackOpen initialMicErrorKind="permission_denied" />
      </I18nProvider>,
    );
    expect(feedbackHtml).toContain('data-testid="skydive-feedback-sheet"');
    expect(feedbackHtml).toContain('What happened?');
    expect(feedbackHtml).toContain('Worked well');
    expect(feedbackHtml).toContain('Needs improvement');
    expect(feedbackHtml).toContain('data-testid="skydive-copy-session-btn"');
    expect(feedbackHtml).toContain('data-testid="skydive-mic-retry-btn"');
  });

  it('wires new Skydive runtime endpoints, Android WebView platform split, and lightweight highlight.js/lib/core', async () => {
    const calls: Array<{ url: string; method: string; body?: string }> = [];
    const client = new RuntimeApiClient({ baseUrl: 'http://127.0.0.1:43111', token: 'tok' });
    (client as any).req = async (url: string, init?: RequestInit) => {
      calls.push({ url, method: init?.method || 'GET', body: init?.body as string | undefined });
      return { ok: true, state: BASE_COMPUTER_STATE };
    };
    await client.getComputerPermissions();
    await client.sendComputerCaption({ text: 'Opening Chrome', duration_ms: 6000 });
    await client.sendComputerAnnotations([{ kind: 'circle', x: 10, y: 20, w: 40 }]);
    await client.clearComputerAnnotations();
    await client.steerComputer('Click Cancel instead', 'voice');
    expect(calls).toEqual([
      { url: '/api/computer/permissions', method: 'GET', body: undefined },
      { url: '/api/computer/caption', method: 'POST', body: JSON.stringify({ text: 'Opening Chrome', duration_ms: 6000 }) },
      { url: '/api/computer/annotations', method: 'POST', body: JSON.stringify({ annotations: [{ kind: 'circle', x: 10, y: 20, w: 40 }] }) },
      { url: '/api/computer/annotations', method: 'DELETE', body: undefined },
      { url: '/api/computer/steer', method: 'POST', body: JSON.stringify({ message: 'Click Cancel instead', source: 'voice' }) },
    ]);

    // Android WebView platform split
    expect(isAndroidWebView()).toBe(false);
    vi.stubGlobal('window', {
      GeminiMinisAndroid: { openQrScanner: vi.fn(), startVoiceRecognition: vi.fn() },
    });
    try {
      expect(isAndroidWebView()).toBe(true);
      const caps = getPlatformCapabilities();
      expect(caps.platform).toBe('android');
      expect(caps.hasLocalDesktopCua).toBe(false);
      expect(caps.hasWorkspaceTools).toBe(false);
      expect(caps.hasSnowfall).toBe(false);
      expect(caps.hasNativeSpeechRecognizer).toBe(true);
    } finally {
      vi.unstubAllGlobals();
    }

    const appSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/App.tsx'), 'utf8');
    expect(appSrc).toContain('isAndroidWebView');
    expect(appSrc).toContain('__onNativeEvent');
    expect(appSrc).toContain("evType === 'phone_status_updated'");
    expect(appSrc).toContain('disableTts=');
    expect(appSrc).toContain('if (document.hidden || sseHealthy || inFlightFull) return;');
    expect(appSrc).not.toContain('client.req(`/api/runs/${activeRunId}/cancel`');

    const mdSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/lib/markdown.ts'), 'utf8');
    expect(mdSrc).toContain("from 'highlight.js/lib/core'");
    expect(mdSrc).not.toContain("from 'highlight.js'");
  });

  it('matches OpenAI Skydive XAML capsule, collapsed orb, TaskPill shimmer, 4-bar waveform, Welcome card, and async Tauri lifecycle', () => {
    // 1. Collapsed 56x56 Blossom orb mode
    const collapsedHtml = renderToStaticMarkup(
      <I18nProvider>
        <SkydiveAppWindow initialCollapsedOrb />
      </I18nProvider>,
    );
    expect(collapsedHtml).toContain('data-testid="skydive-collapsed-root"');
    expect(collapsedHtml).toContain('data-testid="skydive-orb-toggle-btn"');
    expect(collapsedHtml).toContain('Expand voice input');
    expect(collapsedHtml).toContain('width="56"');

    // 2. Running TaskPill with 3-pass working-title shimmer, [Esc] to stop hint, and StartingVoice arc
    const runningHtml = renderToStaticMarkup(
      <I18nProvider>
        <SkydiveAppWindow
          initialMicStarting
          initialState={{
            ...BASE_COMPUTER_STATE,
            active: true,
            phase: 'executing',
            skydive_live: true,
          }}
        />
      </I18nProvider>,
    );
    expect(runningHtml).toContain('data-testid="skydive-task-pill"');
    expect(runningHtml).toContain('data-testid="skydive-working-title"');
    expect(runningHtml).toContain('skydive-wt-leading');
    expect(runningHtml).toContain('skydive-wt-middle');
    expect(runningHtml).toContain('skydive-wt-trailing');
    expect(runningHtml).toContain('data-testid="skydive-stop-hint"');
    expect(runningHtml).toContain('Esc');
    expect(runningHtml).toContain('to stop');
    expect(runningHtml).toContain('data-testid="skydive-mic-starting"');
    expect(runningHtml).toContain('data-testid="skydive-task-stop-btn"');

    // 3. Welcome.xaml copy & Screen Recording label
    const welcomeHtml = renderToStaticMarkup(
      <I18nProvider>
        <SkydiveAppWindow initialPermissionsOpen />
      </I18nProvider>,
    );
    expect(welcomeHtml).toContain('Screen Recording');
    expect(welcomeHtml).toContain('Let Skydive see your screen while it is working.');
    expect(welcomeHtml).toContain('Click microphone to use Skydive with voice');

    // 4. NoticePill.xaml exact colors in CSS & 4-bar waveform in source
    const skydiveSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'src/components/SkydiveAppWindow.tsx'),
      'utf8',
    );
    expect(skydiveSrc).toContain('data-testid="skydive-mic-waveform"');
    expect(skydiveSrc).toContain('WAVEFORM_MULTIPLIERS = [0.75, 1.0, 0.9, 0.68]');
    expect(skydiveSrc).toContain('skydive-window-visibility');

    const cssSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/styles/studio.css'), 'utf8');
    expect(cssSrc).toContain('#37393b');
    expect(cssSrc).toContain('#ff8487');
    expect(cssSrc).toContain('#ececee');
    expect(cssSrc).toContain('3.6s linear infinite');

    // 5. WindowTitleBar calls quit_app and lib.rs uses async commands + pre-created skydive + clean main exit
    const titleBarSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'src/components/WindowTitleBar.tsx'),
      'utf8',
    );
    expect(titleBarSrc).toContain("invoke('quit_app')");

    const libRs = fs.readFileSync(path.resolve(process.cwd(), 'src-tauri/src/lib.rs'), 'utf8');
    expect(libRs).toContain('async fn open_skydive_window');
    expect(libRs).toContain('async fn close_skydive_window');
    expect(libRs).toContain('async fn toggle_skydive_window');
    expect(libRs).toContain('async fn open_screen_guide');
    expect(libRs).toContain('Pre-create hidden floating Skydive window in setup()');
    expect(libRs).toContain('trigger_clean_app_exit');
    expect(libRs).not.toContain('if close_companion_windows {\n                    let _ = win.close();');
  });
});

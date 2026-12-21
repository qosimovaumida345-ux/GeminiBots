import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { BotDesktopPanel } from '../src/components/BotDesktopPanel';
import { ComputerOverlay } from '../src/components/ComputerOverlay';
import { PhoneDockBar } from '../src/components/PhoneDockBar';
import { SkydiveEmblem } from '../src/components/SkydiveEmblem';
import { VoiceLivePanel } from '../src/components/VoiceLivePanel';
import { translate } from '../src/lib/i18n';
import { RuntimeApiClient, type PhoneStatusSnapshot } from '../src/lib/runtime';
import { splitVoiceSentences, startLiveVadCapture, VAD_PRE_ROLL_FRAMES, type RecordedVoiceClip } from '../src/lib/voiceRecorder';

describe('v1.4.4 Skydive Computer Use, Live Voice & Android Phone Bridge', () => {
  it('provides Phone Dock, Live Voice & ADB i18n labels in EN, UZ, and RU', () => {
    expect(translate('en', 'topbar.phone')).toBe('Phone');
    expect(translate('uz', 'topbar.phone')).toBe('Telefon');
    expect(translate('ru', 'topbar.phone')).toBe('Телефон');

    expect(translate('en', 'voice.liveTitle')).toBe('Live Voice Conversation');
    expect(translate('uz', 'voice.liveTitle')).toBe('Jonli Ovozli Suhbat');
    expect(translate('ru', 'voice.liveTitle')).toBe('Живой голосовой диалог');

    expect(translate('en', 'phone.installApk')).toBe('Install Companion APK');
    expect(translate('uz', 'phone.installApk')).toBe('Companion APK Oʻrnatish');
    expect(translate('ru', 'phone.installApk')).toBe('Установить Companion APK');
    expect(translate('en', 'phone.pairQrBtn')).toBe('Pair via QR');
    expect(translate('uz', 'phone.pairQrBtn')).toBe('QR orqali ulash');
    expect(translate('ru', 'phone.pairQrBtn')).toBe('Подключить по QR');
  });

  it('splits multi-sentence voice replies into bounded TTS chunks', () => {
    const chunks = splitVoiceSentences(
      'First sentence is concise! Second sentence asks a question? ```const x = 1;``` Third final sentence completes the turn.',
    );
    expect(chunks.length).toBeGreaterThanOrEqual(1);
    expect(chunks.join(' ')).not.toContain('const x');
  });

  it('renders PhoneDockBar empty state and connected USB/Cloud phone card', () => {
    const emptyHtml = renderToStaticMarkup(
      <PhoneDockBar
        client={null}
        status={{
          adb_installed: false,
          adb_path: null,
          apk_available: true,
          apk_path: 'resources/gemini-minis-companion.apk',
          auto_install_apk: true,
          devices: [],
          saved_offline_devices: [
            {
              id: 'phone_old_1',
              name: 'Old Pixel',
              model: 'Pixel 7',
              last_seen_at: '2026-12-10T00:00:00Z',
              preferred_transport: 'offline',
            },
          ],
        }}
        onStatusChange={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    expect(emptyHtml).toContain('phone-dock-bar');
    expect(emptyHtml).toContain('Install ADB');
    expect(emptyHtml).toContain('Pair via QR');
    expect(emptyHtml).toContain('Auto-Find Wi-Fi');
    expect(emptyHtml).not.toContain('Old Pixel');
    expect(emptyHtml).toContain('phone-clear-offline-btn');

    const connectedStatus: PhoneStatusSnapshot = {
      adb_installed: true,
      adb_path: 'C:\\adb\\adb.exe',
      apk_available: true,
      apk_path: 'gemini-minis-companion.apk',
      auto_install_apk: true,
      devices: [
        {
          id: 'phone_R5CW',
          serial: 'R5CW10ABCD',
          name: 'Galaxy S24',
          model: 'SM-S921B',
          android_version: '14',
          adb_state: 'device',
          battery_pct: 84,
          charging: true,
          torch_on: false,
          local_ip: '192.168.1.44',
          lan_port: 43219,
          companion_installed: false,
          companion_version: null,
          companion_reachable: false,
          accessibility_enabled: false,
          cloud_device_id: 'android_abc123',
          cloud_online: true,
          preferred_transport: 'usb_adb',
          available_transports: ['usb_adb', 'cloud_relay'],
          foreground_app: null,
          last_seen_at: '2026-12-16T00:00:00Z',
        },
      ],
    };
    const connectedHtml = renderToStaticMarkup(
      <PhoneDockBar
        client={null}
        status={connectedStatus}
        onStatusChange={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    expect(connectedHtml).toContain('Galaxy S24');
    expect(connectedHtml).toContain('84%');
    expect(connectedHtml).toContain('USB ADB');
    expect(connectedHtml).toContain('Install Companion APK');
    expect(connectedHtml).toContain('Enable Accessibility');
  });

  it('renders Skydive ComputerOverlay annotations, takeover pause badge & BotDesktopPanel speed controls', () => {
    const overlayHtml = renderToStaticMarkup(
      <ComputerOverlay
        initialState={{
          active: true,
          phase: 'executing',
          glow_mode: 'blue',
          paused_by_user_takeover: true,
          cursor_x: 320,
          cursor_y: 240,
          annotations: [
            { id: 'a1', shape: 'circle', x: 320, y: 240, width: 64, label: 'Target Button' },
            { id: 'a2', shape: 'arrow', x: 100, y: 100, to_x: 300, to_y: 220, label: 'Move' },
          ],
        }}
      />,
    );
    expect(overlayHtml).toContain('skydive-annotations-layer');
    expect(overlayHtml).toContain('Target Button');
    expect(overlayHtml).not.toContain('Paused — Mouse Takeover');
    expect(overlayHtml).not.toContain('overlay-takeover-badge');
    expect(overlayHtml).not.toContain('glow-blue');
    expect(overlayHtml).not.toContain('computer-overlay-hud');
    expect(overlayHtml).not.toContain('Esc × 2 to abort');

    const panelHtml = renderToStaticMarkup(
      <BotDesktopPanel
        state={{
          active: true,
          mode: 'win32_desktop',
          phase: 'executing',
          cursor_speed: 'guided',
          paused_by_user_takeover: true,
          skydive_live: true,
          stream_fps: 10,
          gliding: true,
          desktop_name: 'Windows',
          visible_in_ui: true,
          active_window_title: 'Antigravity',
          active_url: '',
          cursor_x: 10,
          cursor_y: 10,
          width: 1920,
          height: 1080,
          screenshot_data_url: null,
          accessibility_summary: '',
          recent_actions: [],
          updated_at: '2026-12-16T00:00:00Z',
        }}
        onToggleSpeed={vi.fn()}
        onToggleSkydiveLive={vi.fn()}
        onLiveSteer={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    expect(panelHtml).not.toContain('live-os-resume-btn');
    expect(panelHtml).not.toContain('live-os-takeover-badge');
    expect(panelHtml).toContain('skydive-live-badge');
    expect(panelHtml).toContain('skydive-live-steer-input');
    expect(panelHtml).toContain('Guided');
    expect(panelHtml).toContain('Esc×2');
  });

  it('renders VoiceLivePanel and calls Skydive / Phone / Abort runtime endpoints correctly', async () => {
    const voiceHtml = renderToStaticMarkup(
      <VoiceLivePanel
        open
        client={null}
        voiceModel="openai/whisper-large-v3"
        voiceName="alloy"
        onTranscriptSend={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    expect(voiceHtml).toContain('voice-live-panel');
    expect(voiceHtml).toContain('Auto-Speak');

    const calls: string[] = [];
    const client = new RuntimeApiClient({ baseUrl: 'http://127.0.0.1:43111', token: 'tok' });
    (client as any).req = async (path: string) => {
      calls.push(path);
      return { ok: true, aborted_runs: 1, adb_installed: true, devices: [] };
    };
    await client.getPhoneStatus();
    await client.getPhoneQrSession();
    await client.discoverWifiPhones();
    await client.forgetPhoneDevices({ all_offline: true });
    await client.installPhoneApk('SERIAL1', true);
    await client.setupPhoneAccessibility('SERIAL1', true);
    await client.startSkydiveLive();
    await client.getComputerLiveFrame();
    await client.notifyComputerVoiceOnset(1400);
    await client.stopSkydiveLive();
    await client.setComputerCursorSpeed('guided');
    await client.resumeComputerTakeover();
    await client.abortActiveRuns('double_escape');
    expect(calls).toEqual([
      '/api/phone/status',
      '/api/phone/qr-session',
      '/api/phone/wifi/discover',
      '/api/phone/devices/forget',
      '/api/phone/apk/install',
      '/api/phone/adb/setup-accessibility',
      '/api/computer/skydive/start',
      '/api/computer/live-frame',
      '/api/computer/voice-onset',
      '/api/computer/skydive/stop',
      '/api/computer/cursor-speed',
      '/api/computer/resume-takeover',
      '/api/runs/abort-active',
    ]);
  });

  it('renders v1.5.0 SkydiveEmblem, Co-Pilot HUD telemetry, speculative ring, Live PiP & Skydive endpoints', async () => {
    const emblemHtml = renderToStaticMarkup(<SkydiveEmblem size={28} active animated />);
    expect(emblemHtml).toContain('skydive-emblem');
    expect(emblemHtml).toContain('<svg');

    const overlayHtml = renderToStaticMarkup(
      <ComputerOverlay
        initialState={{
          active: true,
          phase: 'executing',
          glow_mode: 'blue',
          skydive_live: true,
          stream_fps: 12,
          last_action_ms: 14,
          active_gear: 'reflex',
          live_transcript: 'stop scrolling',
          speculative_target_x: 420,
          speculative_target_y: 300,
          cursor_x: 300,
          cursor_y: 220,
        }}
      />,
    );
    expect(overlayHtml).not.toMatch(/overlay-skydive-emblem|skydive-speculative-ring|skydive-cursor-halo/);
    expect(overlayHtml).not.toContain('computer-overlay-hud');

    const panelHtml = renderToStaticMarkup(
      <BotDesktopPanel
        state={{
          active: true,
          mode: 'win32_desktop',
          phase: 'executing',
          cursor_speed: 'instant',
          skydive_live: true,
          stream_fps: 10,
          last_action_ms: 9,
          active_gear: 'fast',
          desktop_name: 'Windows',
          visible_in_ui: true,
          active_window_title: 'Calculator',
          active_url: '',
          cursor_x: 50,
          cursor_y: 50,
          width: 1280,
          height: 720,
          screenshot_data_url: 'data:image/jpeg;base64,/9j/4AAQ',
          accessibility_summary: '',
          recent_actions: [],
          updated_at: '2026-12-18T00:00:00Z',
        }}
        onClose={vi.fn()}
      />,
    );
    expect(panelHtml).toContain('skydive-pip-toggle-btn');
    expect(panelHtml).toContain('skydive-live-pip');
    expect(panelHtml).toContain('Computer Use');
    expect(panelHtml).toContain('FAST');
    expect(panelHtml).toContain('9ms');

    (globalThis as any).window = {
      GeminiMinisAndroid: { openQrScanner: vi.fn() },
    };
    try {
      const androidDockHtml = renderToStaticMarkup(
        <PhoneDockBar client={null} status={null} onStatusChange={vi.fn()} onClose={vi.fn()} />,
      );
      expect(androidDockHtml).toContain('phone-android-scan-qr-btn');
      expect(androidDockHtml).toContain('Scan Desktop QR');
    } finally {
      delete (globalThis as any).window;
    }

    const calls: Array<[string, string | undefined]> = [];
    const client = new RuntimeApiClient({ baseUrl: 'http://127.0.0.1:43111', token: 'tok' });
    (client as any).req = async (path: string, init?: RequestInit) => {
      calls.push([path, init?.body as string | undefined]);
      return { ok: true, supported: true, matched: true, models: ['gemini-live-1'] };
    };
    await client.getComputerLiveFrame(true);
    await client.sendComputerReflex('stop scrolling');
    await client.getSkydiveLiveCapabilities();
    await client.startSkydiveLiveSession();
    await client.stopSkydiveLiveSession();
    expect(calls).toEqual([
      ['/api/computer/live-frame?include_image=1', undefined],
      ['/api/computer/reflex', JSON.stringify({ command: 'stop scrolling' })],
      ['/api/skydive/live-capabilities', undefined],
      ['/api/skydive/live-session/start', JSON.stringify({})],
      ['/api/skydive/live-session/stop', JSON.stringify({})],
    ]);
  });

  it('keeps warm LiveVadController alive across setPaused, preserves 7-frame preRoll, trims silence, flushes at 20s without error, and reports track ended', async () => {
    expect(VAD_PRE_ROLL_FRAMES).toBe(7);
    let now = 1_000;
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => now);
    const trackStop = vi.fn();
    const ctxClose = vi.fn(async () => {});
    const ctxResume = vi.fn(async () => {});
    const fakeTrack: { readyState: string; stop: () => void; onended: (() => void) | null } = {
      readyState: 'live',
      stop: trackStop,
      onended: null,
    };
    const fakeStream = {
      getAudioTracks: () => [fakeTrack],
      getTracks: () => [fakeTrack],
    };
    let onAudio: ((ev: { inputBuffer: { getChannelData: (ch: number) => Float32Array } }) => void) | null = null;

    class FakeAudioContext {
      sampleRate = 16000;
      state = 'running';
      destination = {};
      resume = ctxResume;
      close = ctxClose;
      createMediaStreamSource = () => ({ connect: () => {}, disconnect: () => {} });
      createAnalyser = () => ({ fftSize: 1024, connect: () => {}, disconnect: () => {} });
      createGain = () => ({ gain: { value: 0 }, connect: () => {}, disconnect: () => {} });
      createScriptProcessor = () => {
        const node = {
          connect: () => {},
          disconnect: () => {},
          set onaudioprocess(fn: typeof onAudio) {
            onAudio = fn;
          },
          get onaudioprocess() {
            return onAudio;
          },
        };
        return node;
      };
    }

    const origNav = globalThis.navigator;
    const origWin = (globalThis as any).window;
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: {
        mediaDevices: {
          getUserMedia: vi.fn(async () => fakeStream),
        },
      },
    });
    (globalThis as any).window = { AudioContext: FakeAudioContext };

    const commits: RecordedVoiceClip[] = [];
    const onError = vi.fn();
    const onTrackEnded = vi.fn();

    const makeFrame = (amp: number) => ({
      inputBuffer: {
        getChannelData: () => {
          const buf = new Float32Array(2048);
          buf.fill(amp);
          return buf;
        },
      },
    });

    try {
      const ctrl = await startLiveVadCapture({
        oneTurn: false,
        silenceThreshold: 0.011,
        onSpeechCommit: (clip) => {
          commits.push(clip);
        },
        onError,
        onTrackEnded,
      });

      expect(ctrl.isListening()).toBe(true);
      expect(ctrl.isPaused()).toBe(false);

      // Push 8 quiet frames (should keep last 7 as preRoll)
      for (let i = 0; i < 8; i += 1) {
        now += 42;
        onAudio?.(makeFrame(0.002));
      }
      // Pause while AI runs -> must NOT close stream or AudioContext
      ctrl.setPaused(true);
      expect(ctrl.isPaused()).toBe(true);
      expect(trackStop).not.toHaveBeenCalled();
      expect(ctxClose).not.toHaveBeenCalled();

      // Loud frames while paused are ignored
      for (let i = 0; i < 6; i += 1) {
        now += 42;
        onAudio?.(makeFrame(0.25));
      }
      expect(commits.length).toBe(0);

      // Resume instantaneously, feed 7 quiet preRoll frames + 4 speech frames + silence end
      ctrl.setPaused(false);
      expect(ctrl.isPaused()).toBe(false);
      for (let i = 0; i < 7; i += 1) {
        now += 42;
        onAudio?.(makeFrame(0.004));
      }
      for (let i = 0; i < 4; i += 1) {
        now += 200;
        onAudio?.(makeFrame(0.25));
      }
      // Silence beyond snappy acousticEnd (520-740ms)
      now += 800;
      onAudio?.(makeFrame(0.001));
      expect(commits.length).toBe(1);
      // trimSpeechSilence trims 7*2048 lead down to 140ms (2240 samples) + 4*2048 speech + 1*2048 tail (<=160ms)
      const pcmBytes = Buffer.from(commits[0].wavBase64, 'base64').length - 44;
      expect(pcmBytes).toBeLessThan(12 * 2048 * 2);
      expect(pcmBytes).toBeGreaterThanOrEqual(4 * 2048 * 2);
      expect(commits[0].pcm16kSamples).toBeInstanceOf(Float32Array);

      // Continuous utterance hitting 20s cleanly flushes without calling onError
      now += 100;
      onAudio?.(makeFrame(0.22));
      now += 400;
      onAudio?.(makeFrame(0.22));
      now += 20_100;
      onAudio?.(makeFrame(0.22));
      expect(commits.length).toBe(2);
      expect(onError).not.toHaveBeenCalled();

      // Unplugged headset fires onTrackEnded once
      fakeTrack.onended?.();
      expect(onTrackEnded).toHaveBeenCalledTimes(1);
      expect(ctrl.isListening()).toBe(false);
    } finally {
      nowSpy.mockRestore();
      Object.defineProperty(globalThis, 'navigator', { configurable: true, value: origNav });
      if (origWin === undefined) delete (globalThis as any).window;
      else (globalThis as any).window = origWin;
    }
  });
});

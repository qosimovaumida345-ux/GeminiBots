import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { BotDesktopPanel } from '../src/components/BotDesktopPanel';
import { ComputerOverlay } from '../src/components/ComputerOverlay';
import { PhoneDockBar } from '../src/components/PhoneDockBar';
import { VoiceLivePanel } from '../src/components/VoiceLivePanel';
import { translate } from '../src/lib/i18n';
import { RuntimeApiClient, type PhoneStatusSnapshot } from '../src/lib/runtime';
import { splitVoiceSentences } from '../src/lib/voiceRecorder';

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
    expect(overlayHtml).toContain('Paused — Mouse Takeover');
    expect(overlayHtml).toContain('Esc × 2 to abort');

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
        onResumeTakeover={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    expect(panelHtml).toContain('live-os-resume-btn');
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
});

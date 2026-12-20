import { describe, expect, it } from 'vitest';
import {
  acousticEnd,
  activePhase,
  canSubmit,
  isFreshClickPulse,
  isNoiseTranscript,
  resolveOrbState,
  resolveOrbStatusLabel,
  reviewSpeech,
  sanitizeDeepDiveDisplayText,
} from '../src/lib/deepDive';
import { readFileSync } from 'node:fs';

describe('DeepDive final turn boundary', () => {
  it('uses snappy acoustic boundaries (850ms normal / 1100ms short or paused)', () => {
    expect(acousticEnd(980, false, 0)).toBe(850);
    expect(acousticEnd(400, false, 0)).toBe(1100);
    expect(acousticEnd(900, true, 0)).toBe(1100);
    expect(acousticEnd(1600, false, 1)).toBe(1100);
  });

  it('rejects noise/filler transcripts while keeping short real commands', () => {
    for (const noise of ['', '   ', '[noise]', '[music]', '[inaudible]', '[silence]', '[Noise] [silence]', '...', '?!—', 'uh', 'um', 'e', 'ee…', 'э']) {
      expect(isNoiseTranscript(noise)).toBe(true);
    }
    for (const real of ['Robloxni och', 'Salom', 'ha', "yo'q", 'stop', 'och', "to'xta"]) {
      expect(isNoiseTranscript(real)).toBe(false);
    }
  });

  it('sanitizes raw JSON, fenced tool blocks, think tags, and tool_call blocks cleanly', () => {
    const robloxSample = [
      '```json',
      '{',
      '  "thought": "The user wants to open Roblox on their Windows PC and launch a game.",',
      '  "action": "navigate",',
      '  "target": "https://www.roblox.com/home"',
      '}',
      '```',
    ].join('\n');
    expect(sanitizeDeepDiveDisplayText(robloxSample)).toBe('');

    const mixed = [
      '<think>internal reasoning about coordinates</think>',
      '<tool_call>{"action":"click","x":500,"y":300}</tool_call>',
      'Roblox ochilyapti.',
      '{"thought":"done","action":"click","args":{"x":12,"y":34}}',
    ].join('\n');
    expect(sanitizeDeepDiveDisplayText(mixed)).toBe('Roblox ochilyapti.');

    expect(sanitizeDeepDiveDisplayText('Oddiy matn {a, b} saqlanadi.')).toBe(
      'Oddiy matn {a, b} saqlanadi.',
    );
    expect(sanitizeDeepDiveDisplayText('```json\n{"thought":"partial')).toBe('');
  });

  it('resolves crisp orb status labels and hides pill when idle or terminal', () => {
    expect(resolveOrbStatusLabel('idle', 'ready')).toBe('');
    expect(resolveOrbStatusLabel('idle', 'done', '', 'Working')).toBe('');
    expect(resolveOrbStatusLabel('listening', 'ready', 'listening')).toBe('Listening');
    expect(resolveOrbStatusLabel('model', 'ready', 'audio')).toBe('Thinking');
    expect(resolveOrbStatusLabel('model', 'thinking')).toBe('Thinking');
    expect(resolveOrbStatusLabel('action', 'executing')).toBe('Working');
    expect(resolveOrbStatusLabel('action', 'approval')).toBe('Approval');
    expect(resolveOrbStatusLabel('idle', '', '', 'Working')).toBe('Working');
  });

  it.each(['Roblox', 'Telegram', 'Robloxni …', 'och va', 'Robloxni ee…', 'open the app and', 'открой и'])(
    'holds unfinished speech %s',
    (t) => {
      expect(reviewSpeech(t)).toBe('continue');
      expect(canSubmit(t, reviewSpeech(t), false)).toBe(false);
    },
  );

  it.each(['[overlap] Robloxni och', 'Speaker 1: Robloxni och', '[music]', '[inaudible] send', '[crosstalk] open'])(
    'rejects unclear transcripts %s',
    (t) => expect(reviewSpeech(t)).toBe('repeat'),
  );

  it.each(['Telegram haqida ayt', 'Robloxni ochma', 'Robloxni och', 'Robloxni … yo‘q, ochma', 'Akmal, Robloxni och'])(
    'requires transcript review %s',
    (t) => {
      expect(reviewSpeech(t)).toBe('review');
      expect(canSubmit(t, reviewSpeech(t), true)).toBe(false);
    },
  );

  it('never treats final responses, login, quota or voice hold as active', () => {
    for (const phase of ['error', 'done', 'verified', 'voice_hold', 'limit_429', 'login_401']) {
      expect(activePhase(phase)).toBe(false);
    }
  });

  it('maps all 4 orb states and ties click pulse strictly to fresh click_at_ms', () => {
    expect(resolveOrbState('ready')).toBe('idle');
    expect(resolveOrbState('ready', 'listening')).toBe('listening');
    expect(resolveOrbState('listening')).toBe('listening');
    expect(resolveOrbState('thinking')).toBe('model');
    expect(resolveOrbState('ready', 'audio')).toBe('model');
    expect(resolveOrbState('ready', '', true)).toBe('model');
    expect(resolveOrbState('executing')).toBe('action');
    expect(resolveOrbState('approval')).toBe('action');

    expect(isFreshClickPulse(undefined, 2000)).toBe(false);
    expect(isFreshClickPulse(0, 2000)).toBe(false);
    expect(isFreshClickPulse(1000, 2000)).toBe(false);
    expect(isFreshClickPulse(1500, 2000)).toBe(true);
    expect(isFreshClickPulse(1999, 2000)).toBe(true);
  });

  it('uses isolated decision endpoint, single-line input pill, zero TTS, zero Pause/Resume, and single App entry', () => {
    const src = readFileSync('src/components/DeepDiveWindow.tsx', 'utf8');
    expect(src).not.toMatch(/sendComputerReflex|launch_app|synthesizeVoice|autoSpeak|speakText|startSkydiveLive|speechSynthesis|\.computerAction\(/);
    expect(src).toContain("client.deepDive('audio'");
    expect(src).not.toContain('dd-answer');
    expect(src).not.toContain('dd-resume');
    expect(src).not.toContain('paused_by_user_takeover');
    expect(src).toContain('type="text"');
    expect(src).toContain('park_orb');
    expect(src).toContain('has_approval');

    const appSrc = readFileSync('src/App.tsx', 'utf8');
    const profileBtnSlice = appSrc.slice(
      appSrc.indexOf('data-testid="profile-computer-use-btn"'),
      appSrc.indexOf('data-testid="profile-computer-use-btn"') + 900,
    );
    expect(profileBtnSlice).toContain('title="DeepDive"');
    expect(profileBtnSlice).toContain('aria-label="DeepDive"');
    expect(profileBtnSlice).toContain('<SkydiveEmblem');
    expect(profileBtnSlice).not.toContain('<Monitor size={18}');
    expect(appSrc).not.toContain('Bot Computer, Region Snip');
    expect(appSrc).not.toContain('nightshiftMode || browserMode || computerMode || imageMode || autoVerify');
    expect(appSrc).toContain('data-testid="voice-mic-btn"');
    expect(appSrc).toContain('isAndroidMobile && (<button');
  });

  it('handles deepdive_limit as fatal error note and stops voice auto-rearm', async () => {
    const html = (await import('react-dom/server')).renderToStaticMarkup(
      (await import('react')).createElement(
        (await import('../src/lib/i18n')).I18nProvider,
        null,
        (await import('react')).createElement(
          (await import('../src/components/DeepDiveWindow')).DeepDiveWindow,
          {
            initialState: { id: 't-dd', phase: 'error', reason: 'deepdive_limit' },
            initialExpanded: true,
          },
        ),
      ),
    );
    expect(html).toContain('data-reason="deepdive_limit"');
    expect(html).toContain('10 min/day');

    const { runDeepDiveVoiceTurn } = await import('../src/components/DeepDiveWindow');
    const mockClient = {
      deepDive: async () => ({ id: 't-dd', phase: 'error', reason: 'deepdive_limit' }),
    } as any;
    const outcome = await runDeepDiveVoiceTurn({
      client: mockClient,
      id: 't-dd',
      lang: 'uz',
      wavBase64: 'UklGRg==',
      hwnd: 0,
      profile: '',
    });
    expect(outcome).toEqual({ kind: 'fatal', reason: 'deepdive_limit' });
  });
});
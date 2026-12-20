import { describe, expect, it } from 'vitest';
import {
  acousticEnd,
  activePhase,
  canSubmit,
  isFreshClickPulse,
  resolveOrbState,
  reviewSpeech,
} from '../src/lib/deepDive';
import { readFileSync } from 'node:fs';

describe('DeepDive final turn boundary', () => {
  it('keeps a half-second pause within the utterance and extends uncertain endings', () => {
    for (const wait of [acousticEnd(980, false, 0), acousticEnd(400, false, 0), acousticEnd(900, true, 0), acousticEnd(1600, false, 1)]) {
      expect(wait).toBeGreaterThan(1110);
    }
    expect(acousticEnd(400, false, 0)).toBeGreaterThan(acousticEnd(980, false, 0));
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
});
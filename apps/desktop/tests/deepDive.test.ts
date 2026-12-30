import { describe, expect, it } from 'vitest';
import {
  acousticEnd,
  activePhase,
  canSubmit,
  computeComposerRows,
  formatRetryCountdownSec,
  isFreshClickPulse,
  isNoiseTranscript,
  resolveOrbState,
  resolveOrbStatusLabel,
  reviewSpeech,
  sanitizeDeepDiveDisplayText,
} from '../src/lib/deepDive';
import { readFileSync } from 'node:fs';

describe('DeepDive final turn boundary', () => {
  it('uses balanced acoustic boundaries (650ms normal / 850ms short or paused)', () => {
    expect(acousticEnd(980, false, 0)).toBe(650);
    expect(acousticEnd(400, false, 0)).toBe(850);
    expect(acousticEnd(900, true, 0)).toBe(850);
    expect(acousticEnd(1600, false, 1)).toBe(850);
  });

  it('rejects noise/filler and Whisper silence hallucination transcripts while keeping real commands', () => {
    for (const noise of [
      '',
      '   ',
      '[noise]',
      '[music]',
      '[inaudible]',
      '[silence]',
      '[Noise] [silence]',
      '...',
      '?!—',
      'uh',
      'um',
      'e',
      'ee…',
      'э',
      'Thanks for watching.',
      'Subtitles by Amara.org',
      'Продолжение следует',
      'Субтитры создавал DimaTorzok',
    ]) {
      expect(isNoiseTranscript(noise)).toBe(true);
    }
    for (const real of ['Robloxni och', 'Salom', 'Rahmat', 'Chrome ni och', 'ha', "yo'q", 'stop', 'och', "to'xta", 'thanks', 'Thank you.', 'bye', 'bye bye']) {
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
    expect(resolveOrbStatusLabel('model', 'waiting', '', 'Retrying in 4s')).toBe('Retrying in 4s');
    expect(resolveOrbStatusLabel('model', 'waiting')).toBe('Waiting');
    expect(resolveOrbStatusLabel('idle', '', '', 'Working')).toBe('Working');
    expect(formatRetryCountdownSec(10_500, null, 6_000)).toBe(5);
    expect(formatRetryCountdownSec(5_000, null, 6_000)).toBe(0);
    expect(formatRetryCountdownSec(null, 3_100, 0)).toBe(4);
    expect(computeComposerRows('')).toBe(1);
    expect(computeComposerRows('Salom')).toBe(1);
    expect(computeComposerRows('1\n2')).toBe(2);
    expect(computeComposerRows('1\n2\n3\n4\n5')).toBe(4);
    expect(computeComposerRows('O‘zbekcha '.repeat(14))).toBeGreaterThanOrEqual(2);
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
    expect(activePhase('waiting')).toBe(true);
    expect(resolveOrbState('waiting')).toBe('model');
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
    expect(src).not.toContain('StudioSelect');
    expect(src).not.toContain('dd-target');
    expect(src).not.toContain('dd-controls');
    expect(src).not.toContain('ariaLabel="STT"');
    expect(src).toContain('spoken_languages');
    expect(src).toContain("activeConsent?.languages[0] ?? 'uz'");
    expect(src).toContain('screen_consent');
    expect(src).toContain('voice_consent');
    expect(src).toContain("import { DeepDiveSetup, type DiveConsent } from './DeepDiveSetup';");
    expect(src).toContain("client.deepDive('voice_turn'");
    expect(src).toContain('hwnd: 0');
    expect(src).toContain("profile: ''");
    expect(src).toContain('deepdive-clear-memory');
    expect(src).toContain("clear_context");
    expect(src).toContain('annotations: annotationsToSend');
    expect(src).toContain('setPaused(true)');
    expect(src).toContain('setPaused(false)');
    expect(src).toContain('onTrackEnded');
    expect(src).toContain('<textarea');
    expect(src).toContain('dd-composer-input');
    expect(src).toContain('isComposing');
    expect(src).toContain('shouldSubmitComposerKey');
    expect(src).toContain('shouldDedupeTurnSubmit');
    expect(src).toContain('applyDeepDiveTheme');
    expect(src).toContain('multiline_rows: multilineRows');
    expect(src).toContain('has_note:');
    expect(src).toContain('desired_height: panelHeight');
    expect(src).toContain('observer.observe(el)');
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

  it('handles deepdive_limit as fatal error note and stops voice auto-rearm', { timeout: 30000 }, async () => {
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
      consent: { microphone: true, languages: ['uz'] },
      lang: 'uz',
      wavBase64: 'UklGRg==',
      hwnd: 0,
      profile: '',
    });
    expect(outcome).toEqual({ kind: 'fatal', reason: 'deepdive_limit' });

    const quotaOutcome = await runDeepDiveVoiceTurn({
      client: { deepDive: async () => ({ id: 't-q', phase: 'error', reason: 'quota_exceeded' }) } as any,
      id: 't-q',
      consent: { microphone: true, languages: ['uz'] },
      lang: 'uz',
      wavBase64: 'UklGRg==',
      hwnd: 0,
      profile: '',
    });
    expect(quotaOutcome).toEqual({ kind: 'fatal', reason: 'quota_exceeded' });

    const transient429Outcome = await runDeepDiveVoiceTurn({
      client: { deepDive: async () => ({ id: 't-429', phase: 'error', reason: 'limit_429' }) } as any,
      id: 't-429',
      consent: { microphone: true, languages: ['uz'] },
      lang: 'uz',
      wavBase64: 'UklGRg==',
      hwnd: 0,
      profile: '',
    });
    expect(transient429Outcome).toEqual({ kind: 'error', reason: 'limit_429' });
  });

  it('keeps setup languages and lossless audio together, without cloud retry on a missing model', async () => {
    const { runDeepDiveVoiceTurn } = await import('../src/components/DeepDiveWindow');
    const calls: unknown[] = [];
    const outcome = await runDeepDiveVoiceTurn({
      client: { deepDive: async (op: string, payload: unknown) => {
        calls.push({ op, payload });
        return { phase: 'error', reason: 'stt_unavailable' };
      }} as any,
      consent: { microphone: true, languages: ['en', 'uz'] },
      id: 'local', lang: 'en', hwnd: 0, profile: '', wavBase64: 'pcm',
      packet: { format: 'wav', audio: 'pcm', gate_ms: 1, vad_ms: 2, encode_ms: 0 },
    });
    expect(calls).toEqual([{op: 'voice_turn', payload: expect.objectContaining({
      spoken_languages: ['en', 'uz'], voice_consent: true, format: 'wav', audio: 'pcm',
    })}]);
    expect(outcome).toEqual({kind: 'error', reason: 'stt_unavailable'});
  });

  it('refreshes turn ID once and retries seamlessly on stale audio or start responses', async () => {
    const { runDeepDiveVoiceTurn } = await import('../src/components/DeepDiveWindow');
    const calls: Array<{ op: string; id?: string }> = [];
    let refreshedId = '';
    const staleAudioClient = {
      deepDive: async (op: string, payload: Record<string, unknown> = {}) => {
        calls.push({ op, id: payload.id as string | undefined });
        if (op === 'audio' && payload.id === 'old-1') {
          return { id: 'fresh-2', phase: 'ready', reason: 'stale' };
        }
        if (op === 'status') {
          return { id: 'fresh-2', phase: 'ready' };
        }
        if (op === 'audio' && payload.id === 'fresh-2') {
          return { id: 'fresh-2', phase: 'ready', text: 'Notepadni och' };
        }
        if (op === 'start' && payload.id === 'fresh-2') {
          return { id: 'fresh-2', phase: 'thinking' };
        }
        return { id: '', phase: 'error', reason: 'unverified' };
      },
    } as any;

    const ok = await runDeepDiveVoiceTurn({
      client: staleAudioClient,
      consent: { microphone: true, languages: ['uz'] },
      id: 'old-1',
      lang: 'auto',
      wavBase64: 'UklGRg==',
      hwnd: 0,
      profile: '',
      onRefreshState: (s) => {
        refreshedId = s.id;
      },
    });
    expect(ok).toEqual({ kind: 'submitted', state: { id: 'fresh-2', phase: 'thinking' } });
    expect(refreshedId).toBe('fresh-2');
    expect(calls).toEqual([
      { op: 'audio', id: 'old-1' },
      { op: 'status', id: undefined },
      { op: 'audio', id: 'fresh-2' },
      { op: 'start', id: 'fresh-2' },
    ]);

    // Stale loop guard: only retries once.
    let statusCalls = 0;
    const alwaysStaleClient = {
      deepDive: async (op: string) => {
        if (op === 'status') {
          statusCalls += 1;
          return { id: `fresh-${statusCalls}`, phase: 'ready' };
        }
        return { id: '', phase: 'error', reason: 'stale' };
      },
    } as any;
    const failed = await runDeepDiveVoiceTurn({
      client: alwaysStaleClient,
      consent: { microphone: true, languages: ['uz'] },
      id: 'old-1',
      lang: 'auto',
      wavBase64: 'UklGRg==',
      hwnd: 0,
      profile: '',
    });
    expect(statusCalls).toBe(1);
    expect(failed).toEqual({ kind: 'error', reason: 'stale' });
  });

  it('tracks adaptive noise floor within [0.002, 0.018] and computes effective threshold', async () => {
    const {
      VAD_NOISE_FLOOR_MIN,
      VAD_NOISE_FLOOR_MAX,
      updateAdaptiveNoiseFloor,
      computeEffectiveVoiceThreshold,
    } = await import('../src/lib/voiceRecorder');
    expect(updateAdaptiveNoiseFloor(0.002, 0.0)).toBe(VAD_NOISE_FLOOR_MIN);
    expect(updateAdaptiveNoiseFloor(0.018, 0.5)).toBe(VAD_NOISE_FLOOR_MAX);
    const raised = updateAdaptiveNoiseFloor(0.002, 0.016, 0.5);
    expect(raised).toBeGreaterThan(0.008);
    expect(raised).toBeLessThanOrEqual(VAD_NOISE_FLOOR_MAX);
    expect(computeEffectiveVoiceThreshold(0.0065, 0.002)).toBeCloseTo(0.0065, 4);
    expect(computeEffectiveVoiceThreshold(0.05, 0.002)).toBe(0.05);
    expect(computeEffectiveVoiceThreshold(0.0065, 0.01)).toBeCloseTo(0.0165, 4);
  });
});
describe('DeepDive voice turn transport',()=>{
  it('listens locally without interrupting and drains only addressed speech once, in order', async () => {
    const { DeepDiveFollowUps } = await import('../src/lib/deepDiveFollowUps');
    const queue = new DeepDiveFollowUps();
    const calls: string[] = [];
    const replies = [null, 'Ikkinchi tabni ko‘rsat', 'Then mark it'];
    const client = {deepDive: async (op: string, p: any) => {
      calls.push(op);
      expect(p.listen_only).toBe(true);
      return { text: replies.shift() };
    }} as any;
    let ready = 0;
    const listen = () => queue.listen(client, {}, () => { ready++; }, () => { throw new Error('unexpected failure'); });
    await Promise.all([listen(), listen(), listen()]);
    expect(calls).toEqual(['audio', 'audio', 'audio']);
    expect(ready).toBe(2);
    for (const phase of ['thinking', 'executing', 'approval', 'stopped', 'error']) {
      expect(queue.take(phase)).toBeUndefined();
    }
    expect(queue.take('done')).toBe('Ikkinchi tabni ko‘rsat');
    expect(queue.take('verified')).toBe('Then mark it');
    expect(queue.take('ready')).toBeUndefined();
  });

  it('discards a late transcription on stop, mute or close', async () => {
    const { DeepDiveFollowUps } = await import('../src/lib/deepDiveFollowUps');
    const queue = new DeepDiveFollowUps();
    let finish!: (value: unknown) => void;
    const client = { deepDive: () => new Promise(resolve => { finish = resolve; }) } as any;
    let ready = false;
    const job = queue.listen(client, {}, () => { ready = true; }, () => {});
    await Promise.resolve();
    queue.clear();
    finish({ text: 'stale speech' });
    await job;
    expect(ready).toBe(false);
    expect(queue.take('done')).toBeUndefined();
  });

  it('caps queued follow-ups at 3, expires items after 60s, and ignores stale session replies', async () => {
    const { DeepDiveFollowUps } = await import('../src/lib/deepDiveFollowUps');
    const queue = new DeepDiveFollowUps();
    const realNow = Date.now;
    let now = 1_000_000;
    Date.now = () => now;
    try {
      let calls = 0;
      const client = {
        deepDive: async (_op: string, payload: Record<string, unknown>) => {
          calls += 1;
          expect(payload.listen_only).toBe(true);
          if (calls === 1) return { phase: 'error', reason: 'stale' };
          return { text: `cmd-${calls}` };
        },
      } as any;
      let ready = 0;
      let failures = 0;
      await queue.listen(client, { id: 'old-id' }, () => { ready++; }, () => { failures++; });
      await queue.listen(client, { id: 'cur-id' }, () => { ready++; }, () => { failures++; });
      await queue.listen(client, { id: 'cur-id' }, () => { ready++; }, () => { failures++; });
      await queue.listen(client, { id: 'cur-id' }, () => { ready++; }, () => { failures++; });
      // Queue is now full (3 valid items); 5th call must not trigger wasted STT work.
      const skipped = queue.listen(client, { id: 'cur-id' }, () => { ready++; }, () => { failures++; });
      expect(skipped).toBeUndefined();
      expect(calls).toBe(4);
      expect(ready).toBe(3);
      expect(failures).toBe(0);

      // Advance past 60s TTL: expired commands are dropped cleanly.
      now += 61_000;
      expect(queue.take('done')).toBeUndefined();
      // Fresh item is now accepted again after expiry pruning.
      await queue.listen(client, { id: 'cur-id' }, () => { ready++; }, () => { failures++; });
      expect(calls).toBe(5);
      expect(queue.take('ready')).toBe('cmd-5');
    } finally {
      Date.now = realNow;
    }
  });

  it('supports 3-phrase Uzbek calibration, capture visibility toggle, mic_envelope, and barge-in echo rejection', async () => {
    const src = readFileSync('src/components/DeepDiveWindow.tsx', 'utf8');
    expect(src).toContain('Salom DeepDive, meni eshityapsanmi?');
    expect(src).toContain('Chrome’ni ochib profilimni ko‘rsat');
    expect(src).toContain('Mana shu tugmani belgilab ber, lekin yopma');
    expect(src).toContain('Manba: Jonli mikrofon');
    expect(src).toContain('Karnay / Qo‘ng‘iroq ovozi');
    expect(src).toContain('Telefon ovozi');
    expect(src).toContain('Boshqa ovoz');
    expect(src).toContain('Qayta ayting');
    expect(src).toContain('p.cepstralMean.length === 12 || p.cepstralMean.length === 16');
    expect(src).toContain(".deepDive('capture_visibility_get')");
    expect(src).toContain("capture_visibility_set");
    expect(src).toContain("invoke('set_capture_visibility'");

    const React = await import('react');
    const { renderToStaticMarkup } = await import('react-dom/server');
    const { I18nProvider } = await import('../src/lib/i18n');
    const { DeepDiveWindow, evaluatePreUploadSpeakerGate, runDeepDiveVoiceTurn } = await import(
      '../src/components/DeepDiveWindow'
    );

    const html = renderToStaticMarkup(
      React.createElement(
        I18nProvider,
        null,
        React.createElement(DeepDiveWindow, {
          initialState: { id: 't-vis', phase: 'ready', memory_count: 1 },
          initialExpanded: true,
        }),
      ),
    );
    expect(html).toContain('data-testid="deepdive-capture-visibility"');
    expect(html).toContain('aria-pressed="true"');
    expect(html).toContain('data-testid="deepdive-calibrate"');
    expect(html).toContain('data-testid="deepdive-clear-memory"');
    expect(html).toContain('data-testid="deepdive-stop"');
    expect(html).toContain('data-testid="deepdive-close"');

    // ?dd_calibrate=1&dd_calibrate_step=enroll_3 shows phrase 3 cleanly.
    const origWin = (globalThis as any).window;
    (globalThis as any).window = {
      location: { search: '?window=skydive&dd_calibrate=1&dd_calibrate_step=enroll_3' },
    };
    try {
      const cal3 = renderToStaticMarkup(
        React.createElement(I18nProvider, null, React.createElement(DeepDiveWindow)),
      );
      expect(cal3).toContain('data-step="enroll_3"');
      expect(cal3).toContain('Mana shu tugmani belgilab ber, lekin yopma');
    } finally {
      if (origWin === undefined) delete (globalThis as any).window;
      else (globalThis as any).window = origWin;
    }

    // Barge-in gate sends mic_envelope + window_ms to audio_meter and rejects pc_audio_echo even uncalibrated.
    const synthClip = new Float32Array(16000 * 0.45);
    for (let i = 0; i < synthClip.length; i += 1) {
      const t = i / 16000;
      synthClip[i] = 0.08 * (0.6 * Math.sin(2 * Math.PI * 140 * t) + 0.4 * Math.sin(2 * Math.PI * 280 * t));
    }
    let seenMeterPayload: Record<string, unknown> | null = null;
    const echoClient = {
      deepDive: async (op: string, payload: Record<string, unknown> = {}) => {
        if (op === 'audio_meter') {
          seenMeterPayload = payload;
          return {
            system_audio_peak: 0.09,
            window_max_peak: 0.11,
            comm_active: true,
            echo_corr: 0.58,
            loopback_window_rms: 0.025,
            echo_detected: true,
            speaker_active: true,
          };
        }
        return { id: '', phase: 'error', reason: 'pc_audio_echo' };
      },
    } as any;

    const gate = await evaluatePreUploadSpeakerGate({
      client: echoClient,
      pcm16kSamples: synthClip,
      durationMs: 450,
      profile: null,
      unavailablePeak: 1,
    });
    expect(gate.accepted).toBe(false);
    expect(gate.reason).toBe('pc_audio_echo');
    expect(seenMeterPayload).toBeTruthy();
    expect((seenMeterPayload as any).window_ms).toBe(450);
    expect(Array.isArray((seenMeterPayload as any).mic_envelope)).toBe(true);
    expect((seenMeterPayload as any).mic_envelope.length).toBeGreaterThan(20);

    // voice_turn forwards mic_envelope and surfaces pc_audio_echo cleanly.
    let seenVoiceTurnPayload: Record<string, unknown> | null = null;
    const voiceTurnClient = {
      deepDive: async (op: string, payload: Record<string, unknown> = {}) => {
        if (op === 'voice_turn') {
          seenVoiceTurnPayload = payload;
          return { reason: 'pc_audio_echo', echo_corr: 0.62, comm_active: false };
        }
        return { id: 'x', phase: 'ready' };
      },
    } as any;
    const vtOut = await runDeepDiveVoiceTurn({
      client: voiceTurnClient,
      consent: { microphone: true, languages: ['uz'] },
      id: 't-echo',
      lang: 'auto',
      wavBase64: '',
      hwnd: 0,
      profile: '',
      packet: {
        audio: 'AAAA',
        format: 'ogg',
        vad_ms: 450,
        gate_ms: 3,
        encode_ms: 5,
        mic_envelope: [[0.04, 0.02, 0.01, 0.01, 0]],
      },
    });
    expect(vtOut).toEqual({ kind: 'error', reason: 'pc_audio_echo' });
    expect((seenVoiceTurnPayload as any).mic_envelope).toEqual([[0.04, 0.02, 0.01, 0.01, 0]]);
  });

  it('expires queued follow-ups after 10s and drops commands when foreground window or chat title changed', async () => {
    const { DeepDiveFollowUps, FOLLOW_UP_TTL_MS, followUpContextMatches } = await import('../src/lib/deepDiveFollowUps');
    expect(FOLLOW_UP_TTL_MS).toBe(10_000);
    expect(followUpContextMatches({ hwnd: 10, title: '(1) Telegram' }, { hwnd: 10, title: '(2) Telegram' })).toBe(true);
    expect(followUpContextMatches({ hwnd: 10, title: 'Akmal' }, { hwnd: 20, title: 'Akmal' })).toBe(false);
    expect(followUpContextMatches({ hwnd: 10, title: 'Akmal' }, { hwnd: 10, title: 'Bobur' })).toBe(false);

    const queue = new DeepDiveFollowUps();
    const realNow = Date.now;
    let now = 2_000_000;
    Date.now = () => now;
    try {
      const client = {
        deepDive: async () => ({ text: 'Salom yubor' }),
      } as any;
      await queue.listen(client, { id: 'c1' }, () => {}, () => {}, { hwnd: 10, title: 'Akmal' });
      // Window changed before dequeue -> dropped cleanly with droppedForContext=true.
      expect(queue.takeWithStatus('done', { hwnd: 20, title: 'Bobur' })).toEqual({ droppedForContext: true });

      // Unread badge only change -> still accepted.
      await queue.listen(client, { id: 'c1' }, () => {}, () => {}, { hwnd: 10, title: '(1) Akmal' });
      expect(queue.takeWithStatus('done', { hwnd: 10, title: '(3) Akmal' })).toEqual({ text: 'Salom yubor', droppedForContext: false });

      // Advance past 10s TTL (11s) -> expired and dropped.
      await queue.listen(client, { id: 'c1' }, () => {}, () => {}, { hwnd: 10, title: 'Akmal' });
      now += 11_000;
      expect(queue.takeWithStatus('done', { hwnd: 10, title: 'Akmal' })).toEqual({});
    } finally {
      Date.now = realNow;
    }
  });

  it('aborts hung RuntimeApiClient.deepDive requests on timeout', async () => {
    const { RuntimeApiClient } = await import('../src/lib/runtime');
    const origFetch = globalThis.fetch;
    const client = new RuntimeApiClient({ baseUrl: 'http://127.0.0.1:43111', token: '' });
    const origSetTimeout = globalThis.setTimeout;
    // Speed up only the 2000ms audio_meter timeout inside the test without modifying prod code.
    globalThis.setTimeout = ((fn: (...args: any[]) => void, ms?: number, ...rest: any[]) =>
      origSetTimeout(fn, ms === 2000 ? 30 : ms, ...rest)) as typeof setTimeout;
    globalThis.fetch = ((_url: any, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          reject(init.signal?.reason ?? new DOMException('aborted', 'AbortError'));
        });
      })) as typeof fetch;
    try {
      await expect(client.deepDive('audio_meter')).rejects.toThrow(/timed out/i);
    } finally {
      globalThis.fetch = origFetch;
      globalThis.setTimeout = origSetTimeout;
    }
  });

  it('renders curved emerald quadratic arrow path, circle emerald wash, concentric click ripple, and prism emblem glyph', async () => {
    const React = await import('react');
    const { renderToStaticMarkup } = await import('react-dom/server');
    const { DeepDiveEmblem } = await import('../src/components/SkydiveEmblem');
    const { DeepDiveOverlay, computeCurvedArrowPath } = await import('../src/components/DeepDiveOverlay');

    const emblemHtml = renderToStaticMarkup(
      React.createElement(DeepDiveEmblem, { size: 48, active: true, animated: true, state: 'action' }),
    );
    expect(emblemHtml).toContain('data-brand="deepdive"');
    expect(emblemHtml).toContain('data-orb-state="action"');
    expect(emblemHtml).toContain('data-glyph="prism"');
    expect(emblemHtml).toContain('#34D399');
    expect(emblemHtml).toContain('#6EE7B7');
    expect(emblemHtml).toContain('#D1FAE5');
    expect(emblemHtml).toContain('Q 87 53 80 61 L 68 67');
    expect(emblemHtml).toContain('#00B965');
    expect(emblemHtml).not.toContain('M 42.5 51.5 L 60 69.5 L 77.5 51.5');

    const curve = computeCurvedArrowPath(700, 200, 520, 280);
    expect(curve.d).toMatch(/^M 700 200 Q [\d.-]+ [\d.-]+ 520 280$/);
    expect(curve.cy).toBeLessThan(240);

    const overlayHtml = renderToStaticMarkup(
      React.createElement(DeepDiveOverlay, {
        viewport: { width: 1000, height: 500, scaleFactor: 1 },
        nowMs: 50_100,
        initialPayload: {
          id: 'v172-visual',
          orb: true,
          follow: true,
          x: 420,
          y: 440,
          pulse: true,
          click_at_ms: 50_000,
          annotations: [
            { kind: 'arrow', x: 700, y: 400, x2: 520, y2: 560, text: 'Open Display' },
            { kind: 'circle', x: 360, y: 400, w: 120, h: 90, text: 'Display' },
            { kind: 'answer', text: 'I can show you how.', region: 'top' },
          ],
        },
      }),
    );
    expect(overlayHtml).toMatch(/<path[^>]*class="dd-svg-arrow"[^>]*data-testid="dd-annotation-arrow"[^>]*data-annotation-kind="arrow"[^>]*d="M 700 200 Q [\d.-]+ [\d.-]+ 520 280"/);
    expect(overlayHtml).toContain('fill="#10B981"');
    expect(overlayHtml).toContain('stroke="#059669"');
    expect(overlayHtml).toContain('data-testid="dd-annotation-circle"');
    expect(overlayHtml).toContain('dd-agent-press is-secondary');
    expect(overlayHtml).toContain('translate3d(420px,220px,0)');
    expect(overlayHtml).toContain('pointer-events:none');
    expect(overlayHtml).toContain('I can show you how.');

    const overlayCss = readFileSync('src/styles/openskyOverlay.css', 'utf8');
    expect(overlayCss).toContain('rgba(16, 185, 129, 0.08)');
    expect(overlayCss).toContain('#059669');
  });

  it('guards composer Enter/Shift+Enter/IME, dedupes text/voice double-submits, and syncs theme attributes', async () => {
    const {
      applyDeepDiveTheme,
      shouldDedupeTurnSubmit,
      shouldSubmitComposerKey,
    } = await import('../src/components/DeepDiveWindow');

    // Enter submits; Shift+Enter inserts newline; IME composing or keyCode 229 never submits.
    expect(shouldSubmitComposerKey({ key: 'Enter', shiftKey: false, isComposing: false })).toBe(true);
    expect(shouldSubmitComposerKey({ key: 'Enter', shiftKey: true, isComposing: false })).toBe(false);
    expect(shouldSubmitComposerKey({ key: 'Enter', shiftKey: false, isComposing: true })).toBe(false);
    expect(shouldSubmitComposerKey({ key: 'Enter', shiftKey: false, keyCode: 229 })).toBe(false);
    expect(shouldSubmitComposerKey({ key: 'Enter', shiftKey: false }, true)).toBe(false);
    expect(shouldSubmitComposerKey({ key: 'a', shiftKey: false })).toBe(false);

    // Cross-mode text/voice dedupe blocks in-flight and rapid duplicate submits while allowing fresh turns.
    expect(
      shouldDedupeTurnSubmit({ inFlight: true, lastText: 'a', lastSource: 'voice_auto', lastAtMs: 1000 }, 'b', 'typed', 1005),
    ).toBe(true);
    expect(
      shouldDedupeTurnSubmit(
        { inFlight: false, lastText: 'chrome ni och', lastSource: 'voice_auto', lastAtMs: 1000 },
        'Chrome ni   och',
        'typed',
        1800,
      ),
    ).toBe(true);
    expect(
      shouldDedupeTurnSubmit(
        { inFlight: false, lastText: 'chrome ni och', lastSource: 'voice_auto', lastAtMs: 1000 },
        'Chrome ni och',
        'typed',
        3000,
      ),
    ).toBe(false);
    expect(
      shouldDedupeTurnSubmit(
        { inFlight: false, lastText: 'chrome ni och', lastSource: 'typed', lastAtMs: 1000 },
        'Notepadni och',
        'typed',
        1100,
      ),
    ).toBe(false);

    // Theme sync sets both data-theme and data-theme-pref on documentElement.
    const attrs = new Map<string, string>();
    const prevDoc = (globalThis as any).document;
    const prevWin = (globalThis as any).window;
    (globalThis as any).document = {
      documentElement: {
        setAttribute: (k: string, v: string) => attrs.set(k, v),
      },
    };
    (globalThis as any).window = {
      localStorage: { getItem: () => 'light' },
      matchMedia: () => ({ matches: true }),
    };
    try {
      expect(applyDeepDiveTheme()).toBe('light');
      expect(attrs.get('data-theme')).toBe('light');
      expect(attrs.get('data-theme-pref')).toBe('light');
      expect(applyDeepDiveTheme('dark')).toBe('dark');
      expect(attrs.get('data-theme')).toBe('dark');
      expect(applyDeepDiveTheme('system')).toBe('dark');
      expect(attrs.get('data-theme-pref')).toBe('system');
    } finally {
      if (prevDoc === undefined) delete (globalThis as any).document;
      else (globalThis as any).document = prevDoc;
      if (prevWin === undefined) delete (globalThis as any).window;
      else (globalThis as any).window = prevWin;
    }
  });
});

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
  it('uses snappy acoustic boundaries (480ms normal / 740ms short or paused)', () => {
    expect(acousticEnd(980, false, 0)).toBe(480);
    expect(acousticEnd(400, false, 0)).toBe(740);
    expect(acousticEnd(900, true, 0)).toBe(740);
    expect(acousticEnd(1600, false, 1)).toBe(740);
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
      'Thank you.',
      'Thanks for watching.',
      'Subtitles by Amara.org',
      'Продолжение следует',
      'Субтитры создавал DimaTorzok',
    ]) {
      expect(isNoiseTranscript(noise)).toBe(true);
    }
    for (const real of ['Robloxni och', 'Salom', 'Rahmat', 'Chrome ni och', 'ha', "yo'q", 'stop', 'och', "to'xta"]) {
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
      lang: 'uz',
      wavBase64: 'UklGRg==',
      hwnd: 0,
      profile: '',
    });
    expect(outcome).toEqual({ kind: 'fatal', reason: 'deepdive_limit' });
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
  it('stops a busy turn before submitting one final audio packet, never on rejected input', async()=>{
    const {interruptForSpeech,runDeepDiveVoiceTurn}=await import('../src/components/DeepDiveWindow');
    const calls:string[]=[];
    let aborted=false;
    const client={deepDive:async(op:string,p:any)=>{
      calls.push(op);
      if(op==='interrupt')return {phase:'stopped',id:'new'};
      expect(p.id).toBe('new');expect(p.lang).toBe('uz');expect(p.format).toBe('ogg');
      return {id:'run',phase:'thinking',heard_text:'Ойнани оч, потом scroll down'};
    }} as any;
    const stop=(accept:boolean)=>interruptForSpeech(client,'old',accept,()=>true,()=>{aborted=true});
    expect(await stop(false)).toBeNull();expect(aborted).toBe(false);
    const next=await stop(true);expect(aborted).toBe(true);
    const out=await runDeepDiveVoiceTurn({client,id:next!.id,lang:'uz',wavBase64:'',hwnd:0,profile:'',
      packet:{audio:'test',format:'ogg',vad_ms:500,encode_ms:4,gate_ms:8}});
    expect(out.kind).toBe('submitted');
    expect(calls).toEqual(['interrupt','voice_turn']);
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
});

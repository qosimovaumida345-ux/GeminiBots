import { describe, expect, it } from 'vitest';
import { runDeepDiveVoiceTurn } from '../src/components/DeepDiveWindow';
import { EndpointPcm, isImpulsiveNoiseClip, trimSpeechSilence } from '../src/lib/voiceRecorder';
import { DeepDiveFollowUps, FOLLOW_UP_TTL_MS, followUpContextMatches } from '../src/lib/deepDiveFollowUps';

describe('DeepDive microphone ownership', () => {
  const packet = { audio: 'AA==', format: 'wav', vad_ms: 30, gate_ms: 4, encode_ms: 0 };
  const initial = { id: 'old', lang: 'uz', hwnd: 0, profile: '', wavBase64: 'AA==',
    consent: { microphone: true, languages: ['uz' as const] } };
  it.each([true, false])('drops invalid turns before dispatch (packet %s)', async (fast) => {
    let calls = 0;
    const client = { deepDive: async () => { calls++; return { phase: 'error' }; } } as any;
    const params = { ...initial, client, packet: fast ? packet : undefined };
    await runDeepDiveVoiceTurn({ ...params, signal: AbortSignal.abort() });
    await runDeepDiveVoiceTurn({ ...params, isCurrent: () => false });
    await runDeepDiveVoiceTurn({ ...params, consent: undefined });
    await runDeepDiveVoiceTurn({ ...params, consent: { ...initial.consent, microphone: false } });
    expect(calls).toBe(0);
  });
  it('never replays audio rejected after recognition, even if an id is present', async () => {
    const calls: string[] = [];
    const client = { deepDive: async (op: string) => {
      calls.push(op);
      return { id: 'new', phase: 'error', reason: 'stale' };
    } } as any;
    const result = await runDeepDiveVoiceTurn({ ...initial, client, packet });
    expect(calls).toEqual(['voice_turn']);
    expect(result).toEqual({ kind: 'error', reason: 'stale' });
  });
  it('does not upload an old turn into a newly executing task', async () => {
    const calls: string[] = [];
    const client = { deepDive: async (op: string) => {
      calls.push(op);
      return op === 'status' ? { id: 'new', phase: 'executing' } : { phase: 'error', reason: 'stale_before_upload' };
    } } as any;
    await runDeepDiveVoiceTurn({ ...initial, client, packet });
    expect(calls).toEqual(['voice_turn','status']);
  });
  it('stops between recognition and legacy start', async () => {
    const controller = new AbortController();
    const calls: string[] = [];
    const client = { deepDive: async (op: string) => {
      calls.push(op);
      controller.abort();
      return { id: 'old', phase: 'ready', text: 'Kalkulyatorni och' };
    } } as any;
    await runDeepDiveVoiceTurn({ ...initial, client, signal: controller.signal });
    expect(calls).toEqual(['audio']);
  });
});

describe('stationary background sound', () => {
  it('rejects sustained resampled broadband hiss at 44.1 kHz, including off-frame starts', () => {
    const offset = 341;
    const x = new Float32Array(48000 + offset);
    let seed = 19;
    for (let i=offset; i<x.length; i++) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      x[i] = (seed / 2147483648 - 1) * .025;
    }
    const stream = new EndpointPcm(44100);
    const source = Float32Array.from({ length: Math.round(x.length * 44100 / 16000) }, (_,i) => {
      const pos = i * 16000 / 44100, a = Math.floor(pos), f = pos - a;
      return (x[a] ?? 0) * (1-f) + (x[a+1] ?? 0) * f;
    });
    for (let i=0;i<source.length;i+=2048) stream.write(source.subarray(i,i+2048));
    const clip = trimSpeechSilence(stream.finish()!,16000);
    expect(isImpulsiveNoiseClip(clip)).toBe(true);
    // Preserve speech with an initial high-frequency fricative.
    for (let i=5000;i<clip.length;i++) clip[i] = .06 * Math.sin(i*.08) * Math.sin(i*.002);
    expect(isImpulsiveNoiseClip(clip)).toBe(false);
  });
  for (const hz of [110, 180, 255]) {
    it('rejects sustained ' + hz + ' Hz tones without gating modulated speech', () => {
      const tone = Float32Array.from({length: 48000}, (_,i) =>
        0.012 * Math.sin(2 * Math.PI * hz * i / 16000) + 0.001 * Math.sin(i * 183.14));
      expect(isImpulsiveNoiseClip(tone)).toBe(true);
      for (let i=4000; i<22000; i++) {
        tone[i] += (0.01 + 0.009 * Math.sin(i/430)) * Math.sin(i/11 + Math.sin(i/550));
      }
      expect(isImpulsiveNoiseClip(tone)).toBe(false);
    });
  }
});

describe('follow-up command expiration', () => {
  it('does not replay a command after losing a previously known window or title', () => {
    const context = { hwnd: 17, title: 'Scratch' };
    expect(followUpContextMatches(context, undefined)).toBe(false);
    expect(followUpContextMatches(context, { hwnd: 17, title: '' })).toBe(false);
  });
  it('counts time in the queue and in recognizer toward the expiry', async () => {
    const realNow = Date.now;
    let now = 5000, calls = 0;
    Date.now = () => now;
    try {
      const queue = new DeepDiveFollowUps();
      const client = {deepDive: async () => {
        calls++;
        now += FOLLOW_UP_TTL_MS + 10;
        return {text:'Open the scratch view'};
      }} as any;
      await Promise.all([1,2].map(() => queue.listen(client, {}, () => {}, () => {})));
      expect(calls).toBe(1);
      expect(queue.hasPending()).toBe(false);
    } finally {
      Date.now = realNow;
    }
  });
});

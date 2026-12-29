import { describe, expect, it } from 'vitest';
import { analyzeVadFrame, isImpulsiveNoiseClip } from '../src/lib/voiceRecorder';
import { isNoiseTranscript } from '../src/lib/deepDive';

const SR = 16000;

function makeBuffer(durationMs: number): Float32Array {
  return new Float32Array(Math.round((SR * durationMs) / 1000));
}

function stampClick(buf: Float32Array, atMs: number, amp = 0.65, decayMs = 2.2) {
  const start = Math.round((SR * atMs) / 1000);
  const len = Math.round((SR * 12) / 1000);
  for (let i = 0; i < len && start + i < buf.length; i += 1) {
    const tMs = (i / SR) * 1000;
    const env = Math.exp(-tMs / decayMs);
    // Crisp high-frequency microswitch snap
    buf[start + i] += amp * env * Math.sin(2 * Math.PI * 3400 * (i / SR));
  }
}

function makeVoicedSpeech(durationMs: number, amp = 0.12, f0 = 150): Float32Array {
  const buf = makeBuffer(durationMs);
  for (let i = 0; i < buf.length; i += 1) {
    const t = i / SR;
    const env = Math.min(1, i / 400, (buf.length - i) / 400);
    // Formant-like voiced signal (fundamental + F1 + F2)
    buf[i] =
      amp *
      env *
      (0.55 * Math.sin(2 * Math.PI * f0 * t) +
        0.3 * Math.sin(2 * Math.PI * 450 * t) +
        0.15 * Math.sin(2 * Math.PI * 1200 * t));
  }
  return buf;
}

describe('VAD impulsive mouse-click, keyboard-tap & hiss rejection', () => {
  it('flags a sharp single mouse click inside a 42ms frame as impulsive', () => {
    const frame = new Float32Array(2048); // ~42.7ms at 48kHz
    frame[900] = 0.85;
    frame[901] = -0.6;
    frame[902] = 0.4;
    frame[903] = -0.25;
    const stats = analyzeVadFrame(frame, 48000);
    expect(stats.crestFactor).toBeGreaterThan(4.2);
    expect(stats.impulsive).toBe(true);
  });

  it('accepts voiced speech frames cleanly', () => {
    const speech = makeVoicedSpeech(120, 0.14, 155);
    const stats = analyzeVadFrame(speech, SR);
    expect(stats.impulsive).toBe(false);
    expect(stats.crestFactor).toBeLessThan(4.2);
    expect(stats.zcr).toBeLessThan(0.36);
  });

  it('rejects single mouse click, double click, keyboard taps, and high-frequency hiss clips', () => {
    const singleClick = makeBuffer(400);
    stampClick(singleClick, 180, 0.72, 2.0);
    expect(isImpulsiveNoiseClip(singleClick, SR)).toBe(true);

    const doubleClick = makeBuffer(520);
    stampClick(doubleClick, 140, 0.7, 2.0);
    stampClick(doubleClick, 320, 0.68, 2.0);
    expect(isImpulsiveNoiseClip(doubleClick, SR)).toBe(true);

    const keyboardBurst = makeBuffer(650);
    stampClick(keyboardBurst, 80, 0.55, 2.5);
    stampClick(keyboardBurst, 210, 0.5, 2.2);
    stampClick(keyboardBurst, 350, 0.58, 2.4);
    stampClick(keyboardBurst, 500, 0.48, 2.0);
    expect(isImpulsiveNoiseClip(keyboardBurst, SR)).toBe(true);

    // Deterministic high-frequency broadband hiss (alternating sign noise)
    const hiss = makeBuffer(400);
    let seed = 0x1234567;
    for (let i = 0; i < hiss.length; i += 1) {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      const n = (seed / 0x7fffffff) * 2 - 1;
      hiss[i] = 0.08 * n;
    }
    expect(isImpulsiveNoiseClip(hiss, SR)).toBe(true);
  });

  it('accepts normal and soft voiced human speech clips', () => {
    expect(isImpulsiveNoiseClip(makeVoicedSpeech(450, 0.12, 150), SR)).toBe(false);
    expect(isImpulsiveNoiseClip(makeVoicedSpeech(400, 0.025, 135), SR)).toBe(false);
  });

  it('rejects ultra-short single-letter click-hallucination transcripts without blocking thanks/bye', () => {
    expect(isNoiseTranscript('a', 200)).toBe(true);
    expect(isNoiseTranscript('P', 310)).toBe(true);
    expect(isNoiseTranscript('thanks')).toBe(false);
    expect(isNoiseTranscript('thank you')).toBe(false);
    expect(isNoiseTranscript('bye')).toBe(false);
  });
});

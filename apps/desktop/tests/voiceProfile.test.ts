import { describe, expect, it, vi } from 'vitest';
import {
  buildVoiceProfile,
  extractVoiceFeatures,
  verifySpeakerAgainstProfile,
} from '../src/lib/voiceProfile';
import {
  startLiveVadCapture,
  trimSpeechSilence,
  VAD_NOISE_FLOOR_MAX,
  VAD_NOISE_FLOOR_MIN,
  VAD_NOISE_FLOOR_MULT,
  VAD_PRE_ROLL_FRAMES,
  type RecordedVoiceClip,
} from '../src/lib/voiceRecorder';

const SAMPLE_RATE = 16000;

function synthVoice(params: {
  f0Hz: number;
  amplitude: number;
  durationSec?: number;
  tilt?: number;
  formantBias?: number;
}): Float32Array {
  const { f0Hz, amplitude, durationSec = 0.65, tilt = 0.72, formantBias = 0 } = params;
  const len = Math.round(SAMPLE_RATE * durationSec);
  const out = new Float32Array(len);
  const harmonics = 10;
  for (let i = 0; i < len; i += 1) {
    const t = i / SAMPLE_RATE;
    let s = 0;
    let weightSum = 0;
    for (let h = 1; h <= harmonics; h += 1) {
      const freq = f0Hz * h;
      if (freq >= SAMPLE_RATE / 2 - 200) break;
      const formantBoost = 1 + formantBias * Math.exp(-(((freq - 1400) / 500) ** 2));
      const w = (tilt ** (h - 1)) * formantBoost;
      s += w * Math.sin(2 * Math.PI * freq * t + h * 0.23);
      weightSum += w;
    }
    const env = Math.min(1, i / 320, (len - i) / 320);
    out[i] = (s / Math.max(1e-6, weightSum)) * amplitude * env;
  }
  return out;
}

function synthWhiteNoise(durationSec = 0.6, amplitude = 0.08): Float32Array {
  const len = Math.round(SAMPLE_RATE * durationSec);
  const out = new Float32Array(len);
  // Deterministic LCG PRNG so tests never flake.
  let seed = 0x1234abcd;
  for (let i = 0; i < len; i += 1) {
    seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
    const u = (seed / 0xffffffff) * 2 - 1;
    out[i] = u * amplitude;
  }
  return out;
}

describe('voiceProfile pure TS DSP anti-spoof & enrollment', () => {
  it('extracts 12-dim L2-normalized cepstral vector and accurate F0 invariant to loudness', () => {
    const quiet = synthVoice({ f0Hz: 130, amplitude: 0.03, tilt: 0.68 });
    const loud = synthVoice({ f0Hz: 130, amplitude: 0.24, tilt: 0.68 });

    const t0 = performance.now();
    const fQuiet = extractVoiceFeatures(quiet);
    const elapsedMs = performance.now() - t0;
    const fLoud = extractVoiceFeatures(loud);

    expect(elapsedMs).toBeLessThan(80);
    expect(fQuiet.cepstralMean).toHaveLength(12);
    expect(fLoud.cepstralMean).toHaveLength(12);
    expect(fQuiet.f0MedianHz).toBeGreaterThan(122);
    expect(fQuiet.f0MedianHz).toBeLessThan(138);
    expect(fQuiet.voicedRatio).toBeGreaterThan(0.7);
    expect(fLoud.speechRms).toBeGreaterThan(fQuiet.speechRms * 5);

    const norm = Math.sqrt(fQuiet.cepstralMean.reduce((acc, v) => acc + v * v, 0));
    expect(norm).toBeCloseTo(1, 4);

    let dot = 0;
    for (let i = 0; i < 12; i += 1) dot += fQuiet.cepstralMean[i] * fLoud.cepstralMean[i];
    expect(dot).toBeGreaterThan(0.95);
  });

  it('builds a voice profile from 2 clips, accepts operator voice, and rejects noise/mismatch/speaker-bleed', () => {
    const sample1 = extractVoiceFeatures(synthVoice({ f0Hz: 128, amplitude: 0.09, tilt: 0.65 }));
    const sample2 = extractVoiceFeatures(synthVoice({ f0Hz: 136, amplitude: 0.11, tilt: 0.68 }));
    const profile = buildVoiceProfile(0.0028, [sample1, sample2]);

    expect(profile.cepstralMean).toHaveLength(12);
    expect(profile.f0MedianHz).toBeGreaterThan(125);
    expect(profile.f0MedianHz).toBeLessThan(140);
    expect(profile.f0ToleranceHz).toBeGreaterThanOrEqual(45);
    expect(profile.f0ToleranceHz).toBeLessThanOrEqual(110);
    expect(profile.startThreshold).toBeGreaterThanOrEqual(0.0045);
    expect(profile.startThreshold).toBeLessThanOrEqual(0.016);
    expect(profile.continueThreshold).toBeCloseTo(profile.startThreshold * 0.52, 5);

    // Same operator voice (even quieter normal volume) passes cleanly.
    const sameQuiet = extractVoiceFeatures(synthVoice({ f0Hz: 132, amplitude: 0.05, tilt: 0.66 }));
    const accepted = verifySpeakerAgainstProfile(sameQuiet, profile, { systemAudioPeak: 0 });
    expect(accepted.accepted).toBe(true);
    expect(accepted.reason).toBe('ok');
    expect(accepted.score).toBeGreaterThan(0.85);

    const soft = {...sameQuiet, f0MedianHz:218, speechRms:0.0035};
    expect(verifySpeakerAgainstProfile(soft,profile,{systemAudioPeak:0.06,durationMs:320}).accepted).toBe(true);
    expect(verifySpeakerAgainstProfile(soft,profile,{systemAudioPeak:0.2}).reason).toBe('system_audio_bleed');

    // Pure broadband white noise rejected as non_speech regardless of profile.
    const noiseFeat = extractVoiceFeatures(synthWhiteNoise(0.6, 0.08));
    expect(noiseFeat.spectralFlatness).toBeGreaterThan(0.55);
    expect(noiseFeat.voicedRatio).toBeLessThan(0.12);
    const noiseVerdict = verifySpeakerAgainstProfile(noiseFeat, profile);
    expect(noiseVerdict).toEqual({ accepted: false, score: 0, reason: 'non_speech' });
    expect(verifySpeakerAgainstProfile(noiseFeat, null).reason).toBe('non_speech');

    // Different pitch & spectral timbre rejected as speaker_mismatch.
    const otherSpeaker = extractVoiceFeatures(
      synthVoice({ f0Hz: 275, amplitude: 0.09, tilt: 0.9, formantBias: 2.5 }),
    );
    const mismatch = verifySpeakerAgainstProfile(otherSpeaker, profile, { systemAudioPeak: 0 });
    expect(mismatch.accepted).toBe(false);
    expect(mismatch.reason).toBe('speaker_mismatch');

    // Speaker bleed when systemAudioPeak >= 0.12 boosts threshold to 0.72 and enforces energy gate.
    const quietBleed = extractVoiceFeatures(synthVoice({ f0Hz: 132, amplitude: 0.012, tilt: 0.66 }));
    const bleedWhilePlaying = verifySpeakerAgainstProfile(quietBleed, profile, {
      systemAudioPeak: 0.14,
    });
    expect(bleedWhilePlaying.accepted).toBe(false);
    expect(bleedWhilePlaying.reason).toBe('system_audio_bleed');

    // Uncalibrated profile also rejects quiet speaker bleed when PC speakers are loud (>= 0.12).
    const uncalBleed = verifySpeakerAgainstProfile(quietBleed, null, { systemAudioPeak: 0.2 });
    expect(uncalBleed.accepted).toBe(false);
    expect(uncalBleed.reason).toBe('system_audio_bleed');
  });

  it('trims leading and trailing silence keeping 180ms lead and 200ms tail', () => {
    const total = SAMPLE_RATE * 2; // 2.0s
    const padded = new Float32Array(total);
    const speech = synthVoice({ f0Hz: 140, amplitude: 0.12, durationSec: 0.4 });
    padded.set(speech, SAMPLE_RATE * 0.8); // active from 0.8s to 1.2s

    const trimmed = trimSpeechSilence(padded, SAMPLE_RATE);
    // 400ms signal, plus 180ms before and 200ms after.
    expect(trimmed.length).toBeGreaterThanOrEqual(12000);
    expect(trimmed.length).toBeLessThanOrEqual(12600);
  });

  it('enables AEC/NS/AGC primary constraints, 2048 buffer, and dual-threshold hysteresis without cutting quiet syllables', async () => {
    expect(VAD_NOISE_FLOOR_MIN).toBe(0.002);
    expect(VAD_NOISE_FLOOR_MAX).toBe(0.018);
    expect(VAD_NOISE_FLOOR_MULT).toBe(1.65);
    expect(VAD_PRE_ROLL_FRAMES).toBe(9);

    let now = 5_000;
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => now);
    const getUserMediaMock = vi.fn(async () => ({
      getAudioTracks: () => [{ readyState: 'live', stop: vi.fn(), onended: null }],
      getTracks: () => [{ readyState: 'live', stop: vi.fn(), onended: null }],
    }));
    let capturedBufferSize = 0;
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
      createScriptProcessor = (size: number) => {
        capturedBufferSize = size;
        return {
          connect: () => {},
          disconnect: () => {},
          set onaudioprocess(fn: typeof onAudio) {
            onAudio = fn;
          },
          get onaudioprocess() {
            return onAudio;
          },
        };
      };
    }

    const origNav = globalThis.navigator;
    const origWin = (globalThis as any).window;
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: { mediaDevices: { getUserMedia: getUserMediaMock } },
    });
    (globalThis as any).window = { AudioContext: FakeAudioCtx };

    const commits: RecordedVoiceClip[] = [];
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
        silenceThreshold: 0.01,
        continueThreshold: 0.0052,
        minSpeechMs: 200,
        onSpeechCommit: (clip) => {
          commits.push(clip);
        },
      });

      expect(capturedBufferSize).toBe(2048);
      expect(getUserMediaMock).toHaveBeenCalledWith({
        audio: {
          channelCount: 1,
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
      });

      // Start speech clearly above 0.01.
      for (let i = 0; i < 3; i += 1) {
        now += 120;
        onAudio?.(makeFrame(0.03));
      }
      // Quiet trailing syllables at 0.0065 (BELOW startThreshold 0.01, ABOVE continueThreshold 0.0052).
      // Must stay inside the same utterance without splitting early.
      for (let i = 0; i < 8; i += 1) {
        now += 120;
        onAudio?.(makeFrame(0.0065));
      }
      expect(commits.length).toBe(0);

      // Update dynamic thresholds on the fly and drop into true silence -> commits cleanly with pcm16kSamples.
      ctrl.setDynamicThresholds({ startThreshold: 0.012, continueThreshold: 0.006 });
      now += 900;
      onAudio?.(makeFrame(0.0005));
      expect(commits.length).toBe(1);
      expect(commits[0].pcm16kSamples).toBeInstanceOf(Float32Array);
      expect((commits[0].pcm16kSamples?.length ?? 0) > 0).toBe(true);

      await ctrl.stop();
    } finally {
      nowSpy.mockRestore();
      Object.defineProperty(globalThis, 'navigator', { configurable: true, value: origNav });
      if (origWin === undefined) delete (globalThis as any).window;
      else (globalThis as any).window = origWin;
    }
  });
});

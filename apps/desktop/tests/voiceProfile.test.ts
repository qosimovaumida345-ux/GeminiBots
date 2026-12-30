import { describe, expect, it, vi } from 'vitest';
import {
  buildVoiceProfile,
  extractEnvelope10ms,
  extractVoiceFeatures,
  verifySpeakerAgainstProfile,
  type DeepDiveVoiceProfile,
} from '../src/lib/voiceProfile';
import {
  applyHighPass80Hz,
  downsampleTo16kFloat,
  MAX_SOFT_VOICE_GAIN,
  normalizeSoftVoiceSamples,
  startLiveVadCapture,
  trimSpeechSilence,
  VAD_CONTINUOUS_MAX_MS,
  VAD_NOISE_FLOOR_MAX,
  VAD_NOISE_FLOOR_MIN,
  VAD_NOISE_FLOOR_MULT,
  VAD_PRE_ROLL_FRAMES,
  VAD_STEADY_NOISE_RELEASE_MS,
  type RecordedVoiceClip,
} from '../src/lib/voiceRecorder';

const SAMPLE_RATE = 16000;

function synthVoice(params: {
  f0Hz: number;
  amplitude: number;
  durationSec?: number;
  tilt?: number;
  formantBias?: number;
  harmonics?: number;
}): Float32Array {
  const {
    f0Hz,
    amplitude,
    durationSec = 0.65,
    tilt = 0.72,
    formantBias = 0,
    harmonics = 10,
  } = params;
  const len = Math.round(SAMPLE_RATE * durationSec);
  const out = new Float32Array(len);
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
  it('extracts 16-dim v2 L2-normalized cepstral vector, std, delta, band ratios, and accurate F0 invariant to loudness', () => {
    const quiet = synthVoice({ f0Hz: 130, amplitude: 0.03, tilt: 0.68 });
    const loud = synthVoice({ f0Hz: 130, amplitude: 0.24, tilt: 0.68 });

    const t0 = performance.now();
    const fQuiet = extractVoiceFeatures(quiet);
    const elapsedMs = performance.now() - t0;
    const fLoud = extractVoiceFeatures(loud);

    expect(elapsedMs).toBeLessThan(80);
    expect(fQuiet.cepstralMean).toHaveLength(16);
    expect(fLoud.cepstralMean).toHaveLength(16);
    expect(fQuiet.cepstralStd).toHaveLength(16);
    expect(fQuiet.deltaMean).toHaveLength(8);
    expect(fQuiet.f0MedianHz).toBeGreaterThan(122);
    expect(fQuiet.f0MedianHz).toBeLessThan(138);
    expect(fQuiet.voicedRatio).toBeGreaterThan(0.7);
    expect(fQuiet.lowBandRatio).toBeGreaterThan(0.05);
    expect(fQuiet.directnessRatio).toBeGreaterThanOrEqual(1);
    expect(fLoud.speechRms).toBeGreaterThan(fQuiet.speechRms * 5);

    const norm = Math.sqrt(fQuiet.cepstralMean.reduce((acc, v) => acc + v * v, 0));
    expect(norm).toBeCloseTo(1, 4);

    let dot = 0;
    for (let i = 0; i < 16; i += 1) dot += fQuiet.cepstralMean[i] * fLoud.cepstralMean[i];
    expect(dot).toBeGreaterThan(0.95);
  });

  it('builds a v2 voice profile from 3 clips, accepts operator voice, and rejects noise/mismatch/bleed/echo/phone-speaker', () => {
    const sample1 = extractVoiceFeatures(synthVoice({ f0Hz: 128, amplitude: 0.09, tilt: 0.65 }));
    const sample2 = extractVoiceFeatures(synthVoice({ f0Hz: 136, amplitude: 0.11, tilt: 0.68 }));
    const sample3 = extractVoiceFeatures(synthVoice({ f0Hz: 131, amplitude: 0.10, tilt: 0.66 }));
    const profile = buildVoiceProfile(0.0028, [sample1, sample2, sample3]);

    expect(profile.version).toBe(2);
    expect(profile.cepstralMean).toHaveLength(16);
    expect(profile.cepstralStd).toHaveLength(16);
    expect(profile.deltaMean).toHaveLength(8);
    expect(profile.f0MedianHz).toBeGreaterThan(125);
    expect(profile.f0MedianHz).toBeLessThan(140);
    expect(profile.f0ToleranceHz).toBeGreaterThanOrEqual(28);
    expect(profile.f0ToleranceHz).toBeLessThanOrEqual(65);
    expect(profile.startThreshold).toBeGreaterThanOrEqual(0.0045);
    expect(profile.startThreshold).toBeLessThanOrEqual(0.016);
    expect(profile.continueThreshold).toBeCloseTo(profile.startThreshold * 0.52, 5);

    // Same operator voice (even quieter normal volume) passes cleanly.
    const sameQuiet = extractVoiceFeatures(synthVoice({ f0Hz: 132, amplitude: 0.05, tilt: 0.66 }));
    const accepted = verifySpeakerAgainstProfile(sameQuiet, profile, { systemAudioPeak: 0 });
    expect(accepted.accepted).toBe(true);
    expect(accepted.reason).toBe('ok');
    expect(accepted.score).toBeGreaterThan(0.85);
    expect(accepted.mahalanobisCompat).toBeGreaterThan(0.8);
    expect(accepted.channelCompat).toBeGreaterThan(0.8);

    // Loud PC/call audio rejects quiet operator speech as system_audio_bleed.
    // An idle comm session with zero loopback audio must NOT tighten thresholds.
    const soft = { ...sameQuiet, speechRms: 0.0035 };
    expect(verifySpeakerAgainstProfile(soft, profile, { systemAudioPeak: 0.06, durationMs: 320 }).accepted).toBe(true);
    expect(verifySpeakerAgainstProfile(soft, profile, { systemAudioPeak: 0.2 }).reason).toBe('system_audio_bleed');
    expect(verifySpeakerAgainstProfile(soft, profile, { commActive: true, systemAudioPeak: 0 }).accepted).toBe(true);
    expect(verifySpeakerAgainstProfile(soft, profile, { commActive: true, systemAudioPeak: 0.08 }).reason).toBe('system_audio_bleed');

    // Pure broadband white noise rejected as non_speech regardless of profile.
    const noiseFeat = extractVoiceFeatures(synthWhiteNoise(0.6, 0.08));
    expect(noiseFeat.spectralFlatness).toBeGreaterThan(0.55);
    expect(noiseFeat.voicedRatio).toBeLessThan(0.12);
    const noiseVerdict = verifySpeakerAgainstProfile(noiseFeat, profile);
    expect(noiseVerdict).toEqual({ accepted: false, score: 0, reason: 'non_speech' });
    expect(verifySpeakerAgainstProfile(noiseFeat, null).reason).toBe('non_speech');

    // Quiet-room other wideband speaker rejected (old pitchCompat < 0.04 loophole closed).
    const otherSpeaker = extractVoiceFeatures(
      synthVoice({ f0Hz: 275, amplitude: 0.09, tilt: 0.96, formantBias: 1.5, harmonics: 28 }),
    );
    const mismatch = verifySpeakerAgainstProfile(otherSpeaker, profile, { systemAudioPeak: 0 });
    expect(mismatch.accepted).toBe(false);
    expect(mismatch.reason).toBe('speaker_mismatch');

    // Subtle other wideband speaker (closer pitch, shifted timbre/formants) also rejected in quiet room via v2 Mahalanobis + channel.
    const subtleOther = extractVoiceFeatures(
      synthVoice({ f0Hz: 190, amplitude: 0.09, tilt: 0.96, formantBias: 1.2, harmonics: 28 }),
    );
    const subtleMismatch = verifySpeakerAgainstProfile(subtleOther, profile, { systemAudioPeak: 0, durationMs: 380 });
    expect(subtleMismatch.accepted).toBe(false);
    expect(subtleMismatch.reason).toBe('speaker_mismatch');

    // Speaker bleed when systemAudioPeak >= 0.14 or windowMaxPeak >= 0.14 enforces score >= 0.64 & energy >= 1.15 * startThreshold.
    const quietBleed = extractVoiceFeatures(synthVoice({ f0Hz: 132, amplitude: 0.012, tilt: 0.66 }));
    const bleedWhilePlaying = verifySpeakerAgainstProfile(quietBleed, profile, {
      systemAudioPeak: 0.16,
    });
    expect(bleedWhilePlaying.accepted).toBe(false);
    expect(bleedWhilePlaying.reason).toBe('system_audio_bleed');

    // Uncalibrated profile also rejects quiet speaker bleed when PC speakers are loud (>= 0.12).
    const uncalBleed = verifySpeakerAgainstProfile(quietBleed, null, { systemAudioPeak: 0.2 });
    expect(uncalBleed.accepted).toBe(false);
    expect(uncalBleed.reason).toBe('system_audio_bleed');

    // PC loopback echo correlation rejects as pc_audio_echo even when uncalibrated.
    expect(
      verifySpeakerAgainstProfile(sameQuiet, null, { echoCorr: 0.56, loopbackRms: 0.02 }),
    ).toEqual({ accepted: false, score: 0, reason: 'pc_audio_echo' });
    expect(
      verifySpeakerAgainstProfile(sameQuiet, profile, { echoCorr: 0.48, commActive: true, loopbackRms: 0.012 }),
    ).toEqual({ accepted: false, score: 0, reason: 'pc_audio_echo' });
    expect(
      verifySpeakerAgainstProfile(sameQuiet, profile, { echoCorr: 0.50, commActive: false, loopbackRms: 0.02 }).accepted,
    ).toBe(true);
  });

  it('never false-rejects laptop microphones or cross-language English/Uzbek speech from the same operator', () => {
    const profile = buildVoiceProfile(0.0028, [
      extractVoiceFeatures(synthVoice({ f0Hz: 130, amplitude: 0.09, tilt: 0.66 })),
    ]);

    // Uncalibrated laptop mic with band-limited telephony ratio must NOT be rejected as external_speaker.
    const len = Math.round(SAMPLE_RATE * 0.55);
    const laptopClip = new Float32Array(len);
    for (let i = 0; i < len; i += 1) {
      const t = i / SAMPLE_RATE;
      const env = Math.min(1, i / 200, (len - i) / 200);
      laptopClip[i] =
        env *
        0.11 *
        (0.32 * Math.sin(2 * Math.PI * 450 * t) +
          0.28 * Math.sin(2 * Math.PI * 900 * t) +
          0.22 * Math.sin(2 * Math.PI * 1350 * t) +
          0.18 * Math.sin(2 * Math.PI * 1800 * t) +
          0.12 * Math.sin(2 * Math.PI * 2250 * t));
    }
    const laptopFeat = extractVoiceFeatures(laptopClip);
    expect(verifySpeakerAgainstProfile(laptopFeat, null, { durationMs: 550 }).accepted).toBe(true);

    // Calibrated profile with weak low-end (< 0.08) is also a laptop mic and must NOT false-reject.
    const weakLowProfile: DeepDiveVoiceProfile = { ...profile, lowBandRatio: 0.05 };
    expect(verifySpeakerAgainstProfile(laptopFeat, weakLowProfile, { durationMs: 550 }).reason).not.toBe(
      'external_speaker',
    );

    // Cross-language utterance (shifted pitch + slight timbre shift across Uzbek/English) stays accepted.
    const crossLang = extractVoiceFeatures(
      synthVoice({ f0Hz: 148, amplitude: 0.075, tilt: 0.72, formantBias: 0.15 }),
    );
    const crossRes = verifySpeakerAgainstProfile(crossLang, profile, { systemAudioPeak: 0 });
    expect(crossRes.accepted).toBe(true);
    expect(crossRes.reason).toBe('ok');
  });

  it('enforces widened F0 pitch variation thresholds (±80 Hz balanced, ±68 Hz strict) without loosening spoof gates', () => {
    const base = extractVoiceFeatures(synthVoice({ f0Hz: 130, amplitude: 0.09, tilt: 0.66 }));
    const profile = buildVoiceProfile(0.0028, [base]);
    const refF0 = profile.f0MedianHz;

    // +48 Hz prosody shift: accepted in both balanced and strict (<= 68 Hz).
    const shift48 = { ...base, f0MedianHz: refF0 + 48 };
    expect(verifySpeakerAgainstProfile(shift48, profile, { strictness: 'balanced' }).accepted).toBe(true);
    expect(verifySpeakerAgainstProfile(shift48, profile, { strictness: 'strict' }).accepted).toBe(true);

    // +74 Hz pitch jump: accepted in balanced (<= 80 Hz), rejected in strict (> 68 Hz).
    const shift74 = { ...base, f0MedianHz: refF0 + 74 };
    expect(verifySpeakerAgainstProfile(shift74, profile, { strictness: 'balanced' }).accepted).toBe(true);
    const strict74 = verifySpeakerAgainstProfile(shift74, profile, { strictness: 'strict' });
    expect(strict74.accepted).toBe(false);
    expect(strict74.reason).toBe('speaker_mismatch');

    // +92 Hz pitch jump: rejected in both balanced (> 80 Hz) and strict (> 68 Hz).
    const shift92 = { ...base, f0MedianHz: refF0 + 92 };
    expect(verifySpeakerAgainstProfile(shift92, profile, { strictness: 'balanced' }).accepted).toBe(false);
    expect(verifySpeakerAgainstProfile(shift92, profile, { strictness: 'strict' }).accepted).toBe(false);

    // Natural ±48 Hz extracted harmonic shift in balanced remains accepted.
    const shiftedSynth = extractVoiceFeatures(synthVoice({ f0Hz: 178, amplitude: 0.09, tilt: 0.66 }));
    expect(verifySpeakerAgainstProfile(shiftedSynth, profile, { strictness: 'balanced' }).accepted).toBe(true);
  });

  it('rejects synthetic telephony-band phone speaker audio only when calibrated profile has real low-end', () => {
    // Harmonics strictly inside 300-3400 Hz (450, 900, 1350, 1800, 2250, 2700 Hz).
    const len = Math.round(SAMPLE_RATE * 0.7);
    const phoneClip = new Float32Array(len);
    for (let i = 0; i < len; i += 1) {
      const t = i / SAMPLE_RATE;
      const env = Math.min(1, i / 200, (len - i) / 200);
      phoneClip[i] =
        env *
        0.11 *
        (0.32 * Math.sin(2 * Math.PI * 450 * t) +
          0.28 * Math.sin(2 * Math.PI * 900 * t) +
          0.22 * Math.sin(2 * Math.PI * 1350 * t) +
          0.18 * Math.sin(2 * Math.PI * 1800 * t) +
          0.12 * Math.sin(2 * Math.PI * 2250 * t));
    }
    const phoneFeat = extractVoiceFeatures(phoneClip);
    expect(phoneFeat.telephonyBandRatio).toBeGreaterThanOrEqual(0.95);
    expect(phoneFeat.lowBandRatio).toBeLessThan(0.02);
    expect(phoneFeat.highBandRatio).toBeLessThan(0.02);

    const uncal = verifySpeakerAgainstProfile(phoneFeat, null, { durationMs: 700 });
    expect(uncal.accepted).toBe(true);

    const profile = buildVoiceProfile(0.0028, [
      extractVoiceFeatures(synthVoice({ f0Hz: 130, amplitude: 0.09, tilt: 0.66 })),
    ]);
    const cal = verifySpeakerAgainstProfile(phoneFeat, profile, { durationMs: 700 });
    expect(cal).toEqual({ accepted: false, score: 0.15, reason: 'external_speaker' });
    // Short (<600ms) command is exempted from harsh external_speaker rejection.
    const shortRes = verifySpeakerAgainstProfile(phoneFeat, profile, { durationMs: 420 });
    expect(shortRes.reason).not.toBe('external_speaker');
  });

  it('maintains 100% backward compatibility with saved v1 12-dim voice profiles', () => {
    const opFeat = extractVoiceFeatures(synthVoice({ f0Hz: 132, amplitude: 0.09, tilt: 0.66 }));
    const raw12 = opFeat.cepstralMean.slice(0, 12);
    const norm12 = Math.sqrt(raw12.reduce((acc, v) => acc + v * v, 0));
    const v1Profile: DeepDiveVoiceProfile = {
      version: 1,
      cepstralMean: raw12.map((v) => v / norm12),
      f0MedianHz: 132,
      f0ToleranceHz: 45,
      calibratedFloorRms: 0.0025,
      speechRms: opFeat.speechRms,
      startThreshold: 0.006,
      continueThreshold: 0.0031,
      createdAt: '2026-12-01T00:00:00.000Z',
    };
    const sameRes = verifySpeakerAgainstProfile(opFeat, v1Profile, { systemAudioPeak: 0 });
    expect(sameRes.accepted).toBe(true);
    expect(sameRes.reason).toBe('ok');
    expect(sameRes.cepstralSim).toBeGreaterThan(0.99);

    const otherFeat = extractVoiceFeatures(
      synthVoice({ f0Hz: 245, amplitude: 0.09, tilt: 0.96, formantBias: 1.4, harmonics: 28 }),
    );
    const otherRes = verifySpeakerAgainstProfile(otherFeat, v1Profile, { systemAudioPeak: 0 });
    expect(otherRes.accepted).toBe(false);
    expect(otherRes.reason).toBe('speaker_mismatch');
  });

  it('extracts 10ms 5-channel envelope capped at 600 frames quickly and matches direct 512-pt DFT (< 1e-4)', () => {
    const referenceEnvelope512Dft = (samples: Float32Array): number[][] => {
      const N = 512;
      const frameLen = 400;
      const hopLen = 160;
      const binHz = SAMPLE_RATE / N;
      const lowStart = Math.max(1, Math.round(80 / binHz));
      const b0End = Math.round(300 / binHz);
      const b1End = Math.round(1000 / binHz);
      const b2End = Math.round(3000 / binHz);
      const b3End = Math.min(N / 2, Math.round(7000 / binHz));
      const envNorm = 2 / (frameLen * 0.3974);
      const totalFrames =
        samples.length <= hopLen ? 1 : Math.min(600, Math.ceil(samples.length / hopLen));
      const out: number[][] = [];
      for (let f = 0; f < totalFrames; f += 1) {
        const off = f * hopLen;
        const avail = Math.min(frameLen, samples.length - off);
        if (avail <= 0) {
          out.push([0, 0, 0, 0, 0]);
          continue;
        }
        let mean = 0;
        for (let n = 0; n < avail; n += 1) mean += samples[off + n];
        mean /= avail;
        let sumSq = 0;
        const windowed = new Float64Array(avail);
        for (let n = 0; n < avail; n += 1) {
          const c = samples[off + n] - mean;
          sumSq += c * c;
          const w = 0.54 - 0.46 * Math.cos((2 * Math.PI * n) / (frameLen - 1));
          windowed[n] = c * w;
        }
        const totalRms = Math.sqrt(sumSq / avail);
        if (totalRms <= 1e-7) {
          out.push([0, 0, 0, 0, 0]);
          continue;
        }
        let b0 = 0;
        let b1 = 0;
        let b2 = 0;
        let b3 = 0;
        for (let k = lowStart; k <= b3End; k += 1) {
          let re = 0;
          let im = 0;
          const base = (-2 * Math.PI * k) / N;
          for (let n = 0; n < avail; n += 1) {
            const ang = base * n;
            re += windowed[n] * Math.cos(ang);
            im += windowed[n] * Math.sin(ang);
          }
          const p = (re * re + im * im) / N;
          if (k <= b0End) b0 += p;
          else if (k <= b1End) b1 += p;
          else if (k <= b2End) b2 += p;
          else b3 += p;
        }
        out.push([
          totalRms,
          Math.sqrt(b0 * envNorm),
          Math.sqrt(b1 * envNorm),
          Math.sqrt(b2 * envNorm),
          Math.sqrt(b3 * envNorm),
        ]);
      }
      return out;
    };

    const voice1s = synthVoice({ f0Hz: 140, amplitude: 0.1, durationSec: 1.0, formantBias: 0.8, harmonics: 18 });
    // Warm up V8 JIT once so cold-start compilation on shared CI runners never masks true DSP speed.
    extractEnvelope10ms(voice1s.subarray(0, 1600));
    let env1s: ReturnType<typeof extractEnvelope10ms> = [];
    let bestElapsed1s = Infinity;
    for (let i = 0; i < 3; i += 1) {
      const t0 = performance.now();
      env1s = extractEnvelope10ms(voice1s);
      const elapsed = performance.now() - t0;
      if (elapsed < bestElapsed1s) bestElapsed1s = elapsed;
    }
    expect(env1s.length).toBe(100);
    expect(env1s[50]).toHaveLength(5);
    expect(env1s[50][0]).toBeGreaterThan(0.02);
    expect(env1s[50][1]).toBeGreaterThan(0.01); // 140 Hz & 280 Hz land in b0_80_300
    expect(bestElapsed1s).toBeLessThan(25);

    // Numerical equivalence against direct 512-pt real DFT on both full 1s and odd-length tail frames.
    const checkAgainstDft = (clip: Float32Array) => {
      const actual = extractEnvelope10ms(clip);
      const expected = referenceEnvelope512Dft(clip);
      expect(actual.length).toBe(expected.length);
      let maxDelta = 0;
      for (let f = 0; f < actual.length; f += 1) {
        for (let ch = 0; ch < 5; ch += 1) {
          const delta = Math.abs(actual[f][ch] - expected[f][ch]);
          if (delta > maxDelta) maxDelta = delta;
        }
      }
      expect(maxDelta).toBeLessThan(1e-4);
    };
    checkAgainstDft(voice1s.subarray(0, 1600)); // 10 full/partial frames
    checkAgainstDft(voice1s.subarray(0, 333)); // odd-length avail < FRAME_LEN

    // Warmed median/p95 benchmark separates true DSP regressions from cold-start noise.
    extractEnvelope10ms(voice1s);
    extractEnvelope10ms(voice1s);
    const runs: number[] = [];
    for (let i = 0; i < 15; i += 1) {
      const s = performance.now();
      extractEnvelope10ms(voice1s);
      runs.push(performance.now() - s);
    }
    runs.sort((a, b) => a - b);
    const median = runs[Math.floor(runs.length / 2)];
    const p95 = runs[Math.min(runs.length - 1, Math.floor(runs.length * 0.95))];
    expect(median).toBeLessThan(12);
    expect(p95).toBeLessThan(25);

    const longClip = new Float32Array(SAMPLE_RATE * 8); // 8s -> capped at 600 frames
    longClip.fill(0.05);
    expect(extractEnvelope10ms(longClip).length).toBe(600);
    expect(extractEnvelope10ms(new Float32Array(0))).toEqual([]);
  });

  it('applies 80Hz high-pass filter and p98/RMS soft-tanh normalization ignoring isolated click spikes', () => {
    // 20 Hz rumble + DC offset should be attenuated heavily; 1 kHz voice preserved.
    const len = SAMPLE_RATE;
    const rumble = new Float32Array(len);
    const voice = new Float32Array(len);
    for (let i = 0; i < len; i += 1) {
      const t = i / SAMPLE_RATE;
      rumble[i] = 0.25 + 0.15 * Math.sin(2 * Math.PI * 20 * t);
      voice[i] = 0.15 * Math.sin(2 * Math.PI * 1000 * t);
    }
    const rmsOf = (buf: Float32Array, start = 4000) => {
      let s = 0;
      for (let i = start; i < buf.length; i += 1) s += buf[i] * buf[i];
      return Math.sqrt(s / (buf.length - start));
    };
    const filtRumble = applyHighPass80Hz(rumble);
    const filtVoice = applyHighPass80Hz(voice);
    expect(rmsOf(filtRumble)).toBeLessThan(rmsOf(rumble) * 0.18);
    expect(rmsOf(filtVoice)).toBeGreaterThan(rmsOf(voice) * 0.94);

    // Quiet 0.02 speech with an isolated single-sample 0.95 click spike still gets boosted safely!
    const quietWithClick = synthVoice({ f0Hz: 140, amplitude: 0.025, durationSec: 0.5 });
    quietWithClick[1000] = 0.95;
    const normed = normalizeSoftVoiceSamples(quietWithClick);
    expect(rmsOf(normed, 500)).toBeGreaterThan(rmsOf(quietWithClick, 500) * 4);
    expect(Math.abs(normed[1000])).toBeLessThan(1.0);
    expect(Math.abs(normed[1000])).toBeGreaterThan(0.70);
    for (let i = 0; i < normed.length; i += 1) {
      expect(Number.isFinite(normed[i])).toBe(true);
      expect(Math.abs(normed[i])).toBeLessThan(1.0);
    }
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

  it('does not silently drop speech on headphones when echoCorr is low, even uncalibrated', () => {
    const profile = buildVoiceProfile(0.0028, [
      extractVoiceFeatures(synthVoice({ f0Hz: 130, amplitude: 0.09, tilt: 0.66 })),
    ]);
    const operator = extractVoiceFeatures(synthVoice({ f0Hz: 132, amplitude: 0.05, tilt: 0.66 }));
    const quietHeadphone = extractVoiceFeatures(synthVoice({ f0Hz: 132, amplitude: 0.012, tilt: 0.66 }));

    // Uncalibrated + loud headphone render audio + echoCorr = 0 -> accepted!
    expect(
      verifySpeakerAgainstProfile(quietHeadphone, null, {
        systemAudioPeak: 0.65,
        windowMaxPeak: 0.65,
        echoCorr: 0,
      }).accepted,
    ).toBe(true);
    // Calibrated + loud headphone render audio + echoCorr = 0.05 -> accepted!
    expect(
      verifySpeakerAgainstProfile(operator, profile, {
        systemAudioPeak: 0.55,
        windowMaxPeak: 0.55,
        echoCorr: 0.05,
      }).accepted,
    ).toBe(true);
    // Real speaker bleed with correlation evidence (echoCorr = 0.35) -> still rejected!
    expect(
      verifySpeakerAgainstProfile(quietHeadphone, null, {
        systemAudioPeak: 0.3,
        windowMaxPeak: 0.3,
        echoCorr: 0.35,
      }).reason,
    ).toBe('system_audio_bleed');
  });

  it('resamples 44.1 kHz with anti-aliasing, caps gain at 18x (skips faint hiss), and releases steady noise early', async () => {
    expect(MAX_SOFT_VOICE_GAIN).toBe(18);
    expect(VAD_CONTINUOUS_MAX_MS).toBe(10_000);
    expect(VAD_STEADY_NOISE_RELEASE_MS).toBe(1_800);

    // 44.1 kHz anti-aliased resampling: preserve 1 kHz voice, attenuate 14 kHz alias energy.
    const rate = 44100;
    const len = rate;
    const voice44 = new Float32Array(len);
    const high44 = new Float32Array(len);
    for (let i = 0; i < len; i += 1) {
      const t = i / rate;
      voice44[i] = 0.2 * Math.sin(2 * Math.PI * 1000 * t);
      high44[i] = 0.2 * Math.sin(2 * Math.PI * 14000 * t);
    }
    const rmsOf = (b: Float32Array, start = 200, end = b.length - 200) => {
      let s = 0;
      for (let i = start; i < end; i += 1) s += b[i] * b[i];
      return Math.sqrt(s / Math.max(1, end - start));
    };
    const v16 = downsampleTo16kFloat(voice44, rate);
    const h16 = downsampleTo16kFloat(high44, rate);
    expect(v16.length).toBe(16000);
    expect(rmsOf(v16)).toBeGreaterThan(rmsOf(voice44, 500, len - 500) * 0.9);
    expect(rmsOf(h16)).toBeLessThan(rmsOf(high44, 500, len - 500) * 0.1);

    // Very faint room hiss (amp 0.002) must NOT be amplified into loud static.
    const tiny = synthVoice({ f0Hz: 140, amplitude: 0.002, durationSec: 0.5 });
    const skipped = normalizeSoftVoiceSamples(tiny);
    expect(skipped).toBe(tiny);

    // Quiet real speech (amp 0.009) is capped at MAX_SOFT_VOICE_GAIN (18x), never 24x.
    const quietSpeech = synthVoice({ f0Hz: 140, amplitude: 0.009, durationSec: 0.5 });
    const boosted = normalizeSoftVoiceSamples(quietSpeech);
    const ratio = rmsOf(boosted, 400, boosted.length - 400) / rmsOf(quietSpeech, 400, quietSpeech.length - 400);
    expect(ratio).toBeLessThanOrEqual(18.05);
    expect(ratio).toBeGreaterThan(10);

    // Short 150ms utterance commits when minSpeechMs=120, and steady near-threshold noise releases cleanly.
    let now = 20_000;
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => now);
    const origNav = globalThis.navigator;
    const origWin = (globalThis as any).window;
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
      createScriptProcessor = () => ({
        connect: () => {},
        disconnect: () => {},
        set onaudioprocess(fn: typeof onAudio) {
          onAudio = fn;
        },
        get onaudioprocess() {
          return onAudio;
        },
      });
    }
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: {
        mediaDevices: {
          getUserMedia: vi.fn(async () => ({
            getAudioTracks: () => [{ readyState: 'live', stop: vi.fn(), onended: null }],
            getTracks: () => [{ readyState: 'live', stop: vi.fn(), onended: null }],
          })),
        },
      },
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
        minSpeechMs: 120,
        onSpeechCommit: (clip) => {
          commits.push(clip);
        },
      });
      // Short command ("och"): 3 frames spanning 150ms > 120ms -> commits on silence!
      now += 75;
      onAudio?.(makeFrame(0.03));
      now += 75;
      onAudio?.(makeFrame(0.03));
      now += 75;
      onAudio?.(makeFrame(0.03));
      now += 900;
      onAudio?.(makeFrame(0.0005));
      expect(commits.length).toBe(1);

      // Steady near-threshold noise (0.007 < startEffective * 1.15) after brief trigger releases after 1.8s.
      now += 100;
      onAudio?.(makeFrame(0.011));
      for (let i = 0; i < 20; i += 1) {
        now += 100;
        onAudio?.(makeFrame(0.007));
      }
      // Steady noise released without waiting 10s or 20s; let next quiet frame verify clean state.
      now += 100;
      onAudio?.(makeFrame(0.0005));
      expect(commits.length).toBe(1);
      await ctrl.stop();
    } finally {
      nowSpy.mockRestore();
      Object.defineProperty(globalThis, 'navigator', { configurable: true, value: origNav });
      if (origWin === undefined) delete (globalThis as any).window;
      else (globalThis as any).window = origWin;
    }
  });
});

export interface VoiceClipFeatures {
  cepstralMean: number[];
  f0MedianHz: number;
  f0IqrHz: number;
  voicedRatio: number;
  spectralCentroidHz: number;
  spectralFlatness: number;
  speechRms: number;
  durationMs: number;
}

export interface DeepDiveVoiceProfile {
  version: 1;
  cepstralMean: number[];
  f0MedianHz: number;
  f0ToleranceHz: number;
  calibratedFloorRms: number;
  speechRms: number;
  startThreshold: number;
  continueThreshold: number;
  createdAt: string;
}

export type SpeakerVerificationReason =
  | 'ok'
  | 'non_speech'
  | 'system_audio_bleed'
  | 'speaker_mismatch';

export interface SpeakerVerificationResult {
  accepted: boolean;
  score: number;
  cepstralSim?: number;
  pitchCompat?: number;
  reason: SpeakerVerificationReason;
}

const SAMPLE_RATE = 16000;
const FRAME_LEN = 400; // 25ms @ 16kHz
const HOP_LEN = 160; // 10ms @ 16kHz
const FFT_SIZE = 512;
const HALF_FFT = FFT_SIZE / 2;
const NUM_MEL_BANDS = 20;
const NUM_CEPSTRAL = 12;
const MIN_MEL_HZ = 80;
const MAX_MEL_HZ = 7600;
const MIN_F0_LAG = 42; // ~381 Hz
const MAX_F0_LAG = 228; // ~70 Hz
const PERIODIC_CORR_THRESHOLD = 0.35;

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.max(min, Math.min(max, value));
}

function hzToMel(hz: number): number {
  return 2595 * Math.log10(1 + hz / 700);
}

function melToHz(mel: number): number {
  return 700 * (10 ** (mel / 2595) - 1);
}

// Precompute Hamming window, FFT twiddle tables, Mel filterbank, and DCT-II basis once.
const HAMMING_WINDOW = new Float32Array(FRAME_LEN);
for (let n = 0; n < FRAME_LEN; n += 1) {
  HAMMING_WINDOW[n] = 0.54 - 0.46 * Math.cos((2 * Math.PI * n) / (FRAME_LEN - 1));
}

const BIT_REVERSE = new Uint16Array(FFT_SIZE);
{
  const bits = Math.round(Math.log2(FFT_SIZE));
  for (let i = 0; i < FFT_SIZE; i += 1) {
    let x = i;
    let r = 0;
    for (let b = 0; b < bits; b += 1) {
      r = (r << 1) | (x & 1);
      x >>= 1;
    }
    BIT_REVERSE[i] = r;
  }
}

const COS_TABLE = new Float32Array(HALF_FFT);
const SIN_TABLE = new Float32Array(HALF_FFT);
for (let i = 0; i < HALF_FFT; i += 1) {
  const angle = (-2 * Math.PI * i) / FFT_SIZE;
  COS_TABLE[i] = Math.cos(angle);
  SIN_TABLE[i] = Math.sin(angle);
}

interface SparseFilterBand {
  indices: Int32Array;
  weights: Float32Array;
}

const MEL_FILTERS: SparseFilterBand[] = (() => {
  const lowMel = hzToMel(MIN_MEL_HZ);
  const highMel = hzToMel(MAX_MEL_HZ);
  const binHz = SAMPLE_RATE / FFT_SIZE;
  const points: number[] = [];
  for (let i = 0; i < NUM_MEL_BANDS + 2; i += 1) {
    const mel = lowMel + ((highMel - lowMel) * i) / (NUM_MEL_BANDS + 1);
    points.push(melToHz(mel) / binHz);
  }
  const bands: SparseFilterBand[] = [];
  for (let m = 0; m < NUM_MEL_BANDS; m += 1) {
    const left = points[m];
    const center = points[m + 1];
    const right = points[m + 2];
    const idxs: number[] = [];
    const wts: number[] = [];
    const startBin = Math.max(1, Math.floor(left));
    const endBin = Math.min(HALF_FFT, Math.ceil(right));
    for (let k = startBin; k <= endBin; k += 1) {
      let w = 0;
      if (k >= left && k <= center && center > left) {
        w = (k - left) / (center - left);
      } else if (k > center && k <= right && right > center) {
        w = (right - k) / (right - center);
      }
      if (w > 1e-6) {
        idxs.push(k);
        wts.push(w);
      }
    }
    if (idxs.length === 0) {
      const nearest = clamp(Math.round(center), 1, HALF_FFT);
      idxs.push(nearest);
      wts.push(1);
    }
    bands.push({
      indices: Int32Array.from(idxs),
      weights: Float32Array.from(wts),
    });
  }
  return bands;
})();

// DCT-II matrix skipping c0 so cepstralMean captures vocal-tract timbre invariant to volume.
const DCT_MATRIX: Float32Array[] = [];
for (let c = 1; c <= NUM_CEPSTRAL; c += 1) {
  const row = new Float32Array(NUM_MEL_BANDS);
  const scale = Math.sqrt(2 / NUM_MEL_BANDS);
  for (let m = 0; m < NUM_MEL_BANDS; m += 1) {
    row[m] = scale * Math.cos((Math.PI * c * (m + 0.5)) / NUM_MEL_BANDS);
  }
  DCT_MATRIX.push(row);
}

// Reusable scratch buffers keep extraction allocation-minimal (<3ms per utterance).
const FFT_RE = new Float32Array(FFT_SIZE);
const FFT_IM = new Float32Array(FFT_SIZE);
const POWER_SPEC = new Float32Array(HALF_FFT + 1);
const MEL_LOG_ENERGIES = new Float32Array(NUM_MEL_BANDS);
const FRAME_WORK = new Float32Array(FRAME_LEN);

function fftInPlace(re: Float32Array, im: Float32Array): void {
  for (let i = 0; i < FFT_SIZE; i += 1) {
    const j = BIT_REVERSE[i];
    if (j > i) {
      const tr = re[i];
      re[i] = re[j];
      re[j] = tr;
      const ti = im[i];
      im[i] = im[j];
      im[j] = ti;
    }
  }
  for (let size = 2; size <= FFT_SIZE; size <<= 1) {
    const half = size >> 1;
    const step = FFT_SIZE / size;
    for (let start = 0; start < FFT_SIZE; start += size) {
      for (let k = 0; k < half; k += 1) {
        const twIdx = k * step;
        const wr = COS_TABLE[twIdx];
        const wi = SIN_TABLE[twIdx];
        const evenIdx = start + k;
        const oddIdx = evenIdx + half;
        const tr = wr * re[oddIdx] - wi * im[oddIdx];
        const ti = wr * im[oddIdx] + wi * re[oddIdx];
        re[oddIdx] = re[evenIdx] - tr;
        im[oddIdx] = im[evenIdx] - ti;
        re[evenIdx] += tr;
        im[evenIdx] += ti;
      }
    }
  }
}

function l2Normalize(vec: number[]): number[] {
  let normSq = 0;
  for (let i = 0; i < vec.length; i += 1) {
    const v = Number.isFinite(vec[i]) ? vec[i] : 0;
    normSq += v * v;
  }
  if (normSq <= 1e-12) {
    return new Array(vec.length).fill(0);
  }
  const inv = 1 / Math.sqrt(normSq);
  return vec.map((v) => (Number.isFinite(v) ? v * inv : 0));
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  if (sorted.length === 1) return sorted[0];
  const idx = clamp(p, 0, 1) * (sorted.length - 1);
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  const frac = idx - lo;
  return sorted[lo] * (1 - frac) + sorted[hi] * frac;
}

function estimateFrameF0(frame: Float32Array, len: number): number {
  let energy0 = 0;
  for (let i = 0; i < len; i += 1) {
    energy0 += frame[i] * frame[i];
  }
  if (energy0 <= 1e-9) return 0;

  const maxLag = Math.min(MAX_F0_LAG, len - 2);
  if (maxLag <= MIN_F0_LAG) return 0;

  const normCorr = new Float32Array(maxLag + 2);
  let bestCorr = 0;
  for (let lag = MIN_F0_LAG; lag <= maxLag; lag += 1) {
    let sum = 0;
    const limit = len - lag;
    for (let i = 0; i < limit; i += 1) {
      sum += frame[i] * frame[i + lag];
    }
    // Scale to approximate unbiased normalized autocorrelation.
    const denom = energy0 * (limit / len);
    const c = denom > 1e-12 ? sum / denom : 0;
    normCorr[lag] = c;
    if (c > bestCorr) bestCorr = c;
  }

  if (bestCorr < PERIODIC_CORR_THRESHOLD) return 0;

  // Prefer the earliest clear peak close to bestCorr to avoid octave-halving errors.
  const target = Math.max(PERIODIC_CORR_THRESHOLD, bestCorr * 0.88);
  let chosenLag = 0;
  for (let lag = MIN_F0_LAG; lag <= maxLag; lag += 1) {
    const val = normCorr[lag];
    if (val >= target && val >= normCorr[lag - 1] && val >= normCorr[lag + 1]) {
      chosenLag = lag;
      break;
    }
  }
  if (chosenLag === 0) return 0;

  // Parabolic interpolation for sub-sample pitch accuracy.
  const left = normCorr[chosenLag - 1];
  const center = normCorr[chosenLag];
  const right = normCorr[chosenLag + 1];
  const denom = left - 2 * center + right;
  const shift = Math.abs(denom) > 1e-9 ? clamp((0.5 * (left - right)) / denom, -0.5, 0.5) : 0;
  const refinedLag = chosenLag + shift;
  if (refinedLag <= 0) return 0;
  const hz = SAMPLE_RATE / refinedLag;
  return hz >= 70 && hz <= 380 ? hz : 0;
}

export function extractVoiceFeatures(samples16k: Float32Array): VoiceClipFeatures {
  const durationMs = Math.round((samples16k.length / SAMPLE_RATE) * 1000);
  if (!samples16k || samples16k.length === 0) {
    return {
      cepstralMean: new Array(NUM_CEPSTRAL).fill(0),
      f0MedianHz: 0,
      f0IqrHz: 0,
      voicedRatio: 0,
      spectralCentroidHz: 0,
      spectralFlatness: 1,
      speechRms: 0,
      durationMs: 0,
    };
  }

  let clipPeak = 0;
  for (let i = 0; i < samples16k.length; i += 1) {
    const abs = Math.abs(samples16k[i]);
    if (abs > clipPeak) clipPeak = abs;
  }
  const frameGate = Math.max(0.002, clipPeak * 0.12);

  const cepSum = new Float64Array(NUM_CEPSTRAL);
  const f0Values: number[] = [];
  let activeFrames = 0;
  let periodicFrames = 0;
  let centroidSum = 0;
  let flatnessSum = 0;
  let activeRmsSqSum = 0;

  const numFrames =
    samples16k.length < FRAME_LEN
      ? 1
      : Math.floor((samples16k.length - FRAME_LEN) / HOP_LEN) + 1;

  for (let f = 0; f < numFrames; f += 1) {
    const offset = f * HOP_LEN;
    const avail = Math.min(FRAME_LEN, samples16k.length - offset);
    if (avail <= 0) break;

    let sumSq = 0;
    for (let n = 0; n < avail; n += 1) {
      const s = samples16k[offset + n];
      sumSq += s * s;
    }
    const rms = Math.sqrt(sumSq / avail);
    if (rms <= frameGate) continue;

    activeFrames += 1;
    activeRmsSqSum += rms * rms;

    // Remove DC offset and prepare frame buffer for autocorrelation & windowed FFT.
    let mean = 0;
    for (let n = 0; n < avail; n += 1) mean += samples16k[offset + n];
    mean /= avail;
    for (let n = 0; n < FRAME_LEN; n += 1) {
      FRAME_WORK[n] = n < avail ? samples16k[offset + n] - mean : 0;
    }

    const f0 = estimateFrameF0(FRAME_WORK, avail);
    if (f0 > 0) {
      periodicFrames += 1;
      f0Values.push(f0);
    }

    FFT_RE.fill(0);
    FFT_IM.fill(0);
    for (let n = 0; n < FRAME_LEN; n += 1) {
      FFT_RE[n] = FRAME_WORK[n] * HAMMING_WINDOW[n];
    }
    fftInPlace(FFT_RE, FFT_IM);

    let magSum = 0;
    let weightedFreqSum = 0;
    let logPowerSum = 0;
    let powerSum = 0;
    const binHz = SAMPLE_RATE / FFT_SIZE;
    for (let k = 1; k <= HALF_FFT; k += 1) {
      const re = FFT_RE[k];
      const im = FFT_IM[k];
      const p = (re * re + im * im) / FFT_SIZE;
      POWER_SPEC[k] = p;
      const mag = Math.sqrt(p);
      magSum += mag;
      weightedFreqSum += k * binHz * mag;
      logPowerSum += Math.log(Math.max(p, 1e-12));
      powerSum += p;
    }

    centroidSum += magSum > 1e-12 ? weightedFreqSum / magSum : 0;
    const geoMean = Math.exp(logPowerSum / HALF_FFT);
    const arithMean = powerSum / HALF_FFT + 1e-12;
    flatnessSum += clamp(geoMean / arithMean, 0, 1);

    for (let m = 0; m < NUM_MEL_BANDS; m += 1) {
      const band = MEL_FILTERS[m];
      let e = 0;
      for (let j = 0; j < band.indices.length; j += 1) {
        e += POWER_SPEC[band.indices[j]] * band.weights[j];
      }
      MEL_LOG_ENERGIES[m] = Math.log(Math.max(e, 1e-12));
    }

    for (let c = 0; c < NUM_CEPSTRAL; c += 1) {
      const row = DCT_MATRIX[c];
      let acc = 0;
      for (let m = 0; m < NUM_MEL_BANDS; m += 1) {
        acc += row[m] * MEL_LOG_ENERGIES[m];
      }
      cepSum[c] += acc;
    }
  }

  if (activeFrames === 0) {
    return {
      cepstralMean: new Array(NUM_CEPSTRAL).fill(0),
      f0MedianHz: 0,
      f0IqrHz: 0,
      voicedRatio: 0,
      spectralCentroidHz: 0,
      spectralFlatness: 1,
      speechRms: 0,
      durationMs,
    };
  }

  const cepAvg: number[] = new Array(NUM_CEPSTRAL);
  for (let c = 0; c < NUM_CEPSTRAL; c += 1) {
    cepAvg[c] = cepSum[c] / activeFrames;
  }

  f0Values.sort((a, b) => a - b);
  const f0MedianHz = f0Values.length > 0 ? percentile(f0Values, 0.5) : 0;
  const f0IqrHz =
    f0Values.length >= 2 ? Math.max(0, percentile(f0Values, 0.75) - percentile(f0Values, 0.25)) : 0;

  return {
    cepstralMean: l2Normalize(cepAvg),
    f0MedianHz,
    f0IqrHz,
    voicedRatio: clamp(periodicFrames / activeFrames, 0, 1),
    spectralCentroidHz: centroidSum / activeFrames,
    spectralFlatness: clamp(flatnessSum / activeFrames, 0, 1),
    speechRms: Math.sqrt(activeRmsSqSum / activeFrames),
    durationMs,
  };
}

export function buildVoiceProfile(
  ambientFloorRms: number,
  sampleFeatures: VoiceClipFeatures[],
): DeepDiveVoiceProfile {
  const valid = sampleFeatures.filter(
    (item) => item && Array.isArray(item.cepstralMean) && item.cepstralMean.length === NUM_CEPSTRAL,
  );
  if (valid.length === 0) {
    throw new Error('At least one voice sample is required to build a voice profile.');
  }

  const cepAccum = new Array(NUM_CEPSTRAL).fill(0);
  for (const item of valid) {
    const norm = l2Normalize(item.cepstralMean);
    for (let c = 0; c < NUM_CEPSTRAL; c += 1) {
      cepAccum[c] += norm[c];
    }
  }
  const cepstralMean = l2Normalize(cepAccum.map((v) => v / valid.length));

  const f0Samples = valid
    .map((item) => item.f0MedianHz)
    .filter((hz) => Number.isFinite(hz) && hz > 0)
    .sort((a, b) => a - b);
  const f0MedianHz = f0Samples.length > 0 ? percentile(f0Samples, 0.5) : 0;
  const medianSpread = f0Samples.length >= 2 ? f0Samples[f0Samples.length - 1] - f0Samples[0] : 0;
  const avgIqr = valid.reduce((acc, item) => acc + Math.max(0, item.f0IqrHz || 0), 0) / valid.length;
  const combinedIqr = Math.max(avgIqr, medianSpread);
  const f0ToleranceHz = clamp(Math.max(45, combinedIqr * 2.2), 45, 110);

  const calibratedFloorRms = clamp(ambientFloorRms, 0.0015, 0.014);
  const speechRms =
    valid.reduce((acc, item) => acc + Math.max(0, item.speechRms || 0), 0) / valid.length;
  const startThreshold = clamp(Math.max(calibratedFloorRms * 1.75, speechRms * 0.24), 0.0045, 0.016);
  const continueThreshold = startThreshold * 0.52;

  return {
    version: 1,
    cepstralMean,
    f0MedianHz,
    f0ToleranceHz,
    calibratedFloorRms,
    speechRms,
    startThreshold,
    continueThreshold,
    createdAt: new Date().toISOString(),
  };
}

export function verifySpeakerAgainstProfile(
  features: VoiceClipFeatures,
  profile: DeepDiveVoiceProfile | null,
  opts?: { systemAudioPeak?: number; durationMs?: number },
): SpeakerVerificationResult {
  if (!features || (features.voicedRatio < 0.12 && features.spectralFlatness > 0.55)) {
    return { accepted: false, score: 0, reason: 'non_speech' };
  }

  const systemAudioPeak = Number.isFinite(opts?.systemAudioPeak)
    ? Math.max(0, opts?.systemAudioPeak ?? 0)
    : 0;

  if (profile === null) {
    if (systemAudioPeak >= 0.12) {
      return { accepted: false, score: 0, reason: 'system_audio_bleed' };
    }
    return { accepted: true, score: 1, reason: 'ok' };
  }

  const a = l2Normalize(features.cepstralMean);
  const b = l2Normalize(profile.cepstralMean);
  let dot = 0;
  const dims = Math.min(a.length, b.length);
  for (let i = 0; i < dims; i += 1) {
    dot += a[i] * b[i];
  }
  const cepstralSim = clamp((dot + 1) / 2, 0, 1);

  let pitchCompat = 0.72;
  if (features.f0MedianHz > 0 && profile.f0MedianHz > 0) {
    const tol = Math.max(1, profile.f0ToleranceHz || 45);
    const diff = Math.abs(features.f0MedianHz - profile.f0MedianHz);
    pitchCompat = Math.exp(-0.5 * ((diff / tol) ** 2));
  }

  const score = clamp(0.65 * cepstralSim + 0.35 * pitchCompat, 0, 1);
  // Two enrollment phrases do not cover pitch changes in short mixed commands.
  // In a quiet room keep the noise gate and reject only strong joint mismatches.
  const speakerActive = systemAudioPeak >= 0.12;
  const strongMismatch = (opts?.durationMs ?? 600) >= 500 &&
    features.speechRms > 2 * profile.startThreshold && pitchCompat < 0.04 && cepstralSim < 0.82;
  const tooQuietForBleed = speakerActive && features.speechRms < profile.startThreshold * 1.15;

  if (tooQuietForBleed || (speakerActive ? score < 0.72 : strongMismatch)) {
    return {
      accepted: false,
      score,
      cepstralSim,
      pitchCompat,
      reason: speakerActive ? 'system_audio_bleed' : 'speaker_mismatch',
    };
  }

  return {
    accepted: true,
    score,
    cepstralSim,
    pitchCompat,
    reason: 'ok',
  };
}

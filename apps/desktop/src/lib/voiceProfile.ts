export interface VoiceClipFeatures {
  cepstralMean: number[];
  cepstralStd: number[];
  deltaMean: number[];
  f0MedianHz: number;
  f0IqrHz: number;
  voicedRatio: number;
  spectralCentroidHz: number;
  spectralFlatness: number;
  speechRms: number;
  lowBandRatio: number;
  telephonyBandRatio: number;
  highBandRatio: number;
  directnessRatio: number;
  durationMs: number;
}

export interface DeepDiveVoiceProfile {
  version: 1 | 2;
  cepstralMean: number[];
  cepstralStd?: number[];
  deltaMean?: number[];
  lowBandRatio?: number;
  telephonyBandRatio?: number;
  highBandRatio?: number;
  directnessRatio?: number;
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
  | 'speaker_mismatch'
  | 'pc_audio_echo'
  | 'external_speaker';

export interface SpeakerVerificationResult {
  accepted: boolean;
  score: number;
  cepstralSim?: number;
  mahalanobisCompat?: number;
  pitchCompat?: number;
  channelCompat?: number;
  reason: SpeakerVerificationReason;
}

const SAMPLE_RATE = 16000;
const FRAME_LEN = 400; // 25ms @ 16kHz
const HOP_LEN = 160; // 10ms @ 16kHz
const FFT_SIZE = 512;
const HALF_FFT = FFT_SIZE / 2;
const NUM_MEL_BANDS = 20;
const NUM_CEPSTRAL = 16;
const NUM_DELTA = 8;
const MAX_ENVELOPE_FRAMES = 600;
const MIN_MEL_HZ = 80;
const MAX_MEL_HZ = 7600;
const BIN_HZ = SAMPLE_RATE / FFT_SIZE;
const LOW_BIN_START = Math.max(1, Math.round(80 / BIN_HZ)); // ~94 Hz
const LOW_BIN_END = Math.round(260 / BIN_HZ); // ~250 Hz
const TEL_BIN_START = Math.round(300 / BIN_HZ); // ~313 Hz
const TEL_BIN_END = Math.round(3400 / BIN_HZ); // ~3406 Hz
const HIGH_BIN_START = Math.round(3800 / BIN_HZ); // ~3813 Hz
const HIGH_BIN_END = Math.min(HALF_FFT, Math.round(7600 / BIN_HZ)); // ~7594 Hz
const ENV_B0_END = Math.round(300 / BIN_HZ);
const ENV_B1_END = Math.round(1000 / BIN_HZ);
const ENV_B2_END = Math.round(3000 / BIN_HZ);
const ENV_B3_END = Math.min(HALF_FFT, Math.round(7000 / BIN_HZ));
// Hamming window mean-square gain (~0.3974); one-sided spectrum scale matches time-domain RMS.
const ENV_BAND_NORM = 2 / (FRAME_LEN * 0.3974);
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

const COS_TABLE_256 = new Float32Array(HALF_FFT / 2);
const SIN_TABLE_256 = new Float32Array(HALF_FFT / 2);
for (let i = 0; i < HALF_FFT / 2; i += 1) {
  const angle = (-2 * Math.PI * i) / HALF_FFT;
  COS_TABLE_256[i] = Math.cos(angle);
  SIN_TABLE_256[i] = Math.sin(angle);
}

const BIT_REVERSE_256 = new Uint8Array(HALF_FFT);
{
  const bits = Math.round(Math.log2(HALF_FFT));
  for (let i = 0; i < HALF_FFT; i += 1) {
    let x = i;
    let r = 0;
    for (let b = 0; b < bits; b += 1) {
      r = (r << 1) | (x & 1);
      x >>= 1;
    }
    BIT_REVERSE_256[i] = r;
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
const RFFT_RE = new Float32Array(HALF_FFT);
const RFFT_IM = new Float32Array(HALF_FFT);
const POWER_SPEC = new Float32Array(HALF_FFT + 1);
const MEL_LOG_ENERGIES = new Float32Array(NUM_MEL_BANDS);
const FRAME_WORK = new Float32Array(FRAME_LEN);

function fft256InPlace(re: Float32Array, im: Float32Array): void {
  for (let i = 0; i < HALF_FFT; i += 1) {
    const j = BIT_REVERSE_256[i];
    if (j > i) {
      const tr = re[i];
      re[i] = re[j];
      re[j] = tr;
      const ti = im[i];
      im[i] = im[j];
      im[j] = ti;
    }
  }
  for (let size = 2; size <= HALF_FFT; size <<= 1) {
    const half = size >> 1;
    const step = HALF_FFT / size;
    for (let start = 0; start < HALF_FFT; start += size) {
      let twIdx = 0;
      for (let k = 0; k < half; k += 1) {
        const wr = COS_TABLE_256[twIdx];
        const wi = SIN_TABLE_256[twIdx];
        twIdx += step;
        const evenIdx = start + k;
        const oddIdx = evenIdx + half;
        const oddR = re[oddIdx];
        const oddI = im[oddIdx];
        const tr = wr * oddR - wi * oddI;
        const ti = wr * oddI + wi * oddR;
        re[oddIdx] = re[evenIdx] - tr;
        im[oddIdx] = im[evenIdx] - ti;
        re[evenIdx] += tr;
        im[evenIdx] += ti;
      }
    }
  }
}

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

function emptyFeatures(durationMs: number): VoiceClipFeatures {
  return {
    cepstralMean: new Array(NUM_CEPSTRAL).fill(0),
    cepstralStd: new Array(NUM_CEPSTRAL).fill(0),
    deltaMean: new Array(NUM_DELTA).fill(0),
    f0MedianHz: 0,
    f0IqrHz: 0,
    voicedRatio: 0,
    spectralCentroidHz: 0,
    spectralFlatness: 1,
    speechRms: 0,
    lowBandRatio: 0,
    telephonyBandRatio: 0,
    highBandRatio: 0,
    directnessRatio: 1,
    durationMs,
  };
}

export function extractEnvelope10ms(samples16k: Float32Array): number[][] {
  if (!samples16k || samples16k.length === 0) return [];
  const totalFrames =
    samples16k.length <= HOP_LEN
      ? 1
      : Math.min(MAX_ENVELOPE_FRAMES, Math.ceil(samples16k.length / HOP_LEN));
  const out: number[][] = new Array(totalFrames);

  for (let f = 0; f < totalFrames; f += 1) {
    const offset = f * HOP_LEN;
    const avail = Math.min(FRAME_LEN, samples16k.length - offset);
    if (avail <= 0) {
      out[f] = [0, 0, 0, 0, 0];
      continue;
    }

    let mean = 0;
    for (let n = 0; n < avail; n += 1) mean += samples16k[offset + n];
    mean /= avail;

    let sumSq = 0;
    const pairs = avail >> 1;
    for (let m = 0; m < pairs; m += 1) {
      const n = m << 1;
      const c0 = samples16k[offset + n] - mean;
      const c1 = samples16k[offset + n + 1] - mean;
      sumSq += c0 * c0 + c1 * c1;
      RFFT_RE[m] = c0 * HAMMING_WINDOW[n];
      RFFT_IM[m] = c1 * HAMMING_WINDOW[n + 1];
    }
    let filledPairs = pairs;
    if ((avail & 1) === 1) {
      const n = avail - 1;
      const c0 = samples16k[offset + n] - mean;
      sumSq += c0 * c0;
      RFFT_RE[pairs] = c0 * HAMMING_WINDOW[n];
      RFFT_IM[pairs] = 0;
      filledPairs = pairs + 1;
    }
    const totalRms = Math.sqrt(sumSq / avail);
    if (totalRms <= 1e-7) {
      out[f] = [0, 0, 0, 0, 0];
      continue;
    }
    // Zero only the packed tail corresponding to [avail..FRAME_LEN..FFT_SIZE].
    if (filledPairs < HALF_FFT) {
      RFFT_RE.fill(0, filledPairs);
      RFFT_IM.fill(0, filledPairs);
    }

    // 256-point packed real-to-complex FFT (even -> re, odd -> im), unpacking only LOW_BIN_START..ENV_B3_END.
    fft256InPlace(RFFT_RE, RFFT_IM);
    let b0 = 0;
    let b1 = 0;
    let b2 = 0;
    let b3 = 0;
    const unpackEnd = Math.min(ENV_B3_END, HALF_FFT - 1);
    for (let k = LOW_BIN_START; k <= unpackEnd; k += 1) {
      const mk = HALF_FFT - k;
      const zr = RFFT_RE[k];
      const zi = RFFT_IM[k];
      const zmR = RFFT_RE[mk];
      const zmI = RFFT_IM[mk];
      const er = 0.5 * (zr + zmR);
      const ei = 0.5 * (zi - zmI);
      const or = 0.5 * (zi + zmI);
      const oi = 0.5 * (zmR - zr);
      const wr = COS_TABLE[k];
      const wi = SIN_TABLE[k];
      const re = er + wr * or - wi * oi;
      const im = ei + wr * oi + wi * or;
      const p = (re * re + im * im) / FFT_SIZE;
      if (k <= ENV_B0_END) b0 += p;
      else if (k <= ENV_B1_END) b1 += p;
      else if (k <= ENV_B2_END) b2 += p;
      else b3 += p;
    }
    if (ENV_B3_END >= HALF_FFT) {
      const nyq = RFFT_RE[0] - RFFT_IM[0];
      b3 += (nyq * nyq) / FFT_SIZE;
    }

    out[f] = [
      totalRms,
      Math.sqrt(b0 * ENV_BAND_NORM),
      Math.sqrt(b1 * ENV_BAND_NORM),
      Math.sqrt(b2 * ENV_BAND_NORM),
      Math.sqrt(b3 * ENV_BAND_NORM),
    ];
  }
  return out;
}

export function extractVoiceFeatures(samples16k: Float32Array): VoiceClipFeatures {
  const durationMs = Math.round((samples16k.length / SAMPLE_RATE) * 1000);
  if (!samples16k || samples16k.length === 0) {
    return emptyFeatures(0);
  }

  let clipPeak = 0;
  for (let i = 0; i < samples16k.length; i += 1) {
    const abs = Math.abs(samples16k[i]);
    if (abs > clipPeak) clipPeak = abs;
  }
  const frameGate = Math.max(0.002, clipPeak * 0.12);

  const cepSum = new Float64Array(NUM_CEPSTRAL);
  const cepSqSum = new Float64Array(NUM_CEPSTRAL);
  const deltaAbsSum = new Float64Array(NUM_DELTA);
  const prevCep = new Float64Array(NUM_DELTA);
  let hasPrevCep = false;
  let deltaCount = 0;
  const f0Values: number[] = [];
  const activeRmsList: number[] = [];
  let activeFrames = 0;
  let periodicFrames = 0;
  let centroidSum = 0;
  let flatnessSum = 0;
  let activeRmsSqSum = 0;
  let lowPowerSum = 0;
  let telPowerSum = 0;
  let highPowerSum = 0;
  let voicePowerSum = 0;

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
    if (rms <= frameGate) {
      hasPrevCep = false;
      continue;
    }

    activeFrames += 1;
    activeRmsSqSum += rms * rms;
    activeRmsList.push(rms);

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
    for (let k = 1; k <= HALF_FFT; k += 1) {
      const re = FFT_RE[k];
      const im = FFT_IM[k];
      const p = (re * re + im * im) / FFT_SIZE;
      POWER_SPEC[k] = p;
      const mag = Math.sqrt(p);
      magSum += mag;
      weightedFreqSum += k * BIN_HZ * mag;
      logPowerSum += Math.log(Math.max(p, 1e-12));
      powerSum += p;
      if (k >= LOW_BIN_START && k <= HIGH_BIN_END) {
        voicePowerSum += p;
        if (k <= LOW_BIN_END) lowPowerSum += p;
        if (k >= TEL_BIN_START && k <= TEL_BIN_END) telPowerSum += p;
        if (k >= HIGH_BIN_START) highPowerSum += p;
      }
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
      cepSqSum[c] += acc * acc;
      if (c < NUM_DELTA) {
        if (hasPrevCep) {
          deltaAbsSum[c] += Math.abs(acc - prevCep[c]);
        }
        prevCep[c] = acc;
      }
    }
    if (hasPrevCep) deltaCount += 1;
    hasPrevCep = true;
  }

  if (activeFrames === 0) {
    return emptyFeatures(durationMs);
  }

  const rawCepAvg: number[] = new Array(NUM_CEPSTRAL);
  let rawNormSq = 0;
  for (let c = 0; c < NUM_CEPSTRAL; c += 1) {
    const avg = cepSum[c] / activeFrames;
    rawCepAvg[c] = avg;
    rawNormSq += avg * avg;
  }
  const rawNorm = Math.max(Math.sqrt(rawNormSq), 1e-6);
  const cepstralStd: number[] = new Array(NUM_CEPSTRAL);
  for (let c = 0; c < NUM_CEPSTRAL; c += 1) {
    const mean = rawCepAvg[c];
    const variance = Math.max(0, cepSqSum[c] / activeFrames - mean * mean);
    cepstralStd[c] = clamp(Math.sqrt(variance) / rawNorm, 0.04, 0.8);
  }

  const rawDelta: number[] = new Array(NUM_DELTA);
  let deltaNormSq = 0;
  for (let c = 0; c < NUM_DELTA; c += 1) {
    const v = deltaCount > 0 ? deltaAbsSum[c] / deltaCount : 0;
    rawDelta[c] = v;
    deltaNormSq += v * v;
  }
  const deltaMean = deltaNormSq > 1e-8 ? l2Normalize(rawDelta) : new Array(NUM_DELTA).fill(0);

  f0Values.sort((a, b) => a - b);
  const f0MedianHz = f0Values.length > 0 ? percentile(f0Values, 0.5) : 0;
  const f0IqrHz =
    f0Values.length >= 2 ? Math.max(0, percentile(f0Values, 0.75) - percentile(f0Values, 0.25)) : 0;

  activeRmsList.sort((a, b) => a - b);
  const medianRms = percentile(activeRmsList, 0.5);
  const p90Rms = percentile(activeRmsList, 0.9);
  const directnessRatio = medianRms > 1e-9 ? p90Rms / medianRms : 1;

  const bandDenom = Math.max(voicePowerSum, 1e-12);
  return {
    cepstralMean: l2Normalize(rawCepAvg),
    cepstralStd,
    deltaMean,
    f0MedianHz,
    f0IqrHz,
    voicedRatio: clamp(periodicFrames / activeFrames, 0, 1),
    spectralCentroidHz: centroidSum / activeFrames,
    spectralFlatness: clamp(flatnessSum / activeFrames, 0, 1),
    speechRms: Math.sqrt(activeRmsSqSum / activeFrames),
    lowBandRatio: clamp(lowPowerSum / bandDenom, 0, 1),
    telephonyBandRatio: clamp(telPowerSum / bandDenom, 0, 1),
    highBandRatio: clamp(highPowerSum / bandDenom, 0, 1),
    directnessRatio,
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

  const normalizedClips = valid.map((item) => l2Normalize(item.cepstralMean));
  const cepAccum = new Array(NUM_CEPSTRAL).fill(0);
  for (const norm of normalizedClips) {
    for (let c = 0; c < NUM_CEPSTRAL; c += 1) {
      cepAccum[c] += norm[c];
    }
  }
  const cepAvg = cepAccum.map((v) => v / valid.length);
  const cepstralMean = l2Normalize(cepAvg);

  // Combine intra-clip frame std and inter-clip spread in L2-normalized cepstral space.
  const cepstralStd = new Array(NUM_CEPSTRAL).fill(0.08);
  for (let c = 0; c < NUM_CEPSTRAL; c += 1) {
    let interVar = 0;
    let intraVar = 0;
    for (let i = 0; i < valid.length; i += 1) {
      const d = normalizedClips[i][c] - cepstralMean[c];
      interVar += d * d;
      const s = valid[i].cepstralStd?.[c] ?? 0.06;
      intraVar += s * s;
    }
    interVar /= valid.length;
    intraVar /= valid.length;
    cepstralStd[c] = clamp(Math.sqrt(interVar + intraVar), 0.06, 0.8);
  }

  const deltaAccum = new Array(NUM_DELTA).fill(0);
  let deltaSamples = 0;
  for (const item of valid) {
    if (Array.isArray(item.deltaMean) && item.deltaMean.length >= NUM_DELTA) {
      for (let c = 0; c < NUM_DELTA; c += 1) {
        deltaAccum[c] += item.deltaMean[c];
      }
      deltaSamples += 1;
    }
  }
  const deltaRaw = deltaSamples > 0 ? deltaAccum.map((v) => v / deltaSamples) : new Array(NUM_DELTA).fill(0);
  const deltaNormSq = deltaRaw.reduce((acc, v) => acc + v * v, 0);
  const deltaMean = deltaNormSq > 1e-8 ? l2Normalize(deltaRaw) : new Array(NUM_DELTA).fill(0);

  const avgField = (getter: (item: VoiceClipFeatures) => number, fallback: number) => {
    const vals = valid.map(getter).filter((v) => Number.isFinite(v));
    return vals.length > 0 ? vals.reduce((a, b) => a + b, 0) / vals.length : fallback;
  };
  const lowBandRatio = clamp(avgField((i) => i.lowBandRatio, 0), 0, 1);
  const telephonyBandRatio = clamp(avgField((i) => i.telephonyBandRatio, 0), 0, 1);
  const highBandRatio = clamp(avgField((i) => i.highBandRatio, 0), 0, 1);
  const directnessRatio = Math.max(1, avgField((i) => i.directnessRatio, 1));

  const f0Samples = valid
    .map((item) => item.f0MedianHz)
    .filter((hz) => Number.isFinite(hz) && hz > 0)
    .sort((a, b) => a - b);
  const f0MedianHz = f0Samples.length > 0 ? percentile(f0Samples, 0.5) : 0;
  const medianSpread = f0Samples.length >= 2 ? f0Samples[f0Samples.length - 1] - f0Samples[0] : 0;
  const avgIqr = valid.reduce((acc, item) => acc + Math.max(0, item.f0IqrHz || 0), 0) / valid.length;
  const combinedIqr = Math.max(avgIqr, medianSpread);
  const f0ToleranceHz = clamp(Math.max(28, combinedIqr * 2.0), 28, 65);

  const calibratedFloorRms = clamp(ambientFloorRms, 0.0015, 0.014);
  const speechRms =
    valid.reduce((acc, item) => acc + Math.max(0, item.speechRms || 0), 0) / valid.length;
  const startThreshold = clamp(Math.max(calibratedFloorRms * 1.75, speechRms * 0.24), 0.0045, 0.016);
  const continueThreshold = startThreshold * 0.52;

  return {
    version: 2,
    cepstralMean,
    cepstralStd,
    deltaMean,
    lowBandRatio,
    telephonyBandRatio,
    highBandRatio,
    directnessRatio,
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
  opts?: {
    systemAudioPeak?: number;
    windowMaxPeak?: number;
    commActive?: boolean;
    echoCorr?: number;
    loopbackRms?: number;
    durationMs?: number;
    strictness?: 'off' | 'balanced' | 'strict';
  },
): SpeakerVerificationResult {
  const strictness = opts?.strictness ?? 'balanced';
  const echoCorr = Number.isFinite(opts?.echoCorr) ? Math.max(0, opts?.echoCorr ?? 0) : 0;
  const systemAudioPeak = Number.isFinite(opts?.systemAudioPeak)
    ? Math.max(0, opts?.systemAudioPeak ?? 0)
    : 0;
  const windowMaxPeak = Number.isFinite(opts?.windowMaxPeak)
    ? Math.max(0, opts?.windowMaxPeak ?? 0)
    : 0;
  const loopbackLevel = Number.isFinite(opts?.loopbackRms)
    ? Math.max(0, opts?.loopbackRms ?? 0)
    : windowMaxPeak;
  const commActive = Boolean(opts?.commActive);

  // 1. Live WASAPI loopback echo correlation rejects PC/call speaker bleed even uncalibrated.
  if (
    (echoCorr >= 0.54 && loopbackLevel > 0.015) ||
    (commActive && echoCorr >= 0.46 && loopbackLevel > 0.01)
  ) {
    return { accepted: false, score: 0, reason: 'pc_audio_echo' };
  }

  const durationMs = opts?.durationMs ?? features?.durationMs ?? 0;
  const isShortCommand = durationMs > 0 && durationMs < 600;
  if (
    !features ||
    (features.voicedRatio < 0.12 &&
      features.spectralFlatness > 0.55 &&
      !(isShortCommand && (features.speechRms ?? 0) >= 0.008))
  ) {
    return { accepted: false, score: 0, reason: 'non_speech' };
  }

  if (strictness === 'off') {
    return { accepted: true, score: 1, reason: 'ok' };
  }

  const effectivePeak = Math.max(systemAudioPeak, windowMaxPeak);
  const hasEchoEvidence =
    opts?.echoCorr === undefined
      ? true
      : echoCorr >= 0.25 || (commActive && echoCorr >= 0.20);
  const speakerActive =
    hasEchoEvidence && (effectivePeak >= 0.14 || (commActive && effectivePeak >= 0.06));

  // 2. External phone speakerphone forensics (band-limited 300-3400 Hz telephony energy).
  // Exempt short (<600 ms) commands ("stop", "bos", "och") and only apply soft relative
  // bandpass heuristic when speaker energy is high to avoid rejecting normal headset speech.
  const telRatio = Number.isFinite(features.telephonyBandRatio) ? features.telephonyBandRatio : 0;
  const lowRatio = Number.isFinite(features.lowBandRatio) ? features.lowBandRatio : 1;
  const highRatio = Number.isFinite(features.highBandRatio) ? features.highBandRatio : 1;
  const classicNarrowband =
    profile?.lowBandRatio &&
    profile.lowBandRatio >= 0.08 &&
    telRatio >= 0.95 &&
    lowRatio < Math.min(0.02, profile.lowBandRatio * 0.25) &&
    highRatio < 0.02;
  const relativeBandpassSpoof =
    speakerActive &&
    profile?.lowBandRatio &&
    profile.lowBandRatio >= 0.12 &&
    telRatio >= 0.88 &&
    lowRatio < profile.lowBandRatio * 0.55 &&
    highRatio < 0.025;
  if ((classicNarrowband || relativeBandpassSpoof) && durationMs >= 600) {
    return { accepted: false, score: 0.15, reason: 'external_speaker' };
  }

  if (profile === null) {
    if (hasEchoEvidence && Math.max(systemAudioPeak, windowMaxPeak) >= 0.12) {
      return { accepted: false, score: 0, reason: 'system_audio_bleed' };
    }
    return { accepted: true, score: 1, reason: 'ok' };
  }

  // Use higher MFCC dimensions (skip c1 spectral tilt) with true cosine similarity in [0, 1]
  // so distinct vocal tracts separate cleanly instead of compressing near 0.95.
  const dims = Math.min(features.cepstralMean.length, profile.cepstralMean.length);
  const startDim = dims >= 8 ? 1 : 0;
  const a = l2Normalize(features.cepstralMean.slice(startDim, dims));
  const b = l2Normalize(profile.cepstralMean.slice(startDim, dims));
  let dot = 0;
  for (let i = 0; i < a.length; i += 1) {
    dot += a[i] * b[i];
  }
  const cepstralSim = clamp(dot, 0, 1);

  const hasV2Std =
    profile.version === 2 &&
    Array.isArray(profile.cepstralStd) &&
    profile.cepstralStd.length >= dims;
  let mahalanobisCompat = cepstralSim;
  if (hasV2Std) {
    const aFull = l2Normalize(features.cepstralMean.slice(0, dims));
    const bFull = l2Normalize(profile.cepstralMean.slice(0, dims));
    let mahaSq = 0;
    for (let i = startDim; i < dims; i += 1) {
      const s = clamp(profile.cepstralStd![i], 0.09, 0.8);
      const diff = (aFull[i] - bFull[i]) / s;
      mahaSq += diff * diff;
    }
    const count = Math.max(1, dims - startDim);
    mahalanobisCompat = clamp(Math.exp(-0.5 * (mahaSq / count)), 0, 1);
  }

  // Delta-cepstral dynamics similarity (v2 profiles).
  let deltaSim = 0.65;
  if (
    profile.version === 2 &&
    Array.isArray(profile.deltaMean) &&
    Array.isArray(features.deltaMean) &&
    profile.deltaMean.length >= 4 &&
    features.deltaMean.length >= 4
  ) {
    const dLen = Math.min(profile.deltaMean.length, features.deltaMean.length);
    const da = l2Normalize(features.deltaMean.slice(0, dLen));
    const db = l2Normalize(profile.deltaMean.slice(0, dLen));
    let dDot = 0;
    for (let i = 0; i < dLen; i += 1) dDot += da[i] * db[i];
    deltaSim = clamp(dDot, 0, 1);
  }

  const hasPitch = features.f0MedianHz > 0 && profile.f0MedianHz > 0;
  let pitchCompat = 0.72;
  let f0DiffHz = 0;
  if (hasPitch) {
    const effectiveTol = clamp(profile.f0ToleranceHz || 48, 40, 72);
    const rawDiff = Math.abs(features.f0MedianHz - profile.f0MedianHz);
    const doubledDiff = Math.abs(features.f0MedianHz - profile.f0MedianHz * 2);
    const halvedDiff = Math.abs(features.f0MedianHz - profile.f0MedianHz * 0.5);
    // Treat clean octave-doubling / halving pitch-tracker artifacts as equivalent to the fundamental.
    const octaveTolerance = Math.max(24, profile.f0MedianHz * 0.12);
    if (doubledDiff <= octaveTolerance || halvedDiff <= octaveTolerance * 0.6) {
      f0DiffHz = Math.min(rawDiff, doubledDiff, halvedDiff);
    } else {
      f0DiffHz = rawDiff;
    }
    pitchCompat = Math.exp(-0.5 * ((f0DiffHz / effectiveTol) ** 2));
  }

  const hasV2Bands =
    profile.version === 2 &&
    typeof profile.lowBandRatio === 'number' &&
    typeof profile.telephonyBandRatio === 'number' &&
    typeof profile.highBandRatio === 'number' &&
    Number.isFinite(features.lowBandRatio) &&
    Number.isFinite(features.telephonyBandRatio) &&
    Number.isFinite(features.highBandRatio);
  let channelCompat = 0.75;
  if (hasV2Bands) {
    const bandDelta =
      Math.abs(features.lowBandRatio - profile.lowBandRatio!) +
      Math.abs(features.telephonyBandRatio - profile.telephonyBandRatio!) +
      Math.abs(features.highBandRatio - profile.highBandRatio!);
    channelCompat = clamp(1 - bandDelta * 1.4, 0, 1);
  }

  const score = clamp(
    0.28 * cepstralSim +
      0.22 * mahalanobisCompat +
      0.28 * pitchCompat +
      0.12 * deltaSim +
      0.10 * channelCompat,
    0,
    1,
  );

  const minScore =
    strictness === 'strict'
      ? (speakerActive ? 0.76 : 0.66)
      : (speakerActive ? 0.68 : 0.58);
  const maxF0DiffHz = strictness === 'strict' ? 68 : 80;
  const minCep = strictness === 'strict' ? 0.26 : 0.20;
  const rejected = isShortCommand && !speakerActive
    ? score < Math.min(minScore, 0.45) && cepstralSim < 0.15
    : speakerActive
      ? score < minScore ||
        features.speechRms < profile.startThreshold * 1.15 ||
        (hasPitch && f0DiffHz > maxF0DiffHz)
      : score < minScore ||
        cepstralSim < minCep ||
        (hasPitch && f0DiffHz > maxF0DiffHz);

  if (rejected) {
    return {
      accepted: false,
      score,
      cepstralSim,
      mahalanobisCompat,
      pitchCompat,
      channelCompat,
      reason: speakerActive ? 'system_audio_bleed' : 'speaker_mismatch',
    };
  }

  return {
    accepted: true,
    score,
    cepstralSim,
    mahalanobisCompat,
    pitchCompat,
    channelCompat,
    reason: 'ok',
  };
}

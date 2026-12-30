import { acousticEnd } from './deepDive';
export interface RecordedVoiceClip {
  wavBase64: string;
  vadMs?: number;
  audioBase64?: string;
  format?: 'wav' | 'webm' | string;
  durationMs: number;
  peakLevel?: number;
  pcm16kSamples?: Float32Array;
}

export interface ActiveVoiceCapture {
  stop: () => Promise<RecordedVoiceClip>;
  getLevel?: () => number;
}

export interface VadFrameStats {
  rms: number;
  peak: number;
  crestFactor: number;
  zcr: number;
  impulsive: boolean;
}

/**
 * Classifies a raw PCM frame so impulsive mouse clicks, mechanical key taps,
 * and high-frequency hiss never trigger speech capture.
 */
export function analyzeVadFrame(samples: Float32Array, _sampleRate = 16000): VadFrameStats {
  const n = samples.length;
  if (n === 0) {
    return { rms: 0, peak: 0, crestFactor: 0, zcr: 0, impulsive: true };
  }
  let sumSq = 0;
  let peak = 0;
  let crossings = 0;
  let prev = Number.isFinite(samples[0]) ? samples[0] : 0;
  for (let i = 0; i < n; i += 1) {
    const s = Number.isFinite(samples[i]) ? samples[i] : 0;
    sumSq += s * s;
    const abs = Math.abs(s);
    if (abs > peak) peak = abs;
    if (i > 0 && ((prev >= 0 && s < 0) || (prev < 0 && s >= 0))) {
      crossings += 1;
    }
    prev = s;
  }
  const rms = Math.sqrt(sumSq / n);
  const crestFactor = peak / Math.max(rms, 1e-6);
  const zcr = n > 1 ? crossings / (n - 1) : 0;
  const impulsive = crestFactor > 4.2 || zcr > 0.36;
  return { rms, peak, crestFactor, zcr, impulsive };
}

/**
 * Rejects trimmed 16 kHz PCM clips that consist only of mouse clicks,
 * double-clicks, isolated keyboard clacks, or broadband high-frequency hiss.
 * Also reject long, near-sinusoidal hum before high-pass and gain normalization.
 */
export function isImpulsiveNoiseClip(samples16k: Float32Array, sampleRate = 16000): boolean {
  if (samples16k.length === 0) return true;
  const peak = computePeakAmplitude(samples16k);
  if (peak < 0.003) return true;

  const frameLen = Math.max(1, Math.round(sampleRate * 0.01));
  const numFrames = Math.ceil(samples16k.length / frameLen);
  const frameRms = new Float32Array(numFrames);
  const frameZcr = new Float32Array(numFrames);
  for (let f = 0; f < numFrames; f += 1) {
    const start = f * frameLen;
    const end = Math.min(samples16k.length, start + frameLen);
    const len = Math.max(1, end - start);
    let sumSq = 0;
    let crossings = 0;
    let prev = Number.isFinite(samples16k[start]) ? samples16k[start] : 0;
    for (let i = start; i < end; i += 1) {
      const s = Number.isFinite(samples16k[i]) ? samples16k[i] : 0;
      sumSq += s * s;
      if (i > start && ((prev >= 0 && s < 0) || (prev < 0 && s >= 0))) {
        crossings += 1;
      }
      prev = s;
    }
    frameRms[f] = Math.sqrt(sumSq / len);
    frameZcr[f] = len > 1 ? crossings / (len - 1) : 0;
  }

  const gate = Math.max(0.002, peak * 0.10);
  let activeFrames = 0;
  let activeSum = 0;
  let activeSqSum = 0;
  let activeZcrSum = 0;
  for (let f = 0; f < numFrames; f += 1) {
    if (frameRms[f] >= gate) {
      activeFrames += 1;
      activeSum += frameRms[f];
      activeSqSum += frameRms[f] * frameRms[f];
      activeZcrSum += frameZcr[f];
    }
  }
  if (activeFrames === 0) return true;

  const activeRms = Math.sqrt(activeSqSum / activeFrames);
  const activeZcr = activeZcrSum / activeFrames;
  const crest = peak / Math.max(activeRms, 1e-6);

  if (activeFrames <= 11 && (crest > 3.8 || activeZcr > 0.28)) return true;
  if (activeFrames <= 16 && crest > 5.8) return true;
  if (activeZcr > 0.38) return true;
  // Resampling can move broadband hiss just below the ZCR threshold.
  // Unlike short fricatives, it stays uniformly loud for many frames.
  if (activeFrames >= 55 && activeZcr > 0.36 && crest < 3) {
    const mean = activeSum / activeFrames;
    const variance = Math.max(0, activeSqSum / activeFrames - mean * mean);
    if (variance < (mean * 0.07) ** 2) return true;
  }
  // A steady tone has a peak/RMS ratio near sqrt(2). Require both a very
  // stable envelope and continuous energy. Keep short words and speech with
  // pauses or multiple formants, even when spoken softly over a running fan.
  if (activeFrames >= 55 && crest < 1.68 && activeZcr < 0.08) {
    let first = -1;
    let last = 0;
    let stable = 0;
    for (let f = 0; f < numFrames; f++) {
      if (frameRms[f] < gate) continue;
      if (first < 0) first = f;
      last = f;
      if (Math.abs(frameRms[f] - activeRms) <= activeRms * 0.12) stable++;
    }
    if (stable >= 0.95 * (last - first + 1)) return true;
  }
  return false;
}

export function computePeakAmplitude(samples: Float32Array): number {
  let peak = 0;
  for (let i = 0; i < samples.length; i++) {
    const abs = Math.abs(samples[i]);
    if (abs > peak) peak = abs;
  }
  return peak;
}

export function applyHighPass80Hz(samples16k: Float32Array): Float32Array {
  if (samples16k.length === 0) return samples16k;
  const out = new Float32Array(samples16k.length);
  let prevX = 0;
  let prevY = 0;
  for (let i = 0; i < samples16k.length; i += 1) {
    const x = Number.isFinite(samples16k[i]) ? samples16k[i] : 0;
    const y = 0.969 * (prevY + x - prevX);
    out[i] = y;
    prevX = x;
    prevY = y;
  }
  return out;
}

function softLimitSample(value: number): number {
  const abs = Math.abs(value);
  if (abs <= 0.70) return value;
  const compressed = 0.70 + 0.28 * Math.tanh((abs - 0.70) / 0.28);
  return value < 0 ? -compressed : compressed;
}

function computeP98Amplitude(samples: Float32Array, maxAbs: number): number {
  if (samples.length === 0 || maxAbs <= 0) return 0;
  if (samples.length < 64) {
    const absSorted = new Float32Array(samples.length);
    for (let i = 0; i < samples.length; i += 1) {
      absSorted[i] = Math.abs(samples[i]);
    }
    absSorted.sort();
    const idx = Math.min(absSorted.length - 1, Math.floor(absSorted.length * 0.98));
    return absSorted[idx];
  }
  const bins = 4096;
  const counts = new Uint32Array(bins);
  const invMax = (bins - 1) / maxAbs;
  for (let i = 0; i < samples.length; i += 1) {
    const abs = Math.abs(samples[i]);
    const b = Math.min(bins - 1, Math.max(0, Math.floor(abs * invMax)));
    counts[b] += 1;
  }
  const target = Math.ceil(samples.length * 0.98);
  let accum = 0;
  for (let b = 0; b < bins; b += 1) {
    accum += counts[b];
    if (accum >= target) {
      return (b / (bins - 1)) * maxAbs;
    }
  }
  return maxAbs;
}

function computeActiveFrameRms(samples: Float32Array, frameLen = 160): number {
  if (samples.length === 0) return 0;
  const numFrames = Math.ceil(samples.length / frameLen);
  const frameRms: number[] = [];
  for (let f = 0; f < numFrames; f += 1) {
    const start = f * frameLen;
    const end = Math.min(samples.length, start + frameLen);
    let sumSq = 0;
    for (let i = start; i < end; i += 1) {
      const s = samples[i];
      sumSq += s * s;
    }
    frameRms.push(Math.sqrt(sumSq / Math.max(1, end - start)));
  }
  if (frameRms.length === 0) return 0;
  const sorted = frameRms.slice().sort((a, b) => a - b);
  // Use p95 as reference so an isolated click/pop spike cannot poison the active gate.
  const refIdx = Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95));
  const refRms = sorted[refIdx];
  if (refRms <= 0.00001) return 0;
  const gate = Math.max(0.0005, refRms * 0.12);
  const maxActive = Math.max(refRms * 2.5, gate);
  let activeSqSum = 0;
  let activeCount = 0;
  for (let f = 0; f < frameRms.length; f += 1) {
    const r = frameRms[f];
    if (r >= gate && r <= maxActive) {
      activeSqSum += r * r;
      activeCount += 1;
    }
  }
  if (activeCount === 0) return refRms;
  return Math.sqrt(activeSqSum / activeCount);
}

export const MAX_SOFT_VOICE_GAIN = 18;

export function normalizeSoftVoiceSamples(samples: Float32Array): Float32Array {
  if (samples.length === 0) return samples;
  const peak = computePeakAmplitude(samples);
  if (peak < 0.00003) {
    return samples;
  }
  const p98 = computeP98Amplitude(samples, peak);
  const activeRms = computeActiveFrameRms(samples);
  if (p98 < 0.00003 && activeRms < 0.00001) {
    return samples;
  }
  // Never crank gain up on very faint room noise / hiss floors.
  if (p98 < 0.006 && activeRms < 0.002) {
    return samples;
  }
  if (p98 >= 0.70 && activeRms >= 0.14) {
    return samples;
  }
  const gainFromPeak = p98 > 0.00003 ? 0.70 / p98 : MAX_SOFT_VOICE_GAIN;
  const gainFromRms = activeRms > 0.00001 ? 0.14 / activeRms : gainFromPeak;
  const gain = Math.min(MAX_SOFT_VOICE_GAIN, Math.max(1, Math.min(gainFromRms, gainFromPeak * 1.5)));
  if (gain <= 1.01 && peak <= 0.98) {
    return samples;
  }
  const out = new Float32Array(samples.length);
  for (let i = 0; i < samples.length; i += 1) {
    const s = Number.isFinite(samples[i]) ? samples[i] : 0;
    out[i] = softLimitSample(s * gain);
  }
  return out;
}

export function downsampleTo16kFloat(samples: Float32Array, sourceRate: number): Float32Array {
  const targetRate = 16000;
  if (samples.length === 0 || sourceRate === targetRate || !Number.isFinite(sourceRate) || sourceRate <= 0) {
    return samples;
  }
  const ratio = sourceRate / targetRate;
  const outLength = Math.max(1, Math.round(samples.length / ratio));
  const out = new Float32Array(outLength);
  if (ratio < 1) {
    // Linear interpolation for upsampling (<16 kHz inputs).
    for (let i = 0; i < outLength; i += 1) {
      const srcPos = i * ratio;
      const idx = Math.floor(srcPos);
      const frac = srcPos - idx;
      const a = samples[Math.min(idx, samples.length - 1)] || 0;
      const b = samples[Math.min(idx + 1, samples.length - 1)] || a;
      out[i] = a + (b - a) * frac;
    }
    return out;
  }
  // Anti-aliased Blackman-windowed sinc low-pass resampler (~7.2 kHz cutoff at 16 kHz).
  // Eliminates alternating 2/3-sample box-average jitter at 44.1 kHz.
  const cutoff = (targetRate * 0.45) / sourceRate; // normalized to sourceRate (0..0.5)
  const halfTaps = Math.max(6, Math.ceil(4 * ratio));
  const twoCutoff = 2 * cutoff;
  const denom = 2 * halfTaps;
  for (let i = 0; i < outLength; i += 1) {
    const center = i * ratio;
    const minIdx = Math.max(0, Math.floor(center - halfTaps));
    const maxIdx = Math.min(samples.length - 1, Math.ceil(center + halfTaps));
    let acc = 0;
    let wSum = 0;
    for (let j = minIdx; j <= maxIdx; j += 1) {
      const d = j - center;
      const absD = Math.abs(d);
      if (absD > halfTaps) continue;
      const x = twoCutoff * d;
      const sinc = Math.abs(x) < 1e-6 ? 1 : Math.sin(Math.PI * x) / (Math.PI * x);
      const t = (d + halfTaps) / denom;
      const window = 0.42 - 0.5 * Math.cos(2 * Math.PI * t) + 0.08 * Math.cos(4 * Math.PI * t);
      const w = sinc * window;
      acc += samples[j] * w;
      wSum += w;
    }
    out[i] = wSum > 1e-8 ? acc / wSum : samples[Math.min(Math.round(center), samples.length - 1)] || 0;
  }
  return out;
}

function floatToPcm16(samples: Float32Array): Int16Array {
  const out = new Int16Array(samples.length);
  for (let i = 0; i < samples.length; i++) {
    const clamped = Math.max(-1, Math.min(1, samples[i]));
    out[i] = clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff;
  }
  return out;
}

export function trimSpeechSilence(samples16k: Float32Array, sampleRate = 16000): Float32Array {
  if (samples16k.length === 0) return samples16k;
  const frameLen = Math.max(1, Math.round(sampleRate * 0.01));
  const numFrames = Math.ceil(samples16k.length / frameLen);
  const frameRms = new Float32Array(numFrames);
  let peakRms = 0;
  for (let f = 0; f < numFrames; f++) {
    const start = f * frameLen;
    const end = Math.min(samples16k.length, start + frameLen);
    let sumSq = 0;
    for (let i = start; i < end; i++) {
      const s = samples16k[i];
      sumSq += s * s;
    }
    const rms = Math.sqrt(sumSq / Math.max(1, end - start));
    frameRms[f] = rms;
    if (rms > peakRms) peakRms = rms;
  }
  if (peakRms < 0.0001) return samples16k;

  const activeGate = Math.max(0.0012, Math.min(0.006, peakRms * 0.07));
  let firstActive = -1;
  let lastActive = -1;
  for (let f = 0; f < numFrames; f++) {
    if (frameRms[f] >= activeGate) {
      if (firstActive === -1) firstActive = f;
      lastActive = f;
    }
  }
  if (firstActive === -1 || lastActive === -1) return samples16k;

  const leadSamples = Math.round(sampleRate * 0.18);
  const tailSamples = Math.round(sampleRate * 0.20);
  const startIdx = Math.max(0, firstActive * frameLen - leadSamples);
  const endIdx = Math.min(samples16k.length, (lastActive + 1) * frameLen + tailSamples);
  if (endIdx <= startIdx) return samples16k;
  return samples16k.slice(startIdx, endIdx);
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function encodeWavBase64(pcm16: Int16Array, sampleRate = 16000): string {
  const dataBytes = pcm16.length * 2;
  const buffer = new ArrayBuffer(44 + dataBytes);
  const view = new DataView(buffer);
  const writeStr = (offset: number, s: string) => {
    for (let i = 0; i < s.length; i++) view.setUint8(offset + i, s.charCodeAt(i));
  };
  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + dataBytes, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeStr(36, 'data');
  view.setUint32(40, dataBytes, true);
  for (let i = 0; i < pcm16.length; i++) {
    view.setInt16(44 + i * 2, pcm16[i], true);
  }
  return bytesToBase64(new Uint8Array(buffer));
}

async function openMicStreamWithFallback(): Promise<MediaStream> {
  // Enable hardware/WebRTC AEC + NS + AGC first; fall back cleanly if driver rejects constraints.
  const presets: MediaStreamConstraints[] = [
    {
      audio: {
        channelCount: 1,
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      },
    },
    { audio: true },
  ];
  let lastErr: any = null;
  for (const constraints of presets) {
    try {
      const stream = await navigator.mediaDevices.getUserMedia(constraints);
      const track = stream.getAudioTracks()[0];
      if (track && track.readyState !== 'ended') {
        return stream;
      }
      stream.getTracks().forEach((t) => t.stop());
    } catch (err: any) {
      lastErr = err;
    }
  }
  throw lastErr || new Error('No active microphone input track detected.');
}

export async function startVoiceCapture(): Promise<ActiveVoiceCapture> {
  if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia) {
    throw new Error('Microphone capture is unavailable in this environment');
  }
  const stream = await openMicStreamWithFallback();

  let ctx: AudioContext | null = null;
  try {
    const AudioCtx = window.AudioContext || (window as any).webkitAudioContext;
    ctx = new AudioCtx();
    if (ctx.state === 'suspended') {
      await ctx.resume().catch(() => {});
    }

    const source = ctx.createMediaStreamSource(stream);
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 1024;
    const analyserBuf = new Float32Array(analyser.fftSize);
    const processor = ctx.createScriptProcessor(2048, 1, 1);
    // Zero-gain sink keeps WebAudio processing graph active without feeding mic back to speakers
    const silentSink = ctx.createGain();
    silentSink.gain.value = 0;

    const chunks: Float32Array[] = [];
    let latestLevel = 0;
    let observedPeak = 0;
    const startedAt = Date.now();

    processor.onaudioprocess = (e) => {
      const channel = e.inputBuffer.getChannelData(0);
      const copy = new Float32Array(channel);
      chunks.push(copy);
      const pk = computePeakAmplitude(copy);
      latestLevel = pk;
      if (pk > observedPeak) observedPeak = pk;
    };

    source.connect(analyser);
    source.connect(processor);
    processor.connect(silentSink);
    silentSink.connect(ctx.destination);

    let mediaRecorder: MediaRecorder | null = null;
    let recorderMime = 'audio/webm';
    const recordedBlobs: Blob[] = [];
    if (typeof MediaRecorder !== 'undefined') {
      try {
        const mimeType = MediaRecorder.isTypeSupported('audio/webm;codecs=opus')
          ? 'audio/webm;codecs=opus'
          : MediaRecorder.isTypeSupported('audio/webm')
            ? 'audio/webm'
            : '';
        if (mimeType) recorderMime = mimeType;
        mediaRecorder = mimeType ? new MediaRecorder(stream, { mimeType }) : new MediaRecorder(stream);
        mediaRecorder.ondataavailable = (ev) => {
          if (ev.data && ev.data.size > 0) {
            recordedBlobs.push(ev.data);
          }
        };
        mediaRecorder.start(200);
      } catch {
        mediaRecorder = null;
      }
    }

    const audioCtx = ctx;
    return {
      getLevel: () => {
        try {
          analyser.getFloatTimeDomainData(analyserBuf);
          const live = computePeakAmplitude(analyserBuf);
          return Math.max(latestLevel, live);
        } catch {
          return latestLevel;
        }
      },
      stop: async () => {
        try {
          if (mediaRecorder && mediaRecorder.state !== 'inactive') {
            await new Promise<void>((resolve) => {
              const done = () => resolve();
              mediaRecorder!.onstop = done;
              try {
                mediaRecorder!.stop();
              } catch {
                resolve();
              }
              window.setTimeout(done, 500);
            });
          }
          try {
            processor.disconnect();
            analyser.disconnect();
            source.disconnect();
            silentSink.disconnect();
          } catch {}
        } finally {
          stream.getTracks().forEach((t) => t.stop());
        }

        let sampleRate = audioCtx.sampleRate || 44100;
        const totalLen = chunks.reduce((acc, c) => acc + c.length, 0);
        let merged = new Float32Array(totalLen);
        let offset = 0;
        for (const c of chunks) {
          merged.set(c, offset);
          offset += c.length;
        }

        let peak = Math.max(observedPeak, computePeakAmplitude(merged));

        if ((merged.length === 0 || peak < 0.00003) && recordedBlobs.length > 0) {
          try {
            const blob = new Blob(recordedBlobs, { type: recordedBlobs[0]?.type || recorderMime });
            const arrBuf = await blob.arrayBuffer();
            const decoded = await audioCtx.decodeAudioData(arrBuf.slice(0));
            const ch0 = decoded.getChannelData(0);
            if (ch0 && ch0.length > 0) {
              merged = new Float32Array(ch0);
              sampleRate = decoded.sampleRate || sampleRate;
              peak = computePeakAmplitude(merged);
            }
          } catch {
            // If WebView2 cannot decode webm locally, send compressed webm directly to Whisper
            if (recordedBlobs.length > 0) {
              const blob = new Blob(recordedBlobs, { type: recordedBlobs[0]?.type || recorderMime });
              const rawBytes = new Uint8Array(await blob.arrayBuffer());
              if (rawBytes.byteLength > 256) {
                try {
                  await audioCtx.close();
                } catch {}
                const webmB64 = bytesToBase64(rawBytes);
                return {
                  wavBase64: webmB64,
                  audioBase64: webmB64,
                  format: 'webm',
                  durationMs: Math.max(0, Date.now() - startedAt),
                  peakLevel: Math.max(0.01, peak),
                };
              }
            }
          }
        }

        try {
          await audioCtx.close();
        } catch {}

        const durationMs = Math.max(0, Date.now() - startedAt);
        if (merged.length === 0 || peak < 0.00003) {
          throw new Error(
            'No microphone sound detected (flat 0 signal). Check Windows Settings -> Sound -> Input device volume/mute.',
          );
        }

        const raw16k = downsampleTo16kFloat(merged, sampleRate);
        const trimmed16k = trimSpeechSilence(raw16k, 16000);
        const filtered16k = applyHighPass80Hz(trimmed16k);
        const normalized = normalizeSoftVoiceSamples(filtered16k);
        const pcm16 = floatToPcm16(normalized);
        const wavBase64 = encodeWavBase64(pcm16, 16000);
        return {
          wavBase64,
          audioBase64: wavBase64,
          format: 'wav',
          durationMs,
          peakLevel: peak,
          pcm16kSamples: filtered16k,
        };
      },
    };
  } catch (err) {
    stream.getTracks().forEach((t) => t.stop());
    if (ctx) {
      try {
        await ctx.close();
      } catch {}
    }
    throw err;
  }
}

let activeAudioEl: HTMLAudioElement | null = null;

export function stopActiveAudio(): void {
  if (activeAudioEl) {
    try {
      activeAudioEl.pause();
      activeAudioEl.currentTime = 0;
    } catch {}
    activeAudioEl = null;
  }
}

export async function playVoiceDataUrl(
  dataUrl: string,
  onEnded?: () => void,
): Promise<void> {
  stopActiveAudio();
  if (!dataUrl || !dataUrl.startsWith('data:audio/')) {
    onEnded?.();
    throw new Error('Voice synthesis did not return playable audio.');
  }
  const audio = new Audio(dataUrl);
  activeAudioEl = audio;
  audio.onended = () => {
    if (activeAudioEl === audio) activeAudioEl = null;
    onEnded?.();
  };
  audio.onerror = () => {
    if (activeAudioEl === audio) activeAudioEl = null;
    onEnded?.();
  };
  try {
    await audio.play();
  } catch (err: any) {
    if (activeAudioEl === audio) activeAudioEl = null;
    onEnded?.();
    throw new Error(err?.message || 'Failed to play synthesized voice audio.');
  }
}

export function splitVoiceSentences(text: string): string[] {
  const cleaned = text
    .replace(/```[\s\S]*?```/g, ' code snippet omitted ')
    .replace(/[#>*_`]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return [];
  const rawParts = cleaned.split(/(?<=[.!?])\s+/);
  const chunks: string[] = [];
  let buf = '';
  for (const part of rawParts) {
    const p = part.trim();
    if (!p) continue;
    if (!buf) {
      buf = p;
    } else if (buf.length + p.length + 1 <= 240) {
      buf = `${buf} ${p}`;
    } else {
      chunks.push(buf);
      buf = p;
    }
    if (buf.length >= 240) {
      chunks.push(buf);
      buf = '';
    }
  }
  if (buf) chunks.push(buf);
  return chunks;
}

export interface LiveVadOptions {
  onSpeechEvidence?: (samples16k: Float32Array) => void;
  onDiscard?: () => void;
  oneTurn?: boolean;
  silenceThreshold?: number;
  continueThreshold?: number;
  silenceDurationMs?: number;
  minSpeechMs?: number;
  onLevel?: (rms: number) => void;
  // Never let pre-roll collected during private listening cross into a cloud turn.
  localOnly?: () => boolean;
  onSpeechStart?: () => void;
  onSpeechCommit?: (capture: RecordedVoiceClip) => void | Promise<void>;
  onError?: (err: Error) => void;
  onTrackEnded?: () => void;
}

export interface LiveVadController {
  finish?: () => void;
  stop: () => Promise<void>;
  isListening: () => boolean;
  getLevel: () => number;
  setPaused: (paused: boolean) => void;
  isPaused: () => boolean;
  setDynamicThresholds: (next: { startThreshold: number; continueThreshold: number }) => void;
}

export const VAD_NOISE_FLOOR_MIN = 0.002;
export const VAD_NOISE_FLOOR_MAX = 0.018;
export const VAD_NOISE_FLOOR_MULT = 1.65;
export const VAD_PRE_ROLL_FRAMES = 9;
// The recorder and the interruption guard must use the same voiced duration.
export const VAD_CUT_IN_MS = 420;
export const VAD_CONTINUOUS_MAX_MS = 10_000;
export const VAD_STEADY_NOISE_RELEASE_MS = 1_800;

export function updateAdaptiveNoiseFloor(current: number, rms: number, alpha = 0.08): number {
  const safeRms = Number.isFinite(rms) && rms >= 0 ? rms : VAD_NOISE_FLOOR_MIN;
  const base = Number.isFinite(current) ? current : VAD_NOISE_FLOOR_MIN;
  const next = base * (1 - alpha) + safeRms * alpha;
  return Math.max(VAD_NOISE_FLOOR_MIN, Math.min(VAD_NOISE_FLOOR_MAX, next));
}

export function computeEffectiveVoiceThreshold(silenceThreshold: number, noiseFloor: number): number {
  const clampedFloor = Math.max(VAD_NOISE_FLOOR_MIN, Math.min(VAD_NOISE_FLOOR_MAX, noiseFloor));
  return Math.max(silenceThreshold, clampedFloor * VAD_NOISE_FLOOR_MULT);
}

export type MicErrorKind = 'permission_denied' | 'no_device' | 'unavailable' | 'other';

export interface MicErrorInfo {
  code: MicErrorKind;
  message: string;
}

export function classifyMicError(err: unknown): MicErrorInfo {
  const name = String((err as { name?: string })?.name || '').toLowerCase();
  const rawMessage = String((err as { message?: string })?.message || err || '').trim();
  const lower = rawMessage.toLowerCase();

  if (
    name === 'notallowederror' ||
    name === 'permissiondeniederror' ||
    name === 'securityerror' ||
    lower.includes('permission denied') ||
    lower.includes('not allowed') ||
    lower.includes('denied by system')
  ) {
    return {
      code: 'permission_denied',
      message: 'Microphone permission denied. Allow microphone access in Windows or browser settings and retry.',
    };
  }

  if (
    name === 'notfounderror' ||
    name === 'devicesnotfounderror' ||
    name === 'overconstrainederror' ||
    lower.includes('no microphone') ||
    lower.includes('requested device not found') ||
    lower.includes('no active microphone')
  ) {
    return {
      code: 'no_device',
      message: 'No microphone detected. Connect an input device and retry.',
    };
  }

  if (
    lower.includes('unavailable') ||
    lower.includes('web audio api is unavailable') ||
    lower.includes('getusermedia')
  ) {
    return {
      code: 'unavailable',
      message: 'Microphone recording is unavailable in this environment.',
    };
  }

  return {
    code: 'other',
    message: rawMessage || 'Microphone error. Check your input device and retry.',
  };
}

export async function captureAmbientNoiseFloor(durationMs = 1500): Promise<number> {
  if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia) {
    throw new Error('Microphone recording is unavailable in this environment.');
  }
  const stream = await openMicStreamWithFallback();
  const AudioCtx =
    window.AudioContext ||
    (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
  if (!AudioCtx) {
    stream.getTracks().forEach((t) => t.stop());
    throw new Error('Web Audio API is unavailable.');
  }
  const audioCtx = new AudioCtx();
  try {
    if (audioCtx.state === 'suspended') {
      await audioCtx.resume().catch(() => {});
    }
    const source = audioCtx.createMediaStreamSource(stream);
    const processor = audioCtx.createScriptProcessor(2048, 1, 1);
    const silentSink = audioCtx.createGain();
    silentSink.gain.value = 0;

    const rmsSamples: number[] = [];
    processor.onaudioprocess = (ev) => {
      const input = ev.inputBuffer.getChannelData(0);
      let sumSq = 0;
      for (let i = 0; i < input.length; i += 1) {
        const s = input[i];
        sumSq += s * s;
      }
      const rms = Math.sqrt(sumSq / Math.max(1, input.length));
      if (Number.isFinite(rms) && rms >= 0) {
        rmsSamples.push(rms);
      }
    };

    source.connect(processor);
    processor.connect(silentSink);
    silentSink.connect(audioCtx.destination);

    await new Promise<void>((resolve) => {
      window.setTimeout(resolve, Math.max(200, durationMs));
    });

    try {
      processor.disconnect();
      source.disconnect();
      silentSink.disconnect();
    } catch {}

    if (rmsSamples.length === 0) return VAD_NOISE_FLOOR_MIN;
    rmsSamples.sort((a, b) => a - b);
    const p75Idx = Math.min(rmsSamples.length - 1, Math.floor(rmsSamples.length * 0.75));
    return Math.max(VAD_NOISE_FLOOR_MIN, Math.min(VAD_NOISE_FLOOR_MAX, rmsSamples[p75Idx]));
  } finally {
    stream.getTracks().forEach((t) => t.stop());
    try {
      await audioCtx.close();
    } catch {}
  }
}

// Each input block advances the resampler only as far as the complete
// right-hand sinc window. Absolute sample indices preserve phase at 44.1 kHz.
// A full buffer invalidates a turn rather than committing a truncated command.
export class EndpointPcm {
  private readonly output: Float32Array;
  private cursor = 0;
  private tail = new Float32Array(0);
  private inputOffset = 0;
  private overflow = false;
  peak = 0;
  constructor(private readonly rate: number, seconds = 21) {
    this.output = new Float32Array(seconds * 16000);
  }
  write(input: Float32Array, final = false) {
    if (this.overflow) return;
    this.peak = Math.max(this.peak, computePeakAmplitude(input));
    const block = new Float32Array(this.tail.length + input.length);
    block.set(this.tail);
    block.set(input,this.tail.length);
    const ratio = this.rate / 16000;
    const radius = Math.max(6,Math.ceil(4*ratio));
    const end = this.inputOffset + block.length;
    const limit = final ? Math.round(end/ratio) : Math.max(0,Math.floor((end-radius)/ratio));
    if (limit > this.output.length) { this.overflow = true; return; }
    const cutoff = .9 / ratio;
    while (this.cursor < limit) {
      const center = this.cursor * ratio - this.inputOffset;
      let value = 0, sum = 0;
      if (ratio <= 1) {
        const a = Math.floor(center), f = center-a;
        value = block[a]*(1-f)+(block[a+1] ?? block[a])*f;
        sum = 1;
      } else {
        const first = Math.max(0,Math.ceil(center-radius));
        const last = Math.min(block.length-1,Math.floor(center+radius));
        for (let i=first; i<=last; i++) {
          const d = i-center, x = Math.PI*cutoff*d;
          const t = Math.PI*(1+d/radius);
          const weight = (Math.abs(x)<1e-6 ? 1 : Math.sin(x)/x) *
            (.42-.5*Math.cos(t)+.08*Math.cos(2*t));
          value += weight*block[i];
          sum += weight;
        }
      }
      this.output[this.cursor++] = sum>1e-8 ? value/sum : 0;
    }
    const used = Math.max(0, Math.floor(this.cursor*ratio)-radius-this.inputOffset);
    this.tail = block.slice(used);
    this.inputOffset += used;
  }
  finish() {
    this.write(new Float32Array(0),true);
    return this.overflow ? null : this.output.slice(0,this.cursor);
  }
  reset() {
    this.tail = new Float32Array(0);
    this.output.fill(0,0,this.cursor);
    this.cursor = this.inputOffset = this.peak = 0;
    this.overflow = false;
  }
}

export async function startLiveVadCapture(options: LiveVadOptions): Promise<LiveVadController> {
  if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia) {
    throw new Error('Microphone recording is unavailable in this environment.');
  }
  let stream: MediaStream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        channelCount: 1,
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      },
    });
  } catch (err: any) {
    const info = classifyMicError(err);
    if (info.code === 'permission_denied') {
      throw err;
    }
    // Retry with relaxed constraints for headsets/virtual audio drivers
    stream = await navigator.mediaDevices.getUserMedia({ audio: true });
  }

  const AudioCtx =
    window.AudioContext ||
    (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
  if (!AudioCtx) {
    stream.getTracks().forEach((t) => t.stop());
    throw new Error('Web Audio API is unavailable.');
  }

  const audioCtx = new AudioCtx();
  if (audioCtx.state === 'suspended') {
    await audioCtx.resume().catch(() => {});
  }
  const source = audioCtx.createMediaStreamSource(stream);
  const analyser = audioCtx.createAnalyser();
  analyser.fftSize = 1024;
  const silentSink = audioCtx.createGain();
  silentSink.gain.value = 0;

  let processor: ScriptProcessorNode | null = null;
  let workletNode: AudioWorkletNode | null = null;
  let workletBlobUrl: string | null = null;

  let activeStartThreshold = options.silenceThreshold ?? 0.0065;
  let activeContinueThreshold = options.continueThreshold ?? activeStartThreshold * 0.52;
  const minSpeechMs = options.minSpeechMs ?? 280;
  const sampleRate = audioCtx.sampleRate || 48000;

  let active = true;
  let paused = false;
  let currentLevel = 0;
  let noiseFloor = VAD_NOISE_FLOOR_MIN;
  let inSpeech = false;
  let speechStartedAt = 0;
  let lastVoiceAt = 0;
  let lastStrongVoiceAt = 0;
  let steadyNoiseSince = 0;
  let privateRoll = false;
  const streamPcm = new EndpointPcm(sampleRate);
  const evidence: Float32Array[] = [];
  let discardUntilQuiet = false;

  let pauses = 0;
  let voiced = 0;
  let tail = 0;
  let committed = false;
  const preRoll: Float32Array[] = [];

  const resetUtteranceState = () => {
    inSpeech = false;
    speechStartedAt = 0;
    lastVoiceAt = 0;
    lastStrongVoiceAt = 0;
    steadyNoiseSince = 0;
    streamPcm.reset();
    evidence.length = 0;
    pauses = 0;
    voiced = 0;
    tail = 0;
  };

  const primaryTrack = stream.getAudioTracks()[0] || null;
  if (primaryTrack) {
    primaryTrack.onended = () => {
      if (!active) return;
      active = false;
      paused = false;
      committed = true;
      currentLevel = 0;
      resetUtteranceState();
      preRoll.length = 0;
      options.onTrackEnded?.();
    };
  }

  const flushUtterance = (endedAt: number) => {
    if (options.oneTurn && committed) return;
    const vadMs = Math.max(0,Date.now()-endedAt);
    const durationMs = endedAt - speechStartedAt;
    const minVoicedFrames = minSpeechMs >= 200 && durationMs < 400 ? 3 : 2;
    const enough = inSpeech && voiced >= minVoicedFrames;
    if (!enough || durationMs < minSpeechMs) {
      if(inSpeech) options.onDiscard?.();
      resetUtteranceState();
      return;
    }
    const peak = streamPcm.peak;
    const raw16k = streamPcm.finish();
    resetUtteranceState();
    if (!raw16k || !raw16k.length || peak < .0002) {
      options.onDiscard?.();
      return;
    }
    const trimmed16k = trimSpeechSilence(raw16k, 16000);
    if (isImpulsiveNoiseClip(trimmed16k, 16000)) {
      options.onDiscard?.();
      return;
    }
    const filtered16k = applyHighPass80Hz(trimmed16k);
    const normalized = normalizeSoftVoiceSamples(filtered16k);
    const pcm16 = floatToPcm16(normalized);
    const wavBase64 = encodeWavBase64(pcm16, 16000);
    try {
      if (options.oneTurn) committed = true;
      void Promise.resolve(options.onSpeechCommit?.({
        wavBase64,
        audioBase64: wavBase64,
        format: 'wav',
        durationMs: Math.max(1, durationMs),
        peakLevel: peak,
        vadMs,
        pcm16kSamples: filtered16k,
      })).catch(() => options.onError?.(new Error('Voice turn failed')));
    } catch (err: any) {
      options.onError?.(err instanceof Error ? err : new Error(String(err)));
    }
  };

  const handleAudioFrame = (input: Float32Array) => {
    if (!active || paused) return;
    const frameStats = analyzeVadFrame(input, sampleRate);
    const rms = frameStats.rms;
    currentLevel = rms;
    options.onLevel?.(rms);

    const now = Date.now();
    if (committed) return;
    const startEffective = computeEffectiveVoiceThreshold(activeStartThreshold, noiseFloor);
    // Dual-threshold hysteresis keeps quiet mid-sentence syllables and trailing words connected.
    const continueEffective = Math.min(
      startEffective,
      Math.max(activeContinueThreshold, noiseFloor * 1.1),
    );
    const effectiveThreshold = inSpeech ? continueEffective : startEffective;
    if (!inSpeech) {
      const local = options.localOnly?.() ?? false;
      if (local !== privateRoll) preRoll.length = 0;
      privateRoll = local;
    }

    if (inSpeech && options.oneTurn && now - speechStartedAt >= 18_000) {
      // Commit long utterances cleanly instead of discarding user speech.
      streamPcm.write(input);
      flushUtterance(now);
      return;
    }
    if (discardUntilQuiet) {
      if (rms >= continueEffective) lastVoiceAt = now;
      else if (now-lastVoiceAt > 700) discardUntilQuiet = false;
      return;
    }
    if (inSpeech && !options.oneTurn && now - speechStartedAt >= (options.localOnly ? 15_000 : VAD_CONTINUOUS_MAX_MS)) {
      // Commit at 15s (DeepDive) or VAD_CONTINUOUS_MAX_MS (dictation) instead of discarding.
      streamPcm.write(input);
      flushUtterance(now);
      return;
    }

    if (rms >= effectiveThreshold) {
      if (frameStats.impulsive) {
        // Ignore mouse clicks / key taps for speech onset & tail extension, while preserving mid-sentence audio.
        if (inSpeech) {
          streamPcm.write(input);
        } else {
          preRoll.push(new Float32Array(input));
          if (preRoll.length > VAD_PRE_ROLL_FRAMES) preRoll.shift();
        }
        return;
      }
      if (inSpeech && now - lastVoiceAt > 320) pauses++;
      voiced++;
      tail = rms;
      if (!inSpeech) {
        inSpeech = true;
        speechStartedAt = now;
        lastStrongVoiceAt = now;
        steadyNoiseSince = 0;
        for (const block of preRoll.splice(0)) streamPcm.write(block);
        stopActiveAudio();
        options.onSpeechStart?.();
      }
      if (rms >= startEffective * 1.15) {
        lastStrongVoiceAt = now;
        steadyNoiseSince = 0;
      } else {
        if (steadyNoiseSince === 0) steadyNoiseSince = now;
        // Guard soft-voice noise-floor hike: only release when signal stays near floor,
        // and never hike the floor aggressively during continuous soft speech.
        if (!options.oneTurn && now - steadyNoiseSince >= VAD_STEADY_NOISE_RELEASE_MS) {
          if (rms <= Math.max(noiseFloor * 1.35, startEffective * 0.92)) {
            noiseFloor = updateAdaptiveNoiseFloor(noiseFloor, rms, 0.12);
          }
          flushUtterance(lastStrongVoiceAt || now);
          return;
        }
      }
      lastVoiceAt = now;
      streamPcm.write(input);
      const cutIn = Math.ceil(sampleRate * VAD_CUT_IN_MS / 1000 / input.length);
      if (options.onSpeechEvidence && voiced <= cutIn) evidence.push(new Float32Array(input));
      if (options.onSpeechEvidence && voiced === cutIn) {
        const recent = evidence;
        const joined = new Float32Array(recent.length * input.length);
        recent.forEach((part,i)=>joined.set(part,i*input.length));
        options.onSpeechEvidence(applyHighPass80Hz(downsampleTo16kFloat(joined,sampleRate)));
      }
    } else if (inSpeech) {
      steadyNoiseSince = 0;
      streamPcm.write(input);
      const wait = acousticEnd(lastVoiceAt - speechStartedAt, tail < effectiveThreshold * 1.35, pauses);
      if (now - lastVoiceAt >= wait) flushUtterance(lastVoiceAt);
    } else {
      noiseFloor = updateAdaptiveNoiseFloor(noiseFloor, rms);
      preRoll.push(new Float32Array(input));
      if (preRoll.length > VAD_PRE_ROLL_FRAMES) preRoll.shift();
    }
  };

  source.connect(analyser);
  let usingWorklet = false;
  if (
    typeof audioCtx.audioWorklet?.addModule === 'function' &&
    typeof AudioWorkletNode !== 'undefined' &&
    typeof Blob !== 'undefined' &&
    typeof URL !== 'undefined' &&
    typeof URL.createObjectURL === 'function'
  ) {
    try {
      const workletCode = `class VadPcmProcessor extends AudioWorkletProcessor {
        constructor() { super(); this._buf = new Float32Array(2048); this._off = 0; }
        process(inputs) {
          const ch = inputs && inputs[0] && inputs[0][0];
          if (!ch || !ch.length) return true;
          let idx = 0;
          while (idx < ch.length) {
            const take = Math.min(ch.length - idx, this._buf.length - this._off);
            this._buf.set(ch.subarray(idx, idx + take), this._off);
            this._off += take;
            idx += take;
            if (this._off >= this._buf.length) {
              const out = new Float32Array(this._buf);
              this.port.postMessage(out, [out.buffer]);
              this._off = 0;
            }
          }
          return true;
        }
      }
      registerProcessor('gemini-vad-pcm', VadPcmProcessor);`;
      workletBlobUrl = URL.createObjectURL(new Blob([workletCode], { type: 'application/javascript' }));
      await audioCtx.audioWorklet.addModule(workletBlobUrl);
      workletNode = new AudioWorkletNode(audioCtx, 'gemini-vad-pcm');
      workletNode.port.onmessage = (ev) => {
        if (ev.data instanceof Float32Array) {
          handleAudioFrame(ev.data);
        }
      };
      analyser.connect(workletNode);
      workletNode.connect(silentSink);
      silentSink.connect(audioCtx.destination);
      usingWorklet = true;
    } catch {
      if (workletBlobUrl) {
        try { URL.revokeObjectURL(workletBlobUrl); } catch {}
        workletBlobUrl = null;
      }
      try { workletNode?.disconnect(); } catch {}
      workletNode = null;
    }
  }
  if (!usingWorklet) {
    processor = audioCtx.createScriptProcessor(2048, 1, 1);
    processor.onaudioprocess = (ev) => {
      handleAudioFrame(ev.inputBuffer.getChannelData(0));
    };
    analyser.connect(processor);
    processor.connect(silentSink);
    silentSink.connect(audioCtx.destination);
  }

  return {
    finish: () => {
      if (active && !paused && inSpeech) flushUtterance(lastVoiceAt);
    },
    isListening: () => active,
    isPaused: () => paused,
    setPaused: (nextPaused: boolean) => {
      const flag = Boolean(nextPaused);
      if (paused === flag) return;
      paused = flag;
      if (paused) {
        currentLevel = 0;
        resetUtteranceState();
        preRoll.length = 0;
      } else if (active && audioCtx.state === 'suspended') {
        void audioCtx.resume().catch(() => {});
      }
    },
    setDynamicThresholds: (next: { startThreshold: number; continueThreshold: number }) => {
      if (Number.isFinite(next.startThreshold) && next.startThreshold > 0) {
        activeStartThreshold = Math.max(0.001, Math.min(0.2, next.startThreshold));
      }
      if (Number.isFinite(next.continueThreshold) && next.continueThreshold > 0) {
        activeContinueThreshold = Math.max(
          0.0005,
          Math.min(activeStartThreshold, next.continueThreshold),
        );
      } else {
        activeContinueThreshold = activeStartThreshold * 0.52;
      }
    },
    getLevel: () => (paused ? 0 : currentLevel),
    stop: async () => {
      if (!active) return;
      active = false;
      paused = false;
      committed = true;
      resetUtteranceState();
      preRoll.length = 0;
      if (primaryTrack) {
        primaryTrack.onended = null;
      }
      try {
        workletNode?.port.close();
        workletNode?.disconnect();
        processor?.disconnect();
        analyser.disconnect();
        source.disconnect();
        silentSink.disconnect();
      } catch {}
      if (workletBlobUrl) {
        try { URL.revokeObjectURL(workletBlobUrl); } catch {}
        workletBlobUrl = null;
      }
      stream.getTracks().forEach((t) => t.stop());
      try {
        await audioCtx.close();
      } catch {}
    },
  };
}

// WebCodecs produces raw Opus packets. The speech APIs accept an Ogg stream,
// with the final granule position trimming the encoder's look-ahead/padding.
function opusPage(packet:Uint8Array, page:number, samples:number, flags:number) {
  const count=Math.floor(packet.length/255)+1;
  const bytes=new Uint8Array(27+count+packet.length);
  const view=new DataView(bytes.buffer);
  bytes.set([79,103,103,83,0,flags]);
  view.setUint32(6,samples,true);
  view.setUint32(14,1,true);
  view.setUint32(18,page,true);
  bytes[26]=count;
  bytes.fill(255,27,27+count-1);
  bytes[26+count]=packet.length%255;
  bytes.set(packet,27+count);
  let crc=0;
  for(const byte of bytes){
    crc^=byte<<24;
    for(let i=0;i<8;i++) crc=(crc<<1)^((crc>>>31)*0x04c11db7);
  }
  view.setUint32(22,crc,true);
  return bytes;
}

export async function compressVoiceClip(clip:RecordedVoiceClip){
  const fallback={audio:clip.wavBase64,format:'wav'};
  if(!clip.pcm16kSamples?.length||typeof AudioEncoder==='undefined')return fallback;
  const packets:Uint8Array[]=[];
  let failed=false;
  let encoder:AudioEncoder|undefined;
  let timer:ReturnType<typeof setTimeout>|undefined;
  try{
    const samples=normalizeSoftVoiceSamples(clip.pcm16kSamples);
    encoder=new AudioEncoder({
      output:chunk=>{
        const part=new Uint8Array(chunk.byteLength);
        chunk.copyTo(part);
        packets.push(part);
      },
      error:()=>{failed=true},
    });
    encoder.configure({codec:'opus',sampleRate:16000,numberOfChannels:1,bitrate:32000});
    // One 20 ms frame per page. Pad by at least the 6.5 ms Opus pre-skip.
    for(let i=0;i<samples.length+104;i+=320){
      const frame=new Float32Array(320);
      frame.set(samples.subarray(i,i+320));
      const block=new AudioData({format:'f32',sampleRate:16000,numberOfFrames:320,numberOfChannels:1,timestamp:i*62.5,data:frame});
      try{encoder.encode(block)}finally{block.close()}
    }
    const ready=await Promise.race([encoder.flush().then(()=>true),new Promise<boolean>(r=>{timer=setTimeout(()=>r(false),250)})]);
    const end=samples.length*3+312;
    const count=Math.ceil(end/960);
    if(!ready||failed||packets.length<count)return fallback;
    const head=new Uint8Array(19);
    head.set(new TextEncoder().encode('OpusHead'));
    head.set([1,1,56,1,128,62],8);
    const tags=new Uint8Array(16);
    tags.set(new TextEncoder().encode('OpusTags'));
    const pages=[opusPage(head,0,0,2),opusPage(tags,1,0,0)];
    for(let i=0;i<count;i++){
      const last=i===count-1;
      pages.push(opusPage(packets[i],i+2,last?end:(i+1)*960,last?4:0));
    }
    const ogg=new Uint8Array(pages.reduce((n,p)=>n+p.length,0));
    let offset=0;
    for(const p of pages){ogg.set(p,offset);offset+=p.length}
    const audio=bytesToBase64(ogg);
    return audio.length<fallback.audio.length?{audio,format:'ogg'}:fallback;
  }catch{return fallback}
  finally{
    clearTimeout(timer);
    if(encoder&&encoder.state!=='closed')encoder.close();
  }
}

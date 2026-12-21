import { acousticEnd } from './deepDive';
export interface RecordedVoiceClip {
  wavBase64: string;
  audioBase64?: string;
  format?: 'wav' | 'webm' | string;
  durationMs: number;
  peakLevel?: number;
}

export interface ActiveVoiceCapture {
  stop: () => Promise<RecordedVoiceClip>;
  getLevel?: () => number;
}

export function computePeakAmplitude(samples: Float32Array): number {
  let peak = 0;
  for (let i = 0; i < samples.length; i++) {
    const abs = Math.abs(samples[i]);
    if (abs > peak) peak = abs;
  }
  return peak;
}

export function normalizeSoftVoiceSamples(samples: Float32Array): Float32Array {
  const peak = computePeakAmplitude(samples);
  if (peak < 0.00003 || peak >= 0.35) {
    return samples;
  }
  const gain = Math.min(24, 0.65 / peak);
  const out = new Float32Array(samples.length);
  for (let i = 0; i < samples.length; i++) {
    out[i] = Math.max(-1, Math.min(1, samples[i] * gain));
  }
  return out;
}

function downsampleTo16kPcm16(samples: Float32Array, sourceRate: number): Int16Array {
  const targetRate = 16000;
  if (sourceRate === targetRate) {
    const out = new Int16Array(samples.length);
    for (let i = 0; i < samples.length; i++) {
      const clamped = Math.max(-1, Math.min(1, samples[i]));
      out[i] = clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff;
    }
    return out;
  }
  const ratio = sourceRate / targetRate;
  const outLength = Math.max(1, Math.round(samples.length / ratio));
  const out = new Int16Array(outLength);
  for (let i = 0; i < outLength; i++) {
    const start = Math.floor(i * ratio);
    const end = Math.min(samples.length, Math.floor((i + 1) * ratio));
    let sum = 0;
    let count = 0;
    for (let j = start; j < end; j++) {
      sum += samples[j];
      count++;
    }
    const avg = count > 0 ? sum / count : samples[Math.min(start, samples.length - 1)] || 0;
    const clamped = Math.max(-1, Math.min(1, avg));
    out[i] = clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff;
  }
  return out;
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
  // Software echoCancellation/noiseSuppression on Windows drivers/headsets frequently gates out voice.
  const presets: MediaStreamConstraints[] = [
    {
      audio: {
        channelCount: 1,
        echoCancellation: false,
        noiseSuppression: false,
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

        const normalized = normalizeSoftVoiceSamples(merged);
        const pcm16 = downsampleTo16kPcm16(normalized, sampleRate);
        const wavBase64 = encodeWavBase64(pcm16, 16000);
        return {
          wavBase64,
          audioBase64: wavBase64,
          format: 'wav',
          durationMs,
          peakLevel: peak,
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
  oneTurn?: boolean;
  silenceThreshold?: number;
  silenceDurationMs?: number;
  minSpeechMs?: number;
  onLevel?: (rms: number) => void;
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
}

export const VAD_NOISE_FLOOR_MIN = 0.008;
export const VAD_NOISE_FLOOR_MAX = 0.04;
export const VAD_NOISE_FLOOR_MULT = 2.3;
export const VAD_PRE_ROLL_FRAMES = 4;
export const VAD_CONTINUOUS_MAX_MS = 20_000;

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

export async function startLiveVadCapture(options: LiveVadOptions): Promise<LiveVadController> {
  if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia) {
    throw new Error('Microphone recording is unavailable in this environment.');
  }
  let stream: MediaStream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        channelCount: 1,
        echoCancellation: false,
        noiseSuppression: false,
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
  const processor = audioCtx.createScriptProcessor(4096, 1, 1);
  const silentSink = audioCtx.createGain();
  silentSink.gain.value = 0;

  const silenceThreshold = options.silenceThreshold ?? 0.011;
  const minSpeechMs = options.minSpeechMs ?? 280;
  const sampleRate = audioCtx.sampleRate || 48000;

  let active = true;
  let paused = false;
  let currentLevel = 0;
  let noiseFloor = VAD_NOISE_FLOOR_MIN;
  let inSpeech = false;
  let speechStartedAt = 0;
  let lastVoiceAt = 0;
  let chunks: Float32Array[] = [];

  let pauses = 0;
  let voiced = 0;
  let tail = 0;
  let committed = false;
  const preRoll: Float32Array[] = [];

  const resetUtteranceState = () => {
    inSpeech = false;
    speechStartedAt = 0;
    lastVoiceAt = 0;
    chunks = [];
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
    const durationMs = endedAt - speechStartedAt;
    const enough = inSpeech && voiced >= 2;
    if (!enough || durationMs < minSpeechMs) {
      resetUtteranceState();
      return;
    }
    const captured = chunks;
    resetUtteranceState();
    if (captured.length === 0) return;

    const totalLen = captured.reduce((acc, c) => acc + c.length, 0);
    const merged = new Float32Array(totalLen);
    let offset = 0;
    for (const c of captured) {
      merged.set(c, offset);
      offset += c.length;
    }
    const peak = computePeakAmplitude(merged);
    if (peak < 0.0002) return;
    const normalized = normalizeSoftVoiceSamples(merged);
    const pcm16 = downsampleTo16kPcm16(normalized, sampleRate);
    const wavBase64 = encodeWavBase64(pcm16, 16000);
    try {
      if (options.oneTurn) committed = true;
      void options.onSpeechCommit?.({
        wavBase64,
        audioBase64: wavBase64,
        format: 'wav',
        durationMs: Math.max(1, durationMs),
        peakLevel: peak,
      });
    } catch (err: any) {
      options.onError?.(err instanceof Error ? err : new Error(String(err)));
    }
  };

  processor.onaudioprocess = (ev) => {
    if (!active || paused) return;
    const input = ev.inputBuffer.getChannelData(0);
    let sumSq = 0;
    for (let i = 0; i < input.length; i += 1) {
      const s = input[i];
      sumSq += s * s;
    }
    const rms = Math.sqrt(sumSq / Math.max(1, input.length));
    currentLevel = rms;
    options.onLevel?.(rms);

    const now = Date.now();
    if (committed) return;
    const effectiveThreshold = computeEffectiveVoiceThreshold(silenceThreshold, noiseFloor);

    if (inSpeech && options.oneTurn && now - speechStartedAt >= 18_000) {
      committed = true;
      options.onError?.(new Error('Turn too long'));
      return;
    }
    if (inSpeech && !options.oneTurn && now - speechStartedAt >= VAD_CONTINUOUS_MAX_MS) {
      chunks.push(new Float32Array(input));
      flushUtterance(now);
      return;
    }

    if (rms >= effectiveThreshold) {
      if (inSpeech && now - lastVoiceAt > 320) pauses++;
      voiced++;
      tail = rms;
      if (!inSpeech) {
        inSpeech = true;
        speechStartedAt = now;
        chunks = preRoll.splice(0);
        stopActiveAudio();
        options.onSpeechStart?.();
      }
      lastVoiceAt = now;
      chunks.push(new Float32Array(input));
    } else if (inSpeech) {
      chunks.push(new Float32Array(input));
      const wait = acousticEnd(lastVoiceAt - speechStartedAt, tail < effectiveThreshold * 1.35, pauses);
      const maxMs = options.oneTurn ? 18_000 : VAD_CONTINUOUS_MAX_MS;
      if (now - lastVoiceAt >= wait) {
        flushUtterance(lastVoiceAt);
      } else if (now - speechStartedAt >= maxMs) {
        flushUtterance(now);
      }
    } else {
      noiseFloor = updateAdaptiveNoiseFloor(noiseFloor, rms);
      preRoll.push(new Float32Array(input));
      if (preRoll.length > VAD_PRE_ROLL_FRAMES) preRoll.shift();
    }
  };

  source.connect(analyser);
  analyser.connect(processor);
  processor.connect(silentSink);
  silentSink.connect(audioCtx.destination);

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
        processor.disconnect();
        analyser.disconnect();
        source.disconnect();
        silentSink.disconnect();
      } catch {}
      stream.getTracks().forEach((t) => t.stop());
      try {
        await audioCtx.close();
      } catch {}
    },
  };
}

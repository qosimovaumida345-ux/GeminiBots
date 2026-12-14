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

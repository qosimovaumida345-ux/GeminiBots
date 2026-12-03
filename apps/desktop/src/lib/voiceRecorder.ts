export interface RecordedVoiceClip {
  wavBase64: string;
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
  if (peak < 0.00025 || peak >= 0.32) {
    return samples;
  }
  const gain = Math.min(6, 0.55 / peak);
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
  const bytes = new Uint8Array(buffer);
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

export async function startVoiceCapture(): Promise<ActiveVoiceCapture> {
  if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia) {
    throw new Error('Microphone capture is unavailable in this environment');
  }
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: {
      channelCount: 1,
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: true,
    },
  });
  const liveTrack = stream.getAudioTracks()[0];
  if (!liveTrack || liveTrack.readyState === 'ended') {
    stream.getTracks().forEach((t) => t.stop());
    throw new Error('No active microphone input track detected.');
  }

  const AudioCtx = window.AudioContext || (window as any).webkitAudioContext;
  const ctx = new AudioCtx();
  if (ctx.state === 'suspended') {
    await ctx.resume().catch(() => {});
  }

  const source = ctx.createMediaStreamSource(stream);
  const processor = ctx.createScriptProcessor(4096, 1, 1);
  // Zero-gain sink keeps WebAudio processing graph active without feeding mic back to speakers
  const silentSink = ctx.createGain();
  silentSink.gain.value = 0;

  const chunks: Float32Array[] = [];
  let latestLevel = 0;
  const startedAt = Date.now();

  processor.onaudioprocess = (e) => {
    const channel = e.inputBuffer.getChannelData(0);
    const copy = new Float32Array(channel);
    chunks.push(copy);
    latestLevel = computePeakAmplitude(copy);
  };

  source.connect(processor);
  processor.connect(silentSink);
  silentSink.connect(ctx.destination);

  // Parallel MediaRecorder fallback if WebAudio ScriptProcessor yields 0 frames in strict webviews
  let mediaRecorder: MediaRecorder | null = null;
  const recordedBlobs: Blob[] = [];
  if (typeof MediaRecorder !== 'undefined') {
    try {
      const mimeType = MediaRecorder.isTypeSupported('audio/webm;codecs=opus')
        ? 'audio/webm;codecs=opus'
        : MediaRecorder.isTypeSupported('audio/webm')
          ? 'audio/webm'
          : '';
      mediaRecorder = mimeType ? new MediaRecorder(stream, { mimeType }) : new MediaRecorder(stream);
      mediaRecorder.ondataavailable = (ev) => {
        if (ev.data && ev.data.size > 0) {
          recordedBlobs.push(ev.data);
        }
      };
      mediaRecorder.start(250);
    } catch {
      mediaRecorder = null;
    }
  }

  return {
    getLevel: () => latestLevel,
    stop: async () => {
      if (mediaRecorder && mediaRecorder.state !== 'inactive') {
        await new Promise<void>((resolve) => {
          const done = () => resolve();
          mediaRecorder!.onstop = done;
          try {
            mediaRecorder!.stop();
          } catch {
            resolve();
          }
          window.setTimeout(done, 450);
        });
      }
      try {
        processor.disconnect();
        source.disconnect();
        silentSink.disconnect();
      } catch {}
      stream.getTracks().forEach((t) => t.stop());

      let sampleRate = ctx.sampleRate || 44100;
      const totalLen = chunks.reduce((acc, c) => acc + c.length, 0);
      let merged = new Float32Array(totalLen);
      let offset = 0;
      for (const c of chunks) {
        merged.set(c, offset);
        offset += c.length;
      }

      let peak = computePeakAmplitude(merged);

      if ((merged.length === 0 || peak < 0.00025) && recordedBlobs.length > 0) {
        try {
          const blob = new Blob(recordedBlobs, { type: recordedBlobs[0]?.type || 'audio/webm' });
          const arrBuf = await blob.arrayBuffer();
          const decoded = await ctx.decodeAudioData(arrBuf);
          const ch0 = decoded.getChannelData(0);
          if (ch0 && ch0.length > 0) {
            merged = new Float32Array(ch0);
            sampleRate = decoded.sampleRate || sampleRate;
            peak = computePeakAmplitude(merged);
          }
        } catch {}
      }

      try {
        await ctx.close();
      } catch {}

      const durationMs = Math.max(0, Date.now() - startedAt);
      if (merged.length === 0 || peak < 0.00025) {
        throw new Error(
          'No microphone sound detected. Check Windows input device level and mic permissions.',
        );
      }

      const normalized = normalizeSoftVoiceSamples(merged);
      const pcm16 = downsampleTo16kPcm16(normalized, sampleRate);
      const wavBase64 = encodeWavBase64(pcm16, 16000);
      return {
        wavBase64,
        durationMs,
        peakLevel: peak,
      };
    },
  };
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

export interface RecordedVoiceClip {
  wavBase64: string;
  interimText: string;
  durationMs: number;
}

export interface ActiveVoiceCapture {
  stop: () => Promise<RecordedVoiceClip>;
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

export async function startVoiceCapture(
  onInterimText?: (text: string) => void
): Promise<ActiveVoiceCapture> {
  if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia) {
    throw new Error('Microphone capture is unavailable in this environment');
  }
  const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
  const AudioCtx = window.AudioContext || (window as any).webkitAudioContext;
  const ctx = new AudioCtx();
  const source = ctx.createMediaStreamSource(stream);
  const processor = ctx.createScriptProcessor(4096, 1, 1);
  const chunks: Float32Array[] = [];
  const startedAt = Date.now();

  processor.onaudioprocess = (e) => {
    const channel = e.inputBuffer.getChannelData(0);
    chunks.push(new Float32Array(channel));
  };

  source.connect(processor);
  processor.connect(ctx.destination);

  let interimText = '';
  let recognition: any = null;
  const SpeechRec = (window as any).SpeechRecognition || (window as any).webkitSpeechRecognition;
  if (SpeechRec) {
    try {
      recognition = new SpeechRec();
      recognition.continuous = true;
      recognition.interimResults = true;
      recognition.onresult = (event: any) => {
        let transcript = '';
        for (let i = 0; i < event.results.length; i++) {
          transcript += event.results[i][0]?.transcript || '';
        }
        interimText = transcript.trim();
        onInterimText?.(interimText);
      };
      recognition.start();
    } catch {
      recognition = null;
    }
  }

  return {
    stop: async () => {
      try {
        recognition?.stop?.();
      } catch {}
      try {
        processor.disconnect();
        source.disconnect();
      } catch {}
      stream.getTracks().forEach((t) => t.stop());
      const sampleRate = ctx.sampleRate || 44100;
      try {
        await ctx.close();
      } catch {}

      const totalLen = chunks.reduce((acc, c) => acc + c.length, 0);
      const merged = new Float32Array(totalLen);
      let offset = 0;
      for (const c of chunks) {
        merged.set(c, offset);
        offset += c.length;
      }
      const pcm16 = downsampleTo16kPcm16(merged, sampleRate);
      const wavBase64 = encodeWavBase64(pcm16, 16000);
      return {
        wavBase64,
        interimText,
        durationMs: Math.max(0, Date.now() - startedAt),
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
  if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
    try {
      window.speechSynthesis.cancel();
    } catch {}
  }
}

export async function playVoiceDataUrl(
  dataUrl: string,
  fallbackText?: string,
  onEnded?: () => void
): Promise<void> {
  stopActiveAudio();
  if (dataUrl) {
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
      return;
    } catch {}
  }
  if (fallbackText && typeof window !== 'undefined' && 'speechSynthesis' in window) {
    const utt = new SpeechSynthesisUtterance(fallbackText);
    utt.onend = () => onEnded?.();
    utt.onerror = () => onEnded?.();
    window.speechSynthesis.speak(utt);
  } else {
    onEnded?.();
  }
}

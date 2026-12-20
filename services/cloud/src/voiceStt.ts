import { resolveCloudflareImageConfig } from './imageGen.js';

export const DEFAULT_GROQ_STT_MODEL = 'whisper-large-v3-turbo';
export const DEFAULT_CLOUDFLARE_STT_MODEL = '@cf/openai/whisper-large-v3-turbo';
export const FALLBACK_CLOUDFLARE_STT_MODEL = '@cf/openai/whisper';

export interface CloudflareSttResult {
  text: string;
  model: string;
  provider: 'groq-whisper' | 'cloudflare-whisper';
}

const STT_LANGUAGE_ALIASES: Record<string, string> = {
  uz: 'uz',
  uzb: 'uz',
  uzbek: 'uz',
  ozbek: 'uz',
  "o'zbek": 'uz',
  ru: 'ru',
  rus: 'ru',
  russian: 'ru',
  'русский': 'ru',
  en: 'en',
  eng: 'en',
  english: 'en',
};

export function normalizeSttLanguageCode(hintLang?: string | null): string | null {
  if (typeof hintLang !== 'string') return null;
  const cleaned = hintLang.trim().toLowerCase();
  if (!cleaned || cleaned === 'auto' || cleaned === 'unknown') return null;
  if (STT_LANGUAGE_ALIASES[cleaned]) {
    return STT_LANGUAGE_ALIASES[cleaned];
  }
  const isoMatch = /^([a-z]{2})(?:[-_][a-z0-9]+)?$/.exec(cleaned);
  return isoMatch ? isoMatch[1] : null;
}

function stripDataUrlPrefix(rawBase64: string): string {
  const trimmed = rawBase64.trim();
  const markerIdx = trimmed.indexOf(';base64,');
  if (markerIdx !== -1) {
    return trimmed.slice(markerIdx + ';base64,'.length).trim();
  }
  return trimmed;
}

function contentTypeForAudioFormat(fmt: string): string {
  const lower = fmt.trim().toLowerCase();
  if (lower.includes('webm')) return 'audio/webm';
  if (lower.includes('ogg')) return 'audio/ogg';
  if (lower.includes('mp3') || lower.includes('mpeg')) return 'audio/mpeg';
  if (lower.includes('mp4') || lower.includes('m4a')) return 'audio/mp4';
  if (lower.includes('flac')) return 'audio/flac';
  return 'audio/wav';
}

function fileExtensionForAudioFormat(fmt: string): string {
  const lower = fmt.trim().toLowerCase();
  if (lower.includes('webm')) return 'webm';
  if (lower.includes('ogg')) return 'ogg';
  if (lower.includes('mp3') || lower.includes('mpeg')) return 'mp3';
  if (lower.includes('mp4') || lower.includes('m4a')) return 'm4a';
  if (lower.includes('flac')) return 'flac';
  return 'wav';
}

export function extractCloudflareWhisperText(payload: any): string | null {
  if (!payload || typeof payload !== 'object') return null;
  const candidates = [
    payload?.result?.text,
    payload?.text,
    payload?.transcript,
    payload?.result?.transcript,
  ];
  for (const cand of candidates) {
    if (typeof cand === 'string' && cand.trim().length > 0) {
      return cand.trim();
    }
  }
  return null;
}

export async function transcribeAudioViaGroq(params: {
  audioBase64: string;
  format: string;
  hintLang?: string | null;
  fetchFn?: typeof fetch;
  env?: NodeJS.ProcessEnv;
}): Promise<{ result: CloudflareSttResult | null; error?: string }> {
  const env = params.env ?? process.env;
  const groqKey = (env.GROQ_API_KEY || '').trim();
  if (!groqKey) {
    return { result: null, error: 'Groq API key not configured' };
  }

  const cleanBase64 = stripDataUrlPrefix(params.audioBase64);
  const audioBytes = Buffer.from(cleanBase64, 'base64');
  if (audioBytes.byteLength === 0) {
    return { result: null, error: 'Decoded audio bytes are empty' };
  }

  const fetchImpl = params.fetchFn ?? fetch;
  const baseUrl = (env.GROQ_BASE_URL || 'https://api.groq.com/openai/v1').trim().replace(/\/+$/, '');
  const endpoint = `${baseUrl}/audio/transcriptions`;
  const form = new FormData();
  const mime = contentTypeForAudioFormat(params.format);
  const ext = fileExtensionForAudioFormat(params.format);
  form.append('file', new Blob([audioBytes], { type: mime }), `audio.${ext}`);
  form.append('model', DEFAULT_GROQ_STT_MODEL);
  const lang = normalizeSttLanguageCode(params.hintLang);
  if (lang) {
    form.append('language', lang);
  }

  try {
    const resp = await fetchImpl(endpoint, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${groqKey}`,
      },
      body: form,
      signal: AbortSignal.timeout(30_000),
    });

    const rawText = await resp.text().catch(() => '');
    let parsed: any = null;
    try {
      parsed = JSON.parse(rawText);
    } catch {
      parsed = null;
    }

    if (resp.ok) {
      const text = extractCloudflareWhisperText(parsed);
      if (text) {
        return {
          result: {
            text,
            model: DEFAULT_GROQ_STT_MODEL,
            provider: 'groq-whisper',
          },
        };
      }
      return { result: null, error: `Groq Whisper (${DEFAULT_GROQ_STT_MODEL}) returned empty speech transcript` };
    }
    const msg =
      parsed?.error?.message ||
      parsed?.error ||
      rawText.slice(0, 240) ||
      `HTTP ${resp.status}`;
    return { result: null, error: `Groq Whisper (${DEFAULT_GROQ_STT_MODEL}) HTTP ${resp.status}: ${msg}` };
  } catch (err: any) {
    return { result: null, error: `Groq Whisper network error: ${err?.message || err}` };
  }
}

export async function transcribeAudioViaCloudflare(params: {
  cloudflareOnly?: boolean;
  audioBase64: string;
  format: string;
  hintLang?: string | null;
  fetchFn?: typeof fetch;
  env?: NodeJS.ProcessEnv;
}): Promise<{ result: CloudflareSttResult | null; error?: string; status?: number }> {
  const env = params.env ?? process.env;
  const cleanBase64 = stripDataUrlPrefix(params.audioBase64);
  const audioBytes = Buffer.from(cleanBase64, 'base64');
  if (audioBytes.byteLength === 0) {
    return { result: null, error: 'Decoded audio bytes are empty' };
  }

  const fetchImpl = params.fetchFn ?? fetch;
  let lastErr = '';

  // Optional Groq Whisper primary when GROQ_API_KEY is configured; falls back cleanly to Cloudflare Whisper.
  if (!params.cloudflareOnly && (env.GROQ_API_KEY || '').trim().length > 0) {
    const groqOut = await transcribeAudioViaGroq({
      ...params,
      audioBase64: cleanBase64,
      fetchFn: fetchImpl,
      env,
    });
    if (groqOut.result) {
      return groqOut;
    }
    if (groqOut.error) {
      lastErr = groqOut.error;
    }
  }

  const cfCfg = resolveCloudflareImageConfig(env);
  if (!cfCfg.accountId || !cfCfg.apiToken) {
    return {
      result: null,
      error: lastErr || 'Cloudflare Workers AI credentials not configured',
    };
  }

  const lang = normalizeSttLanguageCode(params.hintLang);
  const jsonPayload = JSON.stringify({
    audio: cleanBase64,
    ...(lang ? { language: lang } : {}),
  });

  const attempts: Array<{ modelId: string; mode: 'json' | 'raw' }> = [
    { modelId: DEFAULT_CLOUDFLARE_STT_MODEL, mode: 'json' },
    { modelId: DEFAULT_CLOUDFLARE_STT_MODEL, mode: 'raw' },
    { modelId: FALLBACK_CLOUDFLARE_STT_MODEL, mode: 'raw' },
  ];

  for (const attempt of params.cloudflareOnly ? attempts.slice(0,1) : attempts) {
    const endpoint = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(
      cfCfg.accountId,
    )}/ai/run/${attempt.modelId}`;
    try {
      const resp = await fetchImpl(endpoint, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${cfCfg.apiToken}`,
          'Content-Type':
            attempt.mode === 'json'
              ? 'application/json'
              : contentTypeForAudioFormat(params.format),
        },
        body: attempt.mode === 'json' ? jsonPayload : audioBytes,
        signal: AbortSignal.timeout(30_000),
      });

      if (params.cloudflareOnly && !resp.ok) {
        await resp.body?.cancel().catch(() => {});
        return {result:null, status:resp.status, error:'Cloudflare STT unavailable'};
      }
      const rawText = await resp.text().catch(() => '');
      let parsed: any = null;
      try {
        parsed = JSON.parse(rawText);
      } catch {
        parsed = null;
      }

      if (resp.ok) {
        const text = extractCloudflareWhisperText(parsed);
        if (text) {
          return {
            result: {
              text,
              model: attempt.modelId,
              provider: 'cloudflare-whisper',
            },
          };
        }
        lastErr = `${attempt.modelId} returned empty speech transcript`;
      } else {
        const msg =
          parsed?.errors?.[0]?.message ||
          parsed?.error ||
          rawText.slice(0, 240) ||
          `HTTP ${resp.status}`;
        lastErr = `Cloudflare Whisper (${attempt.modelId}) HTTP ${resp.status}: ${msg}`;
      }
    } catch (err: any) {
      lastErr = `Cloudflare Whisper network error: ${err?.message || err}`;
    }
  }

  return { result: null, error: lastErr };
}

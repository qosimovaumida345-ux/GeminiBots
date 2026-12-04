import { resolveCloudflareImageConfig } from './imageGen.js';

export const DEFAULT_CLOUDFLARE_STT_MODEL = '@cf/openai/whisper-large-v3-turbo';
export const FALLBACK_CLOUDFLARE_STT_MODEL = '@cf/openai/whisper';

export interface CloudflareSttResult {
  text: string;
  model: string;
  provider: 'cloudflare-whisper';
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

export async function transcribeAudioViaCloudflare(params: {
  audioBase64: string;
  format: string;
  hintLang?: string | null;
  fetchFn?: typeof fetch;
  env?: NodeJS.ProcessEnv;
}): Promise<{ result: CloudflareSttResult | null; error?: string }> {
  const env = params.env ?? process.env;
  const cfCfg = resolveCloudflareImageConfig(env);
  if (!cfCfg.accountId || !cfCfg.apiToken) {
    return { result: null, error: 'Cloudflare Workers AI credentials not configured' };
  }

  const fetchImpl = params.fetchFn ?? fetch;
  const audioBytes = Buffer.from(params.audioBase64, 'base64');
  if (audioBytes.byteLength === 0) {
    return { result: null, error: 'Decoded audio bytes are empty' };
  }

  const models = [DEFAULT_CLOUDFLARE_STT_MODEL, FALLBACK_CLOUDFLARE_STT_MODEL];
  let lastErr = '';

  for (const modelId of models) {
    const endpoint = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(
      cfCfg.accountId,
    )}/ai/run/${modelId}`;
    try {
      const resp = await fetchImpl(endpoint, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${cfCfg.apiToken}`,
          'Content-Type': contentTypeForAudioFormat(params.format),
        },
        body: audioBytes,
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
              model: modelId,
              provider: 'cloudflare-whisper',
            },
          };
        }
        lastErr = `${modelId} returned empty speech transcript`;
      } else {
        const msg =
          parsed?.errors?.[0]?.message ||
          parsed?.error ||
          rawText.slice(0, 240) ||
          `HTTP ${resp.status}`;
        lastErr = `Cloudflare Whisper (${modelId}) HTTP ${resp.status}: ${msg}`;
      }
    } catch (err: any) {
      lastErr = `Cloudflare Whisper network error: ${err?.message || err}`;
    }
  }

  return { result: null, error: lastErr };
}

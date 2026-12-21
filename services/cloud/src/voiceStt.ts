import { resolveCloudflareImageConfig } from './imageGen.js';
import {
  VERTEX_EXPRESS_FALLBACK_MODELS,
  buildGeminiGenerateContentUrl,
  isVertexExpressKey,
} from './vertexExpress.js';
import {
  geminiKeyPool,
  getGeminiApiKeys,
  getGroqApiKeys,
  groqKeyPool,
  parseRetryAfterHeaderMs,
  redactSecretValues,
} from './keyPool.js';

export const UZBEK_GROQ_STT_MODEL = 'whisper-large-v3';
export const DEFAULT_GROQ_STT_MODEL = 'whisper-large-v3';
export const FALLBACK_GROQ_STT_MODEL = 'whisper-large-v3-turbo';
export const DEFAULT_GEMINI_STT_MODELS = [
  'gemini-3.8-flash',
  'gemini-3.5-flash-lite',
] as const;
export const DEFAULT_CLOUDFLARE_STT_MODEL = '@cf/openai/whisper-large-v3-turbo';
export const FALLBACK_CLOUDFLARE_STT_MODEL = '@cf/openai/whisper';

export const UZBEK_STT_BIAS_PROMPT =
  "O'zbek, rus va ingliz tillarida kompyuter buyruqlari: Chrome, profil, tanla, chiz, belgilab ber, ko'rsat, ekran, brauzer, VS Code, Notepad, Telegram, Roblox, YouTube, Google, Best Friend, Snipe for Animals, scroll down, och, yop, yoz, yubor, qidir, bos, o'yin, to'xta.";

const WHISPER_HALLUCINATION_SHORT_CLIP_MAX_BYTES = 96_000;
const WHISPER_HALLUCINATION_PHRASES = new Set([
  'thank you',
  'thanks for watching',
  'thank you for watching',
  'subtitles by',
  'amara.org',
  'please subscribe',
  'субтитры сделал',
  'субтитры создавал',
  'продолжение следует',
  'редактор субтитров',
  'dimatorzok',
]);

export function isLikelyWhisperHallucination(text: string, audioBytesLen: number): boolean {
  if (audioBytesLen >= WHISPER_HALLUCINATION_SHORT_CLIP_MAX_BYTES) return false;
  const normalized = text
    .trim()
    .toLowerCase()
    .replace(/^[\p{P}\p{S}\s]+|[\p{P}\p{S}\s]+$/gu, '')
    .replace(/\s+/g, ' ');
  if (!normalized) return false;
  return WHISPER_HALLUCINATION_PHRASES.has(normalized);
}

export interface CloudflareSttResult {
  text: string;
  model: string;
  provider: 'groq-whisper' | 'gemini-audio' | 'cloudflare-whisper';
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

export function buildSttBiasPrompt(
  hintLang?: string | null,
  customPrompt?: string | null,
): string | null {
  if (typeof customPrompt === 'string' && customPrompt.trim().length > 0) {
    return customPrompt.trim().slice(0, 600);
  }
  const lang = normalizeSttLanguageCode(hintLang);
  if (!lang || lang === 'uz') {
    return UZBEK_STT_BIAS_PROMPT;
  }
  return null;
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

function extractGeminiAudioText(payload: any): string | null {
  const parts = payload?.candidates?.[0]?.content?.parts;
  if (!Array.isArray(parts)) return null;
  const chunks: string[] = [];
  for (const part of parts) {
    if (!part || typeof part !== 'object' || part.thought === true) continue;
    if (typeof part.text === 'string' && part.text.length > 0) {
      chunks.push(part.text);
    }
  }
  const combined = chunks.join('').trim().replace(/^"+|"+$/g, '').trim();
  return combined.length > 0 ? combined : null;
}

export async function transcribeAudioViaGroq(params: {
  audioBase64: string;
  format: string;
  hintLang?: string | null;
  customPrompt?: string | null;
  fetchFn?: typeof fetch;
  env?: NodeJS.ProcessEnv;
}): Promise<{ result: CloudflareSttResult | null; error?: string; status?: number }> {
  const env = params.env ?? process.env;
  const allKeys = getGroqApiKeys(env);
  if (allKeys.length === 0) {
    return { result: null, error: 'Groq API key not configured' };
  }

  const cleanBase64 = stripDataUrlPrefix(params.audioBase64);
  const audioBytes = Buffer.from(cleanBase64, 'base64');
  if (audioBytes.byteLength === 0) {
    return { result: null, error: 'Decoded audio bytes are empty' };
  }

  const candidateKeys = groqKeyPool.getCandidateKeys(allKeys);
  const fetchImpl = params.fetchFn ?? fetch;
  const baseUrl = (env.GROQ_BASE_URL || 'https://api.groq.com/openai/v1').trim().replace(/\/+$/, '');
  const endpoint = `${baseUrl}/audio/transcriptions`;
  const mime = contentTypeForAudioFormat(params.format);
  const ext = fileExtensionForAudioFormat(params.format);
  const lang = normalizeSttLanguageCode(params.hintLang);
  const biasPrompt = buildSttBiasPrompt(params.hintLang, params.customPrompt);

  const envModel = (env.GROQ_STT_MODEL || '').trim();
  const models = Array.from(
    new Set([envModel, DEFAULT_GROQ_STT_MODEL, FALLBACK_GROQ_STT_MODEL].filter(Boolean)),
  );

  const authFailedKeys = new Set<string>();
  let lastErr = '';
  let lastStatus: number | undefined;

  for (const model of models) {
    for (const groqKey of candidateKeys) {
      if (authFailedKeys.has(groqKey)) continue;

      const form = new FormData();
      form.append('file', new Blob([audioBytes], { type: mime }), `audio.${ext}`);
      form.append('model', model);
      form.append('temperature', '0');
      if (lang) {
        form.append('language', lang);
      }
      if (biasPrompt) {
        form.append('prompt', biasPrompt);
      }

      try {
        const resp = await fetchImpl(endpoint, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${groqKey}`,
          },
          body: form,
          signal: AbortSignal.timeout(12_000),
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
            if (isLikelyWhisperHallucination(text, audioBytes.byteLength)) {
              lastErr = `Groq Whisper (${model}) discarded likely silent-clip hallucination`;
              break;
            }
            groqKeyPool.recordSuccess(groqKey);
            return {
              result: {
                text,
                model,
                provider: 'groq-whisper',
              },
            };
          }
          lastErr = `Groq Whisper (${model}) returned empty speech transcript`;
          continue;
        }

        lastStatus = resp.status;
        const rawMsg =
          parsed?.error?.message ||
          parsed?.error ||
          rawText.slice(0, 240) ||
          `HTTP ${resp.status}`;
        const msg = redactSecretValues(String(rawMsg), allKeys);
        lastErr = `Groq Whisper (${model}) HTTP ${resp.status}: ${msg}`;

        if (resp.status === 429) {
          groqKeyPool.recordFailure(
            groqKey,
            429,
            parseRetryAfterHeaderMs(resp.headers.get('retry-after')),
          );
          continue;
        }
        if (resp.status === 401 || resp.status === 402 || resp.status === 403) {
          groqKeyPool.recordFailure(groqKey, resp.status);
          authFailedKeys.add(groqKey);
          continue;
        }
        if (resp.status >= 500) {
          groqKeyPool.recordFailure(groqKey, resp.status);
          continue;
        }
        if (resp.status === 400 || resp.status === 404) {
          break;
        }
      } catch (err: any) {
        groqKeyPool.recordFailure(groqKey, 0);
        lastErr = `Groq Whisper network error: ${redactSecretValues(
          String(err?.message || err),
          allKeys,
        )}`;
      }
    }
  }

  return { result: null, error: lastErr || 'Groq Whisper unavailable', status: lastStatus };
}

export async function transcribeAudioViaGemini(params: {
  audioBase64: string;
  format: string;
  hintLang?: string | null;
  customPrompt?: string | null;
  fetchFn?: typeof fetch;
  env?: NodeJS.ProcessEnv;
}): Promise<{ result: CloudflareSttResult | null; error?: string; status?: number }> {
  const env = params.env ?? process.env;
  const allKeys = getGeminiApiKeys(env);
  if (allKeys.length === 0) {
    return { result: null, error: 'Gemini API key not configured' };
  }

  const cleanBase64 = stripDataUrlPrefix(params.audioBase64);
  const audioBytes = Buffer.from(cleanBase64, 'base64');
  if (audioBytes.byteLength === 0) {
    return { result: null, error: 'Decoded audio bytes are empty' };
  }

  const candidateKeys = geminiKeyPool.getCandidateKeys(allKeys);
  const fetchImpl = params.fetchFn ?? fetch;
  const baseUrl = (env.GEMINI_API_BASE_URL || 'https://generativelanguage.googleapis.com')
    .trim()
    .replace(/\/+$/, '');
  const mime = contentTypeForAudioFormat(params.format);
  const lang = normalizeSttLanguageCode(params.hintLang);
  const biasPrompt = buildSttBiasPrompt(params.hintLang, params.customPrompt);

  const envModel = (env.GEMINI_STT_MODEL || '').trim();
  const studioModels = Array.from(new Set([envModel, ...DEFAULT_GEMINI_STT_MODELS].filter(Boolean)));
  const vertexModels = Array.from(new Set([envModel, ...VERTEX_EXPRESS_FALLBACK_MODELS].filter(Boolean)));

  const langClause = lang
    ? `Primary language hint: ${lang}.`
    : 'Detect the spoken language automatically (Uzbek Latin/Cyrillic, Russian, English, or code-switching between them).';
  const biasClause = biasPrompt ? ` Vocabulary hints: ${biasPrompt}` : '';
  const transcriptionPrompt =
    `Transcribe the spoken audio accurately verbatim. ${langClause} ` +
    'Handle Uzbek (Latin and Cyrillic), Russian, and English code-switching, computer commands, and phonetic slang cleanly. ' +
    `Return ONLY the transcript text with zero quotes, zero JSON, zero markdown, and zero commentary.${biasClause}`;

  const makePayloadForKey = (apiKey: string) =>
    JSON.stringify({
      contents: [
        {
          role: 'user',
          parts: [
            { text: transcriptionPrompt },
            isVertexExpressKey(apiKey)
              ? {
                  inlineData: {
                    mimeType: mime,
                    data: cleanBase64,
                  },
                }
              : {
                  inline_data: {
                    mime_type: mime,
                    data: cleanBase64,
                  },
                },
          ],
        },
      ],
      generationConfig: {
        temperature: 0,
      },
    });

  const authFailedKeys = new Set<string>();
  let lastErr = '';
  let lastStatus: number | undefined;
  void baseUrl;

  for (const geminiKey of candidateKeys) {
    if (authFailedKeys.has(geminiKey)) continue;
    const modelsForKey = isVertexExpressKey(geminiKey) ? vertexModels : studioModels;
    const payload = makePayloadForKey(geminiKey);

    for (const model of modelsForKey) {
      const endpoint = buildGeminiGenerateContentUrl(model, geminiKey, { stream: false, env });
      try {
        const resp = await fetchImpl(endpoint, {
          method: 'POST',
          headers: {
            'x-goog-api-key': geminiKey,
            'Content-Type': 'application/json',
          },
          body: payload,
          signal: AbortSignal.timeout(15_000),
        });

        const rawText = await resp.text().catch(() => '');
        let parsed: any = null;
        try {
          parsed = JSON.parse(rawText);
        } catch {
          parsed = null;
        }

        if (resp.ok) {
          const text = extractGeminiAudioText(parsed);
          if (text) {
            geminiKeyPool.recordSuccess(geminiKey);
            return {
              result: {
                text,
                model,
                provider: 'gemini-audio',
              },
            };
          }
          lastErr = `Gemini Audio (${model}) returned empty speech transcript`;
          continue;
        }

        lastStatus = resp.status;
        const rawMsg =
          parsed?.error?.message ||
          parsed?.error ||
          rawText.slice(0, 240) ||
          `HTTP ${resp.status}`;
        const msg = redactSecretValues(String(rawMsg), allKeys);
        lastErr = `Gemini Audio (${model}) HTTP ${resp.status}: ${msg}`;

        if (resp.status === 429) {
          geminiKeyPool.recordFailure(
            geminiKey,
            429,
            parseRetryAfterHeaderMs(resp.headers.get('retry-after')),
          );
          break;
        }
        if (resp.status === 401 || resp.status === 402 || resp.status === 403) {
          geminiKeyPool.recordFailure(geminiKey, resp.status);
          authFailedKeys.add(geminiKey);
          break;
        }
        if (resp.status >= 500) {
          geminiKeyPool.recordFailure(geminiKey, resp.status);
          break;
        }
        if (resp.status === 400 || resp.status === 404) {
          continue;
        }
        break;
      } catch (err: any) {
        geminiKeyPool.recordFailure(geminiKey, 0);
        lastErr = `Gemini Audio network error: ${redactSecretValues(
          String(err?.message || err),
          allKeys,
        )}`;
        break;
      }
    }
  }

  return { result: null, error: lastErr || 'Gemini Audio unavailable', status: lastStatus };
}

export async function transcribeAudioViaCloudflare(params: {
  cloudflareOnly?: boolean;
  audioBase64: string;
  format: string;
  hintLang?: string | null;
  customPrompt?: string | null;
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
  let lastStatus: number | undefined;

  // 1. Groq Whisper (whisper-large-v3 -> whisper-large-v3-turbo) across all Groq keys.
  if (!params.cloudflareOnly && getGroqApiKeys(env).length > 0) {
    const groqOut = await transcribeAudioViaGroq({
      audioBase64: cleanBase64,
      format: params.format,
      hintLang: params.hintLang,
      customPrompt: params.customPrompt,
      fetchFn: fetchImpl,
      env,
    });
    if (groqOut.result) {
      return groqOut;
    }
    if (groqOut.error) lastErr = groqOut.error;
    if (groqOut.status !== undefined) lastStatus = groqOut.status;
  }

  // 2. Google Gemini Flash Audio (gemini-3.8-flash -> gemini-3.5-flash-lite) across all Gemini keys.
  if (!params.cloudflareOnly && getGeminiApiKeys(env).length > 0) {
    const gemOut = await transcribeAudioViaGemini({
      audioBase64: cleanBase64,
      format: params.format,
      hintLang: params.hintLang,
      customPrompt: params.customPrompt,
      fetchFn: fetchImpl,
      env,
    });
    if (gemOut.result) {
      return gemOut;
    }
    if (gemOut.error) lastErr = gemOut.error;
    if (gemOut.status !== undefined) lastStatus = gemOut.status;
  }

  // 3. Cloudflare Workers AI Whisper fallback.
  const cfCfg = resolveCloudflareImageConfig(env);
  if (!cfCfg.accountId || !cfCfg.apiToken) {
    return {
      result: null,
      error: lastErr || 'Cloudflare Workers AI credentials not configured',
      status: lastStatus,
    };
  }

  const lang = normalizeSttLanguageCode(params.hintLang);
  const biasPrompt = buildSttBiasPrompt(params.hintLang, params.customPrompt);
  const jsonPayload = JSON.stringify({
    audio: cleanBase64,
    ...(lang ? { language: lang } : {}),
    ...(!params.cloudflareOnly && biasPrompt ? { initial_prompt: biasPrompt } : {}),
  });

  const attempts: Array<{ modelId: string; mode: 'json' | 'raw' }> = [
    { modelId: DEFAULT_CLOUDFLARE_STT_MODEL, mode: 'json' },
    { modelId: DEFAULT_CLOUDFLARE_STT_MODEL, mode: 'raw' },
    { modelId: FALLBACK_CLOUDFLARE_STT_MODEL, mode: 'raw' },
  ];

  for (const attempt of params.cloudflareOnly ? attempts.slice(0, 1) : attempts) {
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
        return { result: null, status: resp.status, error: 'Cloudflare STT unavailable' };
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
          if (isLikelyWhisperHallucination(text, audioBytes.byteLength)) {
            lastErr = `${attempt.modelId} discarded likely silent-clip hallucination`;
          } else {
            return {
              result: {
                text,
                model: attempt.modelId,
                provider: 'cloudflare-whisper',
              },
            };
          }
        } else {
          lastErr = `${attempt.modelId} returned empty speech transcript`;
        }
      } else {
        lastStatus = resp.status;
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

  return { result: null, error: lastErr, status: lastStatus };
}

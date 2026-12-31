import { Writable } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import {
  GEMINI_4_NIM_MODEL_MAP,
  callNimWithFallback,
  hasImageUrlParts,
  NIM_VISION_CAPABLE_MODELS,
  NIM_VISION_FAILOVER_CHAIN,
  NIM_VISION_FALLBACK_MODEL,
  resolveNimFallbackModels,
  resolveNimUpstreamModel,
} from '../src/nim.js';
import {
  ALL_UPSTREAM_PROVIDERS,
  AdminRoutingStore,
  CLOUDFLARE_AI_DEFAULT_MODEL,
  CLOUDFLARE_AI_FALLBACK_MODEL,
  DAILY_EXHAUSTION_COOLDOWN_MS,
  DEFAULT_PROVIDER_429_COOLDOWN_MS,
  DEFAULT_PROVIDER_RPM_LIMITS,
  GEMINI_FREE_MODELS,
  NOT_FOUND_COOLDOWN_MS,
  ProviderCircuitBreaker,
  ProviderRateLimiter,
  SERVER_5XX_COOLDOWN_MS,
  dispatchMultiProviderChat,
  getProviderApiKey,
  getProviderBaseUrl,
  getProviderModelCatalog,
  isDailyQuotaExhausted,
  resolveGroqFreeModels,
  resolveZaiFreeModels,
  sanitizeProviderErrorText,
  selectDeepDiveKeys,
} from '../src/upstreamRouter.js';
import {
  ApiKeyPool,
  collectEnvApiKeys,
  geminiKeyPool,
  getGeminiApiKeys,
  getGroqApiKeys,
  getNimApiKeys,
  groqKeyPool,
  nimKeyPool,
  parseRateLimitDelayFromBodyMs,
  parseRateLimitDelayMs,
  parseResetDurationMs,
} from '../src/keyPool.js';
import {
  buildSttBiasPrompt,
  DEFAULT_CLOUDFLARE_STT_MODEL,
  DEFAULT_GEMINI_STT_MODELS,
  DEFAULT_GROQ_STT_MODEL,
  FALLBACK_CLOUDFLARE_STT_MODEL,
  FALLBACK_GROQ_STT_MODEL,
  isLikelyWhisperHallucination,
  normalizeSttLanguageCode,
  transcribeAudioViaCloudflare,
  transcribeAudioViaGemini,
  transcribeAudioViaGroq,
  UZBEK_GROQ_STT_MODEL,
  UZBEK_STT_BIAS_PROMPT,
} from '../src/voiceStt.js';
import { createDatabase } from '../src/db.js';
import { buildCloudApp } from '../src/app.js';
import { buildSignedProofHeaders } from '../src/clientProof.js';
import { missingFlash } from '../src/vertexExpress.js';

describe('Cloud provider pool & Whisper STT', () => {
  it('routes gemini-4-neon, gemini-4-argon, and skydive-auto with text vs vision selection', async () => {
    expect(GEMINI_4_NIM_MODEL_MAP['gemini-4-neon']).toBe('qwen/qwen4-35b-a3b');
    expect(GEMINI_4_NIM_MODEL_MAP['gemini-4-argon']).toBe('qwen/qwen4-35b-a3b');
    expect(GEMINI_4_NIM_MODEL_MAP['skydive-auto']).toBe('qwen/qwen4-35b-a3b');

    expect(resolveNimUpstreamModel('skydive-auto', false)).toBe('qwen/qwen4-35b-a3b');
    expect(resolveNimUpstreamModel('skydive-auto', true)).toBe(
      'nvidia/nemotron-3.5-super-vl-120b-a12b',
    );
    expect(resolveNimUpstreamModel('google/skydive-auto', true)).toBe(
      'nvidia/nemotron-3.5-super-vl-120b-a12b',
    );

    const seenModels: string[] = [];
    const mockFetch: typeof fetch = async (_url, init) => {
      const parsed = JSON.parse(String(init?.body || '{}'));
      seenModels.push(parsed.model);
      return new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    };

    await callNimWithFallback({
      fetchFn: mockFetch,
      nimKey: 'nim_test',
      body: {
        model: 'skydive-auto',
        messages: [{ role: 'user', content: 'Salom' }],
      },
    });
    await callNimWithFallback({
      fetchFn: mockFetch,
      nimKey: 'nim_test',
      body: {
        model: 'skydive-auto',
        messages: [
          {
            role: 'user',
            content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } }],
          },
        ],
      },
    });

    expect(seenModels).toEqual([
      'qwen/qwen4-35b-a3b',
      'nvidia/nemotron-3.5-super-vl-120b-a12b',
    ]);
  });

  it('auto-activates cloudflare_ai only when both accountId and apiToken are set and falls back gemma -> llama scout', async () => {
    const breaker = new ProviderCircuitBreaker();
    expect(getProviderApiKey('cloudflare_ai', {})).toBeNull();
    expect(getProviderApiKey('cloudflare_ai', { CLOUDFLARE_ACCOUNT_ID: 'acc-123' })).toBeNull();
    expect(getProviderApiKey('cloudflare_ai', { CLOUDFLARE_API_TOKEN: 'cf-tok' })).toBeNull();

    const cfEnv: NodeJS.ProcessEnv = {
      CLOUDFLARE_ACCOUNT_ID: 'acc-123',
      CLOUDFLARE_API_TOKEN: 'cf-tok',
    };
    expect(getProviderApiKey('cloudflare_ai', cfEnv)).toBe('cf-tok');
    expect(getProviderBaseUrl('cloudflare_ai', cfEnv)).toBe(
      'https://api.cloudflare.com/client/v4/accounts/acc-123/ai/v1',
    );

    const partialHealth = breaker.getHealthReport({ CLOUDFLARE_ACCOUNT_ID: 'acc-only' });
    expect(partialHealth.find((p) => p.provider === 'cloudflare_ai')?.configured).toBe(false);
    expect(partialHealth.find((p) => p.provider === 'groq_free')?.configured).toBe(false);
    expect(partialHealth.find((p) => p.provider === 'zai_free')?.configured).toBe(false);

    const activeHealth = breaker.getHealthReport(cfEnv);
    expect(activeHealth.find((p) => p.provider === 'cloudflare_ai')?.configured).toBe(true);

    const seenCalls: Array<{ url: string; model: string; hasReasoningEffort: boolean; tools: unknown }> = [];
    const mockFetch: typeof fetch = async (url, init) => {
      const payload = JSON.parse(String(init?.body || '{}'));
      seenCalls.push({
        url: String(url),
        model: payload.model,
        hasReasoningEffort: 'reasoning_effort' in payload,
        tools: payload.tools,
      });
      if (payload.model === CLOUDFLARE_AI_DEFAULT_MODEL) {
        return new Response(JSON.stringify({ error: 'temporarily unavailable' }), {
          status: 503,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ choices: [{ message: { content: 'cf scout ok' } }] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    };

    const toolsDef = [{ type: 'function', function: { name: 'click_el', parameters: { type: 'object' } } }];
    const res = await dispatchMultiProviderChat({
      fetchFn: mockFetch,
      body: {
        model: 'skydive-auto',
        tools: toolsDef,
        messages: [{ role: 'user', content: 'Run tool' }],
      },
      requestedModel: 'skydive-auto',
      effectiveEffort: 'high',
      hasImages: false,
      breaker,
      backoffOpts: { baseMs: 0, maxMs: 0 },
      env: cfEnv,
    });

    expect(res.upstreamResp?.status).toBe(200);
    expect(res.provider).toBe('cloudflare_ai');
    expect(res.upstreamModel).toBe(CLOUDFLARE_AI_FALLBACK_MODEL);
    expect(seenCalls).toEqual([
      {
        url: 'https://api.cloudflare.com/client/v4/accounts/acc-123/ai/v1/chat/completions',
        model: '@cf/google/gemma-4-26b-a4b-it',
        hasReasoningEffort: false,
        tools: toolsDef,
      },
      {
        url: 'https://api.cloudflare.com/client/v4/accounts/acc-123/ai/v1/chat/completions',
        model: '@cf/meta/llama-4-scout-17b-16e-instruct',
        hasReasoningEffort: false,
        tools: toolsDef,
      },
    ]);
  });

  it('caps nvidia_nim at 36 RPM and spills overflow to cloudflare_ai without draining unused opencode tokens', async () => {
    expect(DEFAULT_PROVIDER_RPM_LIMITS.nvidia_nim).toBe(36);
    expect(DEFAULT_PROVIDER_RPM_LIMITS.cloudflare_ai).toBe(300);

    const limiter = new ProviderRateLimiter();
    const breaker = new ProviderCircuitBreaker(limiter);
    const env: NodeJS.ProcessEnv = {
      NVIDIA_NIM_API_KEY: 'nim_k',
      CLOUDFLARE_ACCOUNT_ID: 'acc_1',
      CLOUDFLARE_API_TOKEN: 'cf_k',
      OPENCODE_API_KEY: 'oc_k',
    };
    const t0 = 1_700_000_000_000;
    const hitProviders: string[] = [];

    const mockFetch: typeof fetch = async (url) => {
      const s = String(url);
      hitProviders.push(
        s.includes('integrate.api.nvidia.com')
          ? 'nvidia_nim'
          : s.includes('api.cloudflare.com')
            ? 'cloudflare_ai'
            : 'opencode',
      );
      return new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    };

    for (let i = 0; i < 36; i++) {
      const res = await dispatchMultiProviderChat({
        fetchFn: mockFetch,
        body: { model: 'skydive-auto', messages: [{ role: 'user', content: `hi ${i}` }] },
        requestedModel: 'skydive-auto',
        effectiveEffort: 'low',
        hasImages: false,
        breaker,
        env,
        nowMs: t0,
      });
      expect(res.provider).toBe('nvidia_nim');
      expect(res.failoverCount).toBe(0);
    }

    // Request #37 in the same window must spill immediately to cloudflare_ai
    const overflowRes = await dispatchMultiProviderChat({
      fetchFn: mockFetch,
      body: { model: 'skydive-auto', messages: [{ role: 'user', content: 'overflow' }] },
      requestedModel: 'skydive-auto',
      effectiveEffort: 'low',
      hasImages: false,
      breaker,
      env,
      nowMs: t0,
    });
    expect(overflowRes.provider).toBe('cloudflare_ai');
    expect(overflowRes.failoverCount).toBe(1);
    expect(hitProviders.filter((p) => p === 'nvidia_nim')).toHaveLength(36);
    expect(hitProviders.filter((p) => p === 'cloudflare_ai')).toHaveLength(1);
    expect(limiter.getAvailableTokens('opencode', t0)).toBe(DEFAULT_PROVIDER_RPM_LIMITS.opencode);

    // After 2 seconds (> 60s / 36 = 1.67s), 1 NIM token refills and routes back to nvidia_nim
    const refilledRes = await dispatchMultiProviderChat({
      fetchFn: mockFetch,
      body: { model: 'skydive-auto', messages: [{ role: 'user', content: 'refilled' }] },
      requestedModel: 'skydive-auto',
      effectiveEffort: 'low',
      hasImages: false,
      breaker,
      env,
      nowMs: t0 + 2_000,
    });
    expect(refilledRes.provider).toBe('nvidia_nim');
  });

  it('enables plug-and-play groq_free and zai_free when keys exist and skips them cleanly when unset', async () => {
    const breaker = new ProviderCircuitBreaker();
    expect(ALL_UPSTREAM_PROVIDERS).toEqual([
      'nvidia_nim',
      'gemini_free',
      'cloudflare_ai',
      'zai_free',
      'groq_free',
      'cerebras_free',
      'sambanova_free',
      'mistral_free',
      'opencode',
    ]);
    const catalog = getProviderModelCatalog();
    expect(catalog.gemini_free).toEqual(['gemini-3.8-flash', 'gemini-3.5-flash-lite']);
    expect(catalog.groq_free).toEqual([
      'qwen/qwen3.8-27b',
      'openai/gpt-oss-120b',
      'openai/gpt-oss-20b',
    ]);
    expect(catalog.zai_free).toEqual(['GLM-4.6V-Flash', 'GLM-4.7-Flash']);
    expect(resolveGroqFreeModels('gemini-4-kripton', false)[0]).toBe('openai/gpt-oss-120b');
    expect(resolveGroqFreeModels('gemini-4-kripton', true)).toEqual([
      'qwen/qwen3.8-27b',
      'meta-llama/llama-4-maverick-17b-128e-instruct',
    ]);
    expect(resolveZaiFreeModels('gemini-4-neon', false)).toEqual(['GLM-4.7-Flash', 'GLM-4.6V-Flash']);
    expect(resolveZaiFreeModels('gemini-4-neon', true)).toEqual(['GLM-4.6V-Flash']);

    // Full 429/5xx chain: nvidia_nim -> cloudflare_ai -> zai_free -> groq_free -> opencode
    const calls: Array<{ url: string; model: string; hasEffort: boolean }> = [];
    const mockFetch: typeof fetch = async (url, init) => {
      const payload = JSON.parse(String(init?.body || '{}'));
      const urlStr = String(url);
      calls.push({ url: urlStr, model: payload.model, hasEffort: 'reasoning_effort' in payload });
      if (urlStr.includes('opencode.ai')) {
        return new Response(JSON.stringify({ choices: [{ message: { content: 'final ok' } }] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ error: 'rate limited' }), {
        status: 429,
        headers: { 'Content-Type': 'application/json' },
      });
    };

    const allEnv: NodeJS.ProcessEnv = {
      NVIDIA_NIM_API_KEY: 'nim_k',
      CLOUDFLARE_ACCOUNT_ID: 'acc_1',
      CLOUDFLARE_API_TOKEN: 'cf_k',
      ZAI_API_KEY: 'zai_k',
      GROQ_API_KEY: 'groq_k',
      OPENCODE_API_KEY: 'oc_k',
    };
    const res = await dispatchMultiProviderChat({
      fetchFn: mockFetch,
      body: { model: 'gemini-4-kripton', messages: [{ role: 'user', content: 'chain test' }] },
      requestedModel: 'gemini-4-kripton',
      effectiveEffort: 'medium',
      hasImages: false,
      breaker,
      backoffOpts: { baseMs: 0, maxMs: 0 },
      env: allEnv,
    });

    expect(res.provider).toBe('opencode');
    expect(calls.map((c) => new URL(c.url).host)).toEqual([
      'integrate.api.nvidia.com',
      'api.cloudflare.com',
      'api.z.ai',
      'api.groq.com',
      'opencode.ai',
    ]);
    expect(calls[2]).toMatchObject({ model: 'GLM-4.7-Flash', hasEffort: false });
    expect(calls[3]).toMatchObject({ model: 'openai/gpt-oss-120b', hasEffort: true });

    // Skip unset optional providers cleanly (only nvidia_nim + opencode configured)
    const skipBreaker = new ProviderCircuitBreaker();
    const skipHosts: string[] = [];
    const skipRes = await dispatchMultiProviderChat({
      fetchFn: (async (url: string) => {
        skipHosts.push(new URL(String(url)).host);
        if (String(url).includes('nvidia')) {
          return new Response(JSON.stringify({ error: '429' }), { status: 429 });
        }
        return new Response(JSON.stringify({ choices: [{ message: { content: 'oc' } }] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }) as unknown as typeof fetch,
      body: { model: 'skydive-auto', messages: [{ role: 'user', content: 'skip optional' }] },
      requestedModel: 'skydive-auto',
      effectiveEffort: 'low',
      hasImages: false,
      breaker: skipBreaker,
      backoffOpts: { baseMs: 0, maxMs: 0 },
      env: { NVIDIA_NIM_API_KEY: 'nim_k', OPENCODE_API_KEY: 'oc_k' },
    });
    expect(skipRes.provider).toBe('opencode');
    expect(skipHosts).toEqual(['integrate.api.nvidia.com', 'opencode.ai']);

    // Error sanitizer redacts new provider URLs/keys
    const sanitized = sanitizeProviderErrorText(
      'Failed at https://api.groq.com/openai/v1 with GROQ_API_KEY and ZAI_API_KEY on https://api.z.ai/api/paas/v4',
    );
    expect(sanitized).not.toContain('api.groq.com');
    expect(sanitized).not.toContain('api.z.ai');
    expect(sanitized).not.toContain('GROQ_API_KEY');
    expect(sanitized).not.toContain('ZAI_API_KEY');
  });

  it('keeps AdminRoutingStore backwards compatible with legacy DB rows containing only nvidia_nim and opencode', async () => {
    const db = await createDatabase();
    try {
      await db.query(
        `INSERT INTO admin_routing_config(
           id, mode, pinned_provider, provider_order_json, disabled_providers_json,
           global_model_override, model_overrides_json, updated_by, updated_at
         ) VALUES ('default', 'auto', NULL, '["opencode","nvidia_nim"]'::jsonb, '[]'::jsonb, NULL, '{}'::jsonb, 'admin@test.com', NOW())
         ON CONFLICT(id) DO UPDATE SET
           provider_order_json = '["opencode","nvidia_nim"]'::jsonb`,
      );
      const store = new AdminRoutingStore();
      const loaded = await store.load(db);
      expect(loaded.provider_order).toEqual([
        'opencode',
        'nvidia_nim',
        'gemini_free',
        'cloudflare_ai',
        'zai_free',
        'groq_free',
        'cerebras_free',
        'sambanova_free',
        'mistral_free',
      ]);
    } finally {
      await db.close();
    }
  });

  it('normalizes Whisper hintLang, uses Groq multipart primary, and falls back to Cloudflare JSON -> raw -> whisper', async () => {
    expect(normalizeSttLanguageCode('uz-UZ')).toBe('uz');
    expect(normalizeSttLanguageCode('Uzbek')).toBe('uz');
    expect(normalizeSttLanguageCode('ru_RU')).toBe('ru');
    expect(normalizeSttLanguageCode('English')).toBe('en');
    expect(normalizeSttLanguageCode('auto')).toBeNull();
    expect(normalizeSttLanguageCode('')).toBeNull();

    const sampleB64 = Buffer.from('fake-wav-audio-bytes').toString('base64');

    // 1. Groq Whisper primary with multipart/form-data + normalized hintLang
    let seenGroqUrl = '';
    let seenGroqForm: FormData | null = null;
    const groqOut = await transcribeAudioViaGroq({
      audioBase64: sampleB64,
      format: 'webm',
      hintLang: 'uz-UZ',
      env: { GROQ_API_KEY: 'gsk_test_key' },
      fetchFn: (async (url: string, init?: RequestInit) => {
        seenGroqUrl = String(url);
        seenGroqForm = init?.body as FormData;
        return new Response(JSON.stringify({ text: 'Salom dunyo' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }) as unknown as typeof fetch,
    });
    expect(groqOut.result).toEqual({
      text: 'Salom dunyo',
      model: DEFAULT_GROQ_STT_MODEL,
      provider: 'groq-whisper',
    });
    expect(seenGroqUrl).toBe('https://api.groq.com/openai/v1/audio/transcriptions');
    expect(seenGroqForm).toBeInstanceOf(FormData);
    expect(seenGroqForm!.get('model')).toBe('whisper-large-v3');
    expect(seenGroqForm!.get('temperature')).toBe('0');
    expect(seenGroqForm!.get('prompt')).toBe(UZBEK_STT_BIAS_PROMPT);
    expect(seenGroqForm!.get('language')).toBe('uz');
    expect(seenGroqForm!.get('file')).toBeTruthy();

    // 2. Groq failure -> Cloudflare Whisper JSON payload with hintLang
    const cfSteps: Array<{ url: string; contentType: string; bodyText?: string; isBinary: boolean }> = [];
    const fallbackOut = await transcribeAudioViaCloudflare({
      audioBase64: sampleB64,
      format: 'ogg',
      hintLang: 'uz-UZ',
      env: {
        GROQ_API_KEY: 'gsk_test_key',
        CLOUDFLARE_ACCOUNT_ID: 'acc_stt',
        CLOUDFLARE_API_TOKEN: 'cf_stt',
      },
      fetchFn: (async (url: string, init?: RequestInit) => {
        const u = String(url);
        if (u.includes('api.groq.com')) {
          return new Response(JSON.stringify({ error: { message: 'rate limit' } }), { status: 429 });
        }
        const headers = (init?.headers || {}) as Record<string, string>;
        const ct = headers['Content-Type'] || headers['content-type'] || '';
        cfSteps.push({
          url: u,
          contentType: ct,
          bodyText: typeof init?.body === 'string' ? init.body : undefined,
          isBinary: init?.body instanceof Buffer || init?.body instanceof Uint8Array,
        });
        if (cfSteps.length === 1) {
          return new Response(JSON.stringify({ result: { text: 'CF turbo json ok' } }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return new Response('unexpected', { status: 500 });
      }) as unknown as typeof fetch,
    });
    expect(fallbackOut.result).toEqual({
      text: 'CF turbo json ok',
      model: DEFAULT_CLOUDFLARE_STT_MODEL,
      provider: 'cloudflare-whisper',
    });
    expect(cfSteps).toHaveLength(1);
    expect(cfSteps[0].contentType).toBe('application/json');
    expect(JSON.parse(cfSteps[0].bodyText!)).toEqual({
      audio: sampleB64,
      language: 'uz',
      initial_prompt: UZBEK_STT_BIAS_PROMPT,
    });

    // 3. Cloudflare JSON non-2xx -> raw bytes on turbo -> raw bytes on @cf/openai/whisper
    const cfRetrySteps: Array<{ url: string; contentType: string; isBinary: boolean }> = [];
    const retryOut = await transcribeAudioViaCloudflare({
      audioBase64: sampleB64,
      format: 'mp3',
      hintLang: 'auto',
      env: {
        CLOUDFLARE_ACCOUNT_ID: 'acc_stt',
        CLOUDFLARE_API_TOKEN: 'cf_stt',
      },
      fetchFn: (async (url: string, init?: RequestInit) => {
        const u = String(url);
        const headers = (init?.headers || {}) as Record<string, string>;
        const ct = headers['Content-Type'] || headers['content-type'] || '';
        cfRetrySteps.push({
          url: u,
          contentType: ct,
          isBinary: init?.body instanceof Buffer || init?.body instanceof Uint8Array,
        });
        if (cfRetrySteps.length === 1) {
          expect(JSON.parse(String(init?.body))).toEqual({
            audio: sampleB64,
            initial_prompt: UZBEK_STT_BIAS_PROMPT,
          });
          return new Response(JSON.stringify({ errors: [{ message: 'bad json schema' }] }), {
            status: 400,
          });
        }
        if (cfRetrySteps.length === 2) {
          return new Response(JSON.stringify({ errors: [{ message: 'turbo overloaded' }] }), {
            status: 503,
          });
        }
        return new Response(JSON.stringify({ result: { text: 'CF legacy whisper ok' } }), {
          status: 200,
        });
      }) as unknown as typeof fetch,
    });
    expect(retryOut.result).toEqual({
      text: 'CF legacy whisper ok',
      model: FALLBACK_CLOUDFLARE_STT_MODEL,
      provider: 'cloudflare-whisper',
    });
    expect(cfRetrySteps).toEqual([
      {
        url: `https://api.cloudflare.com/client/v4/accounts/acc_stt/ai/run/${DEFAULT_CLOUDFLARE_STT_MODEL}`,
        contentType: 'application/json',
        isBinary: false,
      },
      {
        url: `https://api.cloudflare.com/client/v4/accounts/acc_stt/ai/run/${DEFAULT_CLOUDFLARE_STT_MODEL}`,
        contentType: 'audio/mpeg',
        isBinary: true,
      },
      {
        url: `https://api.cloudflare.com/client/v4/accounts/acc_stt/ai/run/${FALLBACK_CLOUDFLARE_STT_MODEL}`,
        contentType: 'audio/mpeg',
        isBinary: true,
      },
    ]);
  });

  it('serves /v1/voice/transcribe when only GROQ_API_KEY is configured', async () => {
    const prevGroq = process.env.GROQ_API_KEY;
    const prevCfAcc = process.env.CLOUDFLARE_ACCOUNT_ID;
    const prevCfTok = process.env.CLOUDFLARE_API_TOKEN;
    const prevOr = process.env.OPENROUTER_API_KEY;
    const prevNim = process.env.NVIDIA_NIM_API_KEY;

    process.env.GROQ_API_KEY = 'gsk_only_test';
    delete process.env.CLOUDFLARE_ACCOUNT_ID;
    delete process.env.CLOUDFLARE_API_TOKEN;
    delete process.env.OPENROUTER_API_KEY;
    delete process.env.NVIDIA_NIM_API_KEY;

    const db = await createDatabase();
    const app = await buildCloudApp(db, {
      verifyGoogleToken: async () => ({ email: 'groq.stt@gmail.com', name: 'Groq STT' }),
      fetchFn: (async (url: string) => {
        expect(String(url)).toBe('https://api.groq.com/openai/v1/audio/transcriptions');
        return new Response(JSON.stringify({ text: 'Groq only ok' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }) as unknown as typeof fetch,
    });

    try {
      const login = (
        await app.inject({ method: 'POST', url: '/v1/auth/google', payload: { id_token: 'tok' } })
      ).json();
      const payload = {
        audio_base64: Buffer.from('wav-bytes').toString('base64'),
        format: 'wav',
        hint_lang: 'en-US',
      };
      const resp = await app.inject({
        method: 'POST',
        url: '/v1/voice/transcribe',
        headers: buildSignedProofHeaders({
          accessToken: login.access_token,
          deviceId: login.device_id,
          secret: login.client_binding_secret,
          method: 'POST',
          path: '/v1/voice/transcribe',
          body: payload,
        }),
        payload,
      });
      expect(resp.statusCode).toBe(200);
      expect(resp.json()).toMatchObject({
        text: 'Groq only ok',
        provider: 'groq-whisper',
        model_used: 'whisper-large-v3',
      });
    } finally {
      await app.close();
      await db.close();
      if (prevGroq === undefined) delete process.env.GROQ_API_KEY;
      else process.env.GROQ_API_KEY = prevGroq;
      if (prevCfAcc === undefined) delete process.env.CLOUDFLARE_ACCOUNT_ID;
      else process.env.CLOUDFLARE_ACCOUNT_ID = prevCfAcc;
      if (prevCfTok === undefined) delete process.env.CLOUDFLARE_API_TOKEN;
      else process.env.CLOUDFLARE_API_TOKEN = prevCfTok;
      if (prevOr === undefined) delete process.env.OPENROUTER_API_KEY;
      else process.env.OPENROUTER_API_KEY = prevOr;
      if (prevNim === undefined) delete process.env.NVIDIA_NIM_API_KEY;
      else process.env.NVIDIA_NIM_API_KEY = prevNim;
    }
  });
});

describe('first usable output and failover boundaries', () => {
  const params = () => ({
    requestedModel: 'skydive-auto',
    body: { stream: true, messages: [{ role: 'user', content: 'Hi' }] },
    effectiveEffort: 'low' as const, hasImages: true, breaker: new ProviderCircuitBreaker(),
    env: { NVIDIA_NIM_API_KEY: 'test-only', OPENCODE_API_KEY: 'test-only' },
    backoffOpts: { baseMs: 0, maxMs: 0 },
  });
  const headers = { 'Content-Type': 'text/event-stream' };
  const tool = 'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"name":"read","arguments":"{}"}}]}}]}\r\n\r\ndata: [DONE]\r\n\r\n';
  it.each(Object.entries(GEMINI_4_NIM_MODEL_MAP))('routes %s through text and image requests with tools', async (alias, primary) => {
    const prefix = alias.startsWith('claude-') ? 'anthropic/' : 'google/';
    const requestedModel = prefix + alias;
    for (const hasImages of [false, true]) {
      const expected = hasImages && (alias === 'skydive-auto' || !NIM_VISION_CAPABLE_MODELS.has(primary))
        ? NIM_VISION_FALLBACK_MODEL : primary;
      const models = resolveNimFallbackModels(resolveNimUpstreamModel(requestedModel, hasImages), hasImages);
      expect(models[0]).toBe(expected);
      expect(new Set(models).size).toBe(models.length);
      if (hasImages) expect(models.every(model => NIM_VISION_CAPABLE_MODELS.has(model))).toBe(true);
      const messages = [{ role: 'user', content: hasImages
        ? [{ type: 'text', text: 'inspect' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,AA==' } }]
        : 'inspect' }];
      const tools = [{ type: 'function', function: { name: 'read', parameters: { type: 'object', properties: {} } } }];
      expect(hasImageUrlParts(messages)).toBe(hasImages);
      const requests: unknown[] = [];
      const res = await dispatchMultiProviderChat({
        ...params(), requestedModel, hasImages, body: { model: requestedModel, messages, tools, stream: true },
        fetchFn: async (_, init) => {
          requests.push(JSON.parse(String(init?.body)));
          return new Response(tool, { headers });
        },
      });
      expect(requests).toEqual([expect.objectContaining({ model: expected, messages, tools, stream: true })]);
      expect(await res.upstreamResp?.text()).toBe(tool);
    }
  });
  it('discards an empty JSON completion but accepts a tool-only message', async () => {
    const message = { content: null, tool_calls: [{ type: 'function', function: { name: 'read', arguments: '{}' } }] };
    let n = 0;
    const res = await dispatchMultiProviderChat({ ...params(), fetchFn: async () =>
      Response.json({ choices: [{ message: n++ ? message : { role: 'assistant', content: '' } }] })
    });
    expect(n).toBe(2);
    expect(await res.upstreamResp?.json()).toEqual({ choices: [{ message }] });
  });
  it('does not launch a second attempt after client cancellation', async () => {
    const abort = new AbortController();
    let n = 0;
    let canceled = false;
    const res = await dispatchMultiProviderChat({ ...params(), signal: abort.signal, fetchFn: async () => {
      n++;
      setTimeout(() => abort.abort(), 10);
      return new Response(new ReadableStream({ cancel() { canceled = true; } }), { headers });
    }});
    expect(n).toBe(1);
    expect(canceled).toBe(true);
    expect(res.upstreamResp).toBeNull();
  });
  it('cancels a stalled JSON body before trying the next provider', async () => {
    let canceled = false;
    const res = await dispatchMultiProviderChat({ ...params(), firstOutputTimeoutMs: 40, fetchFn: async () =>
      canceled ? new Response(tool, { headers }) : new Response(new ReadableStream({ cancel() { canceled = true; } }),
        { headers: { 'Content-Type': 'application/json' } })
    });
    expect(canceled).toBe(true);
    expect(await res.upstreamResp?.text()).toBe(tool);
  });
  it('waits past comments, roles and a split HTTP 200 error, then replays exact tool bytes', async () => {
    let calls = 0;
    const result = await dispatchMultiProviderChat({ ...params(), fetchFn: async () => {
      if (calls++) return new Response(tool, { headers });
      return new Response(new ReadableStream({
        async start(c) {
          c.enqueue(new TextEncoder().encode(': keepalive\r\n\r\ndata: {"choices":[{"delta":{"role":"assistant"}}]}\n\ndata: {"err'));
          await new Promise(resolve => setTimeout(resolve, 80));
          c.enqueue(new TextEncoder().encode('or":"multimodal processing is not enabled"}\r\n\r\n'));
          c.close();
        },
      }), { headers });
    }});
    expect(result.failoverCount).toBe(1);
    expect(await result.upstreamResp?.text()).toBe(tool);
  });
  it.each([403, 404, 429, 422, 200])('recovers from a JSON error %i without dropping the image', async status => {
    let calls = 0;
    const messages = [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,AA==' } }] }];
    const result = await dispatchMultiProviderChat({ ...params(), body: { messages, stream: true }, fetchFn: async (_, init) => {
      expect(JSON.parse(String(init?.body)).messages).toEqual(messages);
      return calls++ ? new Response(tool, { headers }) : Response.json({ error: 'image_url unsupported' }, { status });
    }});
    expect(calls).toBe(2);
    expect(await result.upstreamResp?.text()).toBe(tool);
  });
  it('cancels a header-only stream and uses a second provider before returning', async () => {
    let canceled = false;
    const result = await dispatchMultiProviderChat({ ...params(), firstOutputTimeoutMs: 40, fetchFn: async () =>
      canceled ? new Response(tool, { headers }) : new Response(new ReadableStream({ cancel() { canceled = true; } }), { headers })
    });
    expect(canceled).toBe(true);
    expect(result.provider).toBe('opencode');
    expect(await result.upstreamResp?.text()).toBe(tool);
  });
});

describe('DeepDive request boundaries',()=>{
  it.each(['uz','auto'])('sends the identical clip with %s using Whisper Turbo JSON', async lang=>{
    const requests: {url:string;body:any}[]=[];
    const out=await transcribeAudioViaCloudflare({
      audioBase64:'UklGRg==',format:'wav',hintLang:lang,cloudflareOnly:true,
      env:{CLOUDFLARE_ACCOUNT_ID:'example',CLOUDFLARE_API_TOKEN:'test-only',GROQ_API_KEY:'test-only'},
      fetchFn:async (url,init)=>{requests.push({url:String(url),body:JSON.parse(String(init?.body))});return Response.json({result:{text:'test'}})}
    });
    expect(out.result?.text).toBe('test');
    expect(requests).toHaveLength(1);
    expect(requests[0].url).toContain('whisper-large-v3-turbo');
    expect(requests[0].body).toEqual({audio:'UklGRg==',...(lang==='uz'?{language:'uz'}:{})});
  });
  it('does not retry the same voice account after 429', async()=>{
    let calls=0;
    const out=await transcribeAudioViaCloudflare({audioBase64:'UklGRg==',format:'wav',cloudflareOnly:true,
      env:{CLOUDFLARE_ACCOUNT_ID:'example',CLOUDFLARE_API_TOKEN:'test-only'},
      fetchFn:async()=>{calls++;return new Response(null,{status:429})}});
    expect(out.status).toBe(429);expect(calls).toBe(1);
  });
  it.each([false,true])('limits requests by account, fallback=%s',async fallback=>{
    const hosts:string[]=[];
    const result=await dispatchMultiProviderChat({
      requestedModel:'skydive-auto',effectiveEffort:'off',hasImages:false,breaker:new ProviderCircuitBreaker(),
      env:{NVIDIA_NIM_API_KEY:'test-only',OPENCODE_API_KEY:'test-only',...(fallback?{CLOUDFLARE_ACCOUNT_ID:'example',CLOUDFLARE_API_TOKEN:'test-only'}:{})},
      body:{deepdive:true,messages:[{role:'user',content:'test'}]},fetchFn:async(url,init)=>{
        hosts.push(new URL(String(url)).hostname);
        expect(JSON.parse(String(init?.body))).not.toHaveProperty('deepdive');
        return new Response('limit',{status:429});
      }});
    expect(result.upstreamResp?.status).toBe(429);
    expect(hosts.length).toBe(fallback?2:1);expect(new Set(hosts).size).toBe(hosts.length);
  });
});

describe('multi-key rotation, Gemini audio STT, and Uzbek accuracy', () => {
  it('parses list vars and numerically sorted numbered prefixes with deduplication and quote stripping', () => {
    const env: NodeJS.ProcessEnv = {
      GROQ_API_KEYS: '"gsk_list_1", \'gsk_list_2\';\n gsk_list_1 \n',
      GROQ_API_KEY: 'gsk_base',
      GROQ_API_KEY_10: 'gsk_ten',
      GROQ_API_KEY_2: ' "gsk_two" ',
      GROQ_API_KEY_3: 'gsk_three',
      GROQ_API_KEY_1: 'gsk_list_2',
      GROQ_API_KEY_BAD: 'should_ignore',
      GEMINI_API_KEYS: 'AIza_list_1, AIza_list_2',
      GOOGLE_API_KEYS: 'AIza_google_list; AIza_list_1',
      GEMINI_API_KEY: 'AIza_base',
      GEMINI_API_KEY_2: 'AIza_two',
      GEMINI_API_KEY_10: 'AIza_ten',
      GOOGLE_API_KEY: 'AIza_google_base',
      GOOGLE_API_KEY_3: 'AIza_google_three',
      NVIDIA_NIM_API_KEYS: 'nvapi_list_1\nnvapi_list_2',
      NVIDIA_NIM_API_KEY_2: 'nvapi_two',
    };

    expect(getGroqApiKeys(env)).toEqual([
      'gsk_list_1',
      'gsk_list_2',
      'gsk_base',
      'gsk_two',
      'gsk_three',
      'gsk_ten',
    ]);
    expect(getGeminiApiKeys(env)).toEqual([
      'AIza_list_1',
      'AIza_list_2',
      'AIza_google_list',
      'AIza_base',
      'AIza_two',
      'AIza_ten',
      'AIza_google_base',
      'AIza_google_three',
    ]);
    expect(getNimApiKeys(env)).toEqual([
      'nvapi_list_1',
      'nvapi_list_2',
      'nvapi_two',
    ]);
    expect(
      collectEnvApiKeys(
        { TEST_KEYS: ' , ; "" , k1 , k2 ', TEST_KEY_2: 'k3', TEST_KEY: 'k0' },
        ['TEST_KEYS'],
        ['TEST_KEY'],
      ),
    ).toEqual(['k1', 'k2', 'k0', 'k3']);

    // ApiKeyPool round-robin rotation, cooldown caps, soonest fallback, strict mode, and stats
    const pool = new ApiKeyPool();
    const keys = ['k_alpha', 'k_beta', 'k_gamma'];
    const t0 = 1_750_000_000_000;
    expect(pool.getCandidateKeys(keys, t0)).toEqual(['k_alpha', 'k_beta', 'k_gamma']);
    pool.recordSuccess('k_alpha');
    expect(pool.getCandidateKeys(keys, t0)).toEqual(['k_beta', 'k_gamma', 'k_alpha']);
    pool.recordFailure('k_beta', 429, 99 * 60_000, t0); // capped at 10m
    pool.recordFailure('k_gamma', 429, 1_000, t0); // floored at 1s
    pool.recordFailure('k_alpha', 401, null, t0); // 15m
    expect(pool.getStats(keys, t0)).toEqual({
      total_keys: 3,
      healthy_keys: 0,
      cooling_keys: 3,
    });
    expect(pool.getCandidateKeys(keys, t0, { strict: true })).toEqual([]);
    expect(pool.getCandidateKeys(keys, t0)).toEqual(['k_gamma']);
    expect(pool.getCandidateKeys(keys, t0 + 16_000)).toEqual(['k_gamma']);
    expect(pool.getCandidateKeys(keys, t0 + 10 * 60_000 + 1)).toEqual(['k_beta', 'k_gamma']);
  });

  it('rotates Groq STT keys on 429 using whisper-large-v3 + Uzbek prompt and falls back to whisper-large-v3-turbo', async () => {
    groqKeyPool.reset();
    expect(UZBEK_GROQ_STT_MODEL).toBe('whisper-large-v3');
    expect(buildSttBiasPrompt('uz-UZ')).toBe(UZBEK_STT_BIAS_PROMPT);
    expect(buildSttBiasPrompt('auto')).toBe(UZBEK_STT_BIAS_PROMPT);
    expect(buildSttBiasPrompt('en-US')).toBeNull();
    expect(buildSttBiasPrompt('en-US', 'Roblox custom bias')).toBe('Roblox custom bias');

    const sampleB64 = Buffer.from('uzbek-audio-bytes').toString('base64');
    const calls: Array<{ auth: string; model: string; temp: string; prompt: string }> = [];
    const rotOut = await transcribeAudioViaGroq({
      audioBase64: sampleB64,
      format: 'webm',
      hintLang: 'uz',
      env: {
        GROQ_API_KEY: 'gsk_rot_key_1',
        GROQ_API_KEY_2: 'gsk_rot_key_2',
      },
      fetchFn: (async (_url: string, init?: RequestInit) => {
        const headers = (init?.headers || {}) as Record<string, string>;
        const form = init?.body as FormData;
        calls.push({
          auth: headers.Authorization || '',
          model: String(form.get('model') || ''),
          temp: String(form.get('temperature') || ''),
          prompt: String(form.get('prompt') || ''),
        });
        if (calls.length === 1) {
          return new Response(JSON.stringify({ error: { message: 'rate limited' } }), {
            status: 429,
            headers: { 'retry-after': '45' },
          });
        }
        return new Response(JSON.stringify({ text: 'Telegramni och' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }) as unknown as typeof fetch,
    });
    expect(rotOut.result).toEqual({
      text: 'Telegramni och',
      model: 'whisper-large-v3',
      provider: 'groq-whisper',
    });
    expect(calls).toEqual([
      {
        auth: 'Bearer gsk_rot_key_1',
        model: 'whisper-large-v3',
        temp: '0',
        prompt: UZBEK_STT_BIAS_PROMPT,
      },
      {
        auth: 'Bearer gsk_rot_key_2',
        model: 'whisper-large-v3',
        temp: '0',
        prompt: UZBEK_STT_BIAS_PROMPT,
      },
    ]);

    // Model fallback: whisper-large-v3 unavailable (404) -> whisper-large-v3-turbo succeeds
    groqKeyPool.reset();
    const turboModels: string[] = [];
    const turboOut = await transcribeAudioViaGroq({
      audioBase64: sampleB64,
      format: 'wav',
      hintLang: 'auto',
      env: { GROQ_API_KEY: 'gsk_turbo_fb_1' },
      fetchFn: (async (_url: string, init?: RequestInit) => {
        const form = init?.body as FormData;
        const m = String(form.get('model') || '');
        turboModels.push(m);
        if (m === 'whisper-large-v3') {
          return new Response(JSON.stringify({ error: { message: 'model unavailable' } }), {
            status: 404,
          });
        }
        return new Response(JSON.stringify({ text: 'Chrome qidir' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }) as unknown as typeof fetch,
    });
    expect(turboModels).toEqual(['whisper-large-v3', FALLBACK_GROQ_STT_MODEL]);
    expect(turboOut.result).toEqual({
      text: 'Chrome qidir',
      model: FALLBACK_GROQ_STT_MODEL,
      provider: 'groq-whisper',
    });
  });

  it('rotates Gemini Flash Audio STT keys via x-goog-api-key header (never URL query) with UZ/RU/EN verbatim prompt', async () => {
    geminiKeyPool.reset();
    expect(DEFAULT_GEMINI_STT_MODELS).toEqual(['gemini-3.8-flash', 'gemini-3.5-flash-lite']);

    const sampleB64 = Buffer.from('gemini-audio-bytes').toString('base64');
    const seen: Array<{ url: string; apiKeyHeader: string; prompt: string; mime: string }> = [];
    const gemOut = await transcribeAudioViaGemini({
      audioBase64: sampleB64,
      format: 'ogg',
      hintLang: 'auto',
      env: {
        GEMINI_API_KEYS: 'AIzaTestKeyOne123456, AIzaTestKeyTwo123456',
      },
      fetchFn: (async (url: string, init?: RequestInit) => {
        const headers = (init?.headers || {}) as Record<string, string>;
        const body = JSON.parse(String(init?.body || '{}'));
        seen.push({
          url: String(url),
          apiKeyHeader: headers['x-goog-api-key'] || '',
          prompt: body.contents[0].parts[0].text,
          mime: body.contents[0].parts[1].inline_data.mime_type,
        });
        if (seen.length === 1) {
          return new Response(JSON.stringify({ error: { message: 'quota exceeded' } }), {
            status: 429,
          });
        }
        return new Response(
          JSON.stringify({
            candidates: [
              {
                content: {
                  parts: [
                    { text: 'internal reasoning', thought: true },
                    { text: '"Salom, Roblox scroll down"' },
                  ],
                },
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }) as unknown as typeof fetch,
    });

    expect(gemOut.result).toEqual({
      text: 'Salom, Roblox scroll down',
      model: 'gemini-3.8-flash',
      provider: 'gemini-audio',
    });
    expect(seen).toHaveLength(2);
    for (const call of seen) {
      expect(call.url).toBe(
        'https://generativelanguage.googleapis.com/v1beta/models/gemini-3.8-flash:generateContent',
      );
      expect(call.url).not.toContain('key=');
      expect(call.url).not.toContain('AIzaTestKey');
      expect(call.mime).toBe('audio/ogg');
      expect(call.prompt).toContain('Uzbek');
      expect(call.prompt).toContain('Russian');
      expect(call.prompt).toContain('English');
      expect(call.prompt).toContain('verbatim');
    }
    expect(seen.map((c) => c.apiKeyHeader)).toEqual([
      'AIzaTestKeyOne123456',
      'AIzaTestKeyTwo123456',
    ]);
  });

  it('uses Gemini -> Groq -> Cloudflare -> NIM Omni cascade on /v1/voice/transcribe with deepdive: true', async () => {
    const keysToRestore = [
      'GROQ_API_KEY',
      'GROQ_API_KEYS',
      'GEMINI_API_KEY',
      'GEMINI_API_KEYS',
      'GOOGLE_API_KEY',
      'GOOGLE_API_KEYS',
      'NVIDIA_NIM_API_KEY',
      'NVIDIA_NIM_API_KEYS',
      'OPENROUTER_API_KEY',
      'CLOUDFLARE_ACCOUNT_ID',
      'CLOUDFLARE_API_TOKEN',
    ] as const;
    const saved = Object.fromEntries(keysToRestore.map((k) => [k, process.env[k]]));
    for (const k of keysToRestore) delete process.env[k];
    groqKeyPool.reset();
    geminiKeyPool.reset();
    nimKeyPool.reset();

    process.env.GROQ_API_KEY = 'gsk_dd_key_1';
    process.env.GEMINI_API_KEY = 'AIzaDeepDiveKey123456';
    process.env.NVIDIA_NIM_API_KEYS = 'nvapi_dd_1, nvapi_dd_2';
    process.env.OPENROUTER_API_KEY = 'sk-or-dd-test';

    const hitSequence: string[] = [];
    let phase: 'gemini' | 'nim_omni' = 'gemini';

    const db = await createDatabase();
    const app = await buildCloudApp(db, {
      verifyGoogleToken: async () => ({ email: 'deepdive.voice@gmail.com', name: 'DD Voice' }),
      fetchFn: (async (url: string, init?: RequestInit) => {
        const u = String(url);
        const headers = (init?.headers || {}) as Record<string, string>;
        if (u.includes('api.groq.com')) {
          hitSequence.push('groq');
          return new Response(JSON.stringify({ error: { message: '429' } }), { status: 429 });
        }
        if (u.includes('generativelanguage.googleapis.com')) {
          hitSequence.push('gemini');
          if (phase === 'gemini') {
            return new Response(
              JSON.stringify({ candidates: [{ content: { parts: [{ text: 'Gemini DeepDive ok' }] } }] }),
              { status: 200, headers: { 'Content-Type': 'application/json' } },
            );
          }
          return new Response(JSON.stringify({ error: { message: '429' } }), { status: 429 });
        }
        if (u.includes('integrate.api.nvidia.com')) {
          const auth = headers.Authorization || '';
          const parsed = JSON.parse(String(init?.body || '{}'));
          expect(parsed.model).toBe('nvidia/nemotron-3-nano-omni-30b-a3b-reasoning');
          hitSequence.push(`nim:${auth.replace('Bearer ', '')}`);
          if (auth.includes('nvapi_dd_1')) {
            return new Response(JSON.stringify({ error: 'rate limit' }), { status: 429 });
          }
          return new Response(
            JSON.stringify({ choices: [{ message: { content: 'NIM Omni rotated ok' } }], usage: { total_tokens: 42 } }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        hitSequence.push(`other:${u}`);
        return new Response('unexpected', { status: 500 });
      }) as unknown as typeof fetch,
    });

    try {
      const login = (
        await app.inject({ method: 'POST', url: '/v1/auth/google', payload: { id_token: 'tok' } })
      ).json();
      const payload = {
        audio_base64: Buffer.from('deepdive-wav').toString('base64'),
        format: 'wav',
        hint_lang: 'uz',
        deepdive: true,
        prompt: 'Custom Uzbek bias',
      };

      const resp1 = await app.inject({
        method: 'POST',
        url: '/v1/voice/transcribe',
        headers: buildSignedProofHeaders({
          accessToken: login.access_token,
          deviceId: login.device_id,
          secret: login.client_binding_secret,
          method: 'POST',
          path: '/v1/voice/transcribe',
          body: payload,
        }),
        payload,
      });
      expect(resp1.statusCode).toBe(200);
      expect(resp1.json()).toMatchObject({
        text: 'Gemini DeepDive ok',
        provider: 'gemini-audio',
        model_used: 'gemini-3.5-flash-lite',
      });
      expect(hitSequence).not.toContain('groq');
      expect(hitSequence).toContain('gemini');

      // Now Gemini cools down -> DeepDive falls through to NIM Omni rotating nvapi_dd_1 -> nvapi_dd_2 before OpenRouter
      phase = 'nim_omni';
      hitSequence.length = 0;
      const resp2 = await app.inject({
        method: 'POST',
        url: '/v1/voice/transcribe',
        headers: buildSignedProofHeaders({
          accessToken: login.access_token,
          deviceId: login.device_id,
          secret: login.client_binding_secret,
          method: 'POST',
          path: '/v1/voice/transcribe',
          body: payload,
        }),
        payload,
      });
      expect(resp2.statusCode).toBe(200);
      expect(resp2.json()).toMatchObject({ text: 'NIM Omni rotated ok' });
      expect(hitSequence).toContain('nim:nvapi_dd_1');
      expect(hitSequence).toContain('nim:nvapi_dd_2');
      expect(hitSequence.some((s) => s.startsWith('other:'))).toBe(false);
    } finally {
      await app.close();
      await db.close();
      groqKeyPool.reset();
      geminiKeyPool.reset();
      nimKeyPool.reset();
      for (const k of keysToRestore) {
        if (saved[k] === undefined) delete process.env[k];
        else process.env[k] = saved[k];
      }
    }
  });

  it('rotates chat/vision keys inside gemini_free and groq_free without opening breaker and reports key counts cleanly', async () => {
    geminiKeyPool.reset();
    groqKeyPool.reset();
    const breaker = new ProviderCircuitBreaker();
    const env: NodeJS.ProcessEnv = {
      GEMINI_API_KEYS: 'AIzaChatSecretOne1111, AIzaChatSecretTwo2222',
      GROQ_API_KEYS: 'gsk_chat_secret_one, gsk_chat_secret_two',
    };

    // 1. Gemini vision request: Key 1 returns 429 -> Key 2 succeeds (200), breaker stays closed
    const gemCalls: string[] = [];
    const gemRes = await dispatchMultiProviderChat({
      fetchFn: (async (url: string, init?: RequestInit) => {
        expect(String(url)).toBe(
          'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions',
        );
        const headers = (init?.headers || {}) as Record<string, string>;
        const auth = headers.Authorization || '';
        gemCalls.push(auth);
        if (auth.includes('AIzaChatSecretOne1111')) {
          return new Response(JSON.stringify({ error: '429' }), { status: 429 });
        }
        return new Response(
          JSON.stringify({ choices: [{ message: { content: 'gemini vision ok' } }] }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }) as unknown as typeof fetch,
      body: {
        model: 'gemini-4-vision',
        messages: [
          {
            role: 'user',
            content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,AA==' } }],
          },
        ],
      },
      requestedModel: 'gemini-4-vision',
      effectiveEffort: 'low',
      hasImages: true,
      breaker,
      backoffOpts: { baseMs: 0, maxMs: 0 },
      env,
    });
    expect(gemRes.upstreamResp?.status).toBe(200);
    expect(gemRes.provider).toBe('gemini_free');
    expect(gemRes.upstreamModel).toBe('gemini-3.8-flash');
    expect(gemCalls).toEqual([
      'Bearer AIzaChatSecretOne1111',
      'Bearer AIzaChatSecretTwo2222',
    ]);
    expect(breaker.isOpen('gemini_free')).toBe(false);

    // 2. Groq chat request: Key 1 returns 429 -> Key 2 succeeds (200), breaker stays closed
    const groqCalls: string[] = [];
    const groqRes = await dispatchMultiProviderChat({
      fetchFn: (async (url: string, init?: RequestInit) => {
        expect(String(url)).toBe('https://api.groq.com/openai/v1/chat/completions');
        const headers = (init?.headers || {}) as Record<string, string>;
        const auth = headers.Authorization || '';
        groqCalls.push(auth);
        if (auth.includes('gsk_chat_secret_one')) {
          return new Response(JSON.stringify({ error: '429' }), { status: 429 });
        }
        return new Response(
          JSON.stringify({ choices: [{ message: { content: 'groq rotated ok' } }] }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }) as unknown as typeof fetch,
      body: { model: 'skydive-auto', messages: [{ role: 'user', content: 'hi' }] },
      requestedModel: 'skydive-auto',
      effectiveEffort: 'low',
      hasImages: false,
      breaker,
      backoffOpts: { baseMs: 0, maxMs: 0 },
      env: { GROQ_API_KEYS: env.GROQ_API_KEYS },
    });
    expect(groqRes.upstreamResp?.status).toBe(200);
    expect(groqRes.provider).toBe('groq_free');
    expect(groqCalls).toEqual([
      'Bearer gsk_chat_secret_one',
      'Bearer gsk_chat_secret_two',
    ]);
    expect(breaker.isOpen('groq_free')).toBe(false);

    // 3. Health report exposes key_count / healthy_key_count with zero leaked key text
    const report = breaker.getHealthReport(env);
    const gemHealth = report.find((p) => p.provider === 'gemini_free');
    const groqHealth = report.find((p) => p.provider === 'groq_free');
    expect(gemHealth).toMatchObject({ configured: true, key_count: 2, healthy_key_count: 1 });
    expect(groqHealth).toMatchObject({ configured: true, key_count: 2, healthy_key_count: 1 });
    const serialized = JSON.stringify(report);
    expect(serialized).not.toContain('AIzaChatSecret');
    expect(serialized).not.toContain('gsk_chat_secret');

    // 4. Error sanitizer redacts Gemini URLs, env var names, and key literals
    const sanitized = sanitizeProviderErrorText(
      'Fail at https://generativelanguage.googleapis.com/v1beta/models/gemini-3.8-flash:generateContent?key=AIzaFakeSecret1234567890 GEMINI_API_KEYS gsk_fake_secret_token_123 nvapi-fake-token-12345',
      ['custom-secret-value-xyz'],
    );
    expect(sanitized).not.toContain('generativelanguage.googleapis.com');
    expect(sanitized).not.toContain('AIzaFakeSecret');
    expect(sanitized).not.toContain('gsk_fake_secret_token_123');
    expect(sanitized).not.toContain('nvapi-fake-token-12345');
    expect(sanitized).not.toContain('GEMINI_API_KEYS');

    geminiKeyPool.reset();
    groqKeyPool.reset();
  });

  it('guards against Whisper silent-clip hallucinations and uses fast STT timeouts', async () => {
    const shortLen = 16_000;
    const hallucinated = [
      'Thank you.',
      '  thank you!  ',
      'Thanks for watching.',
      'Thank you for watching!',
      'Subtitles by...',
      'Amara.org',
      'Please subscribe!',
      'Субтитры сделал.',
      'Субтитры создавал',
      '«Продолжение следует…»',
      'Редактор субтитров',
      'DimaTorzok',
    ];
    for (const phrase of hallucinated) {
      expect(isLikelyWhisperHallucination(phrase, shortLen)).toBe(true);
    }

    const legitimate = [
      'Rahmat',
      'Chrome ni och',
      'Salom',
      'Telegram och',
      'Roblox',
      'Thank you for opening Chrome',
    ];
    for (const phrase of legitimate) {
      expect(isLikelyWhisperHallucination(phrase, shortLen)).toBe(false);
    }

    expect(isLikelyWhisperHallucination('Thank you.', 96_000)).toBe(false);
    expect(isLikelyWhisperHallucination('Thank you.', 120_000)).toBe(false);
    expect(isLikelyWhisperHallucination('   ', shortLen)).toBe(false);

    const shortB64 = Buffer.alloc(1024, 1).toString('base64');
    groqKeyPool.reset();
    geminiKeyPool.reset();
    const timeoutSpy = vi.spyOn(AbortSignal, 'timeout');
    try {
      // Groq skips silent-clip hallucination across models without burning extra keys and returns null
      const groqModels: string[] = [];
      const groqOnly = await transcribeAudioViaGroq({
        audioBase64: shortB64,
        format: 'wav',
        env: { GROQ_API_KEYS: 'gsk_hal_1, gsk_hal_2' },
        fetchFn: (async (_url: string, init?: RequestInit) => {
          const form = init?.body as FormData;
          groqModels.push(String(form.get('model') || ''));
          return new Response(JSON.stringify({ text: 'Thank you.' }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }) as unknown as typeof fetch,
      });
      expect(groqOnly.result).toBeNull();
      expect(groqOnly.error).toContain('hallucination');
      expect(groqModels).toEqual([DEFAULT_GROQ_STT_MODEL, FALLBACK_GROQ_STT_MODEL]);
      expect(timeoutSpy).toHaveBeenCalledWith(12_000);

      // Full cascade skips Groq hallucination and fails over to Gemini Audio (with 15s timeout)
      timeoutSpy.mockClear();
      const hosts: string[] = [];
      const failoverOut = await transcribeAudioViaCloudflare({
        audioBase64: shortB64,
        format: 'wav',
        env: {
          GROQ_API_KEY: 'gsk_hal_cascade',
          GEMINI_API_KEY: 'AIzaHalFallbackKey12345',
        },
        fetchFn: (async (url: string) => {
          const host = new URL(String(url)).host;
          hosts.push(host);
          if (host === 'api.groq.com') {
            return new Response(JSON.stringify({ text: 'Thanks for watching.' }), {
              status: 200,
              headers: { 'Content-Type': 'application/json' },
            });
          }
          return new Response(
            JSON.stringify({
              candidates: [{ content: { parts: [{ text: 'Chrome ni och' }] } }],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }) as unknown as typeof fetch,
      });
      expect(failoverOut.result).toEqual({
        text: 'Chrome ni och',
        model: DEFAULT_GEMINI_STT_MODELS[0],
        provider: 'gemini-audio',
      });
      expect(hosts).toContain('api.groq.com');
      expect(hosts).toContain('generativelanguage.googleapis.com');
      expect(timeoutSpy).toHaveBeenCalledWith(12_000);
      expect(timeoutSpy).toHaveBeenCalledWith(15_000);

      // Cloudflare Whisper path also discards silent-clip hallucinations
      const cfOnly = await transcribeAudioViaCloudflare({
        audioBase64: shortB64,
        format: 'wav',
        cloudflareOnly: true,
        env: {
          CLOUDFLARE_ACCOUNT_ID: 'acc_hal',
          CLOUDFLARE_API_TOKEN: 'cf_hal_tok',
        },
        fetchFn: (async () =>
          Response.json({ result: { text: 'Продолжение следует...' } })) as unknown as typeof fetch,
      });
      expect(cfOnly.result).toBeNull();
      expect(cfOnly.error).toContain('hallucination');
    } finally {
      timeoutSpy.mockRestore();
      groqKeyPool.reset();
      geminiKeyPool.reset();
    }
  });
});

describe('v1.7.3 Cloud resilience & structured error contract', () => {
  const savedKeys = [
    'JWT_SECRET',
    'NVIDIA_NIM_API_KEY',
    'NVIDIA_NIM_API_KEYS',
    'GEMINI_API_KEY',
    'GEMINI_API_KEYS',
    'GOOGLE_API_KEY',
    'GOOGLE_API_KEYS',
    'GROQ_API_KEY',
    'GROQ_API_KEYS',
    'ZAI_API_KEY',
    'OPENCODE_API_KEY',
    'CLOUDFLARE_ACCOUNT_ID',
    'CLOUDFLARE_API_TOKEN',
    'DEEPDIVE_ZAI_VERIFIED',
    'CLOUD_REQUIRE_CLIENT_PROOF',
  ] as const;

  const snapshotEnv = () => Object.fromEntries(savedKeys.map((k) => [k, process.env[k]]));
  const clearEnv = () => {
    for (const k of savedKeys) delete process.env[k];
  };
  const restoreEnv = (snap: Record<string, string | undefined>) => {
    for (const k of savedKeys) {
      if (snap[k] === undefined) delete process.env[k];
      else process.env[k] = snap[k];
    }
  };

  it('parses Retry-After, x-ratelimit-reset-requests, and x-ratelimit-reset-tokens with clamping, default 12s, and 10m daily/neuron cooldown', () => {
    const t0 = 1_800_000_000_000;
    expect(parseResetDurationMs('7.5s', t0, 120_000)).toBe(7_500);
    expect(parseResetDurationMs('1m30s', t0, 120_000)).toBe(90_000);
    expect(parseResetDurationMs('500ms', t0, 120_000)).toBe(500);
    expect(parseResetDurationMs('5m', t0, 120_000)).toBe(120_000);

    expect(
      parseRateLimitDelayMs(
        new Headers({ 'x-ratelimit-reset-requests': '18s', 'x-ratelimit-reset-tokens': '2s' }),
        t0,
      ),
    ).toBe(18_000);
    expect(
      parseRateLimitDelayMs(
        new Headers({ 'retry-after': '4', 'x-ratelimit-reset-tokens': '25s' }),
        t0,
      ),
    ).toBe(25_000);

    const breaker = new ProviderCircuitBreaker();
    // Default 429 cooldown is 12_000ms (not 45_000ms)
    breaker.recordFailure('cloudflare_ai', 429, 'rate limited', t0);
    expect(breaker.getCooldownUntilMs('cloudflare_ai', t0)).toBe(t0 + DEFAULT_PROVIDER_429_COOLDOWN_MS);
    expect(DEFAULT_PROVIDER_429_COOLDOWN_MS).toBe(12_000);

    // Clamp lower bound 1_000ms and upper bound 120_000ms
    breaker.reset('cloudflare_ai');
    breaker.recordFailure('cloudflare_ai', 429, 'rate limited', t0, 200);
    expect(breaker.getCooldownUntilMs('cloudflare_ai', t0)).toBe(t0 + 1_000);
    breaker.reset('cloudflare_ai');
    breaker.recordFailure('cloudflare_ai', 429, 'rate limited', t0, 500_000);
    expect(breaker.getCooldownUntilMs('cloudflare_ai', t0)).toBe(t0 + 120_000);

    // Daily quota / neurons / billing exhaustion cools provider for 10 min (600_000ms)
    for (const msg of [
      'Exceeded daily limit for free tier',
      'Out of daily free allocation of 10000 neurons',
      'Quota exceeded for the day',
      'Max 1000 requests per day',
    ]) {
      breaker.reset('cloudflare_ai');
      breaker.recordFailure('cloudflare_ai', 429, msg, t0, 5_000);
      expect(breaker.getCooldownUntilMs('cloudflare_ai', t0)).toBe(t0 + DAILY_EXHAUSTION_COOLDOWN_MS);
      expect(DAILY_EXHAUSTION_COOLDOWN_MS).toBe(600_000);
    }

    // recordSuccess clears limitedUntil + breaker open state
    breaker.recordSuccess('cloudflare_ai', 120);
    expect(breaker.rapidLimited('cloudflare_ai', t0)).toBe(false);
    expect(breaker.isOpen('cloudflare_ai', t0)).toBe(false);
    expect(breaker.getCooldownUntilMs('cloudflare_ai', t0)).toBe(0);

    // reset(provider) clears limitedUntil AND rapidSamples
    breaker.observeRapid(
      'cloudflare_ai',
      true,
      new Headers({ 'retry-after': '30' }),
      t0,
      450,
    );
    expect(breaker.rapidLimited('cloudflare_ai', t0)).toBe(true);
    expect(breaker.rapidLatency('cloudflare_ai', true, t0)).toBe(450);
    breaker.reset('cloudflare_ai');
    expect(breaker.rapidLimited('cloudflare_ai', t0)).toBe(false);
    expect(breaker.rapidLatency('cloudflare_ai', true, t0)).toBeUndefined();
  });

  it('keeps provider-wide limitedUntil unset when key 1 hits 429 and backup key 2 is healthy, then sets min cooldown once all keys cool', async () => {
    geminiKeyPool.reset();
    const t0 = 1_800_000_000_000;
    const breaker = new ProviderCircuitBreaker();
    const env: NodeJS.ProcessEnv = {
      GEMINI_API_KEYS: 'AIzaResilienceKeyOne0001, AIzaResilienceKeyTwo0002',
    };

    // Case 1: Key 1 gets 429 (even with daily limit), Key 2 succeeds -> limitedUntil NOT set, breaker closed
    const res1 = await dispatchMultiProviderChat({
      env,
      breaker,
      nowMs: t0,
      requestedModel: 'skydive-auto',
      effectiveEffort: 'off',
      hasImages: false,
      body: { deepdive: true, messages: [{ role: 'user', content: 'hi' }] },
      backoffOpts: { baseMs: 0, maxMs: 0 },
      fetchFn: async (_url, init) => {
        const key = new Headers(init?.headers).get('x-goog-api-key');
        if (key === 'AIzaResilienceKeyOne0001') {
          return new Response(JSON.stringify({ error: 'daily limit reached' }), {
            status: 429,
            headers: { 'Retry-After': '60' },
          });
        }
        return Response.json({
          candidates: [{ finishReason: 'STOP', content: { parts: [{ text: 'backup key ok' }] } }],
        });
      },
    });
    expect(res1.upstreamResp?.status).toBe(200);
    expect(breaker.rapidLimited('gemini_free', t0)).toBe(false);
    expect(breaker.isOpen('gemini_free', t0)).toBe(false);
    expect(geminiKeyPool.getStats(['AIzaResilienceKeyOne0001', 'AIzaResilienceKeyTwo0002'], t0)).toEqual({
      total_keys: 2,
      healthy_keys: 1,
      cooling_keys: 1,
    });

    // Case 2: Both keys hit 429 (k1 = 600s daily, k2 = 20s transient) -> provider cooldown equals min = 20s
    geminiKeyPool.reset();
    const breaker2 = new ProviderCircuitBreaker();
    const res2 = await dispatchMultiProviderChat({
      env,
      breaker: breaker2,
      nowMs: t0,
      requestedModel: 'skydive-auto',
      effectiveEffort: 'off',
      hasImages: false,
      body: { deepdive: true, messages: [{ role: 'user', content: 'hi' }] },
      backoffOpts: { baseMs: 0, maxMs: 0 },
      fetchFn: async (_url, init) => {
        const key = new Headers(init?.headers).get('x-goog-api-key');
        if (key === 'AIzaResilienceKeyOne0001') {
          return new Response(JSON.stringify({ error: 'daily limit reached' }), { status: 429 });
        }
        return new Response(JSON.stringify({ error: 'rate limited' }), {
          status: 429,
          headers: { 'Retry-After': '20' },
        });
      },
    });
    expect(res2.upstreamResp?.status).toBe(429);
    expect(breaker2.rapidLimited('gemini_free', t0)).toBe(true);
    expect(breaker2.getCooldownUntilMs('gemini_free', t0)).toBe(t0 + 20_000);
    expect(res2.retryAfterMs).toBe(20_000);
    expect(res2.cooldownUntilMs).toBe(t0 + 20_000);

    // Case 3: 3-key pool where DeepDive only tries 2 keys and both 429 -> key 3 is still healthy so provider stays unblocked
    geminiKeyPool.reset();
    const breaker3 = new ProviderCircuitBreaker();
    const res3 = await dispatchMultiProviderChat({
      env: {
        GEMINI_API_KEYS:
          'AIzaPoolKeyOne0000001, AIzaPoolKeyTwo0000002, AIzaPoolKeyThree00003',
      },
      breaker: breaker3,
      nowMs: t0,
      requestedModel: 'skydive-auto',
      effectiveEffort: 'off',
      hasImages: false,
      body: { deepdive: true, messages: [{ role: 'user', content: 'hi' }] },
      backoffOpts: { baseMs: 0, maxMs: 0 },
      fetchFn: async () => new Response('rate limit', { status: 429, headers: { 'Retry-After': '30' } }),
    });
    expect(res3.upstreamResp?.status).toBe(429);
    expect(breaker3.rapidLimited('gemini_free', t0)).toBe(false);
    expect(breaker3.isOpen('gemini_free', t0)).toBe(false);
    geminiKeyPool.reset();
  });

  it('consumes only one rateLimiter token per provider slot across multi-model fallback and enforces strict vision/tools capability gating', async () => {
    const t0 = 1_800_000_000_000;
    const limiter = new ProviderRateLimiter({ cloudflare_ai: 1 });
    const breaker = new ProviderCircuitBreaker(limiter);
    const seenModels: string[] = [];

    // Cloudflare falls back gemma-4 -> llama-4-scout on 503 while consuming only 1 token
    const fbRes = await dispatchMultiProviderChat({
      env: { CLOUDFLARE_ACCOUNT_ID: 'acc_rl', CLOUDFLARE_API_TOKEN: 'cf_rl_tok' },
      breaker,
      rateLimiter: limiter,
      nowMs: t0,
      requestedModel: 'skydive-auto',
      effectiveEffort: 'off',
      hasImages: true,
      body: {
        deepdive: true,
        messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,AA==' } }] }],
      },
      fetchFn: async (_url, init) => {
        const parsed = JSON.parse(String(init?.body || '{}'));
        seenModels.push(String(parsed.model));
        if (parsed.model === CLOUDFLARE_AI_DEFAULT_MODEL) {
          return new Response('busy', { status: 503 });
        }
        return Response.json({ choices: [{ message: { content: 'scout recovered' }, finish_reason: 'stop' }] });
      },
    });
    expect(fbRes.upstreamResp?.status).toBe(200);
    expect(seenModels).toEqual([CLOUDFLARE_AI_DEFAULT_MODEL, CLOUDFLARE_AI_FALLBACK_MODEL]);
    expect(limiter.getAvailableTokens('cloudflare_ai', t0)).toBe(0);

    // Next request immediately sees local_rate_limited without making an upstream call
    let extraCalls = 0;
    const rlRes = await dispatchMultiProviderChat({
      env: { CLOUDFLARE_ACCOUNT_ID: 'acc_rl', CLOUDFLARE_API_TOKEN: 'cf_rl_tok' },
      breaker,
      rateLimiter: limiter,
      nowMs: t0,
      requestedModel: 'skydive-auto',
      effectiveEffort: 'off',
      hasImages: false,
      body: { messages: [{ role: 'user', content: 'blocked' }] },
      fetchFn: async () => {
        extraCalls++;
        return Response.json({ choices: [{ message: { content: 'nope' } }] });
      },
    });
    expect(extraCalls).toBe(0);
    expect(rlRes.upstreamResp?.status).toBe(429);
    expect(rlRes.errorCode).toBe('local_rate_limited');

    // Capability gating: pinned text-only model with hasImages=true returns unsupported_capability
    const capVision = await dispatchMultiProviderChat({
      env: { NVIDIA_NIM_API_KEY: 'nvapi-cap-test' },
      breaker: new ProviderCircuitBreaker(),
      requestedModel: 'gemini-4-kripton',
      effectiveEffort: 'low',
      hasImages: true,
      routingConfig: {
        mode: 'pinned',
        pinned_provider: 'nvidia_nim',
        provider_order: ['nvidia_nim'],
        disabled_providers: [],
        global_model_override: 'z-ai/glm-5.3-flash',
        model_overrides: {},
        updated_by: null,
        updated_at: null,
      },
      body: {
        messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,AA==' } }] }],
      },
      fetchFn: async () => {
        throw new Error('must not call incompatible text-only model for vision');
      },
    });
    expect(capVision.upstreamResp?.status).toBe(422);
    expect(capVision.errorCode).toBe('unsupported_capability');
    expect(capVision.retryable).toBe(false);

    // Capability gating: zai_free only with body.tools returns unsupported_capability
    const capTools = await dispatchMultiProviderChat({
      env: { ZAI_API_KEY: 'zai-cap-test', DEEPDIVE_ZAI_VERIFIED: '1' },
      breaker: new ProviderCircuitBreaker(),
      requestedModel: 'skydive-auto',
      effectiveEffort: 'off',
      hasImages: false,
      body: {
        deepdive: true,
        tools: [{ type: 'function', function: { name: 'click', parameters: { type: 'object' } } }],
        messages: [{ role: 'user', content: 'run tool' }],
      },
      fetchFn: async () => {
        throw new Error('must not call tool-incapable provider');
      },
    });
    expect(capTools.upstreamResp?.status).toBe(422);
    expect(capTools.errorCode).toBe('unsupported_capability');
    expect(capTools.retryable).toBe(false);
  });

  it('emits structured non-OK error contract & headers across 429, all_providers_cooldown, provider_circuit_open, 401 auth fail, 504 timeout, unsupported_capability, and X-Studio-Trace-Id on OK', async () => {
    const snap = snapshotEnv();
    clearEnv();
    geminiKeyPool.reset();
    groqKeyPool.reset();
    nimKeyPool.reset();
    process.env.JWT_SECRET = 'test-v173-contract-secret-012345';
    process.env.CLOUD_REQUIRE_CLIENT_PROOF = 'false';
    process.env.CLOUDFLARE_ACCOUNT_ID = 'acc_v173';
    process.env.CLOUDFLARE_API_TOKEN = 'cf_v173_secret_should_never_leak';

    let oversizedCalls = 0;
    let mode: 'ok' | 'size_413' | 'rate_429' | 'auth_401' | 'timeout' | 'fail_500' = 'ok';
    const db = await createDatabase();
    const app = await buildCloudApp(db, {
      verifyGoogleToken: async () => ({ email: 'v173@example.com', name: 'V173' }),
      fetchFn: async (_url, init) => {
        if (mode === 'ok') {
          return Response.json({
            choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
            usage: { total_tokens: 10 },
          });
        }
        if (mode === 'size_413') {
          oversizedCalls++;
          return new Response('<html>Request too large</html>', {
            status: 413, headers: { 'content-type': 'text/html' },
          });
        }
        if (mode === 'rate_429') {
          return new Response(JSON.stringify({ error: 'too many requests' }), {
            status: 429,
            headers: { 'Retry-After': '7' },
          });
        }
        if (mode === 'auth_401') {
          return new Response(JSON.stringify({ error: 'invalid api key' }), { status: 401 });
        }
        if (mode === 'fail_500') {
          return new Response(JSON.stringify({ error: 'server boom' }), { status: 500 });
        }
        return await new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener(
            'abort',
            () => reject(new DOMException('aborted', 'AbortError')),
            { once: true },
          );
        });
      },
    });

    const assertContractHeaders = (resp: any, traceId: string) => {
      expect(resp.headers['x-studio-trace-id']).toBe(traceId);
      expect(resp.headers['x-studio-provider']).toBeDefined();
      expect(resp.headers['x-studio-model']).toBeDefined();
      expect(resp.headers['x-studio-provider-tier']).toBeDefined();
      expect(resp.headers['x-studio-failover-count']).toBeDefined();
      expect(resp.headers['x-studio-upstream-latency-ms']).toBeDefined();
      expect(resp.headers['x-studio-route-ms']).toBeDefined();
    };
    const assertContractBody = (body: any, traceId: string, expectedCode: string) => {
      expect(body.code).toBe(expectedCode);
      expect(body.trace_id).toBe(traceId);
      expect(typeof body.error).toBe('string');
      expect('provider' in body).toBe(true);
      expect('model' in body).toBe(true);
      expect('provider_status' in body).toBe(true);
      expect(typeof body.attempts).toBe('number');
      expect(typeof body.failovers).toBe('number');
      expect(typeof body.retryable).toBe('boolean');
      expect('retry_after_ms' in body).toBe(true);
      expect('cooldown_until_ms' in body).toBe(true);
      expect(body.provider_cooldowns && typeof body.provider_cooldowns === 'object').toBe(true);
      expect(JSON.stringify(body)).not.toContain('cf_v173_secret_should_never_leak');
    };

    try {
      const token = (
        await app.inject({ method: 'POST', url: '/v1/auth/google', payload: { id_token: 'ok' } })
      ).json().access_token as string;
      const sendChat = (traceId: string, payload: Record<string, unknown>) =>
        app.inject({
          method: 'POST',
          url: '/v1/ai/chat/completions',
          headers: { Authorization: `Bearer ${token}`, 'x-correlation-id': traceId },
          payload,
        });

      // 1. OK response emits X-Studio-Trace-Id
      const okRes = await sendChat('trc-v173-ok', {
        model: 'skydive-auto',
        deepdive: true,
        messages: [{ role: 'user', content: 'hi' }],
      });
      expect(okRes.statusCode).toBe(200);
      expect(okRes.headers['x-studio-trace-id']).toBe('trc-v173-ok');

      // The same rejected payload must not be sprayed across model routes.
      mode = 'size_413';
      const oversized = await sendChat('trc-v178-size', {
        model: 'skydive-auto', deepdive: true, messages: [{ role: 'user', content: 'test' }],
      });
      expect(oversized.statusCode).toBe(413);
      expect(oversizedCalls).toBe(1);
      assertContractBody(oversized.json(), 'trc-v178-size', 'request_too_large');
      expect(oversized.json().retryable).toBe(false);
      expect(oversized.json().error).toContain('413');

      // 2. 429 propagates Retry-After + provider_rate_limited
      mode = 'rate_429';
      const rlRes = await sendChat('trc-v173-429', {
        model: 'skydive-auto',
        deepdive: true,
        messages: [{ role: 'user', content: 'hi' }],
      });
      expect(rlRes.statusCode).toBe(429);
      expect(rlRes.headers['retry-after']).toBe('7');
      assertContractHeaders(rlRes, 'trc-v173-429');
      const rlBody = rlRes.json();
      assertContractBody(rlBody, 'trc-v173-429', 'provider_rate_limited');
      expect(rlBody.retryable).toBe(true);
      expect(rlBody.retry_after_ms).toBeGreaterThanOrEqual(6_500);
      expect(rlBody.retry_after_ms).toBeLessThanOrEqual(7_000);
      expect(typeof rlBody.cooldown_until_ms).toBe('number');
      expect(rlBody.provider_cooldowns.cloudflare_ai).toBeGreaterThan(0);

      // 3. Immediate follow-up DeepDive hits all_providers_cooldown with Retry-After + cooldown_until_ms
      const cdRes = await sendChat('trc-v173-cd', {
        model: 'skydive-auto',
        deepdive: true,
        messages: [{ role: 'user', content: 'hi again' }],
      });
      expect(cdRes.statusCode).toBe(429);
      expect(Number(cdRes.headers['retry-after'])).toBeGreaterThanOrEqual(1);
      assertContractHeaders(cdRes, 'trc-v173-cd');
      const cdBody = cdRes.json();
      assertContractBody(cdBody, 'trc-v173-cd', 'all_providers_cooldown');
      expect(cdBody.retryable).toBe(true);
      expect(cdBody.retry_after_ms).toBeGreaterThan(0);
      expect(typeof cdBody.cooldown_until_ms).toBe('number');
      expect(cdBody.provider_cooldowns.cloudflare_ai).toBeGreaterThan(0);

      // 4. Separate app for invalid credential -> provider_auth_failed (client receives 502, never 401)
      const authDb = await createDatabase();
      const authApp = await buildCloudApp(authDb, {
        verifyGoogleToken: async () => ({ email: 'v173auth@example.com', name: 'V173Auth' }),
        fetchFn: async () => new Response(JSON.stringify({ error: 'invalid key' }), { status: 401 }),
      });
      try {
        const tAuth = (
          await authApp.inject({ method: 'POST', url: '/v1/auth/google', payload: { id_token: 'ok' } })
        ).json().access_token as string;
        const authRes = await authApp.inject({
          method: 'POST',
          url: '/v1/ai/chat/completions',
          headers: { Authorization: `Bearer ${tAuth}`, 'x-correlation-id': 'trc-v173-auth' },
          payload: { model: 'skydive-auto', deepdive: true, messages: [{ role: 'user', content: 'hi' }] },
        });
        expect(authRes.statusCode).toBe(502);
        assertContractHeaders(authRes, 'trc-v173-auth');
        const authBody = authRes.json();
        assertContractBody(authBody, 'trc-v173-auth', 'provider_auth_failed');
        expect(authBody.provider_status).toBe(401);
        expect(authBody.retryable).toBe(false);

        // Next DeepDive sees non-429 open circuit -> provider_circuit_open (503)
        const openRes = await authApp.inject({
          method: 'POST',
          url: '/v1/ai/chat/completions',
          headers: { Authorization: `Bearer ${tAuth}`, 'x-correlation-id': 'trc-v173-open' },
          payload: { model: 'skydive-auto', deepdive: true, messages: [{ role: 'user', content: 'hi' }] },
        });
        expect(openRes.statusCode).toBe(503);
        expect(Number(openRes.headers['retry-after'])).toBeGreaterThanOrEqual(1);
        assertContractHeaders(openRes, 'trc-v173-open');
        const openBody = openRes.json();
        assertContractBody(openBody, 'trc-v173-open', 'provider_circuit_open');
        expect(openBody.retryable).toBe(true);
      } finally {
        await authApp.close();
        await authDb.close();
      }

      // 5. Timeout returns HTTP 504 + upstream_timeout (not 502)
      const toDb = await createDatabase();
      const realSetTimeout = globalThis.setTimeout;
      const toSpy = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((fn: TimerHandler, ms?: number, ...args: any[]) => {
        const clamped = ms === 6500 ? 30 : ms;
        return realSetTimeout(fn, clamped, ...args);
      }) as typeof setTimeout);
      const toApp = await buildCloudApp(toDb, {
        verifyGoogleToken: async () => ({ email: 'v173to@example.com', name: 'V173To' }),
        fetchFn: async (_url, init) =>
          await new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener(
              'abort',
              () => reject(new DOMException('aborted', 'AbortError')),
              { once: true },
            );
          }),
      });
      try {
        const tTo = (
          await toApp.inject({ method: 'POST', url: '/v1/auth/google', payload: { id_token: 'ok' } })
        ).json().access_token as string;
        const toRes = await toApp.inject({
          method: 'POST',
          url: '/v1/ai/chat/completions',
          headers: { Authorization: `Bearer ${tTo}`, 'x-correlation-id': 'trc-v173-to' },
          payload: { model: 'skydive-auto', deepdive: true, messages: [{ role: 'user', content: 'hi' }] },
        });
        expect(toRes.statusCode).toBe(504);
        assertContractHeaders(toRes, 'trc-v173-to');
        const toBody = toRes.json();
        assertContractBody(toBody, 'trc-v173-to', 'upstream_timeout');
        expect(toBody.provider_status).toBe(504);
        expect(toBody.retryable).toBe(true);
      } finally {
        toSpy.mockRestore();
        await toApp.close();
        await toDb.close();
      }

      // 6. unsupported_capability via HTTP when only ZAI is configured and request uses tools
      delete process.env.CLOUDFLARE_ACCOUNT_ID;
      delete process.env.CLOUDFLARE_API_TOKEN;
      process.env.ZAI_API_KEY = 'zai-http-cap-secret';
      process.env.DEEPDIVE_ZAI_VERIFIED = '1';
      const capDb = await createDatabase();
      const capApp = await buildCloudApp(capDb, {
        verifyGoogleToken: async () => ({ email: 'v173cap@example.com', name: 'V173Cap' }),
      });
      try {
        const tCap = (
          await capApp.inject({ method: 'POST', url: '/v1/auth/google', payload: { id_token: 'ok' } })
        ).json().access_token as string;
        const capRes = await capApp.inject({
          method: 'POST',
          url: '/v1/ai/chat/completions',
          headers: { Authorization: `Bearer ${tCap}`, 'x-correlation-id': 'trc-v173-cap' },
          payload: {
            model: 'skydive-auto',
            deepdive: true,
            tools: [{ type: 'function', function: { name: 'noop', parameters: { type: 'object' } } }],
            messages: [{ role: 'user', content: 'call tool' }],
          },
        });
        expect(capRes.statusCode).toBe(422);
        assertContractHeaders(capRes, 'trc-v173-cap');
        const capBody = capRes.json();
        assertContractBody(capBody, 'trc-v173-cap', 'unsupported_capability');
        expect(capBody.retryable).toBe(false);
      } finally {
        await capApp.close();
        await capDb.close();
      }
    } finally {
      await app.close();
      await db.close();
      restoreEnv(snap);
      geminiKeyPool.reset();
      groqKeyPool.reset();
      nimKeyPool.reset();
    }
  });

  it('handles HTML WAF 403 without poisoning keys or auth breaker, avoids sticky WAF leak, and sends clean headers on compat & native calls', async () => {
    const snap = snapshotEnv();
    clearEnv();
    geminiKeyPool.reset();
    groqKeyPool.reset();
    nimKeyPool.reset();
    const t0 = 1_800_000_100_000;
    const wafHtml = '<!DOCTYPE html><html><title>Attention Required | Cloudflare</title><body>WAF blocked</body></html>';

    try {
      // 1. HTML WAF 403 on provider A (nim) does NOT poison healthy key or open 15-min auth breaker, and fails over to provider B (groq) -> 200 OK
      const seenHeaders: Array<{ url: string; ua: string | null; accept: string | null }> = [];
      const breaker1 = new ProviderCircuitBreaker();
      const res1 = await dispatchMultiProviderChat({
        env: { NVIDIA_NIM_API_KEY: 'nvapi-waf-healthy-key', GROQ_API_KEY: 'gsk-waf-backup-key' },
        breaker: breaker1,
        nowMs: t0,
        requestedModel: 'gemini-4-neon',
        effectiveEffort: 'low',
        hasImages: false,
        body: { messages: [{ role: 'user', content: 'hi' }] },
        fetchFn: async (url, init) => {
          const h = new Headers(init?.headers);
          seenHeaders.push({
            url: String(url),
            ua: h.get('user-agent'),
            accept: h.get('accept'),
          });
          if (String(url).includes('integrate.api.nvidia.com')) {
            return new Response(wafHtml, { status: 403, headers: { 'Content-Type': 'text/html' } });
          }
          return Response.json({
            choices: [{ message: { role: 'assistant', content: 'backup ok' }, finish_reason: 'stop' }],
          });
        },
      });
      expect(res1.upstreamResp?.status).toBe(200);
      expect(res1.provider).toBe('groq_free');
      expect(res1.wafBlocked).toBe(false);
      expect(breaker1.isOpen('nvidia_nim', t0)).toBe(false);
      expect(nimKeyPool.getStats(['nvapi-waf-healthy-key'], t0)).toEqual({
        total_keys: 1,
        healthy_keys: 1,
        cooling_keys: 0,
      });
      // sendCompat sends User-Agent and Accept
      expect(seenHeaders.length).toBeGreaterThanOrEqual(2);
      for (const h of seenHeaders) {
        expect(h.ua).toBe('GeminiMinisCloud/1.7.8');
        expect(h.accept).toBe('application/json, text/event-stream');
      }

      // Consecutive WAF blocks use short 60s cooldown (NOT 15-min auth breaker)
      const res1b = await dispatchMultiProviderChat({
        env: { NVIDIA_NIM_API_KEY: 'nvapi-waf-healthy-key' },
        breaker: breaker1,
        nowMs: t0 + 1_000,
        requestedModel: 'gemini-4-neon',
        effectiveEffort: 'low',
        hasImages: false,
        body: { messages: [{ role: 'user', content: 'hi' }] },
        fetchFn: async () =>
          new Response(wafHtml, { status: 403, headers: { 'Content-Type': 'text/html' } }),
      });
      expect(res1b.wafBlocked).toBe(true);
      expect(res1b.errorCode).toBe('upstream_waf_blocked');
      expect(res1b.retryable).toBe(true);
      expect(breaker1.isOpen('nvidia_nim', t0 + 1_000)).toBe(true);
      expect(breaker1.getCooldownUntilMs('nvidia_nim', t0 + 1_000)).toBe(t0 + 1_000 + 60_000);
      expect(breaker1.blockedStatus('nvidia_nim', t0 + 1_000)).toBe(503);
      expect(nimKeyPool.getStats(['nvapi-waf-healthy-key'], t0 + 1_000)).toEqual({
        total_keys: 1,
        healthy_keys: 1,
        cooling_keys: 0,
      });

      // 2. HTML WAF 403 on provider A followed by 429 on provider B returns provider_rate_limited, NOT upstream_waf_blocked
      nimKeyPool.reset();
      groqKeyPool.reset();
      const res2 = await dispatchMultiProviderChat({
        env: { NVIDIA_NIM_API_KEY: 'nvapi-waf-a', GROQ_API_KEY: 'gsk-429-b' },
        breaker: new ProviderCircuitBreaker(),
        nowMs: t0,
        requestedModel: 'gemini-4-neon',
        effectiveEffort: 'low',
        hasImages: false,
        backoffOpts: { baseMs: 0, maxMs: 0 },
        body: { messages: [{ role: 'user', content: 'hi' }] },
        fetchFn: async (url) => {
          if (String(url).includes('integrate.api.nvidia.com')) {
            return new Response(wafHtml, { status: 403, headers: { 'Content-Type': 'text/html' } });
          }
          return new Response(JSON.stringify({ error: 'rate limited' }), {
            status: 429,
            headers: { 'Retry-After': '15' },
          });
        },
      });
      expect(res2.upstreamResp?.status).toBe(429);
      expect(res2.wafBlocked).toBe(false);
      expect(res2.errorCode).toBe('provider_rate_limited');
      expect(res2.retryable).toBe(true);

      // 3. HTML WAF 403 across all providers returns upstream_waf_blocked with retryable: true
      nimKeyPool.reset();
      groqKeyPool.reset();
      const res3 = await dispatchMultiProviderChat({
        env: { NVIDIA_NIM_API_KEY: 'nvapi-waf-all-1', GROQ_API_KEY: 'gsk-waf-all-2' },
        breaker: new ProviderCircuitBreaker(),
        nowMs: t0,
        requestedModel: 'gemini-4-neon',
        effectiveEffort: 'low',
        hasImages: false,
        body: { messages: [{ role: 'user', content: 'hi' }] },
        fetchFn: async () =>
          new Response(wafHtml, { status: 403, headers: { 'Content-Type': 'text/html' } }),
      });
      expect(res3.upstreamResp?.status).toBe(403);
      expect(res3.wafBlocked).toBe(true);
      expect(res3.errorCode).toBe('upstream_waf_blocked');
      expect(res3.retryable).toBe(true);

      // 4. sendNative sends User-Agent: GeminiMinisCloud/1.7.8 and Accept: application/json, text/event-stream
      geminiKeyPool.reset();
      let nativeUa: string | null = null;
      let nativeAccept: string | null = null;
      const resNative = await dispatchMultiProviderChat({
        env: { GEMINI_API_KEY: 'AQ.WafHeaderTestVertexKey0001' },
        breaker: new ProviderCircuitBreaker(),
        nowMs: t0,
        requestedModel: 'skydive-auto',
        effectiveEffort: 'off',
        hasImages: false,
        body: { deepdive: true, messages: [{ role: 'user', content: 'hi' }] },
        fetchFn: async (_url, init) => {
          const h = new Headers(init?.headers);
          nativeUa = h.get('user-agent');
          nativeAccept = h.get('accept');
          return Response.json({
            candidates: [{ finishReason: 'STOP', content: { parts: [{ text: 'native ok' }] } }],
          });
        },
      });
      expect(resNative.upstreamResp?.status).toBe(200);
      expect(nativeUa).toBe('GeminiMinisCloud/1.7.8');
      expect(nativeAccept).toBe('application/json, text/event-stream');
    } finally {
      restoreEnv(snap);
      geminiKeyPool.reset();
      groqKeyPool.reset();
      nimKeyPool.reset();
    }
  });

  it('distinguishes per-minute 429s from daily exhaustion and parses body retry delays', async () => {
    const geminiRpmBody =
      'You exceeded your current quota, please check your plan and billing details... GenerateRequestsPerMinutePerProjectPerModel ... Please retry in 11.4s.';
    const groqTpmBody =
      'Rate limit reached on tokens per minute (TPM)... Please try again in 4.2s. Upgrade billing...';
    const rpdBody =
      'Exceeded GenerateRequestsPerDayPerProjectPerModel daily limit for free tier.';
    const neuronsBody = 'Out of daily free allocation of 10000 neurons';

    expect(isDailyQuotaExhausted(geminiRpmBody)).toBe(false);
    expect(parseRateLimitDelayFromBodyMs(geminiRpmBody)).toBe(11_400);

    expect(isDailyQuotaExhausted(groqTpmBody)).toBe(false);
    expect(parseRateLimitDelayFromBodyMs(groqTpmBody)).toBe(4_200);

    expect(isDailyQuotaExhausted(rpdBody)).toBe(true);
    expect(isDailyQuotaExhausted(neuronsBody)).toBe(true);

    // Extra parsing edge cases: JSON retryDelay, wait shorthand, compound prose, non-delay prose, cap
    expect(parseRateLimitDelayFromBodyMs('{"error":{"details":[{"retryDelay":"7.5s"}]}}')).toBe(7_500);
    expect(parseRateLimitDelayFromBodyMs('Please wait 500ms before retrying')).toBe(500);
    expect(parseRateLimitDelayFromBodyMs('Try again in 2 minutes 10 seconds')).toBe(120_000);
    expect(parseRateLimitDelayFromBodyMs('Try again in 2 minutes 10 seconds', 300_000)).toBe(130_000);
    expect(parseRateLimitDelayFromBodyMs('Try again in 3 models')).toBeNull();

    const t0 = 1_800_001_000_000;
    const breaker = new ProviderCircuitBreaker();

    // Per-minute 429 body with no Retry-After header cools for body delay (11.4s), NOT 600s
    breaker.recordFailure('gemini_free', 429, geminiRpmBody, t0, parseRateLimitDelayFromBodyMs(geminiRpmBody));
    expect(breaker.getCooldownUntilMs('gemini_free', t0)).toBe(t0 + 11_400);

    breaker.reset('groq_free');
    breaker.recordFailure('groq_free', 429, groqTpmBody, t0, parseRateLimitDelayFromBodyMs(groqTpmBody));
    expect(breaker.getCooldownUntilMs('groq_free', t0)).toBe(t0 + 4_200);

    // Genuine daily/RPD/neurons limit cools for 600_000ms even if body says retry in 4.2s
    breaker.reset('cloudflare_ai');
    breaker.recordFailure('cloudflare_ai', 429, `${rpdBody} Please retry in 4.2s.`, t0, 4_200);
    expect(breaker.getCooldownUntilMs('cloudflare_ai', t0)).toBe(t0 + DAILY_EXHAUSTION_COOLDOWN_MS);
    expect(DAILY_EXHAUSTION_COOLDOWN_MS).toBe(600_000);

    breaker.reset('cloudflare_ai');
    breaker.recordFailure('cloudflare_ai', 429, neuronsBody, t0, 4_200);
    expect(breaker.getCooldownUntilMs('cloudflare_ai', t0)).toBe(t0 + DAILY_EXHAUSTION_COOLDOWN_MS);

    // End-to-end dispatch: Gemini per-minute 429 without Retry-After header uses parsed 11_400ms
    geminiKeyPool.reset();
    const dispatchBreaker = new ProviderCircuitBreaker();
    const rpmRes = await dispatchMultiProviderChat({
      env: { GEMINI_API_KEY: 'AIzaRpmBodyDelayKey0001' },
      breaker: dispatchBreaker,
      nowMs: t0,
      requestedModel: 'skydive-auto',
      effectiveEffort: 'off',
      hasImages: false,
      body: { deepdive: true, messages: [{ role: 'user', content: 'hi' }] },
      backoffOpts: { baseMs: 0, maxMs: 0 },
      fetchFn: async () =>
        new Response(JSON.stringify({ error: { message: geminiRpmBody } }), { status: 429 }),
    });
    expect(rpmRes.upstreamResp?.status).toBe(429);
    expect(rpmRes.retryAfterMs).toBe(11_400);
    expect(dispatchBreaker.getCooldownUntilMs('gemini_free', t0)).toBe(t0 + 11_400);
    geminiKeyPool.reset();
  });

  it('uses aligned ApiKeyPool 429 defaults (3s explicit, 12s null)', () => {
    const pool = new ApiKeyPool();
    const t0 = 1_800_002_000_000;

    pool.recordFailure('k_explicit', 429, 3_000, t0);
    expect(pool.getCandidateKeys(['k_explicit'], t0, { strict: true })).toEqual([]);
    expect(pool.getCandidateKeys(['k_explicit'], t0 + 2_999, { strict: true })).toEqual([]);
    expect(pool.getCandidateKeys(['k_explicit'], t0 + 3_500, { strict: true })).toEqual(['k_explicit']);

    pool.recordFailure('k_default', 429, null, t0);
    expect(pool.getCandidateKeys(['k_default'], t0, { strict: true })).toEqual([]);
    expect(pool.getCandidateKeys(['k_default'], t0 + 11_999, { strict: true })).toEqual([]);
    expect(pool.getCandidateKeys(['k_default'], t0 + 12_500, { strict: true })).toEqual(['k_default']);
  });

  it('falls back to 2nd vision model on 503 for nvidia_nim and gemini_free in DeepDive, while 504 breaks immediately to next provider', async () => {
    const snap = snapshotEnv();
    clearEnv();
    nimKeyPool.reset();
    geminiKeyPool.reset();
    groqKeyPool.reset();
    const t0 = 1_800_003_000_000;
    const visionBody = {
      deepdive: true,
      messages: [
        {
          role: 'user',
          content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,AA==' } }],
        },
      ],
    };

    try {
      // 1. nvidia_nim DeepDive vision: 503 on super-vl -> skips slow nano-omni reasoning and tries qwen4-35b-a3b
      expect(NIM_VISION_FAILOVER_CHAIN).toEqual([
        'nvidia/nemotron-3.5-super-vl-120b-a12b',
        'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning',
        'qwen/qwen4-35b-a3b',
      ]);
      const nimCalls: Array<{ model: string; auth: string }> = [];
      const nimRes = await dispatchMultiProviderChat({
        env: { NVIDIA_NIM_API_KEYS: 'nvapi-dd503-1, nvapi-dd503-2' },
        breaker: new ProviderCircuitBreaker(),
        nowMs: t0,
        requestedModel: 'skydive-auto',
        effectiveEffort: 'off',
        hasImages: true,
        body: visionBody,
        backoffOpts: { baseMs: 0, maxMs: 0 },
        fetchFn: async (_url, init) => {
          const parsed = JSON.parse(String(init?.body || '{}'));
          const auth = new Headers(init?.headers).get('authorization') || '';
          nimCalls.push({ model: parsed.model, auth });
          if (parsed.model === 'nvidia/nemotron-3.5-super-vl-120b-a12b') {
            return new Response(JSON.stringify({ error: 'overloaded' }), { status: 503 });
          }
          return Response.json({
            choices: [{ message: { role: 'assistant', content: 'qwen4 vision ok' }, finish_reason: 'stop' }],
          });
        },
      });
      expect(nimRes.upstreamResp?.status).toBe(200);
      expect(nimRes.provider).toBe('nvidia_nim');
      expect(nimRes.upstreamModel).toBe('qwen/qwen4-35b-a3b');
      expect(nimCalls.map((c) => c.model)).toEqual([
        'nvidia/nemotron-3.5-super-vl-120b-a12b',
        'qwen/qwen4-35b-a3b',
      ]);
      expect(nimCalls.map((c) => c.model)).not.toContain(
        'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning',
      );
      // Switched immediately to 2nd model instead of burning 2nd key on 1st model
      expect(nimCalls[0].auth).toBe(nimCalls[1].auth);

      // 2. gemini_free DeepDive vision: 503 on gemini-3.5-flash-lite -> immediately tries gemini-3.8-flash
      geminiKeyPool.reset();
      const gemUrls: string[] = [];
      const gemRes = await dispatchMultiProviderChat({
        env: { GEMINI_API_KEYS: 'AIzaDd503KeyOne00001, AIzaDd503KeyTwo00002' },
        breaker: new ProviderCircuitBreaker(),
        nowMs: t0,
        requestedModel: 'skydive-auto',
        effectiveEffort: 'off',
        hasImages: true,
        body: visionBody,
        backoffOpts: { baseMs: 0, maxMs: 0 },
        fetchFn: async (url) => {
          const u = String(url);
          gemUrls.push(u);
          if (u.includes('gemini-3.5-flash-lite')) {
            return new Response(JSON.stringify({ error: 'overloaded' }), { status: 503 });
          }
          return Response.json({
            candidates: [{ finishReason: 'STOP', content: { parts: [{ text: '3.8 flash ok' }] } }],
          });
        },
      });
      expect(gemRes.upstreamResp?.status).toBe(200);
      expect(gemRes.provider).toBe('gemini_free');
      expect(gemRes.upstreamModel).toBe('gemini-3.8-flash');
      expect(gemUrls).toHaveLength(2);
      expect(gemUrls[0]).toContain('gemini-3.5-flash-lite');
      expect(gemUrls[1]).toContain('gemini-3.8-flash');

      // 3. 504 in DeepDive breaks immediately to next provider (does NOT try 2nd model or 2nd key)
      nimKeyPool.reset();
      geminiKeyPool.reset();
      const gem504Calls: string[] = [];
      const res504Gem = await dispatchMultiProviderChat({
        env: {
          GEMINI_API_KEYS: 'AIza504GemOne00001, AIza504GemTwo00002',
          NVIDIA_NIM_API_KEY: 'nvapi-504-backup',
        },
        breaker: new ProviderCircuitBreaker(),
        nowMs: t0,
        requestedModel: 'skydive-auto',
        effectiveEffort: 'off',
        hasImages: true,
        body: visionBody,
        backoffOpts: { baseMs: 0, maxMs: 0 },
        fetchFn: async (url) => {
          const u = String(url);
          gem504Calls.push(u);
          if (u.includes('generativelanguage.googleapis.com')) {
            return new Response('gateway timeout', { status: 504 });
          }
          return Response.json({
            choices: [{ message: { role: 'assistant', content: 'nim backup ok' }, finish_reason: 'stop' }],
          });
        },
      });
      expect(res504Gem.upstreamResp?.status).toBe(200);
      expect(res504Gem.provider).toBe('nvidia_nim');
      // gemini_free comes before nvidia_nim in DeepDive default order and must be called only once on 504
      expect(gem504Calls.filter((u) => u.includes('generativelanguage.googleapis.com'))).toHaveLength(1);
      expect(gem504Calls.filter((u) => u.includes('integrate.api.nvidia.com'))).toHaveLength(1);

      // Also verify nvidia_nim 504 breaks immediately to cloudflare_ai without trying 2nd NIM model/key
      nimKeyPool.reset();
      const nim504Breaker = new ProviderCircuitBreaker();
      nim504Breaker.observeRapid('nvidia_nim', true, new Headers(), t0, 50);
      nim504Breaker.observeRapid('cloudflare_ai', true, new Headers(), t0, 500);
      const cf504Calls: string[] = [];
      const res504NimToCf = await dispatchMultiProviderChat({
        env: {
          NVIDIA_NIM_API_KEYS: 'nvapi-504-a, nvapi-504-b',
          CLOUDFLARE_ACCOUNT_ID: 'acc_504_backup',
          CLOUDFLARE_API_TOKEN: 'cf_504_backup',
        },
        breaker: nim504Breaker,
        nowMs: t0,
        requestedModel: 'skydive-auto',
        effectiveEffort: 'off',
        hasImages: true,
        body: visionBody,
        backoffOpts: { baseMs: 0, maxMs: 0 },
        fetchFn: async (url) => {
          const u = String(url);
          cf504Calls.push(u);
          if (u.includes('integrate.api.nvidia.com')) {
            return new Response('gateway timeout', { status: 504 });
          }
          return Response.json({
            choices: [{ message: { role: 'assistant', content: 'cf backup ok' }, finish_reason: 'stop' }],
          });
        },
      });
      expect(res504NimToCf.upstreamResp?.status).toBe(200);
      expect(res504NimToCf.provider).toBe('cloudflare_ai');
      expect(cf504Calls.filter((u) => u.includes('integrate.api.nvidia.com'))).toHaveLength(1);
      expect(cf504Calls.filter((u) => u.includes('api.cloudflare.com'))).toHaveLength(1);
    } finally {
      restoreEnv(snap);
      nimKeyPool.reset();
      geminiKeyPool.reset();
      groqKeyPool.reset();
    }
  });

  it('uses 20s cooldown for two consecutive 503s and keeps 90s cooldown for two consecutive 404s', () => {
    const breaker = new ProviderCircuitBreaker();
    const now = 1_800_004_000_000;

    expect(SERVER_5XX_COOLDOWN_MS).toBe(20_000);
    expect(NOT_FOUND_COOLDOWN_MS).toBe(90_000);

    // Two consecutive 503s -> 20_000ms (NOT 90_000ms)
    breaker.recordFailure('nvidia_nim', 503, 'service unavailable', now);
    expect(breaker.isOpen('nvidia_nim', now)).toBe(false);
    breaker.recordFailure('nvidia_nim', 503, 'service unavailable', now + 100);
    expect(breaker.isOpen('nvidia_nim', now + 100)).toBe(true);
    expect(breaker.getCooldownUntilMs('nvidia_nim', now + 100)).toBe(now + 100 + SERVER_5XX_COOLDOWN_MS);
    expect(breaker.isOpen('nvidia_nim', now + 100 + 19_999)).toBe(true);
    expect(breaker.isOpen('nvidia_nim', now + 100 + 20_000)).toBe(false);

    // Two consecutive 404s -> 90_000ms
    breaker.recordFailure('gemini_free', 404, 'model not found', now);
    expect(breaker.isOpen('gemini_free', now)).toBe(false);
    breaker.recordFailure('gemini_free', 404, 'model not found', now + 100);
    expect(breaker.isOpen('gemini_free', now + 100)).toBe(true);
    expect(breaker.getCooldownUntilMs('gemini_free', now + 100)).toBe(now + 100 + NOT_FOUND_COOLDOWN_MS);
    expect(breaker.isOpen('gemini_free', now + 100 + 89_999)).toBe(true);
    expect(breaker.isOpen('gemini_free', now + 100 + 90_000)).toBe(false);
  });

  it('fails over across auth-rejected keys in DeepDive and keeps gemini_free breaker closed while a healthy key remains', async () => {
    const t0 = 1_800_005_000_000;

    // 1. 2-key pool [AQ.bad, AIzaGood]: AQ.bad returns 403 -> falls over to AIzaGood on SAME turn, breaker stays closed
    geminiKeyPool.reset();
    const breaker1 = new ProviderCircuitBreaker();
    const seenKeys1: string[] = [];
    const res1 = await dispatchMultiProviderChat({
      env: { GEMINI_API_KEYS: 'AQ.badAuthKey00001, AIzaGoodAuthKey00002' },
      breaker: breaker1,
      nowMs: t0,
      requestedModel: 'skydive-auto',
      effectiveEffort: 'off',
      hasImages: false,
      body: { deepdive: true, messages: [{ role: 'user', content: 'hi' }] },
      backoffOpts: { baseMs: 0, maxMs: 0 },
      fetchFn: async (_url, init) => {
        const key = new Headers(init?.headers).get('x-goog-api-key') || '';
        seenKeys1.push(key);
        if (key === 'AQ.badAuthKey00001') {
          return new Response(JSON.stringify({ error: { message: 'API key not valid' } }), {
            status: 403,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return Response.json({
          candidates: [{ finishReason: 'STOP', content: { parts: [{ text: 'AIza good ok' }] } }],
        });
      },
    });
    expect(res1.upstreamResp?.status).toBe(200);
    expect(res1.provider).toBe('gemini_free');
    expect(seenKeys1).toEqual(['AQ.badAuthKey00001', 'AIzaGoodAuthKey00002']);
    expect(breaker1.isOpen('gemini_free', t0)).toBe(false);

    // 2. 3-key mixed-backend pool [AQ.bad1, AQ.bad2, AIzaGood]: backend diversification picks AIza first and succeeds on Turn 1
    expect(
      selectDeepDiveKeys('gemini_free', [
        'AQ.badAuthKeyOne0001',
        'AQ.badAuthKeyTwo0002',
        'AIzaGoodAuthKeyThree3',
      ]),
    ).toEqual(['AIzaGoodAuthKeyThree3', 'AQ.badAuthKeyOne0001']);
    geminiKeyPool.reset();
    const breaker2 = new ProviderCircuitBreaker();
    const threeMixedEnv = {
      GEMINI_API_KEYS: 'AQ.badAuthKeyOne0001, AQ.badAuthKeyTwo0002, AIzaGoodAuthKeyThree3',
    };
    const seenMixedTurn1: string[] = [];
    const mixedTurn1 = await dispatchMultiProviderChat({
      env: threeMixedEnv,
      breaker: breaker2,
      nowMs: t0,
      requestedModel: 'skydive-auto',
      effectiveEffort: 'off',
      hasImages: false,
      body: { deepdive: true, messages: [{ role: 'user', content: 'turn 1' }] },
      backoffOpts: { baseMs: 0, maxMs: 0 },
      fetchFn: async (_url, init) => {
        const key = new Headers(init?.headers).get('x-goog-api-key') || '';
        seenMixedTurn1.push(key);
        if (key.startsWith('AQ.')) {
          return new Response(JSON.stringify({ error: { message: 'forbidden' } }), {
            status: 403,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return Response.json({
          candidates: [{ finishReason: 'STOP', content: { parts: [{ text: 'AIza turn 1 ok' }] } }],
        });
      },
    });
    expect(mixedTurn1.upstreamResp?.status).toBe(200);
    expect(mixedTurn1.provider).toBe('gemini_free');
    expect(seenMixedTurn1).toEqual(['AIzaGoodAuthKeyThree3']);
    expect(breaker2.isOpen('gemini_free', t0)).toBe(false);

    // 3. 3-key same-backend pool [AQ.bad1, AQ.bad2, AQ.good3]: tries 2 keys, leaves breaker closed, succeeds on Turn 2
    expect(
      selectDeepDiveKeys('gemini_free', [
        'AQ.badSameOne00001',
        'AQ.badSameTwo00002',
        'AQ.goodSameThree03',
      ]),
    ).toEqual(['AQ.badSameOne00001', 'AQ.badSameTwo00002']);
    geminiKeyPool.reset();
    const breaker3 = new ProviderCircuitBreaker();
    const threeSameEnv = {
      GEMINI_API_KEYS: 'AQ.badSameOne00001, AQ.badSameTwo00002, AQ.goodSameThree03',
    };
    const seenSameTurn1: string[] = [];
    const sameTurn1 = await dispatchMultiProviderChat({
      env: threeSameEnv,
      breaker: breaker3,
      nowMs: t0,
      requestedModel: 'skydive-auto',
      effectiveEffort: 'off',
      hasImages: false,
      body: { deepdive: true, messages: [{ role: 'user', content: 'same turn 1' }] },
      backoffOpts: { baseMs: 0, maxMs: 0 },
      fetchFn: async (_url, init) => {
        const key = new Headers(init?.headers).get('x-goog-api-key') || '';
        seenSameTurn1.push(key);
        return new Response(JSON.stringify({ error: { message: 'forbidden' } }), {
          status: 403,
          headers: { 'Content-Type': 'application/json' },
        });
      },
    });
    expect(sameTurn1.upstreamResp?.status).toBe(403);
    expect(seenSameTurn1).toEqual(['AQ.badSameOne00001', 'AQ.badSameTwo00002']);
    expect(breaker3.isOpen('gemini_free', t0)).toBe(false);
    expect(
      geminiKeyPool.getStats(
        ['AQ.badSameOne00001', 'AQ.badSameTwo00002', 'AQ.goodSameThree03'],
        t0,
      ),
    ).toEqual({
      total_keys: 3,
      healthy_keys: 1,
      cooling_keys: 2,
    });

    const seenSameTurn2: string[] = [];
    const sameTurn2 = await dispatchMultiProviderChat({
      env: threeSameEnv,
      breaker: breaker3,
      nowMs: t0 + 1_000,
      requestedModel: 'skydive-auto',
      effectiveEffort: 'off',
      hasImages: false,
      body: { deepdive: true, messages: [{ role: 'user', content: 'same turn 2' }] },
      backoffOpts: { baseMs: 0, maxMs: 0 },
      fetchFn: async (_url, init) => {
        const key = new Headers(init?.headers).get('x-goog-api-key') || '';
        seenSameTurn2.push(key);
        return Response.json({
          candidates: [{ finishReason: 'STOP', content: { parts: [{ text: 'AQ turn 2 ok' }] } }],
        });
      },
    });
    expect(sameTurn2.upstreamResp?.status).toBe(200);
    expect(seenSameTurn2).toEqual(['AQ.goodSameThree03']);
    expect(breaker3.isOpen('gemini_free', t0 + 1_000)).toBe(false);
    geminiKeyPool.reset();
  });

  it('keeps backup key eligible and skips duplicate fallback attempts when missingFlash hits on gemini-3.5-flash-lite', async () => {
    const t0 = 1_800_005_500_000;

    // 1. missingFlash(studio/chat, lite) + [k0 -> 403, k1 -> 200]: both keys try gemini-3.8-flash and k1 succeeds
    geminiKeyPool.reset();
    const calls1: Array<{ key: string; url: string }> = [];
    const fetch1: typeof fetch = async (url, init) => {
      const key = new Headers(init?.headers).get('x-goog-api-key') || '';
      const u = String(url);
      calls1.push({ key, url: u });
      if (key === 'AIzaMissBad000001') {
        return new Response(JSON.stringify({ error: { message: 'forbidden' } }), {
          status: 403,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return Response.json({
        candidates: [{ finishReason: 'STOP', content: { parts: [{ text: '3.8 k1 ok' }] } }],
      });
    };
    missingFlash(fetch1, 'studio/chat', 'gemini-3.5-flash-lite', true);
    const res1 = await dispatchMultiProviderChat({
      env: { GEMINI_API_KEYS: 'AIzaMissBad000001, AIzaMissGood00002' },
      breaker: new ProviderCircuitBreaker(),
      nowMs: t0,
      requestedModel: 'skydive-auto',
      effectiveEffort: 'off',
      hasImages: false,
      body: { deepdive: true, messages: [{ role: 'user', content: 'hi' }] },
      backoffOpts: { baseMs: 0, maxMs: 0 },
      fetchFn: fetch1,
    });
    expect(res1.upstreamResp?.status).toBe(200);
    expect(res1.upstreamModel).toBe('gemini-3.8-flash');
    expect(calls1.map((c) => c.key)).toEqual(['AIzaMissBad000001', 'AIzaMissGood00002']);
    expect(calls1.every((c) => c.url.includes('gemini-3.8-flash'))).toBe(true);

    // 2. missingFlash(studio/chat, lite) + gemini-3.8-flash returning 503: no duplicate 3.8-flash attempt, preserves 503 (not 404)
    geminiKeyPool.reset();
    const calls2: string[] = [];
    const fetch2: typeof fetch = async (url) => {
      calls2.push(String(url));
      return new Response(JSON.stringify({ error: { message: 'overloaded' } }), { status: 503 });
    };
    missingFlash(fetch2, 'studio/chat', 'gemini-3.5-flash-lite', true);
    const res2 = await dispatchMultiProviderChat({
      env: { GEMINI_API_KEY: 'AIzaMissOnly503Key01' },
      breaker: new ProviderCircuitBreaker(),
      nowMs: t0,
      requestedModel: 'skydive-auto',
      effectiveEffort: 'off',
      hasImages: false,
      body: { deepdive: true, messages: [{ role: 'user', content: 'hi' }] },
      backoffOpts: { baseMs: 0, maxMs: 0 },
      fetchFn: fetch2,
    });
    expect(res2.upstreamResp?.status).toBe(503);
    expect(calls2).toHaveLength(1);
    expect(calls2[0]).toContain('gemini-3.8-flash');
    geminiKeyPool.reset();
  });

  it('does not leak cloudflare_ai 10m daily cooldown into Retry-After or cooldown_until_ms on an un-cooled nvidia_nim 503', async () => {
    const snap = snapshotEnv();
    clearEnv();
    nimKeyPool.reset();
    geminiKeyPool.reset();
    groqKeyPool.reset();
    process.env.JWT_SECRET = 'test-cross-provider-leak-secret-012345';
    process.env.CLOUD_REQUIRE_CLIENT_PROOF = 'false';
    process.env.CLOUDFLARE_ACCOUNT_ID = 'acc_leak_test';
    process.env.CLOUDFLARE_API_TOKEN = 'cf_leak_secret_token';
    process.env.NVIDIA_NIM_API_KEY = 'nvapi-leak-test-key';

    const db = await createDatabase();
    const app = await buildCloudApp(db, {
      verifyGoogleToken: async () => ({ email: 'leak@example.com', name: 'Leak' }),
      fetchFn: async (url) => {
        const u = String(url);
        if (u.includes('api.cloudflare.com')) {
          return new Response(
            JSON.stringify({ error: 'Out of daily free allocation of 10000 neurons' }),
            { status: 429, headers: { 'Content-Type': 'application/json' } },
          );
        }
        // First request fails over to nvidia_nim and succeeds; second request hits single 503 without Retry-After
        if (nimCallCount++ === 0) {
          return Response.json({
            choices: [{ message: { role: 'assistant', content: 'nim ok' }, finish_reason: 'stop' }],
            usage: { total_tokens: 5 },
          });
        }
        return new Response(JSON.stringify({ error: 'temporarily overloaded' }), {
          status: 503,
          headers: { 'Content-Type': 'application/json' },
        });
      },
    });
    let nimCallCount = 0;

    try {
      const token = (
        await app.inject({ method: 'POST', url: '/v1/auth/google', payload: { id_token: 'ok' } })
      ).json().access_token as string;

      // Turn 1: cloudflare_ai hits 10m daily exhaustion, nvidia_nim serves 200 OK
      const turn1 = await app.inject({
        method: 'POST',
        url: '/v1/ai/chat/completions',
        headers: { Authorization: `Bearer ${token}`, 'x-correlation-id': 'trc-leak-1' },
        payload: { model: 'skydive-auto', deepdive: true, messages: [{ role: 'user', content: 'warm' }] },
      });
      expect(turn1.statusCode).toBe(200);

      // Turn 2: cloudflare_ai is in 10m cooldown; nvidia_nim returns 503 without Retry-After
      const turn2 = await app.inject({
        method: 'POST',
        url: '/v1/ai/chat/completions',
        headers: { Authorization: `Bearer ${token}`, 'x-correlation-id': 'trc-leak-2' },
        payload: { model: 'skydive-auto', deepdive: true, messages: [{ role: 'user', content: 'fail503' }] },
      });
      expect(turn2.statusCode).toBe(503);
      expect(turn2.headers['retry-after']).toBeUndefined();
      const body = turn2.json();
      expect(body.code).toBe('upstream_5xx');
      expect(body.provider).toBe('nvidia_nim');
      expect(body.retry_after_ms).toBeNull();
      expect(body.cooldown_until_ms).toBeNull();
      expect(body.provider_cooldowns.cloudflare_ai).toBeGreaterThan(0);
      expect(body.provider_cooldowns.nvidia_nim).toBeUndefined();
    } finally {
      await app.close();
      await db.close();
      restoreEnv(snap);
      nimKeyPool.reset();
      geminiKeyPool.reset();
      groqKeyPool.reset();
    }
  });

  it('silences /healthz and /readyz logs while keeping structured warn log fields on failed chat completions', async () => {
    const snap = snapshotEnv();
    clearEnv();
    nimKeyPool.reset();
    process.env.JWT_SECRET = 'test-silent-healthz-secret-012345';
    process.env.CLOUD_REQUIRE_CLIENT_PROOF = 'false';
    process.env.NVIDIA_NIM_API_KEY = 'nvapi-log-test-key';

    let logBytes = 0;
    const logChunks: string[] = [];
    const loggerStream = new Writable({
      write(chunk, _enc, cb) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        logBytes += buf.byteLength;
        logChunks.push(buf.toString('utf8'));
        cb();
      },
    });

    const db = await createDatabase();
    const app = await buildCloudApp(db, {
      loggerStream,
      verifyGoogleToken: async () => ({ email: 'logs@example.com', name: 'Logs' }),
      fetchFn: async () =>
        new Response(JSON.stringify({ error: 'upstream rate limit' }), {
          status: 429,
          headers: { 'Retry-After': '9' },
        }),
    });

    try {
      const hz = await app.inject({ method: 'GET', url: '/healthz' });
      expect(hz.statusCode).toBe(200);
      const rz = await app.inject({ method: 'GET', url: '/readyz' });
      expect(rz.statusCode).toBe(200);
      expect(logBytes).toBe(0);

      const token = (
        await app.inject({ method: 'POST', url: '/v1/auth/google', payload: { id_token: 'ok' } })
      ).json().access_token as string;
      const failRes = await app.inject({
        method: 'POST',
        url: '/v1/ai/chat/completions',
        headers: { Authorization: `Bearer ${token}`, 'x-correlation-id': 'trc-warn-fields' },
        payload: { model: 'skydive-auto', deepdive: true, messages: [{ role: 'user', content: 'boom' }] },
      });
      expect(failRes.statusCode).toBe(429);

      const parsedLogs = logChunks
        .join('')
        .trim()
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line) as Record<string, unknown>);
      const warnEntry = parsedLogs.find((e) => e.trace_id === 'trc-warn-fields' && e.level === 40);
      expect(warnEntry).toBeDefined();
      expect(warnEntry).toMatchObject({
        trace_id: 'trc-warn-fields',
        error_code: 'provider_rate_limited',
      });
      expect(typeof warnEntry!.retry_after_ms).toBe('number');
      expect(warnEntry!.retry_after_ms as number).toBeGreaterThan(8_000);
      expect(warnEntry!.retry_after_ms as number).toBeLessThanOrEqual(9_000);
      expect(typeof warnEntry!.attempts).toBe('number');
      expect(warnEntry!.attempts).toBeGreaterThanOrEqual(1);
      expect(
        warnEntry!.provider_cooldowns &&
          typeof (warnEntry!.provider_cooldowns as Record<string, unknown>).nvidia_nim === 'number',
      ).toBe(true);
      expect((warnEntry!.provider_cooldowns as Record<string, number>).nvidia_nim).toBeGreaterThan(0);
    } finally {
      await app.close();
      await db.close();
      restoreEnv(snap);
      nimKeyPool.reset();
    }
  });

  it('tries up to 3 groq_free keys on DeepDive 429 before failing over', async () => {
    groqKeyPool.reset();
    nimKeyPool.reset();
    const t0 = 1_800_006_000_000;
    expect(selectDeepDiveKeys('groq_free', ['g1', 'g2', 'g3', 'g4'])).toEqual(['g1', 'g2', 'g3']);
    expect(selectDeepDiveKeys('nvidia_nim', ['n1', 'n2', 'n3'])).toEqual(['n1', 'n2']);

    const groqAuths: string[] = [];
    const nimAuths: string[] = [];
    const res = await dispatchMultiProviderChat({
      env: {
        GROQ_API_KEYS: 'gsk_dd429_1, gsk_dd429_2, gsk_dd429_3, gsk_dd429_4',
        NVIDIA_NIM_API_KEY: 'nvapi-dd429-backup',
      },
      breaker: new ProviderCircuitBreaker(),
      nowMs: t0,
      requestedModel: 'skydive-auto',
      effectiveEffort: 'off',
      hasImages: false,
      body: { deepdive: true, messages: [{ role: 'user', content: 'hi' }] },
      backoffOpts: { baseMs: 0, maxMs: 0 },
      fetchFn: async (url, init) => {
        const u = String(url);
        const auth = new Headers(init?.headers).get('authorization') || '';
        if (u.includes('api.groq.com')) {
          groqAuths.push(auth);
          return new Response(JSON.stringify({ error: 'rate limited' }), {
            status: 429,
            headers: { 'Retry-After': '10' },
          });
        }
        nimAuths.push(auth);
        return Response.json({
          choices: [{ message: { role: 'assistant', content: 'nim ok' }, finish_reason: 'stop' }],
        });
      },
    });
    expect(res.upstreamResp?.status).toBe(200);
    expect(res.provider).toBe('nvidia_nim');
    expect(groqAuths).toEqual([
      'Bearer gsk_dd429_1',
      'Bearer gsk_dd429_2',
      'Bearer gsk_dd429_3',
    ]);
    expect(nimAuths).toEqual(['Bearer nvapi-dd429-backup']);
    groqKeyPool.reset();
    nimKeyPool.reset();
  });

  it('uses 8_500ms rapid timeout cap for gemini_free while keeping cloudflare_ai at 6_500ms', async () => {
    geminiKeyPool.reset();
    const t0 = 1_800_007_000_000;
    const realSetTimeout = globalThis.setTimeout;
    const recordedMs: number[] = [];
    const toSpy = vi
      .spyOn(globalThis, 'setTimeout')
      .mockImplementation(((fn: TimerHandler, ms?: number, ...args: any[]) => {
        if (typeof ms === 'number') recordedMs.push(ms);
        const clamped = ms === 8_500 || ms === 6_500 ? 25 : ms;
        return realSetTimeout(fn, clamped, ...args);
      }) as typeof setTimeout);
    const hangingFetch: typeof fetch = async (_url, init) =>
      await new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener(
          'abort',
          () => reject(new DOMException('aborted', 'AbortError')),
          { once: true },
        );
      });

    try {
      const gemRes = await dispatchMultiProviderChat({
        env: { GEMINI_API_KEY: 'AIzaTimeoutCapKey0001' },
        breaker: new ProviderCircuitBreaker(),
        nowMs: t0,
        requestedModel: 'skydive-auto',
        effectiveEffort: 'off',
        hasImages: false,
        body: { deepdive: true, messages: [{ role: 'user', content: 'hang gem' }] },
        fetchFn: hangingFetch,
      });
      expect(gemRes.upstreamResp?.status).toBe(504);
      expect(gemRes.timedOut).toBe(true);
      expect(recordedMs).toContain(8_500);
      expect(recordedMs).not.toContain(6_500);
      expect(gemRes.attemptTrace?.some((t) => /^gemini_free:gemini-3\.5-flash-lite:timeout@\d+ms$/.test(t))).toBe(true);

      recordedMs.length = 0;
      const cfRes = await dispatchMultiProviderChat({
        env: { CLOUDFLARE_ACCOUNT_ID: 'acc_cap_test', CLOUDFLARE_API_TOKEN: 'cf_cap_tok' },
        breaker: new ProviderCircuitBreaker(),
        nowMs: t0,
        requestedModel: 'skydive-auto',
        effectiveEffort: 'off',
        hasImages: false,
        body: { deepdive: true, messages: [{ role: 'user', content: 'hang cf' }] },
        fetchFn: hangingFetch,
      });
      expect(cfRes.upstreamResp?.status).toBe(504);
      expect(cfRes.timedOut).toBe(true);
      expect(recordedMs).toContain(6_500);
      expect(recordedMs).not.toContain(8_500);
      expect(
        cfRes.attemptTrace?.some((t) => /^cloudflare_ai:@cf\/google\/gemma-4-26b-a4b-it:timeout@\d+ms$/.test(t)),
      ).toBe(true);
    } finally {
      toSpy.mockRestore();
      geminiKeyPool.reset();
    }
  });

  it('populates safe attemptTrace on multi-provider failures and logs attempt_trace in req.log.warn without secret leaks', async () => {
    const snap = snapshotEnv();
    clearEnv();
    nimKeyPool.reset();
    geminiKeyPool.reset();
    groqKeyPool.reset();
    const t0 = 1_800_008_000_000;
    const wafHtml = '<!DOCTYPE html><html><title>Attention Required | Cloudflare</title><body>WAF blocked</body></html>';
    const secretPrompt = 'SUPER_SECRET_USER_PROMPT_DO_NOT_LOG';
    const secretCf = 'cf_trace_secret_token_999';
    const secretGroq = 'gsk_trace_secret_key_888';
    const secretGem = 'AIzaTraceSecretKey77777';
    const secretNim = 'nvapi-trace-secret-666';

    try {
      // 1. Direct multi-provider failure captures waf, 429, net_err, and 503 with zero secrets/URLs/prompts
      const traceRes = await dispatchMultiProviderChat({
        env: {
          CLOUDFLARE_ACCOUNT_ID: 'acc_trace_1',
          CLOUDFLARE_API_TOKEN: secretCf,
          GROQ_API_KEY: secretGroq,
          GEMINI_API_KEY: secretGem,
          NVIDIA_NIM_API_KEY: secretNim,
        },
        breaker: new ProviderCircuitBreaker(),
        nowMs: t0,
        requestedModel: 'skydive-auto',
        effectiveEffort: 'off',
        hasImages: false,
        body: { deepdive: true, messages: [{ role: 'user', content: secretPrompt }] },
        backoffOpts: { baseMs: 0, maxMs: 0 },
        fetchFn: async (url) => {
          const u = String(url);
          if (u.includes('api.cloudflare.com')) {
            return new Response(wafHtml, { status: 403, headers: { 'Content-Type': 'text/html' } });
          }
          if (u.includes('api.groq.com')) {
            return new Response(JSON.stringify({ error: secretGroq }), { status: 429 });
          }
          if (u.includes('generativelanguage.googleapis.com')) {
            throw new Error(`ECONNRESET ${secretGem} https://generativelanguage.googleapis.com`);
          }
          return new Response(JSON.stringify({ error: secretNim }), { status: 503 });
        },
      });
      expect(traceRes.attemptTrace).toBeDefined();
      expect(traceRes.attemptTrace!.length).toBeGreaterThanOrEqual(4);
      expect(traceRes.attemptTrace![0]).toMatch(/^cloudflare_ai:.+:waf@\d+ms$/);
      expect(traceRes.attemptTrace![1]).toMatch(/^groq_free:.+:429@\d+ms$/);
      expect(traceRes.attemptTrace![2]).toMatch(/^gemini_free:.+:net_err@\d+ms$/);
      expect(traceRes.attemptTrace![3]).toMatch(/^nvidia_nim:.+:503@\d+ms$/);
      const serializedDirect = JSON.stringify(traceRes.attemptTrace);
      for (const forbidden of [secretPrompt, secretCf, secretGroq, secretGem, secretNim, 'https://', 'http://']) {
        expect(serializedDirect).not.toContain(forbidden);
      }

      // 2. Empty/cooldown early returns carry attemptTrace: []
      const emptyRes = await dispatchMultiProviderChat({
        env: {},
        breaker: new ProviderCircuitBreaker(),
        nowMs: t0,
        requestedModel: 'skydive-auto',
        effectiveEffort: 'off',
        hasImages: false,
        body: { deepdive: true, messages: [{ role: 'user', content: 'hi' }] },
        fetchFn: async () => new Response('unused'),
      });
      expect(emptyRes.attemptTrace).toEqual([]);

      const coolingBreaker = new ProviderCircuitBreaker();
      coolingBreaker.recordFailure('nvidia_nim', 429, 'rate limited', t0, 15_000);
      const coolRes = await dispatchMultiProviderChat({
        env: { NVIDIA_NIM_API_KEY: secretNim },
        breaker: coolingBreaker,
        nowMs: t0,
        requestedModel: 'skydive-auto',
        effectiveEffort: 'off',
        hasImages: false,
        body: { deepdive: true, messages: [{ role: 'user', content: 'hi' }] },
        fetchFn: async () => new Response('unused'),
      });
      expect(coolRes.attemptTrace).toEqual([]);

      // 3. HTTP app logs attempt_trace on both !upstreamResp.ok and !upstreamResp warnings
      nimKeyPool.reset();
      geminiKeyPool.reset();
      groqKeyPool.reset();
      process.env.JWT_SECRET = 'test-attempt-trace-log-secret-012345';
      process.env.CLOUD_REQUIRE_CLIENT_PROOF = 'false';
      process.env.CLOUDFLARE_ACCOUNT_ID = 'acc_trace_http';
      process.env.CLOUDFLARE_API_TOKEN = secretCf;
      process.env.NVIDIA_NIM_API_KEY = secretNim;

      let httpMode: 'non_ok' | 'net_err' = 'non_ok';
      const logChunks: string[] = [];
      const loggerStream = new Writable({
        write(chunk, _enc, cb) {
          logChunks.push(Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk));
          cb();
        },
      });
      const db = await createDatabase();
      const app = await buildCloudApp(db, {
        loggerStream,
        verifyGoogleToken: async () => ({ email: 'trace@example.com', name: 'Trace' }),
        fetchFn: async (url) => {
          if (httpMode === 'net_err') {
            throw new Error(`socket hang up ${secretNim}`);
          }
          if (String(url).includes('api.cloudflare.com')) {
            return new Response(JSON.stringify({ error: secretCf }), { status: 429 });
          }
          return new Response(JSON.stringify({ error: secretNim }), { status: 503 });
        },
      });
      try {
        const token = (
          await app.inject({ method: 'POST', url: '/v1/auth/google', payload: { id_token: 'ok' } })
        ).json().access_token as string;

        const nonOkRes = await app.inject({
          method: 'POST',
          url: '/v1/ai/chat/completions',
          headers: { Authorization: `Bearer ${token}`, 'x-correlation-id': 'trc-trace-nonok' },
          payload: {
            model: 'skydive-auto',
            deepdive: true,
            messages: [{ role: 'user', content: secretPrompt }],
          },
        });
        expect(nonOkRes.statusCode).toBe(503);

        httpMode = 'net_err';
        nimKeyPool.reset();
        delete process.env.CLOUDFLARE_ACCOUNT_ID;
        delete process.env.CLOUDFLARE_API_TOKEN;
        const netErrDb = await createDatabase();
        const netErrApp = await buildCloudApp(netErrDb, {
          loggerStream,
          verifyGoogleToken: async () => ({ email: 'trace2@example.com', name: 'Trace2' }),
          fetchFn: async () => {
            throw new Error(`ECONNRESET ${secretNim}`);
          },
        });
        try {
          const token2 = (
            await netErrApp.inject({ method: 'POST', url: '/v1/auth/google', payload: { id_token: 'ok' } })
          ).json().access_token as string;
          const netRes = await netErrApp.inject({
            method: 'POST',
            url: '/v1/ai/chat/completions',
            headers: { Authorization: `Bearer ${token2}`, 'x-correlation-id': 'trc-trace-neterr' },
            payload: {
              model: 'skydive-auto',
              deepdive: true,
              messages: [{ role: 'user', content: secretPrompt }],
            },
          });
          expect(netRes.statusCode).toBe(502);
        } finally {
          await netErrApp.close();
          await netErrDb.close();
        }

        const entries = logChunks
          .join('')
          .trim()
          .split('\n')
          .filter(Boolean)
          .map((line) => JSON.parse(line) as Record<string, unknown>);
        const warnNonOk = entries.find((e) => e.trace_id === 'trc-trace-nonok' && e.level === 40);
        const warnNetErr = entries.find((e) => e.trace_id === 'trc-trace-neterr' && e.level === 40);
        expect(warnNonOk).toBeDefined();
        expect(warnNetErr).toBeDefined();
        expect(Array.isArray(warnNonOk!.attempt_trace)).toBe(true);
        expect((warnNonOk!.attempt_trace as string[]).some((t) => /^cloudflare_ai:.+:429@\d+ms$/.test(t))).toBe(true);
        expect((warnNonOk!.attempt_trace as string[]).some((t) => /^nvidia_nim:.+:503@\d+ms$/.test(t))).toBe(true);
        expect(Array.isArray(warnNetErr!.attempt_trace)).toBe(true);
        expect((warnNetErr!.attempt_trace as string[]).some((t) => /^nvidia_nim:.+:net_err@\d+ms$/.test(t))).toBe(true);

        const serializedLogs = JSON.stringify([warnNonOk!.attempt_trace, warnNetErr!.attempt_trace]);
        for (const forbidden of [secretPrompt, secretCf, secretNim, 'https://', 'http://']) {
          expect(serializedLogs).not.toContain(forbidden);
        }
      } finally {
        await app.close();
        await db.close();
      }
    } finally {
      restoreEnv(snap);
      nimKeyPool.reset();
      geminiKeyPool.reset();
      groqKeyPool.reset();
    }
  });

  it('fans out concurrent requests across idle keys in groq_free and releases all inFlight leases', async () => {
    groqKeyPool.reset();
    const breaker = new ProviderCircuitBreaker();
    const env: NodeJS.ProcessEnv = {
      GROQ_API_KEYS: 'gsk_fan_1,gsk_fan_2,gsk_fan_3',
    };

    const usedAuths: string[] = [];
    let releaseBarrier!: () => void;
    const barrier = new Promise<void>((resolve) => {
      releaseBarrier = resolve;
    });
    let arrived = 0;

    const runOne = (idx: number) =>
      dispatchMultiProviderChat({
        fetchFn: (async (_url: string, init?: RequestInit) => {
          const auth = String(((init?.headers || {}) as Record<string, string>).Authorization || '');
          usedAuths.push(auth);
          arrived += 1;
          if (arrived === 3) releaseBarrier();
          await barrier;
          return new Response(
            JSON.stringify({ choices: [{ message: { content: `ok-${idx}` } }] }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }) as unknown as typeof fetch,
        body: { model: 'skydive-auto', messages: [{ role: 'user', content: `hi-${idx}` }] },
        requestedModel: 'skydive-auto',
        effectiveEffort: 'low',
        hasImages: false,
        breaker,
        env,
      });

    const results = await Promise.all([runOne(1), runOne(2), runOne(3)]);
    for (const r of results) {
      expect(r.upstreamResp?.status).toBe(200);
    }
    expect(new Set(usedAuths)).toEqual(
      new Set(['Bearer gsk_fan_1', 'Bearer gsk_fan_2', 'Bearer gsk_fan_3']),
    );
    for (const k of ['gsk_fan_1', 'gsk_fan_2', 'gsk_fan_3']) {
      expect(groqKeyPool.getInFlight(k)).toBe(0);
    }
    expect(breaker.getInFlight('groq_free')).toBe(0);
  });

  it('spreads 4 concurrent multi-agent requests across 4 distinct providers with zero 429s', async () => {
    geminiKeyPool.reset();
    groqKeyPool.reset();
    nimKeyPool.reset();
    const breaker = new ProviderCircuitBreaker();
    const env: NodeJS.ProcessEnv = {
      NVIDIA_NIM_API_KEY: 'nvapi_spread_1',
      GEMINI_API_KEY: 'AIzaSpreadKey1234567890',
      GROQ_API_KEY: 'gsk_spread_1',
      OPENCODE_API_KEY: 'oc_spread_1',
    };

    const seenProviders: string[] = [];
    let releaseBarrier!: () => void;
    const barrier = new Promise<void>((resolve) => {
      releaseBarrier = resolve;
    });
    let arrived = 0;

    const runOne = (idx: number) =>
      dispatchMultiProviderChat({
        fetchFn: (async (url: string) => {
          const u = String(url);
          const p = u.includes('integrate.api.nvidia.com')
            ? 'nvidia_nim'
            : u.includes('generativelanguage.googleapis.com')
              ? 'gemini_free'
              : u.includes('api.groq.com')
                ? 'groq_free'
                : 'opencode';
          seenProviders.push(p);
          arrived += 1;
          if (arrived === 4) releaseBarrier();
          await barrier;
          return new Response(
            JSON.stringify({ choices: [{ message: { content: `agent-${idx}` } }] }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }) as unknown as typeof fetch,
        body: { model: 'gemini-4-neon', messages: [{ role: 'user', content: `task-${idx}` }] },
        requestedModel: 'gemini-4-neon',
        effectiveEffort: 'medium',
        hasImages: false,
        breaker,
        env,
      });

    const results = await Promise.all([runOne(1), runOne(2), runOne(3), runOne(4)]);
    expect(results.every((r) => r.upstreamResp?.status === 200)).toBe(true);
    expect(new Set(seenProviders)).toEqual(
      new Set(['nvidia_nim', 'gemini_free', 'groq_free', 'opencode']),
    );
    for (const p of ['nvidia_nim', 'gemini_free', 'groq_free', 'opencode'] as const) {
      expect(breaker.getInFlight(p)).toBe(0);
    }
    expect(nimKeyPool.getInFlight('nvapi_spread_1')).toBe(0);
    expect(geminiKeyPool.getInFlight('AIzaSpreadKey1234567890')).toBe(0);
    expect(groqKeyPool.getInFlight('gsk_spread_1')).toBe(0);
  });

  it('waits out a brief DeepDive all_providers_cooldown window and recovers transparently', async () => {
    geminiKeyPool.reset();
    const breaker = new ProviderCircuitBreaker();
    const env: NodeJS.ProcessEnv = {
      GEMINI_API_KEY: 'AIzaShortCooldown123456',
    };
    const until = Date.now() + 120;
    breaker.recordPoolCooldown('gemini_free', 429, 'rate limit', until, Date.now());

    const start = Date.now();
    const res = await dispatchMultiProviderChat({
      fetchFn: (async () =>
        new Response(
          JSON.stringify({
            candidates: [{ content: { parts: [{ text: 'recovered-after-cooldown' }] } }],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )) as unknown as typeof fetch,
      body: {
        model: 'skydive-auto',
        deepdive: true,
        messages: [{ role: 'user', content: 'click search' }],
      },
      requestedModel: 'skydive-auto',
      effectiveEffort: 'off',
      hasImages: false,
      breaker,
      env,
    });
    const elapsed = Date.now() - start;
    expect(res.upstreamResp?.status).toBe(200);
    expect(elapsed).toBeGreaterThanOrEqual(100);
    expect(res.routeMs).toBeGreaterThanOrEqual(100);
    expect(breaker.getInFlight('gemini_free')).toBe(0);
    expect(geminiKeyPool.getInFlight('AIzaShortCooldown123456')).toBe(0);
  });

  it('reports cancellation during a brief DeepDive cooldown without calling upstream', async () => {
    geminiKeyPool.reset();
    const breaker = new ProviderCircuitBreaker();
    const now = Date.now();
    breaker.recordPoolCooldown('gemini_free', 429, 'rate limit fixture', now + 1_000, now);
    const controller = new AbortController();
    const fetchFn = vi.fn<typeof fetch>().mockRejectedValue(new Error('Unexpected provider call'));
    const abortTimer = setTimeout(() => controller.abort(), 25);
    try {
      const res = await dispatchMultiProviderChat({
        fetchFn,
        body: { model: 'skydive-auto', deepdive: true, messages: [] },
        requestedModel: 'skydive-auto',
        effectiveEffort: 'off',
        hasImages: false,
        breaker,
        env: { GEMINI_API_KEY: 'AIzaMockDeepDiveCooldownOnly' },
        signal: controller.signal,
      });
      expect(res).toMatchObject({
        canceled: true,
        errorCode: 'client_canceled',
        attempts: 0,
        providerStatus: null,
        upstreamResp: null,
        retryable: false,
        retryAfterMs: null,
      });
      expect(res.routeMs).toBeGreaterThanOrEqual(1);
      expect(fetchFn).not.toHaveBeenCalled();
    } finally {
      clearTimeout(abortTimer);
    }
  });

  it('survives a 60-request sustained DeepDive + 3-way parallel Teamwork soak with realistic 429/504 faults and zero leaked leases', async () => {
    geminiKeyPool.reset();
    groqKeyPool.reset();
    nimKeyPool.reset();
    const breaker = new ProviderCircuitBreaker();
    const env: NodeJS.ProcessEnv = {
      NVIDIA_NIM_API_KEY: 'nvapi_soak_1',
      GEMINI_API_KEYS: 'AIzaSoakKeyOne12345678,AIzaSoakKeyTwo12345678',
      GROQ_API_KEYS: 'gsk_soak_1,gsk_soak_2,gsk_soak_3',
      OPENCODE_API_KEY: 'oc_soak_1',
    };

    const hits = new Map<string, number>();
    const bump = (k: string) => {
      const n = (hits.get(k) ?? 0) + 1;
      hits.set(k, n);
      return n;
    };

    const soakFetch = (async (url: string, init?: RequestInit) => {
      const u = String(url);
      const auth = String(((init?.headers || {}) as Record<string, string>).Authorization || '');
      const xKey = String(((init?.headers || {}) as Record<string, string>)['x-goog-api-key'] || '');
      const keyTag = auth || xKey;

      await new Promise((r) => setTimeout(r, 4 + (Math.random() * 6)));

      if (u.includes('api.groq.com')) {
        const n = bump(`groq:${keyTag}`);
        if (n % 4 === 0) {
          return new Response(JSON.stringify({ error: 'rate limit' }), {
            status: 429,
            headers: { 'retry-after': '1' },
          });
        }
        return new Response(
          JSON.stringify({ choices: [{ message: { content: 'groq-ok' } }] }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (u.includes('generativelanguage.googleapis.com')) {
        const n = bump(`gemini:${keyTag}`);
        if (n % 5 === 0) {
          return new Response(JSON.stringify({ error: 'resource exhausted' }), {
            status: 429,
            headers: { 'retry-after': '1' },
          });
        }
        if (u.includes(':generateContent')) {
          return new Response(
            JSON.stringify({ candidates: [{ content: { parts: [{ text: 'gem-native-ok' }] } }] }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        return new Response(
          JSON.stringify({ choices: [{ message: { content: 'gem-ok' } }] }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (u.includes('integrate.api.nvidia.com')) {
        const n = bump('nim');
        if (n % 5 === 0) {
          return new Response(JSON.stringify({ error: 'gateway timeout' }), { status: 504 });
        }
        return new Response(
          JSON.stringify({ choices: [{ message: { content: 'nim-ok' } }] }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response(
        JSON.stringify({ choices: [{ message: { content: 'opencode-ok' } }] }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }) as unknown as typeof fetch;

    const outcomes: number[] = [];
    // 10 waves x (3 sequential/bursty DeepDive vision turns + 3-way parallel Teamwork calls) = 60 requests
    for (let wave = 0; wave < 10; wave++) {
      const batch = [
        ...[0, 1, 2].map((i) =>
          dispatchMultiProviderChat({
            fetchFn: soakFetch,
            body: {
              model: 'skydive-auto',
              deepdive: true,
              messages: [
                {
                  role: 'user',
                  content: [
                    { type: 'text', text: `dd-${wave}-${i}` },
                    { type: 'image_url', image_url: { url: 'data:image/png;base64,AA==' } },
                  ],
                },
              ],
            },
            requestedModel: 'skydive-auto',
            effectiveEffort: 'off',
            hasImages: true,
            breaker,
            backoffOpts: { baseMs: 0, maxMs: 0 },
            env,
          }),
        ),
        ...[0, 1, 2].map((i) =>
          dispatchMultiProviderChat({
            fetchFn: soakFetch,
            body: {
              model: 'gemini-4-neon',
              messages: [{ role: 'user', content: `team-${wave}-${i}` }],
            },
            requestedModel: 'gemini-4-neon',
            effectiveEffort: 'medium',
            hasImages: false,
            breaker,
            backoffOpts: { baseMs: 0, maxMs: 0 },
            env,
          }),
        ),
      ];
      const waveResults = await Promise.all(batch);
      for (const r of waveResults) {
        outcomes.push(r.upstreamResp?.status ?? 0);
      }
    }

    const okCount = outcomes.filter((s) => s === 200).length;
    expect(outcomes.length).toBe(60);
    expect(okCount).toBeGreaterThanOrEqual(57); // >= 95% success rate under continuous 429/504 churn
    for (const p of ['nvidia_nim', 'gemini_free', 'groq_free', 'opencode'] as const) {
      expect(breaker.getInFlight(p)).toBe(0);
    }
    for (const k of ['gsk_soak_1', 'gsk_soak_2', 'gsk_soak_3']) {
      expect(groqKeyPool.getInFlight(k)).toBe(0);
    }
    for (const k of ['AIzaSoakKeyOne12345678', 'AIzaSoakKeyTwo12345678']) {
      expect(geminiKeyPool.getInFlight(k)).toBe(0);
    }
    expect(nimKeyPool.getInFlight('nvapi_soak_1')).toBe(0);
  });

  it('activates cerebras_free (text+tools only), sambanova_free (vision), and mistral_free (vision) plug-and-play with key redaction', async () => {
    const breaker = new ProviderCircuitBreaker();
    breaker.reset();
    const seenUrls: Array<{ url: string; model: string }> = [];
    const mockFetch: typeof fetch = async (url, init) => {
      const payload = JSON.parse(String(init?.body || '{}'));
      const urlStr = String(url);
      seenUrls.push({ url: urlStr, model: payload.model });
      return new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    };

    // Text-only call hits cerebras_free cleanly
    const cerebrasRes = await dispatchMultiProviderChat({
      fetchFn: mockFetch,
      body: { model: 'skydive-auto', messages: [{ role: 'user', content: 'fast text' }] },
      requestedModel: 'skydive-auto',
      effectiveEffort: 'off',
      hasImages: false,
      breaker,
      env: { CEREBRAS_API_KEY: 'csk_test_secret_1234' },
    });
    expect(cerebrasRes.provider).toBe('cerebras_free');
    expect(cerebrasRes.upstreamModel).toBe('qwen-3.8-27b');

    // DeepDive vision skips cerebras_free and hits sambanova_free gemma-4-31B-it
    breaker.reset();
    const visionSambaRes = await dispatchMultiProviderChat({
      fetchFn: mockFetch,
      body: {
        model: 'skydive-auto',
        deepdive: true,
        messages: [
          {
            role: 'user',
            content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,AA==' } }],
          },
        ],
      },
      requestedModel: 'skydive-auto',
      effectiveEffort: 'off',
      hasImages: true,
      breaker,
      env: {
        CEREBRAS_API_KEY: 'csk_test_secret_1234',
        SAMBANOVA_API_KEY: 'sb_test_secret_5678',
      },
    });
    expect(visionSambaRes.provider).toBe('sambanova_free');
    expect(visionSambaRes.upstreamModel).toBe('gemma-4-31B-it');

    // DeepDive vision uses mistral_free mistral-small-latest when configured
    breaker.reset();
    const visionMistralRes = await dispatchMultiProviderChat({
      fetchFn: mockFetch,
      body: {
        model: 'skydive-auto',
        deepdive: true,
        messages: [
          {
            role: 'user',
            content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,AA==' } }],
          },
        ],
      },
      requestedModel: 'skydive-auto',
      effectiveEffort: 'off',
      hasImages: true,
      breaker,
      env: { MISTRAL_API_KEY: 'ms_test_secret_9012' },
    });
    expect(visionMistralRes.provider).toBe('mistral_free');
    expect(visionMistralRes.upstreamModel).toBe('mistral-small-latest');

    const redacted = sanitizeProviderErrorText(
      'Failed https://api.cerebras.ai/v1 CEREBRAS_API_KEYS https://api.sambanova.ai/v1 SAMBANOVA_API_KEY https://api.mistral.ai/v1 MISTRAL_API_KEY csk-abcdefghijklmnop cerebras_free sambanova_free mistral_free',
    );
    for (const forbidden of [
      'api.cerebras.ai',
      'api.sambanova.ai',
      'api.mistral.ai',
      'CEREBRAS_API_KEYS',
      'SAMBANOVA_API_KEY',
      'MISTRAL_API_KEY',
      'csk-abcdefghijklmnop',
      'cerebras_free',
      'sambanova_free',
      'mistral_free',
    ]) {
      expect(redacted).not.toContain(forbidden);
    }
  });

  it('reorders normal chat measured slots by adaptive latency while preserving unmeasured default order', async () => {
    const breaker = new ProviderCircuitBreaker();
    const t0 = 1_700_000_100_000;
    const env: NodeJS.ProcessEnv = {
      NVIDIA_NIM_API_KEY: 'nim_k',
      GEMINI_API_KEY: 'gem_k',
      CLOUDFLARE_ACCOUNT_ID: 'acc_1',
      CLOUDFLARE_API_TOKEN: 'cf_k',
    };
    const seen: string[] = [];
    let failNim = true;

    const mockFetch: typeof fetch = async (url) => {
      const s = String(url);
      if (s.includes('integrate.api.nvidia.com')) {
        seen.push('nvidia_nim');
        if (failNim) {
          return new Response(JSON.stringify({ error: 'timeout' }), {
            status: 504,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return new Response(JSON.stringify({ choices: [{ message: { content: 'nim ok' } }] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (s.includes('generativelanguage.googleapis.com') || s.includes('aiplatform.googleapis.com')) {
        seen.push('gemini_free');
        return new Response(JSON.stringify({ error: 'unavailable' }), {
          status: 503,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      seen.push('cloudflare_ai');
      return new Response(JSON.stringify({ choices: [{ message: { content: 'cf fast ok' } }] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    };

    // Unmeasured default order tries nvidia_nim -> gemini_free -> cloudflare_ai
    const first = await dispatchMultiProviderChat({
      fetchFn: mockFetch,
      body: { model: 'gemini-4-kripton', messages: [{ role: 'user', content: 'salom' }] },
      requestedModel: 'gemini-4-kripton',
      effectiveEffort: 'low',
      hasImages: false,
      breaker,
      backoffOpts: { baseMs: 0, maxMs: 0 },
      env,
      nowMs: t0,
    });
    expect(first.provider).toBe('cloudflare_ai');
    expect(Array.from(new Set(seen))).toEqual(['nvidia_nim', 'gemini_free', 'cloudflare_ai']);
    expect(breaker.generalLatency('nvidia_nim', false, t0)).toBeGreaterThanOrEqual(12_000);
    expect(breaker.generalLatency('cloudflare_ai', false, t0)).toBeLessThan(12_000);

    // Next normal chat routes directly to cloudflare_ai (0 failovers!)
    seen.length = 0;
    failNim = false;
    const second = await dispatchMultiProviderChat({
      fetchFn: mockFetch,
      body: { model: 'gemini-4-kripton', messages: [{ role: 'user', content: 'ikkinchi' }] },
      requestedModel: 'gemini-4-kripton',
      effectiveEffort: 'low',
      hasImages: false,
      breaker,
      backoffOpts: { baseMs: 0, maxMs: 0 },
      env,
      nowMs: t0 + 1_000,
    });
    expect(second.provider).toBe('cloudflare_ai');
    expect(second.failoverCount).toBe(0);
    expect(seen).toEqual(['cloudflare_ai']);

    // After 5-minute TTL expires (measured from second call at t0 + 1_000), samples clear and default order resumes
    expect(breaker.generalLatency('nvidia_nim', false, t0 + 301_001)).toBeUndefined();
    expect(breaker.generalLatency('cloudflare_ai', false, t0 + 301_001)).toBeUndefined();
    seen.length = 0;
    const third = await dispatchMultiProviderChat({
      fetchFn: mockFetch,
      body: { model: 'gemini-4-kripton', messages: [{ role: 'user', content: 'uchinchi' }] },
      requestedModel: 'gemini-4-kripton',
      effectiveEffort: 'low',
      hasImages: false,
      breaker,
      backoffOpts: { baseMs: 0, maxMs: 0 },
      env,
      nowMs: t0 + 301_001,
    });
    expect(third.provider).toBe('nvidia_nim');
    expect(seen).toEqual(['nvidia_nim']);
  });
});

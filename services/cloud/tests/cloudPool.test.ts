import { describe, expect, it, vi } from 'vitest';
import {
  GEMINI_4_NIM_MODEL_MAP,
  callNimWithFallback,
  hasImageUrlParts,
  NIM_VISION_CAPABLE_MODELS,
  NIM_VISION_FALLBACK_MODEL,
  resolveNimFallbackModels,
  resolveNimUpstreamModel,
} from '../src/nim.js';
import {
  ALL_UPSTREAM_PROVIDERS,
  AdminRoutingStore,
  CLOUDFLARE_AI_DEFAULT_MODEL,
  CLOUDFLARE_AI_FALLBACK_MODEL,
  DEFAULT_PROVIDER_RPM_LIMITS,
  GEMINI_FREE_MODELS,
  ProviderCircuitBreaker,
  ProviderRateLimiter,
  dispatchMultiProviderChat,
  getProviderApiKey,
  getProviderBaseUrl,
  getProviderModelCatalog,
  resolveGroqFreeModels,
  resolveZaiFreeModels,
  sanitizeProviderErrorText,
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
    expect(resolveGroqFreeModels('gemini-4-kripton', true)).toEqual(['qwen/qwen3.8-27b']);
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
    pool.recordFailure('k_gamma', 429, 1_000, t0); // floored at 15s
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
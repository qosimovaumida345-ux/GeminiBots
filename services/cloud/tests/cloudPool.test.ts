import { describe, expect, it } from 'vitest';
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
  DEFAULT_CLOUDFLARE_STT_MODEL,
  DEFAULT_GROQ_STT_MODEL,
  FALLBACK_CLOUDFLARE_STT_MODEL,
  normalizeSttLanguageCode,
  transcribeAudioViaCloudflare,
  transcribeAudioViaGroq,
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
      'cloudflare_ai',
      'zai_free',
      'groq_free',
      'opencode',
    ]);
    const catalog = getProviderModelCatalog();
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
    expect(seenGroqForm!.get('model')).toBe('whisper-large-v3-turbo');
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
    expect(JSON.parse(cfSteps[0].bodyText!)).toEqual({ audio: sampleB64, language: 'uz' });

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
          expect(JSON.parse(String(init?.body))).toEqual({ audio: sampleB64 });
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
        model_used: 'whisper-large-v3-turbo',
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
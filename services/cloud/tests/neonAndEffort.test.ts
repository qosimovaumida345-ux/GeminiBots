import { afterEach, describe, expect, it } from 'vitest';
import {
  AdminRoutingStore,
  ProviderCircuitBreaker,
  dispatchMultiProviderChat,
  isUpstreamWafOrHtmlBlock,
  resolveProviderEffortPlan,
} from '../src/upstreamRouter.js';
import {
  createVertexSseToOpenAiResponse,
  geminiGenerateContentToOpenAiJson,
  openAiChatBodyToGeminiGenerateContent,
  resolveGeminiThinkingConfig,
} from '../src/vertexExpress.js';

const savedEnv: Record<string, string | undefined> = {};
const ENV_KEYS = [
  'NVIDIA_NIM_API_KEY',
  'NVIDIA_NIM_API_KEYS',
  'GEMINI_API_KEY',
  'GEMINI_API_KEYS',
  'CLOUDFLARE_API_TOKEN',
  'CLOUDFLARE_ACCOUNT_ID',
  'GROQ_API_KEY',
  'ZAI_API_KEY',
  'OPENCODE_API_KEY',
  'GEMINI_OPENAI_BASE_URL',
];

function clearProviderEnv() {
  for (const k of ENV_KEYS) {
    if (!(k in savedEnv)) savedEnv[k] = process.env[k];
    delete process.env[k];
  }
}

afterEach(() => {
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
});

describe('Neon/Medium HTTP 400 recovery, WAF handling & honest Thinking Effort matrix', () => {
  it('detects HTML WAF block pages on 400/403 without treating normal JSON as WAF', () => {
    expect(
      isUpstreamWafOrHtmlBlock(403, 'text/html; charset=utf-8', '<!DOCTYPE html><html><title>Attention Required | Cloudflare</title></html>'),
    ).toBe(true);
    expect(
      isUpstreamWafOrHtmlBlock(403, 'text/html', 'Attention Required! | Cloudflare'),
    ).toBe(true);
    expect(
      isUpstreamWafOrHtmlBlock(403, 'text/plain; charset=utf-8', 'Error 1020 Attention Required - cf-ray: 9f0123456789abcd'),
    ).toBe(true);
    expect(
      isUpstreamWafOrHtmlBlock(403, 'text/plain', 'cf-ray: 9f0123456789abcd'),
    ).toBe(true);
    expect(
      isUpstreamWafOrHtmlBlock(403, 'application/json', '{"error":"Forbidden: invalid key"}'),
    ).toBe(false);
    expect(
      isUpstreamWafOrHtmlBlock(403, 'application/json; charset=utf-8', '{"error":{"message":"Access denied for project"}}'),
    ).toBe(false);
    expect(
      isUpstreamWafOrHtmlBlock(400, 'text/html', '<html><body>Request blocked by WAF</body></html>'),
    ).toBe(true);
    expect(
      isUpstreamWafOrHtmlBlock(400, 'application/json', '{"error":{"message":"invalid messages"}}'),
    ).toBe(false);
  });

  it('uses thinkingBudget 128 for gemini-2.5-pro when effort is off', () => {
    const res = resolveGeminiThinkingConfig('gemini-2.5-pro', 'off');
    expect(res).toMatchObject({
      config: { thinkingBudget: 128 },
      applied: 'off',
      status: 'applied',
    });
    expect(res.config).not.toHaveProperty('thinkingLevel');
  });

  it('forwards low/medium/high/xhigh/max thinkingConfig on Gemini native requests', () => {
    expect(resolveGeminiThinkingConfig('gemini-2.5-flash', 'low')).toMatchObject({
      config: { thinkingBudget: 1024 },
      status: 'applied',
    });
    expect(resolveGeminiThinkingConfig('gemini-2.5-flash', 'medium')).toMatchObject({
      config: { thinkingBudget: 8192 },
      status: 'applied',
    });
    expect(resolveGeminiThinkingConfig('gemini-2.5-flash', 'high')).toMatchObject({
      config: { thinkingBudget: 16384 },
      status: 'applied',
    });
    expect(resolveGeminiThinkingConfig('gemini-2.5-flash', 'max')).toMatchObject({
      config: { thinkingBudget: 24576 },
      status: 'mapped',
    });
    const gem3 = openAiChatBodyToGeminiGenerateContent(
      {
        model: 'gemini-3.8-flash',
        reasoning_effort: 'medium',
        messages: [{ role: 'user', content: 'Explain ownership' }],
      },
      { model: 'gemini-3.8-flash' },
    );
    expect((gem3.generationConfig as any)?.thinkingConfig).toEqual({ thinkingLevel: 'MEDIUM' });
  });

  it('retries Neon/Medium on HTTP 400 unsupported effort args and marks effortStatus=unsupported', async () => {
    clearProviderEnv();
    process.env.NVIDIA_NIM_API_KEY = 'nvapi-synthetic-test-key';
    const seenPayloads: any[] = [];
    const fetchFn: typeof fetch = async (_url, init) => {
      const body = JSON.parse(String(init?.body || '{}'));
      seenPayloads.push(body);
      if (seenPayloads.length === 1) {
        return new Response(
          JSON.stringify({ error: { message: 'Unrecognized request argument supplied: chat_template_kwargs' } }),
          { status: 400, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return Response.json({
        id: 'chatcmpl_1',
        choices: [{ index: 0, message: { role: 'assistant', content: 'OK' }, finish_reason: 'stop' }],
      });
    };

    const routing = new AdminRoutingStore();
    const result = await dispatchMultiProviderChat({
      fetchFn,
      body: {
        model: 'gemini-4-neon',
        reasoning_effort: 'medium',
        messages: [{ role: 'user', content: 'OK' }],
      },
      requestedModel: 'gemini-4-neon',
      effectiveEffort: 'medium',
      hasImages: false,
      breaker: new ProviderCircuitBreaker(),
      routingConfig: routing.get(),
    });

    expect(result.upstreamResp?.ok).toBe(true);
    expect(seenPayloads.length).toBe(2);
    expect(seenPayloads[0].reasoning_effort).toBe('medium');
    expect(seenPayloads[1].reasoning_effort).toBeUndefined();
    expect(seenPayloads[1].chat_template_kwargs).toBeUndefined();
    expect(result.effortStatus).toBe('unsupported');
  });

  it('fails over on upstream HTML WAF 403 and exposes wafBlocked when all providers hit WAF', async () => {
    clearProviderEnv();
    process.env.NVIDIA_NIM_API_KEY = 'nvapi-synthetic-key';
    process.env.GROQ_API_KEY = 'gsk_synthetic_key';

    let calls = 0;
    const fetchFailover: typeof fetch = async (url) => {
      calls += 1;
      if (String(url).includes('integrate.api.nvidia.com')) {
        return new Response('<!DOCTYPE html><html>Attention Required Cloudflare WAF</html>', {
          status: 403,
          headers: { 'Content-Type': 'text/html' },
        });
      }
      return Response.json({
        id: 'chatcmpl_2',
        choices: [{ index: 0, message: { role: 'assistant', content: 'Recovered' }, finish_reason: 'stop' }],
      });
    };

    const routing = new AdminRoutingStore();
    const res = await dispatchMultiProviderChat({
      fetchFn: fetchFailover,
      body: { model: 'gemini-4-neon', messages: [{ role: 'user', content: 'hi' }] },
      requestedModel: 'gemini-4-neon',
      effectiveEffort: 'medium',
      hasImages: false,
      breaker: new ProviderCircuitBreaker(),
      routingConfig: routing.get(),
    });
    expect(res.upstreamResp?.ok).toBe(true);
    expect(res.provider).toBe('groq_free');
    expect(calls).toBeGreaterThanOrEqual(2);

    const fetchAllWaf: typeof fetch = async () =>
      new Response('<!DOCTYPE html><html>Cloudflare Ray ID blocked</html>', {
        status: 403,
        headers: { 'Content-Type': 'text/html' },
      });
    const resBlocked = await dispatchMultiProviderChat({
      fetchFn: fetchAllWaf,
      body: { model: 'gemini-4-neon', messages: [{ role: 'user', content: 'hi' }] },
      requestedModel: 'gemini-4-neon',
      effectiveEffort: 'medium',
      hasImages: false,
      breaker: new ProviderCircuitBreaker(),
      routingConfig: routing.get(),
    });
    expect(resBlocked.wafBlocked).toBe(true);
  });

  it('reports honest unsupported effort status on cloudflare_ai and zai_free for medium/high', () => {
    expect(resolveProviderEffortPlan('cloudflare_ai', '@cf/google/gemma-4-26b-a4b-it', 'medium').status).toBe('unsupported');
    expect(resolveProviderEffortPlan('cloudflare_ai', '@cf/google/gemma-4-26b-a4b-it', 'off').status).toBe('applied');
    expect(resolveProviderEffortPlan('zai_free', 'GLM-4.7-Flash', 'high').status).toBe('unsupported');
    expect(resolveProviderEffortPlan('gemini_free', 'gemini-2.5-flash', 'medium').status).toBe('applied');
    expect(resolveProviderEffortPlan('gemini_free', 'gemini-2.5-flash', 'max').status).toBe('mapped');
  });

  it('propagates cachedContentTokenCount on Gemini JSON and SSE usage and omits non-positive/absent values', async () => {
    const jsonWithCache = geminiGenerateContentToOpenAiJson(
      {
        candidates: [{ content: { parts: [{ text: 'Cached OK' }] }, finishReason: 'STOP' }],
        usageMetadata: {
          promptTokenCount: 2048,
          candidatesTokenCount: 16,
          totalTokenCount: 2064,
          cachedContentTokenCount: 1536,
        },
      },
      'gemini-2.5-flash',
    );
    expect(jsonWithCache.usage).toEqual({
      prompt_tokens: 2048,
      completion_tokens: 16,
      total_tokens: 2064,
      cached_tokens: 1536,
      prompt_tokens_details: { cached_tokens: 1536 },
    });

    for (const badMeta of [
      { promptTokenCount: 100, candidatesTokenCount: 5, totalTokenCount: 105 },
      { promptTokenCount: 100, candidatesTokenCount: 5, totalTokenCount: 105, cachedContentTokenCount: 0 },
      { promptTokenCount: 100, candidatesTokenCount: 5, totalTokenCount: 105, cachedContentTokenCount: -12 },
      { promptTokenCount: 100, candidatesTokenCount: 5, totalTokenCount: 105, cachedContentTokenCount: Number.NaN },
    ]) {
      const jsonNoCache = geminiGenerateContentToOpenAiJson(
        {
          candidates: [{ content: { parts: [{ text: 'No cache' }] }, finishReason: 'STOP' }],
          usageMetadata: badMeta,
        },
        'gemini-2.5-flash',
      );
      expect(jsonNoCache.usage).toEqual({
        prompt_tokens: 100,
        completion_tokens: 5,
        total_tokens: 105,
      });
      expect(jsonNoCache.usage).not.toHaveProperty('cached_tokens');
      expect(jsonNoCache.usage).not.toHaveProperty('prompt_tokens_details');
    }

    const ssePayload = [
      `data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: 'Hello ' }] } }] })}`,
      `data: ${JSON.stringify({
        candidates: [{ content: { parts: [{ text: 'world' }] }, finishReason: 'STOP' }],
        usageMetadata: {
          promptTokenCount: 4096,
          candidatesTokenCount: 8,
          totalTokenCount: 4104,
          cachedContentTokenCount: 3072,
        },
      })}`,
      '',
    ].join('\n\n');
    const sseResp = createVertexSseToOpenAiResponse(
      new Response(ssePayload, { status: 200, headers: { 'Content-Type': 'text/event-stream' } }),
      'gemini-2.5-flash',
    );
    const sseText = await sseResp.text();
    const chunks = sseText
      .split('\n')
      .filter((line) => line.startsWith('data:') && !line.includes('[DONE]'))
      .map((line) => JSON.parse(line.slice(5).trim()));
    const usageChunk = chunks.find((c) => c.usage);
    expect(usageChunk?.usage).toEqual({
      prompt_tokens: 4096,
      completion_tokens: 8,
      total_tokens: 4104,
      cached_tokens: 3072,
      prompt_tokens_details: { cached_tokens: 3072 },
    });

    const sseNoCacheResp = createVertexSseToOpenAiResponse(
      new Response(
        `data: ${JSON.stringify({
          candidates: [{ content: { parts: [{ text: 'ok' }] }, finishReason: 'STOP' }],
          usageMetadata: { promptTokenCount: 50, candidatesTokenCount: 2, totalTokenCount: 52, cachedContentTokenCount: 0 },
        })}\n\n`,
        { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
      ),
      'gemini-2.5-flash',
    );
    const noCacheChunks = (await sseNoCacheResp.text())
      .split('\n')
      .filter((line) => line.startsWith('data:') && !line.includes('[DONE]'))
      .map((line) => JSON.parse(line.slice(5).trim()));
    const noCacheUsage = noCacheChunks.find((c) => c.usage)?.usage;
    expect(noCacheUsage).toEqual({ prompt_tokens: 50, completion_tokens: 2, total_tokens: 52 });
    expect(noCacheUsage).not.toHaveProperty('cached_tokens');
    expect(noCacheUsage).not.toHaveProperty('prompt_tokens_details');
  });

  it('keeps systemInstruction and tool prefixes deterministic for Gemini implicit prompt caching', () => {
    const tools = [
      {
        type: 'function',
        function: {
          name: 'read_file',
          description: 'Read a file from disk',
          parameters: {
            type: 'object',
            properties: { path: { type: 'string' } },
            required: ['path'],
          },
        },
      },
      {
        type: 'function',
        function: {
          name: 'search_text',
          description: 'Search text across files',
          parameters: {
            type: 'object',
            properties: { query: { type: 'string' } },
            required: ['query'],
          },
        },
      },
    ];
    const reqA = openAiChatBodyToGeminiGenerateContent(
      {
        model: 'gemini-2.5-flash',
        messages: [
          { role: 'system', content: 'Rule A: stay concise.' },
          { role: 'developer', content: 'Rule B: return exact JSON.' },
          { role: 'user', content: 'First question' },
        ],
        tools,
      },
      { model: 'gemini-2.5-flash' },
    );
    const reqB = openAiChatBodyToGeminiGenerateContent(
      {
        model: 'gemini-2.5-flash',
        messages: [
          { role: 'system', content: 'Rule A: stay concise.' },
          { role: 'developer', content: 'Rule B: return exact JSON.' },
          { role: 'user', content: 'Second question' },
        ],
        tools,
      },
      { model: 'gemini-2.5-flash' },
    );
    expect(JSON.stringify(reqA.systemInstruction)).toBe(JSON.stringify(reqB.systemInstruction));
    expect(JSON.stringify(reqA.tools)).toBe(JSON.stringify(reqB.tools));
    expect(reqA.systemInstruction).toEqual({
      parts: [{ text: 'Rule A: stay concise.\n\nRule B: return exact JSON.' }],
    });
    expect((reqA.tools as any)?.[0]?.functionDeclarations?.map((d: any) => d.name)).toEqual([
      'read_file',
      'search_text',
    ]);
  });
});

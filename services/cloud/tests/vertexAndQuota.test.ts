import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  buildGeminiGenerateContentUrl,
  geminiGenerateContentToOpenAiJson,
  isVertexExpressKey,
  openAiChatBodyToGeminiGenerateContent,
} from '../src/vertexExpress.js';
import { geminiKeyPool, groqKeyPool } from '../src/keyPool.js';
import { transcribeAudioViaGemini } from '../src/voiceStt.js';
import {
  ProviderCircuitBreaker,
  dispatchMultiProviderChat,
  sanitizeProviderErrorText,
} from '../src/upstreamRouter.js';
import { createDatabase } from '../src/db.js';
import { buildCloudApp } from '../src/app.js';
import { recordDailyDeepDiveSeconds } from '../src/billing.js';

const FAKE_AIZA_KEY = 'AIzaSyFakeStudioKeyForUnitTestsOnly0001';
const FAKE_AQ_KEY_1 = 'AQ.FakeVertexExpressKeyForUnitTests0001';
const FAKE_AQ_KEY_2 = 'AQ.FakeVertexExpressKeyForUnitTests0002';

afterEach(() => {
  geminiKeyPool.reset();
  groqKeyPool.reset();
  delete process.env.JWT_SECRET;
  delete process.env.ADMIN_EMAILS;
  delete process.env.GEMINI_API_KEYS;
  delete process.env.GEMINI_API_KEY;
  delete process.env.GROQ_API_KEYS;
  delete process.env.GROQ_API_KEY;
  delete process.env.NVIDIA_NIM_API_KEY;
  delete process.env.CLOUD_REQUIRE_CLIENT_PROOF;
});

describe('Vertex AI Express (AQ.) hybrid Gemini adapter', () => {
  it('routes AQ. keys to Vertex AI Express v1 and AIza keys to AI Studio v1beta', () => {
    expect(isVertexExpressKey(FAKE_AQ_KEY_1)).toBe(true);
    expect(isVertexExpressKey(FAKE_AIZA_KEY)).toBe(false);

    expect(buildGeminiGenerateContentUrl('gemini-3.8-flash', FAKE_AQ_KEY_1)).toBe(
      'https://aiplatform.googleapis.com/v1/publishers/google/models/gemini-3.8-flash:generateContent',
    );
    expect(
      buildGeminiGenerateContentUrl('gemini-3.8-flash', FAKE_AQ_KEY_1, { stream: true }),
    ).toBe(
      'https://aiplatform.googleapis.com/v1/publishers/google/models/gemini-3.8-flash:streamGenerateContent?alt=sse',
    );
    expect(buildGeminiGenerateContentUrl('gemini-3.8-flash', FAKE_AIZA_KEY)).toBe(
      'https://generativelanguage.googleapis.com/v1beta/models/gemini-3.8-flash:generateContent',
    );
  });

  it('converts OpenAI chat/vision/tool bodies to Gemini payloads and back', () => {
    const req = openAiChatBodyToGeminiGenerateContent({
      temperature: 0.2,
      max_tokens: 512,
      tool_choice: 'auto',
      messages: [
        { role: 'system', content: 'Be precise.' },
        {
          role: 'user',
          content: [
            { type: 'text', text: 'What is on screen?' },
            { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,aGVsbG8=' } },
          ],
        },
        {
          role: 'assistant',
          content: '',
          tool_calls: [
            {
              id: 'call_abc',
              type: 'function',
              function: { name: 'click_target', arguments: '{"x":500,"y":300}' },
            },
          ],
        },
        {
          role: 'tool',
          tool_call_id: 'call_abc',
          content: '{"ok":true}',
        },
      ],
      tools: [
        {
          type: 'function',
          function: {
            name: 'click_target',
            description: 'Click screen point',
            parameters: {
              $schema: 'http://json-schema.org/draft-07/schema#',
              type: 'object',
              additionalProperties: false,
              properties: {
                kind: { const: 'left', default: 'left' },
                x: { type: 'number' },
                y: { type: 'number' },
              },
            },
          },
        },
      ],
    }) as any;

    expect(req.systemInstruction.parts[0].text).toBe('Be precise.');
    expect(req.contents[0].role).toBe('user');
    expect(req.contents[0].parts[1].inlineData).toEqual({
      mimeType: 'image/jpeg',
      data: 'aGVsbG8=',
    });
    expect(req.contents[1].role).toBe('model');
    expect(req.contents[1].parts[0].functionCall).toEqual({
      name: 'click_target',
      args: { x: 500, y: 300 },
    });
    expect(req.contents[2].role).toBe('user');
    expect(req.contents[2].parts[0].functionResponse).toEqual({
      name: 'click_target',
      response: { ok: true },
    });
    expect(req.tools[0].functionDeclarations[0].parameters.$schema).toBeUndefined();
    expect(req.tools[0].functionDeclarations[0].parameters.additionalProperties).toBeUndefined();
    expect(req.tools[0].functionDeclarations[0].parameters.properties.kind).toEqual({
      enum: ['left'],
    });
    expect(req.generationConfig).toEqual({ temperature: 0.2, maxOutputTokens: 512 });

    const back = geminiGenerateContentToOpenAiJson(
      {
        candidates: [
          {
            finishReason: 'STOP',
            content: {
              parts: [
                { thought: true, text: 'Internal thought' },
                { text: 'Clicked!' },
                { functionCall: { name: 'click_target', args: { x: 10, y: 20 } } },
              ],
            },
          },
        ],
        usageMetadata: { promptTokenCount: 11, candidatesTokenCount: 7, totalTokenCount: 18 },
      },
      'gemini-2.5-flash',
    ) as any;

    expect(back.choices[0].finish_reason).toBe('tool_calls');
    expect(back.choices[0].message.content).toBe('Clicked!');
    expect(back.choices[0].message.reasoning_content).toBe('Internal thought');
    expect(back.choices[0].message.tool_calls[0].function.name).toBe('click_target');
    expect(back.usage).toEqual({ prompt_tokens: 11, completion_tokens: 7, total_tokens: 18 });
  });

  it('redacts AQ. keys and aiplatform.googleapis.com URLs in errors', () => {
    const out = sanitizeProviderErrorText(
      `POST https://aiplatform.googleapis.com/v1/test failed with key ${FAKE_AQ_KEY_1}`,
    );
    expect(out).not.toContain(FAKE_AQ_KEY_1);
    expect(out).not.toContain('aiplatform.googleapis.com');
    expect(out).toContain('[redacted]');
  });

  it('rotates mixed [AIza, AQ] keys on STT with 429 rotation and 404 Vertex fallback model', async () => {
    const calls: Array<{ url: string; key: string | null }> = [];
    const fetchFn = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const u = String(url);
      const headers = new Headers(init?.headers);
      const key = headers.get('x-goog-api-key');
      calls.push({ url: u, key });

      if (key === FAKE_AIZA_KEY) {
        return Response.json({ error: { message: 'Quota exceeded' } }, { status: 429 });
      }
      if (u.includes('/gemini-3.8-flash:')) {
        return Response.json({ error: { message: 'Model not found' } }, { status: 404 });
      }
      if (u.includes('aiplatform.googleapis.com') && u.includes('/gemini-3.5-flash-lite:')) {
        return Response.json({
          candidates: [{ content: { parts: [{ text: 'Robloxni och' }] } }],
        });
      }
      return Response.json({ error: { message: 'unexpected' } }, { status: 500 });
    });

    const out = await transcribeAudioViaGemini({
      audioBase64: Buffer.from('fake-wav').toString('base64'),
      format: 'wav',
      hintLang: 'uz',
      fetchFn: fetchFn as any,
      env: { GEMINI_API_KEYS: `${FAKE_AIZA_KEY},${FAKE_AQ_KEY_1}` },
    });

    expect(out.result).toEqual({
      text: 'Robloxni och',
      model: 'gemini-3.5-flash-lite',
      provider: 'gemini-audio',
    });
    expect(calls[0]).toEqual({
      url: 'https://generativelanguage.googleapis.com/v1beta/models/gemini-3.8-flash:generateContent',
      key: FAKE_AIZA_KEY,
    });
    expect(calls[1]).toEqual({
      url: 'https://aiplatform.googleapis.com/v1/publishers/google/models/gemini-3.8-flash:generateContent',
      key: FAKE_AQ_KEY_1,
    });
    expect(calls[2]).toEqual({
      url: 'https://aiplatform.googleapis.com/v1/publishers/google/models/gemini-3.5-flash-lite:generateContent',
      key: FAKE_AQ_KEY_1,
    });
  });

  it('dispatches DeepDive via gemini_free for both AQ. Vertex JSON/SSE and 429 key rotation', async () => {
    const breaker = new ProviderCircuitBreaker();
    const seen: string[] = [];

    const streamResp = [
      'data: {"candidates":[{"content":{"parts":[{"text":"Salom "}]},"finishReason":null}]}\n\n',
      'data: {"candidates":[{"content":{"parts":[{"text":"dunyo!"}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":5,"candidatesTokenCount":3,"totalTokenCount":8}}\n\n',
    ].join('');

    const fetchFn = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const u = String(url);
      const headers = new Headers(init?.headers);
      const key = headers.get('x-goog-api-key');
      seen.push(`${key}@${u}`);
      if (key === FAKE_AQ_KEY_1) {
        return Response.json({ error: { message: 'rate limited' } }, { status: 429 });
      }
      if (u.includes('aiplatform.googleapis.com') && u.includes('streamGenerateContent?alt=sse')) {
        return new Response(streamResp, {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream' },
        });
      }
      return Response.json({
        candidates: [
          {
            finishReason: 'STOP',
            content: { parts: [{ text: 'Vertex JSON OK' }] },
          },
        ],
      });
    });

    const limited = await dispatchMultiProviderChat({
      fetchFn: fetchFn as any,
      body: {
        deepdive: true,
        stream: true,
        messages: [{ role: 'user', content: 'Salom' }],
      },
      requestedModel: 'skydive-auto',
      effectiveEffort: 'off',
      hasImages: false,
      breaker,
      env: { GEMINI_API_KEYS: `${FAKE_AQ_KEY_1},${FAKE_AQ_KEY_2}` },
      routingConfig: {
        mode: 'auto',
        pinned_provider: null,
        provider_order: ['gemini_free'],
        disabled_providers: [],
        global_model_override: null,
        model_overrides: {},
        updated_by: null,
        updated_at: null,
      },
    });

    expect(limited.upstreamResp?.status).toBe(429);
    expect(seen).toHaveLength(1);
    expect(seen[0]).toContain(FAKE_AQ_KEY_1);

    // Independent, single-account success fixture. A failed request must
    // never implicitly submit the same input to the other account.
    const sseRes = await dispatchMultiProviderChat({
      fetchFn: fetchFn as typeof fetch,
      body: {deepdive:true, stream:true, messages:[{role:'user', content:'Salom'}]},
      requestedModel:'skydive-auto', effectiveEffort:'off', hasImages:false,
      breaker: new ProviderCircuitBreaker(),
      env: { GEMINI_API_KEYS: FAKE_AQ_KEY_2 },
    });
    expect(sseRes.provider).toBe('gemini_free');
    expect(sseRes.upstreamResp?.ok).toBe(true);
    const sseText = await sseRes.upstreamResp!.text();
    expect(sseText).toContain('"content":"Salom "');
    expect(sseText).toContain('"content":"dunyo!"');
    expect(sseText).toContain('data: [DONE]');
    expect(seen[0]).toContain(FAKE_AQ_KEY_1);
    expect(seen[1]).toContain(FAKE_AQ_KEY_2);

    const jsonRes = await dispatchMultiProviderChat({
      fetchFn: fetchFn as any,
      body: {
        deepdive: true,
        stream: false,
        messages: [
          {
            role: 'user',
            content: [
              { type: 'text', text: 'Look' },
              { type: 'image_url', image_url: { url: 'data:image/png;base64,aGVsbG8=' } },
            ],
          },
        ],
      },
      requestedModel: 'skydive-auto',
      effectiveEffort: 'off',
      hasImages: true,
      breaker: new ProviderCircuitBreaker(),
      env: { GEMINI_API_KEYS: FAKE_AQ_KEY_2 },
      routingConfig: {
        mode: 'auto',
        pinned_provider: null,
        provider_order: ['gemini_free'],
        disabled_providers: [],
        global_model_override: null,
        model_overrides: {},
        updated_by: null,
        updated_at: null,
      },
    });

    expect(jsonRes.provider).toBe('gemini_free');
    const jsonBody = (await jsonRes.upstreamResp!.json()) as any;
    expect(jsonBody.choices[0].message.content).toBe('Vertex JSON OK');
  });
});

describe('Free tier 10 min/day DeepDive quota enforcement', () => {
  it('enforces 600s/day on Basic DeepDive chat, STT, and heartbeat while leaving regular chat and Admin unlimited', async () => {
    process.env.JWT_SECRET = 'test-jwt-secret-deepdive-quota-012345';
    process.env.ADMIN_EMAILS = 'admin@example.com';
    process.env.CLOUD_REQUIRE_CLIENT_PROOF = 'false';
    process.env.GEMINI_API_KEYS = FAKE_AQ_KEY_1;

    const db = await createDatabase();
    const fetchFn = vi.fn(async () =>
      Response.json({
        candidates: [{ finishReason: 'STOP', content: { parts: [{ text: 'OK' }] } }],
        usageMetadata: { promptTokenCount: 4, candidatesTokenCount: 2, totalTokenCount: 6 },
      }),
    );

    const app = await buildCloudApp(db, {
      fetchFn: fetchFn as any,
      verifyGoogleToken: async ({ id_token }) => {
        if (id_token === 'admin_tok') {
          return { sub: 'g_admin', email: 'admin@example.com', name: 'Admin' };
        }
        return { sub: 'g_free', email: 'free@example.com', name: 'Free User' };
      },
    });

    try {
      const freeLogin = await app.inject({
        method: 'POST',
        url: '/v1/auth/google',
        payload: { id_token: 'free_tok' },
      });
      expect(freeLogin.statusCode).toBe(200);
      const freeData = freeLogin.json();
      const freeToken = freeData.access_token as string;
      const freeUserId = freeData.user.id as string;
      expect(freeData.account.daily_deepdive_minutes_limit).toBe(10);
      expect(freeData.account.daily_deepdive_seconds_limit).toBe(600);
      expect(freeData.account.deepdive_seconds_used_today).toBe(0);

      const adminLogin = await app.inject({
        method: 'POST',
        url: '/v1/auth/google',
        payload: { id_token: 'admin_tok' },
      });
      const adminToken = adminLogin.json().access_token as string;
      const adminUserId = adminLogin.json().user.id as string;
      expect(adminLogin.json().account.daily_deepdive_minutes_limit).toBeNull();

      // Heartbeat increments active DeepDive seconds cleanly.
      const hb = await app.inject({
        method: 'POST',
        url: '/v1/deepdive/usage',
        headers: { Authorization: `Bearer ${freeToken}` },
        payload: { seconds: 60 },
      });
      expect(hb.statusCode).toBe(200);
      expect(hb.json().deepdive_seconds_used_today).toBe(60);
      expect(hb.json().limit_reached).toBe(false);

      // Push free user to exact 600s (10 minutes).
      for (let i = 0; i < 9; i++) {
        await recordDailyDeepDiveSeconds(db, freeUserId, { explicitSeconds: 60 });
      }
      for (let i = 0; i < 11; i++) {
        await recordDailyDeepDiveSeconds(db, adminUserId, { explicitSeconds: 60 });
      }

      const ddChatBlocked = await app.inject({
        method: 'POST',
        url: '/v1/ai/chat/completions',
        headers: { Authorization: `Bearer ${freeToken}` },
        payload: {
          model: 'skydive-auto',
          deepdive: true,
          stream: false,
          messages: [{ role: 'user', content: 'Open Roblox' }],
        },
      });
      expect(ddChatBlocked.statusCode).toBe(429);
      expect(ddChatBlocked.json().code).toBe('deepdive_quota_exceeded');

      const ddVoiceBlocked = await app.inject({
        method: 'POST',
        url: '/v1/voice/transcribe',
        headers: { Authorization: `Bearer ${freeToken}` },
        payload: {
          audio_base64: Buffer.from('fake-audio').toString('base64'),
          format: 'wav',
          deepdive: true,
        },
      });
      expect(ddVoiceBlocked.statusCode).toBe(429);
      expect(ddVoiceBlocked.json().code).toBe('deepdive_quota_exceeded');

      // Normal non-DeepDive chat still succeeds on Free user.
      const normalChatOk = await app.inject({
        method: 'POST',
        url: '/v1/ai/chat/completions',
        headers: { Authorization: `Bearer ${freeToken}` },
        payload: {
          model: 'gemini-4-neon',
          deepdive: false,
          stream: false,
          messages: [{ role: 'user', content: 'Hello' }],
        },
      });
      expect(normalChatOk.statusCode).toBe(200);

      // Admin stays unlimited past 10 min/day.
      const adminDdOk = await app.inject({
        method: 'POST',
        url: '/v1/ai/chat/completions',
        headers: { Authorization: `Bearer ${adminToken}` },
        payload: {
          model: 'skydive-auto',
          deepdive: true,
          stream: false,
          messages: [{ role: 'user', content: 'Open Roblox' }],
        },
      });
      expect(adminDdOk.statusCode).toBe(200);
    } finally {
      await app.close();
      await db.close();
    }
  });
});

import { Writable } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createDatabase } from '../src/db.js';
import { buildCloudApp } from '../src/app.js';
import { buildSignedProofHeaders } from '../src/clientProof.js';
import {
  ProviderCircuitBreaker,
  dispatchMultiProviderChat,
} from '../src/upstreamRouter.js';
import { buildNimUpstreamPayload } from '../src/nim.js';
import { geminiKeyPool, groqKeyPool } from '../src/keyPool.js';
import {
  isLikelyWhisperHallucination,
  normalizeUzbekTranscript,
  transcribeAudioViaCloudflare,
  transcribeAudioViaGemini,
  transcribeAudioViaGroq,
} from '../src/voiceStt.js';

function proofHeaders(
  session: { access_token: string; device_id: string; client_binding_secret: string },
  method: string,
  path: string,
  payload?: any,
  extra: Record<string, string> = {},
) {
  return {
    ...buildSignedProofHeaders({
      accessToken: session.access_token,
      deviceId: session.device_id,
      secret: session.client_binding_secret,
      method,
      path,
      body: payload ?? null,
    }),
    ...extra,
  };
}

function makeFakeOggOpus(frames: number): Buffer {
  // Minimal OggS pages with single 20ms Opus frame per page matching opusSeconds().
  const pages: Buffer[] = [];
  for (let p = 0; p < frames + 2; p++) {
    const body =
      p === 0
        ? Buffer.from('OpusHead' + '\x01\x01\x00\x00\x80\xbb\x00\x00\x00\x00\x00', 'binary')
        : p === 1
          ? Buffer.from('OpusTags' + '\x00\x00\x00\x00\x00\x00\x00\x00', 'binary')
          : Buffer.from([0xf8, 0x01, 0x02, 0x03]); // config 31 (20ms), code 0 (1 frame)
    const hdr = Buffer.alloc(28);
    hdr.write('OggS', 0, 'ascii');
    hdr[4] = 0;
    hdr.writeUInt32LE(p, 18);
    hdr[26] = 1;
    hdr[27] = body.length;
    pages.push(Buffer.concat([hdr, body]));
  }
  return Buffer.concat(pages);
}

afterEach(() => {
  geminiKeyPool.reset();
  groqKeyPool.reset();
  delete process.env.JWT_SECRET;
  delete process.env.ADMIN_EMAILS;
  delete process.env.NVIDIA_NIM_API_KEY;
  delete process.env.NVIDIA_NIM_API_KEYS;
  delete process.env.GEMINI_API_KEY;
  delete process.env.GEMINI_API_KEYS;
  delete process.env.GROQ_API_KEY;
  delete process.env.GROQ_API_KEYS;
  delete process.env.OPENROUTER_API_KEY;
  delete process.env.CLOUDFLARE_ACCOUNT_ID;
  delete process.env.CLOUDFLARE_API_TOKEN;
  delete process.env.CLOUD_REQUIRE_CLIENT_PROOF;
});

describe('v1.7.0 cloud router, observability, and STT regressions', () => {
  it('ignores non-JSON SSE keepalive lines in checkFirstOutput without triggering false failover', async () => {
    const enc = new TextEncoder();
    let calls = 0;
    const res = await dispatchMultiProviderChat({
      env: { NVIDIA_NIM_API_KEY: 'nvapi-keepalive-1', OPENCODE_API_KEY: 'oc-unused' },
      breaker: new ProviderCircuitBreaker(),
      requestedModel: 'gemini-4-neon',
      effectiveEffort: 'low',
      hasImages: false,
      body: { stream: true, messages: [{ role: 'user', content: 'ping' }] },
      fetchFn: async () => {
        calls += 1;
        const stream = new ReadableStream<Uint8Array>({
          start(c) {
            c.enqueue(enc.encode('data: keepalive\n\n'));
            c.enqueue(enc.encode(': ping comment\n\n'));
            c.enqueue(enc.encode('data: {"choices":[{"delta":{"content":"pong"}}]}\n\n'));
            c.enqueue(enc.encode('data: [DONE]\n\n'));
            c.close();
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream' },
        });
      },
    });
    expect(calls).toBe(1);
    expect(res.failoverCount).toBe(0);
    expect(res.provider).toBe('nvidia_nim');
    expect(await res.upstreamResp?.text()).toContain('"content":"pong"');
  });

  it('rebuilds Vertex native thinkingConfig per fallback model so Gemini 2.5 gets thinkingBudget', async () => {
    const seen: Array<{ url: string; thinkingConfig: any }> = [];
    const res = await dispatchMultiProviderChat({
      env: { GEMINI_API_KEYS: 'AQ.VertexFallbackUnitTestKey0001' },
      breaker: new ProviderCircuitBreaker(),
      requestedModel: 'gemini-4-neon',
      effectiveEffort: 'medium',
      hasImages: false,
      body: { stream: false, messages: [{ role: 'user', content: 'hi' }] },
      fetchFn: async (url, init) => {
        const u = String(url);
        const body = JSON.parse(String(init?.body || '{}'));
        seen.push({ url: u, thinkingConfig: body?.generationConfig?.thinkingConfig });
        if (u.includes('gemini-3.')) {
          return new Response('model not found', { status: 404 });
        }
        return Response.json({
          candidates: [{ finishReason: 'STOP', content: { parts: [{ text: '2.5 ok' }] } }],
        });
      },
    });

    expect(res.upstreamResp?.ok).toBe(true);
    expect(res.upstreamModel).toBe('gemini-2.5-flash');
    const call3 = seen.find((c) => c.url.includes('gemini-3.8-flash'));
    const call25 = seen.find((c) => c.url.includes('gemini-2.5-flash'));
    expect(call3?.thinkingConfig).toEqual({ thinkingLevel: 'MEDIUM' });
    expect(call25?.thinkingConfig).toEqual({ thinkingBudget: 8192 });
    expect(call25?.thinkingConfig).not.toHaveProperty('thinkingLevel');

    // Also verify effort='off' on gemini-2.5-flash-lite emits thinkingBudget: 0 (not thinkingLevel)
    seen.length = 0;
    const liteRes = await dispatchMultiProviderChat({
      env: { GEMINI_API_KEYS: 'AQ.VertexFallbackUnitTestKey0002' },
      breaker: new ProviderCircuitBreaker(),
      requestedModel: 'gemini-4-neon',
      effectiveEffort: 'off',
      hasImages: false,
      body: { stream: false, messages: [{ role: 'user', content: 'hi' }] },
      fetchFn: async (url, init) => {
        const u = String(url);
        const body = JSON.parse(String(init?.body || '{}'));
        seen.push({ url: u, thinkingConfig: body?.generationConfig?.thinkingConfig });
        if (u.includes('gemini-2.5-flash-lite')) {
          return Response.json({
            candidates: [{ finishReason: 'STOP', content: { parts: [{ text: '2.5 lite ok' }] } }],
          });
        }
        return new Response('not found', { status: 404 });
      },
    });
    expect(liteRes.upstreamResp?.ok).toBe(true);
    expect(seen.at(-1)?.thinkingConfig).toEqual({ thinkingBudget: 0 });
  });

  it('trips ProviderCircuitBreaker on 2 consecutive 504/5xx/404 failures and clears consecutiveFailures on reset()', () => {
    const breaker = new ProviderCircuitBreaker();
    const now = 1_750_000_000_000;

    // 504 trips on 2nd consecutive failure
    breaker.recordFailure('nvidia_nim', 504, 'gateway timeout', now);
    expect(breaker.isOpen('nvidia_nim', now)).toBe(false);
    breaker.recordFailure('nvidia_nim', 504, 'gateway timeout', now + 100);
    expect(breaker.isOpen('nvidia_nim', now + 100)).toBe(true);

    // reset() must clear consecutiveFailures so 1 failure afterward does NOT re-trip
    breaker.reset('nvidia_nim');
    expect(breaker.isOpen('nvidia_nim', now + 200)).toBe(false);
    breaker.recordFailure('nvidia_nim', 503, 'transient', now + 300);
    expect(breaker.isOpen('nvidia_nim', now + 300)).toBe(false);

    // 404 also trips on 2nd consecutive failure
    breaker.reset('gemini_free');
    breaker.recordFailure('gemini_free', 404, 'missing', now);
    expect(breaker.isOpen('gemini_free', now)).toBe(false);
    breaker.recordFailure('gemini_free', 404, 'missing', now + 50);
    expect(breaker.isOpen('gemini_free', now + 50)).toBe(true);

    // Global reset clears all providers' consecutiveFailures
    breaker.reset();
    breaker.recordFailure('gemini_free', 500, 'single blip', now + 100);
    expect(breaker.isOpen('gemini_free', now + 100)).toBe(false);
  });

  it('breaks to the next provider after 1 timed-out or network-failed key instead of burning all keys', async () => {
    const hosts: string[] = [];
    const res = await dispatchMultiProviderChat({
      env: {
        NVIDIA_NIM_API_KEYS: 'nvapi-k1,nvapi-k2,nvapi-k3',
        GROQ_API_KEY: 'gsk-backup',
      },
      breaker: new ProviderCircuitBreaker(),
      requestedModel: 'gemini-4-neon',
      effectiveEffort: 'low',
      hasImages: false,
      firstOutputTimeoutMs: 40,
      body: { stream: false, messages: [{ role: 'user', content: 'hi' }] },
      fetchFn: async (url, init) => {
        const host = new URL(String(url)).host;
        hosts.push(host);
        if (host.includes('nvidia')) {
          return await new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
          });
        }
        return Response.json({
          choices: [{ message: { role: 'assistant', content: 'backup ok' }, finish_reason: 'stop' }],
        });
      },
    });
    expect(res.provider).toBe('groq_free');
    expect(hosts.filter((h) => h.includes('nvidia'))).toHaveLength(1);

    // Network error also breaks after 1 failed key
    hosts.length = 0;
    const resNet = await dispatchMultiProviderChat({
      env: {
        NVIDIA_NIM_API_KEYS: 'nvapi-n1,nvapi-n2,nvapi-n3',
        GROQ_API_KEY: 'gsk-backup-2',
      },
      breaker: new ProviderCircuitBreaker(),
      requestedModel: 'gemini-4-neon',
      effectiveEffort: 'low',
      hasImages: false,
      body: { stream: false, messages: [{ role: 'user', content: 'hi' }] },
      fetchFn: async (url) => {
        const host = new URL(String(url)).host;
        hosts.push(host);
        if (host.includes('nvidia')) {
          throw new TypeError('fetch failed');
        }
        return Response.json({
          choices: [{ message: { role: 'assistant', content: 'net backup ok' }, finish_reason: 'stop' }],
        });
      },
    });
    expect(resNet.provider).toBe('groq_free');
    expect(hosts.filter((h) => h.includes('nvidia'))).toHaveLength(1);
  });

  it('uses 0.4 default omitted temperature for deterministic coding/tool calling', () => {
    const payload = buildNimUpstreamPayload(
      { model: 'gemini-4-neon', messages: [{ role: 'user', content: 'fix bug' }] },
      'qwen/qwen4-35b-a3b',
      'medium',
    );
    expect(payload.temperature).toBe(0.4);
  });

  it('emits failover/provider/model/correlation headers on 502 + 2xx, records failed & interrupted SSE audits, redacts logs, and serves scoped GET /v1/diagnostics/traces', async () => {
    process.env.JWT_SECRET = 'test-v17-traces-secret-0123456789';
    process.env.ADMIN_EMAILS = 'admin@example.com';
    process.env.NVIDIA_NIM_API_KEY = 'nvapi-v17-primary';
    process.env.GROQ_API_KEY = 'gsk-v17-backup';
    process.env.OPENROUTER_API_KEY = 'sk-or-v17-tts';

    const logLines: string[] = [];
    const loggerStream = new Writable({
      write(chunk, _enc, cb) {
        logLines.push(chunk.toString('utf8'));
        cb();
      },
    });

    let mode: 'fail502' | 'ok' | 'interrupt_sse' = 'fail502';
    const db = await createDatabase();
    const app = await buildCloudApp(db, {
      loggerStream,
      verifyGoogleToken: async ({ id_token }) =>
        id_token === 'admin'
          ? { email: 'admin@example.com', name: 'Admin' }
          : { email: 'alice@example.com', name: 'Alice' },
      fetchFn: async (url) => {
        const u = String(url);
        if (u.includes('openrouter.ai/api/v1/audio/speech')) {
          return new Response(Buffer.from([1, 2, 3, 4]), {
            status: 200,
            headers: { 'Content-Type': 'audio/mpeg' },
          });
        }
        if (mode === 'fail502') {
          return new Response(JSON.stringify({ error: 'upstream exploded' }), { status: 502 });
        }
        if (mode === 'interrupt_sse') {
          const enc = new TextEncoder();
          const stream = new ReadableStream<Uint8Array>({
            start(c) {
              c.enqueue(enc.encode('data: {"choices":[{"delta":{"content":"partial"}}]}\n\n'));
            },
            pull() {
              throw new Error('upstream tcp reset');
            },
          });
          return new Response(stream, {
            status: 200,
            headers: { 'Content-Type': 'text/event-stream' },
          });
        }
        return Response.json({
          choices: [{ message: { role: 'assistant', content: 'ok reply' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
        });
      },
    });

    try {
      const alice = (
        await app.inject({ method: 'POST', url: '/v1/auth/google', payload: { id_token: 'alice' } })
      ).json();
      const admin = (
        await app.inject({ method: 'POST', url: '/v1/auth/google', payload: { id_token: 'admin' } })
      ).json();

      // Empty DB returns real empty array (never synthetic data)
      const emptyTraces = await app.inject({
        method: 'GET',
        url: '/v1/diagnostics/traces',
        headers: { Authorization: `Bearer ${alice.access_token}` },
      });
      expect(emptyTraces.statusCode).toBe(200);
      expect(emptyTraces.json()).toEqual({ ok: true, traces: [] });

      // 502 failure emits headers AND writes failed cloud_chat_audit trace row
      const failPayload = {
        model: 'gemini-4-neon',
        stream: false,
        messages: [{ role: 'user', content: 'secret prompt text' }],
      };
      const failRes = await app.inject({
        method: 'POST',
        url: '/v1/ai/chat/completions',
        headers: proofHeaders(alice, 'POST', '/v1/ai/chat/completions', failPayload, {
          'x-correlation-id': 'trc-fail-502',
        }),
        payload: failPayload,
      });
      expect(failRes.statusCode).toBe(502);
      expect(failRes.headers['x-correlation-id']).toBe('trc-fail-502');
      expect(failRes.headers['x-studio-failover-count']).toBeTruthy();
      expect(Number(failRes.headers['x-studio-failover-count'])).toBeGreaterThanOrEqual(1);
      expect(failRes.headers['x-studio-provider']).toBeTruthy();
      expect(failRes.headers['x-studio-model']).toBeTruthy();

      // Non-deepdive 2xx also emits X-Studio-Provider / X-Studio-Model / X-Studio-Failover-Count / X-Correlation-Id
      mode = 'ok';
      const okPayload = {
        model: 'gemini-4-neon',
        deepdive: false,
        stream: false,
        messages: [{ role: 'user', content: 'hello' }],
      };
      const okAdminRes = await app.inject({
        method: 'POST',
        url: '/v1/ai/chat/completions',
        headers: proofHeaders(admin, 'POST', '/v1/ai/chat/completions', okPayload, {
          'x-correlation-id': 'trc-admin-ok',
        }),
        payload: okPayload,
      });
      expect(okAdminRes.statusCode).toBe(200);
      expect(okAdminRes.headers['x-correlation-id']).toBe('trc-admin-ok');
      expect(okAdminRes.headers['x-studio-provider']).toBeTruthy();
      expect(okAdminRes.headers['x-studio-model']).toBeTruthy();
      expect(okAdminRes.headers['x-studio-failover-count']).toBeDefined();

      // Interrupted SSE stream MUST NOT be marked completed
      mode = 'interrupt_sse';
      const ssePayload = {
        model: 'gemini-4-neon',
        stream: true,
        messages: [{ role: 'user', content: 'stream drop' }],
      };
      const sseRes = await app.inject({
        method: 'POST',
        url: '/v1/ai/chat/completions',
        headers: proofHeaders(alice, 'POST', '/v1/ai/chat/completions', ssePayload, {
          'x-correlation-id': 'trc-sse-drop',
        }),
        payload: ssePayload,
      });
      expect(sseRes.headers['x-correlation-id']).toBe('trc-sse-drop');

      // TTS echoes correlation ID
      const ttsPayload = { input: 'hello world', response_format: 'mp3' };
      const ttsRes = await app.inject({
        method: 'POST',
        url: '/v1/voice/tts',
        headers: proofHeaders(alice, 'POST', '/v1/voice/tts', ttsPayload, {
          'x-correlation-id': 'trc-tts-1',
        }),
        payload: ttsPayload,
      });
      expect(ttsRes.statusCode).toBe(200);
      expect(ttsRes.headers['x-correlation-id']).toBe('trc-tts-1');

      // Alice sees ONLY own traces (not admin's), redacted (no user_message/user_email/assistant_response)
      const aliceTraces = await app.inject({
        method: 'GET',
        url: '/v1/diagnostics/traces',
        headers: { Authorization: `Bearer ${alice.access_token}` },
      });
      expect(aliceTraces.statusCode).toBe(200);
      const aliceRows = aliceTraces.json().traces as any[];
      expect(aliceRows.map((r) => r.trace_id)).toEqual(expect.arrayContaining(['trc-fail-502', 'trc-sse-drop']));
      expect(aliceRows.some((r) => r.trace_id === 'trc-admin-ok')).toBe(false);
      expect(aliceRows.find((r) => r.trace_id === 'trc-fail-502')).toMatchObject({
        status: 'failed',
        error_code: 'provider_unavailable',
      });
      expect(aliceRows.find((r) => r.trace_id === 'trc-sse-drop')?.status).not.toBe('completed');
      expect(aliceRows.find((r) => r.trace_id === 'trc-sse-drop')?.status).toBe('interrupted');
      expect(JSON.stringify(aliceRows)).not.toContain('secret prompt text');
      expect(JSON.stringify(aliceRows)).not.toContain('alice@example.com');

      // Admin sees all traces including alice's and filters by trace_id / stage / min_ms / limit
      const adminTraces = await app.inject({
        method: 'GET',
        url: '/v1/diagnostics/traces?limit=10',
        headers: { Authorization: `Bearer ${admin.access_token}` },
      });
      expect(adminTraces.json().traces.map((r: any) => r.trace_id)).toEqual(
        expect.arrayContaining(['trc-fail-502', 'trc-sse-drop', 'trc-admin-ok']),
      );
      const filtered = await app.inject({
        method: 'GET',
        url: '/v1/diagnostics/traces?trace_id=trc-admin-ok&stage=total&min_ms=0&limit=1',
        headers: { Authorization: `Bearer ${admin.access_token}` },
      });
      expect(filtered.json().traces).toHaveLength(1);
      expect(filtered.json().traces[0].trace_id).toBe('trc-admin-ok');

      // Verify structured JSON logging never leaks secrets or raw headers
      const combinedLogs = logLines.join('');
      expect(combinedLogs).not.toContain(alice.access_token);
      expect(combinedLogs).not.toContain('secret prompt text');
      expect(combinedLogs).toContain('"trace_id":"trc-fail-502"');
      // Verify redact config directly redacts sensitive fields when logged
      app.log.info({
        req: { headers: { authorization: 'Bearer SUPER_SECRET_TOK', 'x-studio-proof': 'PROOF_SECRET' } },
        nested: { api_key: 'KEY_SECRET', audio_base64: 'AUDIO_SECRET', messages: ['MSG_SECRET'] },
      });
      const afterRedact = logLines.join('');
      expect(afterRedact).not.toContain('SUPER_SECRET_TOK');
      expect(afterRedact).not.toContain('PROOF_SECRET');
      expect(afterRedact).not.toContain('KEY_SECRET');
      expect(afterRedact).not.toContain('AUDIO_SECRET');
      expect(afterRedact).not.toContain('MSG_SECRET');
      expect(afterRedact).toContain('[REDACTED]');
    } finally {
      await app.close();
      await db.close();
    }
  });

  it('does not lock Groq or Cloudflare Whisper to uz for multilingual spoken_languages and uses autoDeepDiveClause in Gemini', async () => {
    geminiKeyPool.reset();
    groqKeyPool.reset();
    let geminiPrompt = '';
    let groqLang: FormDataEntryValue | null = 'UNSET';
    let cfBody: any = null;

    const out = await transcribeAudioViaCloudflare({
      deepdive: true,
      audioBase64: Buffer.from('fake-wav').toString('base64'),
      format: 'wav',
      hintLang: 'uz',
      spokenLanguages: ['uz', 'en'],
      env: {
        GEMINI_API_KEY: 'AIzaMultiLangKey000123456',
        GROQ_API_KEY: 'gsk_multi_lang_0001',
        CLOUDFLARE_ACCOUNT_ID: 'acc_ml',
        CLOUDFLARE_API_TOKEN: 'cf_ml',
      },
      fetchFn: async (url, init) => {
        const u = String(url);
        if (u.includes('googleapis.com')) {
          const parsed = JSON.parse(String(init?.body || '{}'));
          geminiPrompt = String(parsed.contents?.[0]?.parts?.[0]?.text || '');
          return new Response('unavailable', { status: 503 });
        }
        if (u.includes('api.groq.com')) {
          groqLang = (init?.body as FormData).get('language');
          return new Response('unavailable', { status: 503 });
        }
        cfBody = JSON.parse(String(init?.body || '{}'));
        return Response.json({ result: { text: 'Open Chrome iltimos' } });
      },
    });

    expect(out.result?.text).toBe('Open Chrome iltimos');
    expect(geminiPrompt).toContain('Auto-detect Uzbek');
    expect(groqLang).toBeNull();
    expect(cfBody).not.toHaveProperty('language');
  });

  it('normalizes non-DeepDive Uzbek transcripts including Turkish o/u umlauts and gates hallucination guard on duration/format', async () => {
    expect(normalizeUzbekTranscript('gözəl söz üç gün, потом ok', 'uz')).toBe("go'zəl so'z uch gun, потом ok");
    expect(normalizeUzbekTranscript('Gözəl Üç', 'auto')).toBe("Go'zəl Uch");
    expect(normalizeUzbekTranscript('gözəl üç', 'en')).toBe('gözəl üç');

    // Non-DeepDive Groq normalizes Uzbek transcript
    groqKeyPool.reset();
    const groqOut = await transcribeAudioViaGroq({
      deepdive: false,
      audioBase64: Buffer.from('wav-bytes').toString('base64'),
      format: 'wav',
      hintLang: 'uz',
      env: { GROQ_API_KEY: 'gsk_norm_nd' },
      fetchFn: async () => Response.json({ text: 'söz üç' }),
    });
    expect(groqOut.result?.text).toBe("so'z uch");

    // Opus duration-based hallucination guard (12KB ogg ~= 4s >= 3s => NOT hallucination)
    expect(isLikelyWhisperHallucination('Thank you.', 12_000, { format: 'ogg' })).toBe(false);
    expect(isLikelyWhisperHallucination('Thank you.', 2_000, { format: 'ogg' })).toBe(true);
    const validOpus5s = makeFakeOggOpus(250); // 250 * 20ms = 5s even though tiny byte count
    expect(validOpus5s.byteLength).toBeLessThan(10_000);
    geminiKeyPool.reset();
    const opusRes = await transcribeAudioViaGemini({
      deepdive: true,
      audioBase64: validOpus5s.toString('base64'),
      format: 'ogg',
      hintLang: 'auto',
      env: { GEMINI_API_KEY: 'AIzaOpusGuardKey000123' },
      fetchFn: async () =>
        Response.json({ candidates: [{ content: { parts: [{ text: 'Thank you.' }] } }] }),
    });
    expect(opusRes.result?.text).toBe('Thank you.');

    // Verify Gemini DeepDive STT timeout was raised to 5500ms
    const timeoutSpy = vi.spyOn(AbortSignal, 'timeout');
    try {
      geminiKeyPool.reset();
      await transcribeAudioViaGemini({
        deepdive: true,
        deadline: Date.now() + 20_000,
        audioBase64: Buffer.from('wav').toString('base64'),
        format: 'wav',
        hintLang: 'uz',
        env: { GEMINI_API_KEY: 'AIzaTimeoutCheck000123' },
        fetchFn: async () =>
          Response.json({ candidates: [{ content: { parts: [{ text: 'Salom' }] } }] }),
      });
      expect(timeoutSpy).toHaveBeenCalledWith(5500);
    } finally {
      timeoutSpy.mockRestore();
    }
  });

  it('skips input_audio STT providers for ogg/webm and caps non-DeepDive cascade to 25s', async () => {
    process.env.OPENROUTER_API_KEY = 'sk-or-skip-test';
    process.env.NVIDIA_NIM_API_KEY = 'nvapi-skip-test';
    const hitUrls: string[] = [];
    const timeoutSpy = vi.spyOn(AbortSignal, 'timeout');

    const db = await createDatabase();
    const app = await buildCloudApp(db, {
      verifyGoogleToken: async () => ({ email: 'voice@example.com', name: 'Voice' }),
      fetchFn: async (url) => {
        hitUrls.push(String(url));
        return Response.json({
          choices: [{ message: { content: 'wav ok' } }],
          usage: { total_tokens: 10 },
        });
      },
    });

    try {
      const login = (
        await app.inject({ method: 'POST', url: '/v1/auth/google', payload: { id_token: 'tok' } })
      ).json();

      for (const fmt of ['ogg', 'webm']) {
        hitUrls.length = 0;
        const p = { audio_base64: Buffer.from('audio').toString('base64'), format: fmt };
        const res = await app.inject({
          method: 'POST',
          url: '/v1/voice/transcribe',
          headers: proofHeaders(login, 'POST', '/v1/voice/transcribe', p, {
            'x-correlation-id': `trc-stt-${fmt}`,
          }),
          payload: p,
        });
        expect(res.statusCode).toBe(502);
        expect(res.headers['x-correlation-id']).toBe(`trc-stt-${fmt}`);
        expect(hitUrls).toEqual([]);
      }

      // WAV still hits OpenRouter with timeout capped <= 25_000 ms (never 45_000 ms)
      timeoutSpy.mockClear();
      const wavPayload = { audio_base64: Buffer.from('wav').toString('base64'), format: 'wav' };
      const wavRes = await app.inject({
        method: 'POST',
        url: '/v1/voice/transcribe',
        headers: proofHeaders(login, 'POST', '/v1/voice/transcribe', wavPayload),
        payload: wavPayload,
      });
      expect(wavRes.statusCode).toBe(200);
      expect(wavRes.headers['x-correlation-id']).toMatch(/^trc_/);
      const timeouts = timeoutSpy.mock.calls.map((c) => c[0]);
      expect(timeouts.length).toBeGreaterThanOrEqual(1);
      for (const ms of timeouts) {
        expect(ms).toBeLessThanOrEqual(25_000);
      }
    } finally {
      timeoutSpy.mockRestore();
      await app.close();
      await db.close();
    }
  });
});

import crypto from 'node:crypto';
import { describe, expect, it, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import Stripe from 'stripe';
import { createDatabase, shouldUsePostgresSsl, type DbAdapter } from '../src/db.js';
import { buildCloudApp, hasImageUrlParts, resolveNimFallbackModels, resolveNimUpstreamModel } from '../src/app.js';
import {
  STUDIO_MODEL_SPECS,
  buildNimUpstreamPayload,
  NIM_FAILOVER_CHAIN,
  NIM_VISION_CAPABLE_MODELS,
  NIM_VISION_FAILOVER_CHAIN,
  UPSTREAM_MODEL_MAX_OUTPUT,
  LOW_LATENCY_REASONING_MODELS,
  GLM_OR_NEMOTRON_TEMPLATE_MODELS,
} from '../src/nim.js';
import {
  CloudRunManager,
  assertSafePublicUrl,
  buildRealUnifiedDiff,
  compactCloudMessages,
  detectMultilingualGibberish,
  extractTextualToolCallsAndSanitize,
  runCloudWorkspaceVerify,
  sanitizeCloudRelativePath,
} from '../src/cloudRuns.js';
import {
  ImageGenApiError,
  generateImagesViaApi,
} from '../src/imageGen.js';
import {
  QUOTA_PLANS,
  applyStripeWebhookEvent,
  getAccountQuotaStatus,
  recordDailyTokens,
  reserveCreditsForRun,
} from '../src/billing.js';
import {
  computePkceChallenge,
  isAdminEmail,
  signAccessToken,
  verifyAccessToken,
  verifyGoogleToken,
} from '../src/auth.js';
import { buildSignedProofHeaders, issueDeviceProof } from '../src/clientProof.js';
import {
  AdminRoutingStore,
  ProviderCircuitBreaker,
  OPENCODE_MODEL_MAP,
  OPENCODE_VISION_MODELS,
  computeBackoffDelayMs,
  dispatchMultiProviderChat,
  getProviderModelCatalog,
  parseRetryAfterMs,
} from '../src/upstreamRouter.js';
import { claimScheduleSlot } from '../src/worker.js';

function proofHeaders(
  session: { access_token: string; device_id: string; client_binding_secret: string },
  method: string,
  path: string,
  payload?: any,
) {
  return buildSignedProofHeaders({
    accessToken: session.access_token,
    deviceId: session.device_id,
    secret: session.client_binding_secret,
    method,
    path,
    body: payload ?? null,
  });
}

describe('Cloud API: Auth, Tenant Isolation, Stripe Billing & Durable Scheduler', () => {
  let db: DbAdapter;
  let app: Awaited<ReturnType<typeof buildCloudApp>>;
  let tokenA = '';
  let tokenB = '';
  let userAId = '';
  let userBId = '';

  beforeAll(async () => {
    process.env.STRIPE_WEBHOOK_SECRET = 'whsec_test_secret_123';
    db = await createDatabase();
    app = await buildCloudApp(db);

    // Register User A via PKCE
    const verA = 'verifier-user-a-super-long-string-12345';
    const authA = await app.inject({
      method: 'POST',
      url: '/v1/auth/pkce/authorize',
      payload: {
        email: 'alice@example.uz',
        code_challenge: computePkceChallenge(verA),
        redirect_uri: 'http://127.0.0.1:43111/cb',
      },
    });
    const aJson = authA.json();
    userAId = aJson.user_id;
    const tokA = await app.inject({
      method: 'POST',
      url: '/v1/auth/pkce/token',
      payload: { code: aJson.code, code_verifier: verA },
    });
    tokenA = tokA.json().access_token;

    // Register User B via PKCE
    const verB = 'verifier-user-b-super-long-string-67890';
    const authB = await app.inject({
      method: 'POST',
      url: '/v1/auth/pkce/authorize',
      payload: {
        email: 'bob@example.uz',
        code_challenge: computePkceChallenge(verB),
        redirect_uri: 'http://127.0.0.1:43111/cb',
      },
    });
    const bJson = authB.json();
    userBId = bJson.user_id;
    const tokB = await app.inject({
      method: 'POST',
      url: '/v1/auth/pkce/token',
      payload: { code: bJson.code, code_verifier: verB },
    });
    tokenB = tokB.json().access_token;
  });

  afterAll(async () => {
    await app.close();
    await db.close();
  });

  it('distinguishes /healthz and /readyz and enforces entitled models', async () => {
    const h = await app.inject({ method: 'GET', url: '/healthz' });
    expect(h.statusCode).toBe(200);
    expect(h.json().version).toBe('1.7.8');
    const r = await app.inject({ method: 'GET', url: '/readyz' });
    expect(r.statusCode).toBe(200);

    // Free user cannot force-select a Studio-only model by raw model_id
    const deniedRun = await app.inject({
      method: 'POST',
      url: '/v1/runs',
      headers: { authorization: `Bearer ${tokenA}` },
      payload: { idempotency_key: 'idem-deny-1', model_id: 'anthropic/claude-sonnet-4', max_cost_cents: 10 },
    });
    expect(deniedRun.statusCode).toBe(403);
  });

  it('prevents cross-account Stripe takeover, duplicate webhooks, and out-of-order downgrade', async () => {
    // 1. User A completes checkout via signed Stripe webhook
    const evCheckout = {
      id: 'evt_checkout_1',
      type: 'checkout.session.completed',
      created: 2000,
      data: {
        object: {
          customer: 'cus_alice_1',
          subscription: 'sub_alice_1',
          metadata: { user_id: userAId, plan_code: 'studio' },
        },
      },
    };
    const stripe = new Stripe('sk_test_dummy', { apiVersion: '2025-02-24.acacia' as any });
    const raw1 = JSON.stringify(evCheckout);
    const sig1 = stripe.webhooks.generateTestHeaderString({
      payload: raw1,
      secret: process.env.STRIPE_WEBHOOK_SECRET!,
    });
    const wh1 = await app.inject({
      method: 'POST',
      url: '/v1/billing/webhook',
      headers: { 'stripe-signature': sig1, 'content-type': 'application/json' },
      payload: raw1,
    });
    expect(wh1.statusCode).toBe(200);
    expect(wh1.json().processed).toBe(true);

    // Duplicate delivery of the exact same webhook event is ignored
    const whDup = await app.inject({
      method: 'POST',
      url: '/v1/billing/webhook',
      headers: { 'stripe-signature': sig1, 'content-type': 'application/json' },
      payload: raw1,
    });
    expect(whDup.json().processed).toBe(false);
    expect(whDup.json().reason).toBe('duplicate_event_ignored');

    // Out-of-order older event (created: 1500 < 2000) trying to mark canceled must NOT downgrade User A
    await applyStripeWebhookEvent(db, {
      id: 'evt_old_cancel',
      type: 'customer.subscription.deleted',
      created: 1500,
      data: { object: { id: 'sub_alice_1', customer: 'cus_alice_1', metadata: { plan_code: 'studio' } } },
    });

    const portalA = await app.inject({
      method: 'POST',
      url: '/v1/billing/portal',
      headers: { authorization: `Bearer ${tokenA}` },
    });
    expect(portalA.json().entitlement.plan_code).toBe('studio');

    // User B tries to claim User A's stripe_customer_id -> rejected!
    const hijack = await applyStripeWebhookEvent(db, {
      id: 'evt_hijack_b',
      type: 'checkout.session.completed',
      created: 2500,
      data: {
        object: {
          customer: 'cus_alice_1',
          subscription: 'sub_hijack',
          metadata: { user_id: userBId, plan_code: 'studio' },
        },
      },
    });
    expect(hijack.processed).toBe(false);
    expect(hijack.reason).toBe('customer_belongs_to_another_account');

    // Subscription lifecycle transitions: cancel_at_period_end -> past_due -> canceled -> resubscribe active
    for (const [idx, st] of ['cancel_at_period_end', 'past_due', 'canceled', 'active'].entries()) {
      await applyStripeWebhookEvent(db, {
        id: `evt_lifecycle_${idx}`,
        type: st === 'canceled' ? 'customer.subscription.deleted' : 'customer.subscription.updated',
        created: 3000 + idx * 10,
        data: {
          object: {
            id: 'sub_alice_1',
            customer: 'cus_alice_1',
            status: st === 'cancel_at_period_end' ? 'active' : st,
            cancel_at_period_end: st === 'cancel_at_period_end',
            metadata: { plan_code: 'studio' },
          },
        },
      });
    }
    const portalAfterResub = await app.inject({
      method: 'POST',
      url: '/v1/billing/portal',
      headers: { authorization: `Bearer ${tokenA}` },
    });
    expect(portalAfterResub.json().entitlement.plan_code).toBe('studio');

    // Invalid PKCE verifier fails cleanly with 401
    const badPkce = await app.inject({
      method: 'POST',
      url: '/v1/auth/pkce/token',
      payload: { code: 'nonexistent_code', code_verifier: 'wrong' },
    });
    expect(badPkce.statusCode).toBe(401);

    // Exhausted sandbox quota returns 402
    await db.query('UPDATE entitlements SET sandbox_minutes_remaining = 0 WHERE user_id = $1', [userBId]);
    const envBlocked = await app.inject({
      method: 'POST',
      url: '/v1/environments',
      headers: { authorization: `Bearer ${tokenB}` },
      payload: { repo_url: 'https://github.com/qosimovaumida345-ux/GeminiBots', commit_sha: 'main' },
    });
    expect(envBlocked.statusCode).toBe(402);
  });

  it('prevents two concurrent runs from double-spending remaining credits', async () => {
    // User B starts with 200 cents (free plan); reserve 150 twice in parallel -> only ONE succeeds!
    const [r1, r2] = await Promise.all([
      reserveCreditsForRun(db, userBId, 'run_p1', 150),
      reserveCreditsForRun(db, userBId, 'run_p2', 150),
    ]);
    expect([r1, r2].filter(Boolean).length).toBe(1);
  });

  it('isolates SSE events and schedules across tenants and deduplicates concurrent worker slots', async () => {
    const createdRun = await app.inject({
      method: 'POST',
      url: '/v1/runs',
      headers: { authorization: `Bearer ${tokenA}` },
      payload: { idempotency_key: 'idem-run-a-1', model_id: 'google/gemini-2.5-flash', max_cost_cents: 10 },
    });
    expect(createdRun.statusCode).toBe(201);
    const runId = createdRun.json().run.id;

    // User B cannot access User A's SSE events
    const hijackSse = await app.inject({
      method: 'GET',
      url: `/v1/runs/${runId}/events`,
      headers: { authorization: `Bearer ${tokenB}` },
    });
    expect(hijackSse.statusCode).toBe(404);

    // Concurrent scheduler claim on same slot produces exactly 1 job_attempt
    const schRes = await app.inject({
      method: 'POST',
      url: '/v1/schedules',
      headers: { authorization: `Bearer ${tokenA}` },
      payload: {
        name: 'Daily Audit',
        cron_expr: '0 9 * * 1-5',
        timezone: 'Asia/Tashkent',
        next_slot_utc: '2026-11-29T04:00:00.000Z',
      },
    });
    const schId = schRes.json().id;
    const [c1, c2] = await Promise.all([
      claimScheduleSlot(db, schId, userAId, '2026-11-29T04:00:00.000Z', 'worker-1', false),
      claimScheduleSlot(db, schId, userAId, '2026-11-29T04:00:00.000Z', 'worker-2', false),
    ]);
    expect([c1.claimed, c2.claimed].filter(Boolean).length).toBe(1);
  });
});

describe('Cloud Proxy: Google Auth, Admin Unlimited, UZS Quota Tiers, AI/Voice Proxy & Activation Codes', () => {
  const prevEnv = { ...process.env };

  afterEach(() => {
    process.env = { ...prevEnv };
  });

  beforeEach(() => {
    process.env.JWT_SECRET = 'test-cloud-jwt-secret-xyz';
    process.env.NVIDIA_NIM_API_KEY = 'nvapi-test-key-123';
    process.env.OPENROUTER_API_KEY = 'sk-or-test-key-456';
    process.env.ADMIN_EMAILS = 'qosimovaumida345@gmail.com';
    delete process.env.GOOGLE_CLIENT_ID;
  });

  it('handles JWT malformed JSON safely, Render SSL detection, admin emails, and Google token verification', async () => {
    // Malformed JSON payload inside an otherwise validly signed JWT must return null (not throw)
    const secret = process.env.JWT_SECRET!;
    const h = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
    const p = Buffer.from('{not-valid-json').toString('base64url');
    const sig = crypto.createHmac('sha256', secret).update(`${h}.${p}`).digest('base64url');
    expect(verifyAccessToken(`${h}.${p}.${sig}`)).toBeNull();

    // SSL helper checks
    expect(shouldUsePostgresSsl('postgres://user:pass@dpg-123.oregon-postgres.render.com/db', {})).toBe(true);
    expect(shouldUsePostgresSsl('postgres://user:pass@localhost:5432/db?sslmode=require', {})).toBe(true);
    expect(shouldUsePostgresSsl('postgres://user:pass@dpg-123-a/db', { RENDER: 'true' })).toBe(true);
    expect(shouldUsePostgresSsl('postgres://user:pass@localhost:5432/db', {})).toBe(false);
    expect(shouldUsePostgresSsl('postgres://user:pass@dpg-123.render.com/db?sslmode=disable', { RENDER: 'true' })).toBe(false);

    // Admin check
    expect(isAdminEmail('  QOSIMOVAUMIDA345@GMAIL.COM  ')).toBe(true);
    expect(isAdminEmail('regular@gmail.com')).toBe(false);

    // Google id_token + access_token verification via mock fetchFn
    process.env.GOOGLE_CLIENT_ID = 'google-client-id-123';
    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes('tokeninfo?id_token=good_id')) {
        return new Response(
          JSON.stringify({
            email: 'DevUser@Gmail.com',
            name: 'Dev User',
            email_verified: true,
            aud: 'google-client-id-123',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.includes('tokeninfo?id_token=wrong_aud')) {
        return new Response(
          JSON.stringify({
            email: 'DevUser@Gmail.com',
            email_verified: true,
            aud: 'other-client-id',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.includes('userinfo')) {
        return new Response(
          JSON.stringify({ email: 'voice@gmail.com', name: 'Voice User', email_verified: true }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response(JSON.stringify({ error: 'invalid_token' }), { status: 401 });
    };

    await expect(verifyGoogleToken({ id_token: 'good_id' }, mockFetch)).resolves.toEqual({
      email: 'devuser@gmail.com',
      name: 'Dev User',
    });
    await expect(verifyGoogleToken({ id_token: 'wrong_aud' }, mockFetch)).rejects.toThrow(/audience/i);
    await expect(verifyGoogleToken({ access_token: 'good_acc' }, mockFetch)).resolves.toEqual({
      email: 'voice@gmail.com',
      name: 'Voice User',
    });
    await expect(verifyGoogleToken({ id_token: 'bad' }, mockFetch)).rejects.toThrow();
  });

  it('authenticates via /v1/auth/google, enforces Basic 5M/day 429 limit, and grants Admin unlimited quota', async () => {
    const db = await createDatabase();
    const upstreamCalls: Array<{ url: string; body: any }> = [];

    const app = await buildCloudApp(db, {
      verifyGoogleToken: async ({ id_token, access_token }) => {
        if (id_token === 'admin-google-token') {
          return { email: 'QosimovaUmida345@gmail.com', name: 'Umida Admin' };
        }
        if (access_token === 'user-google-token') {
          return { email: 'Student@Gmail.com', name: 'Student User' };
        }
        throw new Error('Invalid Google credentials');
      },
      fetchFn: async (input, init) => {
        const url = String(input);
        const body = init?.body ? JSON.parse(String(init.body)) : null;
        upstreamCalls.push({ url, body });

        if (url.includes('integrate.api.nvidia.com/v1/chat/completions')) {
          if (body?.stream) {
            const encoder = new TextEncoder();
            const stream = new ReadableStream({
              start(controller) {
                controller.enqueue(
                  encoder.encode(
                    'data: {"id":"1","choices":[{"delta":{"content":"Salom "}}]}\n\n',
                  ),
                );
                controller.enqueue(
                  encoder.encode(
                    'data: {"id":"1","choices":[{"delta":{"content":"dunyo!"}}],"usage":{"prompt_tokens":100,"completion_tokens":20,"total_tokens":120}}\n\n',
                  ),
                );
                controller.enqueue(encoder.encode('data: [DONE]\n\n'));
                controller.close();
              },
            });
            return new Response(stream, {
              status: 200,
              headers: { 'Content-Type': 'text/event-stream; charset=utf-8' },
            });
          }
          return new Response(
            JSON.stringify({
              id: 'chat-1',
              choices: [{ message: { role: 'assistant', content: 'OK' } }],
              usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }

        return new Response(JSON.stringify({ error: 'unexpected url' }), { status: 500 });
      },
    });

    try {
      // Invalid Google token -> 401
      const badLogin = await app.inject({
        method: 'POST',
        url: '/v1/auth/google',
        payload: { id_token: 'fake-token' },
      });
      expect(badLogin.statusCode).toBe(401);

      // Admin Google sign-in
      const adminLogin = await app.inject({
        method: 'POST',
        url: '/v1/auth/google',
        payload: { id_token: 'admin-google-token' },
      });
      expect(adminLogin.statusCode).toBe(200);
      const adminJson = adminLogin.json();
      expect(adminJson.user.email).toBe('qosimovaumida345@gmail.com');
      expect(adminJson.user.is_admin).toBe(true);
      expect(adminJson.account.is_unlimited).toBe(true);
      expect(adminJson.account.daily_token_limit).toBeNull();
      expect(adminJson.account.percent_used).toBe(0);

      // Admin still passes even after > 5M tokens recorded
      await recordDailyTokens(db, adminJson.user.id, 6_500_000);
      const adminQuota = await app.inject({
        method: 'GET',
        url: '/v1/account/quota',
        headers: { authorization: `Bearer ${adminJson.access_token}` },
      });
      expect(adminQuota.statusCode).toBe(200);
      expect(adminQuota.json().is_unlimited).toBe(true);
      expect(adminQuota.json().percent_used).toBe(0);
      expect(adminQuota.json().tokens_used_today).toBe(6_500_000);

      const adminChatPayload = {
        model: 'gemini-4-ultra',
        messages: [{ role: 'user', content: 'Hello admin' }],
        stream: false,
      };
      const adminChat = await app.inject({
        method: 'POST',
        url: '/v1/ai/chat/completions',
        headers: proofHeaders(adminJson, 'POST', '/v1/ai/chat/completions', adminChatPayload),
        payload: adminChatPayload,
      });
      expect(adminChat.statusCode).toBe(200);
      expect(upstreamCalls[0].body.model).toBe('z-ai/glm-5.3-flash');
      expect(upstreamCalls[0].body.reasoning_effort).toBe('low');
      expect(upstreamCalls[0].body.max_tokens).toBe(16_384);

      // Regular student sign-in (Basic: 5M tokens/day)
      const userLogin = await app.inject({
        method: 'POST',
        url: '/v1/auth/google',
        payload: { access_token: 'user-google-token' },
      });
      expect(userLogin.statusCode).toBe(200);
      const userJson = userLogin.json();
      expect(userJson.user.email).toBe('student@gmail.com');
      expect(userJson.user.is_admin).toBe(false);
      expect(userJson.account.plan_code).toBe('basic');
      expect(userJson.account.daily_token_limit).toBe(QUOTA_PLANS.basic.dailyTokenLimit);

      // Stream completion relays SSE & records explicit usage.total_tokens (120)
      const streamPayload = {
        model: 'gemini-4-neon',
        messages: [{ role: 'user', content: 'Say hi' }],
        stream: true,
      };
      const streamResp = await app.inject({
        method: 'POST',
        url: '/v1/ai/chat/completions',
        headers: proofHeaders(userJson, 'POST', '/v1/ai/chat/completions', streamPayload),
        payload: streamPayload,
      });
      expect(streamResp.statusCode).toBe(200);
      expect(streamResp.headers['content-type']).toContain('text/event-stream');
      expect(streamResp.body).toContain('Salom ');
      expect(streamResp.body).toContain('dunyo!');
      expect(upstreamCalls[1].body.model).toBe('qwen/qwen4-35b-a3b');
      expect(upstreamCalls[1].body.chat_template_kwargs).toEqual({
        enable_thinking: true,
        clear_thinking: false,
      });
      expect(upstreamCalls[1].body.stream_options).toEqual({ include_usage: true });

      const quotaAfterStream = await app.inject({
        method: 'GET',
        url: '/v1/account/quota',
        headers: { authorization: `Bearer ${userJson.access_token}` },
      });
      expect(quotaAfterStream.json().tokens_used_today).toBe(120);

      // Verify Hydrogen (Nemotron 3 Nano Omni) low vs high chat_template_kwargs & reasoning_effort
      const hydroLowPayload = {
        model: 'gemini-4-hydrogen',
        reasoning_effort: 'low',
        messages: [{ role: 'user', content: 'Click start' }],
        stream: false,
      };
      const hydroLowResp = await app.inject({
        method: 'POST',
        url: '/v1/ai/chat/completions',
        headers: proofHeaders(adminJson, 'POST', '/v1/ai/chat/completions', hydroLowPayload),
        payload: hydroLowPayload,
      });
      expect(hydroLowResp.statusCode).toBe(200);
      expect(upstreamCalls[2].body.model).toBe('qwen/qwen4-35b-a3b');
      expect(upstreamCalls[2].body.reasoning_effort).toBe('low');
      expect(upstreamCalls[2].body.chat_template_kwargs).toEqual({
        enable_thinking: true,
        clear_thinking: false,
      });

      const hydroHighPayload = {
        model: 'gemini-4-hydrogen',
        reasoning_effort: 'high',
        messages: [{ role: 'user', content: 'Plan carefully' }],
        stream: false,
      };
      const hydroHighResp = await app.inject({
        method: 'POST',
        url: '/v1/ai/chat/completions',
        headers: proofHeaders(adminJson, 'POST', '/v1/ai/chat/completions', hydroHighPayload),
        payload: hydroHighPayload,
      });
      expect(hydroHighResp.statusCode).toBe(200);
      expect(upstreamCalls[3].body.reasoning_effort).toBe('high');
      expect(upstreamCalls[3].body.max_tokens).toBe(16_384);
      expect(upstreamCalls[3].body.chat_template_kwargs).toEqual({
        enable_thinking: true,
        clear_thinking: false,
      });

      const claudeMaxPayload = {
        model: 'claude-opus-5-5',
        reasoning_effort: 'max',
        messages: [{ role: 'user', content: 'Architect solution' }],
        stream: false,
      };
      const claudeMaxResp = await app.inject({
        method: 'POST',
        url: '/v1/ai/chat/completions',
        headers: proofHeaders(adminJson, 'POST', '/v1/ai/chat/completions', claudeMaxPayload),
        payload: claudeMaxPayload,
      });
      expect(claudeMaxResp.statusCode).toBe(200);
      expect(upstreamCalls[4].body.model).toBe('nvidia/nemotron-3.5-super-vl-120b-a12b');
      expect(upstreamCalls[4].body.reasoning_effort).toBe('high');
      expect(upstreamCalls[4].body.max_tokens).toBe(32_768);

      const claudeOffPayload = {
        model: 'claude-fable-5-2',
        reasoning_effort: 'off',
        messages: [{ role: 'user', content: 'Instant reply' }],
        stream: false,
      };
      const claudeOffResp = await app.inject({
        method: 'POST',
        url: '/v1/ai/chat/completions',
        headers: proofHeaders(adminJson, 'POST', '/v1/ai/chat/completions', claudeOffPayload),
        payload: claudeOffPayload,
      });
      expect(claudeOffResp.statusCode).toBe(200);
      expect(upstreamCalls[5].body.model).toBe('nvidia/nemotron-3.5-super-vl-120b-a12b');
      expect(upstreamCalls[5].body.reasoning_effort).toBeUndefined();
      expect(upstreamCalls[5].body.max_tokens).toBe(32_768);
      expect(upstreamCalls[5].body.chat_template_kwargs).toEqual({
        enable_thinking: false,
        clear_thinking: true,
      });

      const modelsCatalogResp = await app.inject({
        method: 'GET',
        url: '/v1/ai/models',
      });
      expect(modelsCatalogResp.statusCode).toBe(200);
      const catalogData = modelsCatalogResp.json().data;
      expect(catalogData.some((m: any) => m.id === 'gemini-4-kripton' && m.name === 'Gemini 4 Kripton' && m.brand === 'gemini' && m.max_output_tokens === 65536 && m.supports_vision === false)).toBe(true);
      expect(catalogData.some((m: any) => m.id === 'gemini-4-carbon' && m.brand === 'gemini' && m.supports_vision === true)).toBe(true);
      expect(catalogData.some((m: any) => m.id === 'claude-opus-5-5' && m.brand === 'claude' && m.supported_reasoning_efforts.includes('max') && m.supports_vision === true)).toBe(true);
      expect(catalogData.some((m: any) => m.id === 'claude-fable-5-2' && m.brand === 'claude' && m.supports_vision === true)).toBe(true);

      // Exhaust Basic 5M/day cap -> 429 quota_exceeded across chat, TTS, and STT
      await recordDailyTokens(db, userJson.user.id, 5_000_000);
      const blockedChatPayload = {
        model: 'gemini-4-carbon',
        reasoning_effort: 'high',
        messages: [{ role: 'user', content: 'Should fail' }],
      };
      const blockedChat = await app.inject({
        method: 'POST',
        url: '/v1/ai/chat/completions',
        headers: proofHeaders(userJson, 'POST', '/v1/ai/chat/completions', blockedChatPayload),
        payload: blockedChatPayload,
      });
      expect(blockedChat.statusCode).toBe(429);
      expect(blockedChat.json().code).toBe('quota_exceeded');
      expect(blockedChat.json().quota.percent_used).toBe(100);

      const blockedTtsPayload = { input: 'Should fail TTS' };
      const blockedTts = await app.inject({
        method: 'POST',
        url: '/v1/voice/tts',
        headers: proofHeaders(userJson, 'POST', '/v1/voice/tts', blockedTtsPayload),
        payload: blockedTtsPayload,
      });
      expect(blockedTts.statusCode).toBe(429);
      expect(blockedTts.json().code).toBe('quota_exceeded');

      const blockedSttPayload = { audio_base64: 'UklGRg==' };
      const blockedStt = await app.inject({
        method: 'POST',
        url: '/v1/voice/transcribe',
        headers: proofHeaders(userJson, 'POST', '/v1/voice/transcribe', blockedSttPayload),
        payload: blockedSttPayload,
      });
      expect(blockedStt.statusCode).toBe(429);
      expect(blockedStt.json().code).toBe('quota_exceeded');

      // Refresh token from /v1/auth/google works via /v1/auth/pkce/token rotation
      const rotated = await app.inject({
        method: 'POST',
        url: '/v1/auth/pkce/token',
        payload: { refresh_token: userJson.refresh_token },
      });
      expect(rotated.statusCode).toBe(200);
      expect(rotated.json().access_token).toBeTruthy();
      expect(rotated.json().refresh_token).not.toBe(userJson.refresh_token);

      // Legacy 'free' plan row resolves seamlessly to Basic (5M/day)
      await db.query(`UPDATE entitlements SET plan_code = 'free' WHERE user_id = $1`, [userJson.user.id]);
      const legacyQuota = await getAccountQuotaStatus(db, userJson.user.id);
      expect(legacyQuota.plan_code).toBe('basic');
      expect(legacyQuota.daily_token_limit).toBe(5_000_000);
    } finally {
      await app.close();
      await db.close();
    }
  });

  it('handles split SSE chunks, >1MiB vision chat payloads, and 503 when upstream API keys are missing', async () => {
    const db = await createDatabase();
    const app = await buildCloudApp(db, {
      verifyGoogleToken: async () => ({ email: 'streamuser@gmail.com', name: 'Stream User' }),
      fetchFn: async () => {
        const encoder = new TextEncoder();
        const part1 = 'data: {"id":"1","choices":[{"delta":{"content":"Hel';
        const part2 = 'lo"}}]}\n\ndata: {"choices":[],"usage":{"total_tokens":321}}\n\ndata: [DONE]\n\n';
        const stream = new ReadableStream({
          start(controller) {
            controller.enqueue(encoder.encode(part1));
            controller.enqueue(encoder.encode(part2));
            controller.close();
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream' },
        });
      },
    });

    try {
      const login = (
        await app.inject({ method: 'POST', url: '/v1/auth/google', payload: { id_token: 'ok' } })
      ).json();
      const token = login.access_token;

      // Split SSE chunk across reads + >1.5 MiB vision payload
      const bigVisionUrl = `data:image/png;base64,${'B'.repeat(1_600_000)}`;
      const visionPayload = {
        model: 'gemini-4-hydrogen',
        stream: true,
        messages: [
          {
            role: 'user',
            content: [
              { type: 'text', text: 'Inspect screenshot' },
              { type: 'image_url', image_url: { url: bigVisionUrl } },
            ],
          },
        ],
      };
      const visionStreamRes = await app.inject({
        method: 'POST',
        url: '/v1/ai/chat/completions',
        headers: proofHeaders(login, 'POST', '/v1/ai/chat/completions', visionPayload),
        payload: visionPayload,
      });
      expect(visionStreamRes.statusCode).toBe(200);
      const q = await getAccountQuotaStatus(db, login.user.id);
      expect(q.tokens_used_today).toBe(321);

      // Missing keys return 503 cleanly without recording tokens
      for (const k of Object.keys(process.env)) {
        if (/^(?:NVIDIA_NIM_API_KEY|GEMINI_API_KEY|GOOGLE_API_KEY|GROQ_API_KEY)(?:S|_\d+)?$/.test(k)) {
          delete process.env[k];
        }
      }
      delete process.env.ZAI_API_KEY;
      delete process.env.OPENCODE_API_KEY;
      delete process.env.CLOUDFLARE_ACCOUNT_ID;
      delete process.env.CLOUDFLARE_API_TOKEN;
      delete process.env.OPENROUTER_API_KEY;
      const missingNimPayload = { model: 'gemini-4-ultra', messages: [{ role: 'user', content: 'hi' }] };
      const missingNim = await app.inject({
        method: 'POST',
        url: '/v1/ai/chat/completions',
        headers: proofHeaders(login, 'POST', '/v1/ai/chat/completions', missingNimPayload),
        payload: missingNimPayload,
      });
      expect(missingNim.statusCode).toBe(503);

      const missingOrPayload = { input: 'hi' };
      const missingOr = await app.inject({
        method: 'POST',
        url: '/v1/voice/tts',
        headers: proofHeaders(login, 'POST', '/v1/voice/tts', missingOrPayload),
        payload: missingOrPayload,
      });
      expect(missingOr.statusCode).toBe(503);

      const missingSttPayload = { audio_base64: 'UklGRg==' };
      const missingStt = await app.inject({
        method: 'POST',
        url: '/v1/voice/transcribe',
        headers: proofHeaders(login, 'POST', '/v1/voice/transcribe', missingSttPayload),
        payload: missingSttPayload,
      });
      expect(missingStt.statusCode).toBe(503);
    } finally {
      await app.close();
      await db.close();
    }
  });

  it('skips the NIM Omni STT fallback for ogg audio (wav/mp3 only) but still calls it for wav', async () => {
    const db = await createDatabase();
    for (const k of Object.keys(process.env)) {
      if (/^(?:GEMINI_API_KEY|GOOGLE_API_KEY|GROQ_API_KEY)(?:S|_\d+)?$/.test(k)) delete process.env[k];
    }
    delete process.env.CLOUDFLARE_ACCOUNT_ID;
    delete process.env.CLOUDFLARE_API_TOKEN;
    let nimCalls = 0;
    const app = await buildCloudApp(db, {
      verifyGoogleToken: async () => ({ email: 'oggvoice@gmail.com', name: 'Ogg Voice' }),
      fetchFn: async (input) => {
        const url = String(input);
        if (url === 'https://integrate.api.nvidia.com/v1/chat/completions') {
          nimCalls++;
          return Response.json({
            choices: [{ message: { content: 'Nim wav transcript' } }],
            usage: { total_tokens: 12 },
          });
        }
        return new Response('not found', { status: 404 });
      },
    });
    try {
      const login = (
        await app.inject({ method: 'POST', url: '/v1/auth/google', payload: { id_token: 'tok' } })
      ).json();
      const oggPayload = { audio_base64: 'T2dnUw==', format: 'ogg' };
      const oggRes = await app.inject({
        method: 'POST',
        url: '/v1/voice/transcribe',
        headers: proofHeaders(login, 'POST', '/v1/voice/transcribe', oggPayload),
        payload: oggPayload,
      });
      expect(oggRes.statusCode).toBe(502);
      expect(nimCalls).toBe(0);

      const wavPayload = { audio_base64: 'UklGRg==', format: 'wav' };
      const wavRes = await app.inject({
        method: 'POST',
        url: '/v1/voice/transcribe',
        headers: proofHeaders(login, 'POST', '/v1/voice/transcribe', wavPayload),
        payload: wavPayload,
      });
      expect(wavRes.statusCode).toBe(200);
      expect(wavRes.json().text).toBe('Nim wav transcript');
      expect(nimCalls).toBe(1);
    } finally {
      await app.close();
      await db.close();
    }
  });

  it('validates spoken_languages on /v1/voice/transcribe (accepts up to 3 valid codes, rejects invalid or >3 with 400)', async () => {
    const db = await createDatabase();
    for (const k of Object.keys(process.env)) {
      if (/^(?:GEMINI_API_KEY|GOOGLE_API_KEY|GROQ_API_KEY)(?:S|_\d+)?$/.test(k)) delete process.env[k];
    }
    delete process.env.CLOUDFLARE_ACCOUNT_ID;
    delete process.env.CLOUDFLARE_API_TOKEN;
    process.env.GEMINI_API_KEY = 'AIza' + 'spokenlang'.repeat(3);

    let seenGeminiPrompt = '';
    const app = await buildCloudApp(db, {
      verifyGoogleToken: async () => ({ email: 'spokenlang@gmail.com', name: 'Spoken Lang' }),
      fetchFn: async (input, init) => {
        const url = String(input);
        if (url.includes('googleapis')) {
          const body = JSON.parse(String(init?.body));
          seenGeminiPrompt = String(body.contents?.[0]?.parts?.[0]?.text ?? '');
          return Response.json({
            candidates: [{ content: { parts: [{ text: 'Salom' }] } }],
          });
        }
        return new Response('not found', { status: 404 });
      },
    });
    try {
      const login = (
        await app.inject({ method: 'POST', url: '/v1/auth/google', payload: { id_token: 'tok' } })
      ).json();

      const validPayload = {
        audio_base64: 'UklGRg==',
        format: 'wav',
        deepdive: true,
        spoken_languages: ['uz', 'en'],
      };
      const validRes = await app.inject({
        method: 'POST',
        url: '/v1/voice/transcribe',
        headers: proofHeaders(login, 'POST', '/v1/voice/transcribe', validPayload),
        payload: validPayload,
      });
      expect(validRes.statusCode).toBe(200);
      expect(validRes.json().text).toBe('Salom');
      expect(seenGeminiPrompt).toContain(
        'Usual spoken languages in priority order: Uzbek (Latin or Cyrillic), English.',
      );

      const invalidCodePayload = {
        audio_base64: 'UklGRg==',
        format: 'wav',
        spoken_languages: ['tr'],
      };
      const invalidCodeRes = await app.inject({
        method: 'POST',
        url: '/v1/voice/transcribe',
        headers: proofHeaders(login, 'POST', '/v1/voice/transcribe', invalidCodePayload),
        payload: invalidCodePayload,
      });
      expect(invalidCodeRes.statusCode).toBe(400);
      expect(invalidCodeRes.json().error).toBe('Invalid request payload');

      const tooManyPayload = {
        audio_base64: 'UklGRg==',
        format: 'wav',
        spoken_languages: ['uz', 'ru', 'en', 'uz'],
      };
      const tooManyRes = await app.inject({
        method: 'POST',
        url: '/v1/voice/transcribe',
        headers: proofHeaders(login, 'POST', '/v1/voice/transcribe', tooManyPayload),
        payload: tooManyPayload,
      });
      expect(tooManyRes.statusCode).toBe(400);
      expect(tooManyRes.json().error).toBe('Invalid request payload');
    } finally {
      await app.close();
      await db.close();
    }
  });

  it('estimates fallback SSE tokens when usage is omitted, resolves all Gemini 4 models, and handles voice TTS/STT + >1MiB bodies', async () => {
    const db = await createDatabase();
    let openrouterSttFailOnce = true;

    // Verify 1:1 parity with services/runtime/src/providers.rs GEMINI_4_ROUTES
    expect(resolveNimUpstreamModel('gemini-4-kripton')).toBe('z-ai/glm-5.3-flash');
    expect(resolveNimUpstreamModel('gemini-4-ultra')).toBe('z-ai/glm-5.3-flash');
    expect(resolveNimUpstreamModel('gemini-4-carbon')).toBe('qwen/qwen4-35b-a3b');
    expect(resolveNimUpstreamModel('gemini-4-neon')).toBe('qwen/qwen4-35b-a3b');
    expect(resolveNimUpstreamModel('gemini-4-argon')).toBe('qwen/qwen4-35b-a3b');
    expect(resolveNimUpstreamModel('skydive-auto')).toBe('qwen/qwen4-35b-a3b');
    expect(resolveNimUpstreamModel('skydive-auto', true)).toBe('nvidia/nemotron-3.5-super-vl-120b-a12b');
    expect(resolveNimUpstreamModel('gemini-4-hydrogen')).toBe('qwen/qwen4-35b-a3b');
    expect(resolveNimUpstreamModel('claude-opus-5-5')).toBe('nvidia/nemotron-3.5-super-vl-120b-a12b');
    expect(resolveNimUpstreamModel('claude-fable-5-2')).toBe('nvidia/nemotron-3.5-super-vl-120b-a12b');
    expect(resolveNimUpstreamModel('gemini-4-vision')).toBe('nvidia/nemotron-3.5-super-vl-120b-a12b');
    expect(resolveNimUpstreamModel('gemini-4-apex')).toBe('nvidia/nemotron-3.5-super-vl-120b-a12b');
    expect(resolveNimUpstreamModel('anthropic/claude-opus-5-5')).toBe('nvidia/nemotron-3.5-super-vl-120b-a12b');
    expect(resolveNimUpstreamModel('google/gemini-4-hydrogen')).toBe('qwen/qwen4-35b-a3b');
    expect(resolveNimUpstreamModel('google/gemini-4-vision')).toBe('nvidia/nemotron-3.5-super-vl-120b-a12b');
    expect(resolveNimUpstreamModel('custom/model-id')).toBe('custom/model-id');

    const app = await buildCloudApp(db, {
      verifyGoogleToken: async () => ({ email: 'voiceuser@gmail.com', name: 'Voice User' }),
      fetchFn: async (input, init) => {
        const url = String(input);
        const body = init?.body ? JSON.parse(String(init.body)) : null;

        if (url === 'https://integrate.api.nvidia.com/v1/chat/completions') {
          if (body?.model === 'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning') {
            expect(body.max_tokens).toBe(2048);
            return new Response(
              JSON.stringify({
                choices: [{ message: { content: '"Fallback transcript ok"' } }],
                usage: { total_tokens: 77 },
              }),
              { status: 200, headers: { 'Content-Type': 'application/json' } },
            );
          }

          // Stream WITHOUT usage object to test deterministic fallback estimation
          const encoder = new TextEncoder();
          const stream = new ReadableStream({
            start(controller) {
              controller.enqueue(
                encoder.encode('data: {"choices":[{"delta":{"content":"12345678"}}]}\n\n'),
              );
              controller.enqueue(encoder.encode('data: [DONE]\n\n'));
              controller.close();
            },
          });
          return new Response(stream, {
            status: 200,
            headers: { 'Content-Type': 'text/event-stream' },
          });
        }

        if (url === 'https://openrouter.ai/api/v1/audio/speech') {
          return new Response(Uint8Array.from([0x49, 0x44, 0x33, 0x01, 0x02]), {
            status: 200,
            headers: { 'Content-Type': 'audio/mpeg' },
          });
        }

        if (url === 'https://openrouter.ai/api/v1/chat/completions') {
          if (openrouterSttFailOnce) {
            openrouterSttFailOnce = false;
            return new Response(JSON.stringify({ error: 'rate_limit' }), { status: 429 });
          }
          return new Response(
            JSON.stringify({
              choices: [{ message: { content: 'Salom OpenRouter' } }],
              usage: { total_tokens: 88 },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }

        return new Response('not found', { status: 404 });
      },
    });

    try {
      const login = (
        await app.inject({
          method: 'POST',
          url: '/v1/auth/google',
          payload: { id_token: 'tok' },
        })
      ).json();
      const token = login.access_token;

      // 1. SSE fallback token estimation: 8 input chars + 8 output chars = 16 / 4 = 4 tokens
      const ssePayload = {
        model: 'gemini-4-argon',
        messages: [{ role: 'user', content: 'abcdefgh' }],
        stream: true,
      };
      const sseRes = await app.inject({
        method: 'POST',
        url: '/v1/ai/chat/completions',
        headers: proofHeaders(login, 'POST', '/v1/ai/chat/completions', ssePayload),
        payload: ssePayload,
      });
      expect(sseRes.statusCode).toBe(200);
      expect(sseRes.body).toContain('12345678');

      const q1 = await app.inject({
        method: 'GET',
        url: '/v1/account/quota',
        headers: { authorization: `Bearer ${token}` },
      });
      expect(q1.json().tokens_used_today).toBe(4);

      // 2. TTS relay
      const ttsPayload = {
        model: 'fish-audio/s2.1-pro',
        input: 'Salom Gemini Bots',
        response_format: 'mp3',
      };
      const ttsRes = await app.inject({
        method: 'POST',
        url: '/v1/voice/tts',
        headers: proofHeaders(login, 'POST', '/v1/voice/tts', ttsPayload),
        payload: ttsPayload,
      });
      expect(ttsRes.statusCode).toBe(200);
      expect(ttsRes.headers['content-type']).toContain('audio/mpeg');
      expect(ttsRes.rawPayload).toEqual(Buffer.from([0x49, 0x44, 0x33, 0x01, 0x02]));

      // 3. STT with OpenRouter failure -> NIM fallback, plus >1.5 MiB body check (no 413!)
      const largeAudioB64 = 'A'.repeat(1_600_000);
      const sttFallbackPayload = {
        audio_base64: `data:audio/wav;base64,${largeAudioB64}`,
        mime_format: 'wav',
      };
      const sttFallback = await app.inject({
        method: 'POST',
        url: '/v1/voice/transcribe',
        headers: proofHeaders(login, 'POST', '/v1/voice/transcribe', sttFallbackPayload),
        payload: sttFallbackPayload,
      });
      expect(sttFallback.statusCode).toBe(200);
      expect(sttFallback.json().text).toBe('Fallback transcript ok');

      // 4. STT via OpenRouter primary
      const sttPrimaryPayload = { audio_base64: 'UklGRg==' };
      const sttPrimary = await app.inject({
        method: 'POST',
        url: '/v1/voice/transcribe',
        headers: proofHeaders(login, 'POST', '/v1/voice/transcribe', sttPrimaryPayload),
        payload: sttPrimaryPayload,
      });
      expect(sttPrimary.statusCode).toBe(200);
      expect(sttPrimary.json().text).toBe('Salom OpenRouter');

      const q2 = await app.inject({
        method: 'GET',
        url: '/v1/account/quota',
        headers: { authorization: `Bearer ${token}` },
      });
      expect(q2.json().tokens_used_today).toBe(4 + 50 + 77 + 88);
    } finally {
      await app.close();
      await db.close();
    }
  });

  it('supports single-use activation codes, admin grant-plan (existing & pre-login), expiry revert, and 403 non-admin guard', async () => {
    const db = await createDatabase();
    const app = await buildCloudApp(db, {
      verifyGoogleToken: async ({ id_token }) => {
        if (id_token === 'admin') return { email: 'qosimovaumida345@gmail.com', name: 'Admin' };
        if (id_token === 'alice') return { email: 'alice@gmail.com', name: 'Alice' };
        if (id_token === 'bob') return { email: 'bob@gmail.com', name: 'Bob' };
        if (id_token === 'prelogin') return { email: 'future.vip@gmail.com', name: 'Future VIP' };
        throw new Error('Unknown token');
      },
    });

    try {
      const adminTok = (
        await app.inject({ method: 'POST', url: '/v1/auth/google', payload: { id_token: 'admin' } })
      ).json().access_token;
      const aliceLogin = (
        await app.inject({ method: 'POST', url: '/v1/auth/google', payload: { id_token: 'alice' } })
      ).json();
      const aliceTok = aliceLogin.access_token;
      const bobTok = (
        await app.inject({ method: 'POST', url: '/v1/auth/google', payload: { id_token: 'bob' } })
      ).json().access_token;

      // Non-admin must get 403 on all /v1/admin/* endpoints
      for (const req of [
        { method: 'POST' as const, url: '/v1/admin/grant-plan', payload: { email: 'alice@gmail.com', plan_code: 'pro' } },
        { method: 'POST' as const, url: '/v1/admin/codes', payload: { plan_code: 'pro' } },
        { method: 'GET' as const, url: '/v1/admin/codes' },
      ]) {
        const res = await app.inject({
          ...req,
          headers: { authorization: `Bearer ${aliceTok}` },
        });
        expect(res.statusCode).toBe(403);
      }

      // Spoofed JWT claiming admin email for Alice's user ID must STILL be rejected 403 via DB lookup
      const spoofedTok = signAccessToken(aliceLogin.user.id, 'qosimovaumida345@gmail.com');
      const spoofRes = await app.inject({
        method: 'GET',
        url: '/v1/admin/codes',
        headers: { authorization: `Bearer ${spoofedTok}` },
      });
      expect(spoofRes.statusCode).toBe(403);

      // Admin generates a single-use Pro code
      const genRes = await app.inject({
        method: 'POST',
        url: '/v1/admin/codes',
        headers: { authorization: `Bearer ${adminTok}` },
        payload: { plan_code: 'pro', duration_days: 30 },
      });
      expect(genRes.statusCode).toBe(201);
      const genJson = genRes.json();
      expect(genJson.code).toMatch(/^GB-PRO-[A-Z0-9]{6}-[A-Z0-9]{6}$/);
      expect(genJson.code_preview).toMatch(/^GB-PRO-\.\.\.[A-Z0-9]{4}$/);

      // Admin lists codes -> unredeemed
      const listBefore = await app.inject({
        method: 'GET',
        url: '/v1/admin/codes',
        headers: { authorization: `Bearer ${adminTok}` },
      });
      expect(listBefore.statusCode).toBe(200);
      expect(listBefore.json().codes.length).toBe(1);
      expect(listBefore.json().codes[0].is_redeemed).toBe(false);

      // Alice redeems code (lowercase + whitespace normalized!) -> upgrades to Pro (25M/day)
      const redeem1 = await app.inject({
        method: 'POST',
        url: '/v1/billing/redeem',
        headers: { authorization: `Bearer ${aliceTok}` },
        payload: { code: `  ${genJson.code.toLowerCase()}  ` },
      });
      expect(redeem1.statusCode).toBe(200);
      expect(redeem1.json().ok).toBe(true);
      expect(redeem1.json().account.plan_code).toBe('pro');
      expect(redeem1.json().account.daily_token_limit).toBe(25_000_000);

      // Second attempt by Bob or Alice -> 409 Conflict!
      const redeem2 = await app.inject({
        method: 'POST',
        url: '/v1/billing/redeem',
        headers: { authorization: `Bearer ${bobTok}` },
        payload: { code: genJson.code },
      });
      expect(redeem2.statusCode).toBe(409);

      // Concurrent double redemption of a fresh code -> exactly 1 succeeds (200), 1 conflicts (409)
      const raceCode = (
        await app.inject({
          method: 'POST',
          url: '/v1/admin/codes',
          headers: { authorization: `Bearer ${adminTok}` },
          payload: { plan_code: 'pro', duration_days: 30 },
        })
      ).json().code;
      const [raceA, raceB] = await Promise.all([
        app.inject({
          method: 'POST',
          url: '/v1/billing/redeem',
          headers: { authorization: `Bearer ${aliceTok}` },
          payload: { code: raceCode },
        }),
        app.inject({
          method: 'POST',
          url: '/v1/billing/redeem',
          headers: { authorization: `Bearer ${bobTok}` },
          payload: { code: raceCode },
        }),
      ]);
      expect([raceA.statusCode, raceB.statusCode].sort()).toEqual([200, 409]);

      // Expired activation code -> 410 Gone
      const expCode = (
        await app.inject({
          method: 'POST',
          url: '/v1/admin/codes',
          headers: { authorization: `Bearer ${adminTok}` },
          payload: { plan_code: 'ultra', duration_days: 30, expires_in_days: 1 },
        })
      ).json().code;
      await db.query(
        `UPDATE activation_codes SET expires_at = $1 WHERE code_preview LIKE 'GB-ULTRA-%'`,
        [new Date(Date.now() - 10_000).toISOString()],
      );
      const expRes = await app.inject({
        method: 'POST',
        url: '/v1/billing/redeem',
        headers: { authorization: `Bearer ${aliceTok}` },
        payload: { code: expCode },
      });
      expect(expRes.statusCode).toBe(410);

      // Admin lists codes -> redeemed by alice@gmail.com, never leaks code_hash
      const listAfter = await app.inject({
        method: 'GET',
        url: '/v1/admin/codes',
        headers: { authorization: `Bearer ${adminTok}` },
      });
      expect(listAfter.json().codes[0].code_hash).toBeUndefined();
      const firstGenRow = listAfter.json().codes.find((c: any) => c.code_preview === genJson.code_preview);
      expect(firstGenRow.is_redeemed).toBe(true);
      expect(firstGenRow.redeemed_by_email).toBe('alice@gmail.com');

      // Target-email restricted code blocks wrong user (403) and permits target user
      const targetedCodeRes = await app.inject({
        method: 'POST',
        url: '/v1/admin/codes',
        headers: { authorization: `Bearer ${adminTok}` },
        payload: { plan_code: 'max', target_email: 'Bob@Gmail.com', duration_days: 15 },
      });
      const targetedCode = targetedCodeRes.json().code;
      const wrongUserRedeem = await app.inject({
        method: 'POST',
        url: '/v1/billing/redeem',
        headers: { authorization: `Bearer ${aliceTok}` },
        payload: { code: targetedCode },
      });
      expect(wrongUserRedeem.statusCode).toBe(403);

      const bobRedeem = await app.inject({
        method: 'POST',
        url: '/v1/billing/redeem',
        headers: { authorization: `Bearer ${bobTok}` },
        payload: { code: targetedCode },
      });
      expect(bobRedeem.statusCode).toBe(200);
      expect(bobRedeem.json().account.plan_code).toBe('max');
      expect(bobRedeem.json().account.daily_token_limit).toBe(125_000_000);

      // Admin direct grant-plan for existing user (Alice -> Max)
      const grantExisting = await app.inject({
        method: 'POST',
        url: '/v1/admin/grant-plan',
        headers: { authorization: `Bearer ${adminTok}` },
        payload: { email: 'ALICE@gmail.com', plan_code: 'max', duration_days: 60 },
      });
      expect(grantExisting.statusCode).toBe(200);
      expect(grantExisting.json().status).toBe('applied');

      const aliceQuota = await app.inject({
        method: 'GET',
        url: '/v1/account/quota',
        headers: { authorization: `Bearer ${aliceTok}` },
      });
      expect(aliceQuota.json().plan_code).toBe('max');
      expect(aliceQuota.json().daily_token_limit).toBe(125_000_000);

      // Expired plan auto-reverts to basic on quota check
      await db.query(
        `UPDATE entitlements SET plan_expires_at = $2 WHERE user_id = $1`,
        [aliceLogin.user.id, new Date(Date.now() - 60_000).toISOString()],
      );
      const aliceExpiredQuota = await getAccountQuotaStatus(db, aliceLogin.user.id);
      expect(aliceExpiredQuota.plan_code).toBe('basic');
      expect(aliceExpiredQuota.daily_token_limit).toBe(5_000_000);
      expect(aliceExpiredQuota.plan_expires_at).toBeNull();

      // Admin direct grant-plan for NOT-YET-REGISTERED user (future.vip@gmail.com -> Ultra)
      const grantPending = await app.inject({
        method: 'POST',
        url: '/v1/admin/grant-plan',
        headers: { authorization: `Bearer ${adminTok}` },
        payload: { email: 'Future.VIP@gmail.com', plan_code: 'ultra', duration_days: 30 },
      });
      expect(grantPending.statusCode).toBe(200);
      expect(grantPending.json().status).toBe('pending');

      // When future.vip@gmail.com logs in for the first time, pending grant is applied & deleted!
      const vipLogin = await app.inject({
        method: 'POST',
        url: '/v1/auth/google',
        payload: { id_token: 'prelogin' },
      });
      expect(vipLogin.statusCode).toBe(200);
      expect(vipLogin.json().account.plan_code).toBe('ultra');
      expect(vipLogin.json().account.daily_token_limit).toBe(500_000_000);

      const pendingLeft = await db.query(
        'SELECT email FROM pending_plan_grants WHERE email = $1',
        ['future.vip@gmail.com'],
      );
      expect(pendingLeft.rows.length).toBe(0);
    } finally {
      await app.close();
      await db.close();
    }
  });

  it('matches Rust runtime/desktop client contracts, handles Unicode JWT signatures, malformed JSON, logout revocation, and live HTTP SSE', async () => {
    // 1. Unicode JWT signature with same JS string length as base64url HMAC must return null (not throw RangeError)
    expect(verifyAccessToken(`a.b.${'é'.repeat(43)}`)).toBeNull();

    // 2. Whitespace-only ADMIN_EMAILS falls back to default admin
    process.env.ADMIN_EMAILS = '   ';
    expect(isAdminEmail('qosimovaumida345@gmail.com')).toBe(true);
    process.env.ADMIN_EMAILS = 'qosimovaumida345@gmail.com';

    const db = await createDatabase();
    let lastSttPayload: any = null;
    let ttsMode: 'normal' | 'empty' | 'json_err' = 'normal';

    const app = await buildCloudApp(db, {
      verifyGoogleToken: async ({ id_token, access_token }) => {
        if (id_token === 'admin-tok') return { email: 'qosimovaumida345@gmail.com', name: 'Admin' };
        if (access_token === 'runtime-access-tok') return { email: 'runtime.user@gmail.com', name: 'Runtime User' };
        if (id_token === 'race-tok') return { email: 'race.user@gmail.com', name: 'Race User' };
        throw new Error('Bad Google token');
      },
      fetchFn: async (input, init) => {
        const url = String(input);
        const body = init?.body ? JSON.parse(String(init.body)) : null;

        if (url === 'https://openrouter.ai/api/v1/chat/completions') {
          lastSttPayload = body;
          return new Response(
            JSON.stringify({
              choices: [{ message: { content: 'Runtime voice ok' } }],
              usage: { total_tokens: 42 },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }

        if (url === 'https://openrouter.ai/api/v1/audio/speech') {
          if (ttsMode === 'empty') {
            return new Response(new Uint8Array(0), { status: 200, headers: { 'Content-Type': 'audio/mpeg' } });
          }
          if (ttsMode === 'json_err') {
            return new Response(JSON.stringify({ error: { message: 'Voice synth error' } }), {
              status: 200,
              headers: { 'Content-Type': 'application/json' },
            });
          }
          return new Response(Uint8Array.from([1, 2, 3, 4]), {
            status: 200,
            headers: { 'Content-Type': 'audio/mpeg' },
          });
        }

        if (url === 'https://integrate.api.nvidia.com/v1/chat/completions') {
          const encoder = new TextEncoder();
          const stream = new ReadableStream({
            start(controller) {
              controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"Live "}}]}\n\n'));
              controller.enqueue(
                encoder.encode(
                  'data: {"choices":[{"delta":{"content":"SSE"}}],"usage":{"prompt_tokens":30,"completion_tokens":15,"total_tokens":45}}\n\n',
                ),
              );
              controller.enqueue(encoder.encode('data: [DONE]\n\n'));
              controller.close();
            },
          });
          return new Response(stream, {
            status: 200,
            headers: { 'Content-Type': 'text/event-stream; charset=utf-8' },
          });
        }

        return new Response('Not found', { status: 404 });
      },
    });

    try {
      // Malformed JSON returns 400 (never 500)
      const badJsonRes = await app.inject({
        method: 'POST',
        url: '/v1/auth/google',
        headers: { 'content-type': 'application/json' },
        payload: '{bad',
      });
      expect(badJsonRes.statusCode).toBe(400);

      // Runtime google_auth.rs sends explicit null for id_token when only access_token exists
      const runtimeLogin = await app.inject({
        method: 'POST',
        url: '/v1/auth/google',
        payload: {
          id_token: null,
          access_token: 'runtime-access-tok',
          device_name: 'Gemini Bots Desktop',
        },
      });
      expect(runtimeLogin.statusCode).toBe(200);
      const userJson = runtimeLogin.json();
      expect(userJson.user.email).toBe('runtime.user@gmail.com');

      // Concurrent first-time login for the same email shares the same user ID without conflict
      const [race1, race2] = await Promise.all([
        app.inject({ method: 'POST', url: '/v1/auth/google', payload: { id_token: 'race-tok', access_token: null } }),
        app.inject({ method: 'POST', url: '/v1/auth/google', payload: { id_token: 'race-tok', access_token: null } }),
      ]);
      expect(race1.statusCode).toBe(200);
      expect(race2.statusCode).toBe(200);
      expect(race1.json().user.id).toBe(race2.json().user.id);

      // Runtime server.rs calls /v1/account (and /v1/billing/account fallback)
      for (const accUrl of ['/v1/account', '/v1/billing/account', '/v1/account/quota']) {
        const accRes = await app.inject({
          method: 'GET',
          url: accUrl,
          headers: { authorization: `Bearer ${userJson.access_token}` },
        });
        expect(accRes.statusCode).toBe(200);
        expect(accRes.json().signed_in).toBe(true);
        expect(accRes.json().plan_code).toBe('basic');
      }

      // Runtime voice.rs sends { audio_base64, format, hint_lang: null } (wav/mp3 for input_audio fallback)
      const sttReqPayload = {
        audio_base64: 'UklGRg==',
        format: 'wav',
        hint_lang: null,
      };
      const sttRes = await app.inject({
        method: 'POST',
        url: '/v1/voice/transcribe',
        headers: proofHeaders(userJson, 'POST', '/v1/voice/transcribe', sttReqPayload),
        payload: sttReqPayload,
      });
      expect(sttRes.statusCode).toBe(200);
      expect(sttRes.json().text).toBe('Runtime voice ok');
      expect(sttRes.json().model_used).toBe('gemini-4-voice-stt');
      expect(lastSttPayload.messages[0].content[1].input_audio.format).toBe('wav');

      // TTS rejects empty bytes or JSON error payload with 502 without charging extra tokens
      ttsMode = 'empty';
      const emptyTtsPayload = { input: 'hello', voice: null, speed: null };
      const emptyTts = await app.inject({
        method: 'POST',
        url: '/v1/voice/tts',
        headers: proofHeaders(userJson, 'POST', '/v1/voice/tts', emptyTtsPayload),
        payload: emptyTtsPayload,
      });
      expect(emptyTts.statusCode).toBe(502);

      ttsMode = 'json_err';
      const jsonErrTtsPayload = { input: 'hello' };
      const jsonErrTts = await app.inject({
        method: 'POST',
        url: '/v1/voice/tts',
        headers: proofHeaders(userJson, 'POST', '/v1/voice/tts', jsonErrTtsPayload),
        payload: jsonErrTtsPayload,
      });
      expect(jsonErrTts.statusCode).toBe(502);
      expect(jsonErrTts.json().error).toBe('Voice synth error');

      const quotaAfterFailedTts = await getAccountQuotaStatus(db, userJson.user.id);
      expect(quotaAfterFailedTts.tokens_used_today).toBe(42);

      // Whitespace-only redeem code -> 400
      const blankRedeem = await app.inject({
        method: 'POST',
        url: '/v1/billing/redeem',
        headers: { authorization: `Bearer ${userJson.access_token}` },
        payload: { code: '   ' },
      });
      expect(blankRedeem.statusCode).toBe(400);

      // Admin endpoints accept target_email: "" and clearing basic plan_expires_at
      const adminLogin = (
        await app.inject({ method: 'POST', url: '/v1/auth/google', payload: { id_token: 'admin-tok' } })
      ).json();
      const emptyTargetCode = await app.inject({
        method: 'POST',
        url: '/v1/admin/codes',
        headers: { authorization: `Bearer ${adminLogin.access_token}` },
        payload: { plan_code: 'PRO', duration_days: null, target_email: '' },
      });
      expect(emptyTargetCode.statusCode).toBe(201);
      expect(emptyTargetCode.json().target_email).toBeNull();
      expect(emptyTargetCode.json().duration_days).toBe(30);

      await app.inject({
        method: 'POST',
        url: '/v1/admin/grant-plan',
        headers: { authorization: `Bearer ${adminLogin.access_token}` },
        payload: { email: 'runtime.user@gmail.com', plan_code: 'pro', duration_days: 30 },
      });
      const downgradeBasic = await app.inject({
        method: 'POST',
        url: '/v1/admin/grant-plan',
        headers: { authorization: `Bearer ${adminLogin.access_token}` },
        payload: { email: 'runtime.user@gmail.com', plan_code: 'basic', duration_days: 30 },
      });
      expect(downgradeBasic.statusCode).toBe(200);
      const afterBasic = await getAccountQuotaStatus(db, userJson.user.id);
      expect(afterBasic.plan_code).toBe('basic');
      expect(afterBasic.plan_expires_at).toBeNull();

      // Concurrent token recording never drops updates
      await Promise.all([
        recordDailyTokens(db, userJson.user.id, 100),
        recordDailyTokens(db, userJson.user.id, 250),
        recordDailyTokens(db, userJson.user.id, 150),
      ]);
      const afterConcurrent = await getAccountQuotaStatus(db, userJson.user.id);
      expect(afterConcurrent.tokens_used_today).toBe(42 + 500);
      expect(afterConcurrent.requests_today).toBe(4);

      // Real HTTP listener SSE streaming preserves CORS headers and records usage
      const baseUrl = await app.listen({ port: 0, host: '127.0.0.1' });
      const liveSseBodyStr = JSON.stringify({
        model: 'gemini-4-ultra',
        stream: true,
        messages: [{ role: 'user', content: 'Stream live' }],
      });
      const liveResp = await fetch(`${baseUrl}/v1/ai/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: 'http://localhost:5173',
          ...proofHeaders(userJson, 'POST', '/v1/ai/chat/completions', liveSseBodyStr),
        },
        body: liveSseBodyStr,
      });
      expect(liveResp.status).toBe(200);
      expect(liveResp.headers.get('access-control-allow-origin')).toBe('http://localhost:5173');
      expect(liveResp.headers.get('content-type')).toContain('text/event-stream');
      const liveText = await liveResp.text();
      expect(liveText).toContain('Live ');
      expect(liveText).toContain('SSE');

      const afterLiveSse = await getAccountQuotaStatus(db, userJson.user.id);
      expect(afterLiveSse.tokens_used_today).toBe(42 + 500 + 45);

      // Logout revokes refresh token so subsequent rotation fails with 401
      const logoutRes = await app.inject({
        method: 'POST',
        url: '/v1/auth/logout',
        headers: { authorization: `Bearer ${userJson.access_token}` },
        payload: { refresh_token: userJson.refresh_token },
      });
      expect(logoutRes.statusCode).toBe(200);

      const postLogoutRefresh = await app.inject({
        method: 'POST',
        url: '/v1/auth/pkce/token',
        payload: { refresh_token: userJson.refresh_token },
      });
      expect(postLogoutRefresh.statusCode).toBe(401);
    } finally {
      await app.close();
      await db.close();
    }
  });

  it('proxies Nano Banana image generation, enforces daily tier limits, handles errors, and supports NIM failover', async () => {
    const prevImgKey = process.env.IMAGE_API_KEY;
    const prevImgUrl = process.env.IMAGE_API_BASE_URL;
    const prevNimKey = process.env.NVIDIA_NIM_API_KEY;
    const prevAdmin = process.env.ADMIN_EMAILS;

    process.env.IMAGE_API_BASE_URL = 'https://img-mock.local';
    process.env.IMAGE_API_KEY = 'gk_test_secret_not_real';
    process.env.NVIDIA_NIM_API_KEY = 'test-nim-key';
    process.env.ADMIN_EMAILS = 'admin@gmail.com';

    const db = await createDatabase();
    const seenImageCalls: any[] = [];
    const seenChatModels: string[] = [];
    let upstreamImageMode: 'ok' | 'rel_url' | '401' | '422' | '502' = 'ok';
    let nimFailFirst = true;

    const tinyPngB64 =
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

    const app = await buildCloudApp(db, {
      verifyGoogleToken: async ({ access_token }) => {
        if (access_token === 'admin-tok') return { email: 'admin@gmail.com', name: 'Admin' };
        return { email: 'freeuser@gmail.com', name: 'Free User' };
      },
      fetchFn: async (input, init) => {
        const url = String(input);
        if (url === 'https://img-mock.local/v1/models') {
          return new Response(JSON.stringify({ object: 'list', data: [{ id: 'gemini-web-image' }] }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        if (url === 'https://img-mock.local/health') {
          return new Response(JSON.stringify({ status: 'ok', accounts_ready: 5 }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        if (url === 'https://img-mock.local/images/sample.png') {
          return new Response(Buffer.from(tinyPngB64, 'base64'), {
            status: 200,
            headers: { 'Content-Type': 'image/png' },
          });
        }
        if (url === 'https://img-mock.local/v1/images/generations') {
          const authHeader =
            (init?.headers as Record<string, string>)?.Authorization ||
            (init?.headers as Record<string, string>)?.authorization;
          expect(authHeader).toBe('Bearer gk_test_secret_not_real');
          const parsedBody = JSON.parse(String(init?.body || '{}'));
          seenImageCalls.push(parsedBody);

          if (upstreamImageMode === '401') {
            return new Response(JSON.stringify({ error: { code: 'unauthorized', message: 'bad key' } }), {
              status: 401,
            });
          }
          if (upstreamImageMode === '422') {
            return new Response(JSON.stringify({ error: { code: 'invalid_request', message: 'n must be 1-4' } }), {
              status: 422,
            });
          }
          if (upstreamImageMode === '502') {
            return new Response(JSON.stringify({ error: { code: 'upstream_error', message: 'accounts busy' } }), {
              status: 502,
            });
          }
          if (upstreamImageMode === 'rel_url') {
            return new Response(
              JSON.stringify({
                created: 123,
                model: 'gemini-web-image',
                provider: 'gemini-web',
                data: [{ url: '/images/sample.png', b64_json: null, revised_prompt: null }],
              }),
              { status: 200, headers: { 'Content-Type': 'application/json' } },
            );
          }

          const count = Number(parsedBody.n || 1);
          const data = Array.from({ length: count }, () => ({
            url: null,
            b64_json: tinyPngB64,
            revised_prompt: null,
          }));
          return new Response(
            JSON.stringify({
              created: 1700000000,
              model: parsedBody.model || 'gemini-web-image',
              provider: parsedBody.provider === 'mock' ? 'mock' : 'gemini-web',
              data,
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }

        if (url === 'https://integrate.api.nvidia.com/v1/chat/completions') {
          const chatBody = JSON.parse(String(init?.body || '{}'));
          seenChatModels.push(chatBody.model);
          if (nimFailFirst) {
            nimFailFirst = false;
            return new Response(JSON.stringify({ error: 'temporary 502' }), { status: 502 });
          }
          return new Response(
            JSON.stringify({
              choices: [{ message: { content: 'Failover succeeded!' } }],
              usage: { total_tokens: 45 },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }

        throw new Error(`Unexpected URL: ${url}`);
      },
    });

    try {
      // Health & Models endpoints
      const healthRes = await app.inject({ method: 'GET', url: '/v1/ai/images/health?probe=1' });
      expect(healthRes.statusCode).toBe(200);
      expect(healthRes.json().configured).toBe(true);
      expect(healthRes.json().upstream.accounts_ready).toBe(5);

      const userSession = (
        await app.inject({
          method: 'POST',
          url: '/v1/auth/google',
          payload: { access_token: 'free-tok' },
        })
      ).json();
      const userTok = userSession.access_token;

      const modelsRes = await app.inject({
        method: 'GET',
        url: '/v1/ai/images/models',
        headers: { authorization: `Bearer ${userTok}` },
      });
      expect(modelsRes.statusCode).toBe(200);
      expect(modelsRes.json().data[0].id).toBe('gemini-web-image');

      // Basic user: 3 free images/day (generate 2, then 1, then 4th is blocked with 429)
      const img1Payload = { prompt: 'A minimal ceramic cup on oak wood', n: 2 };
      const img1 = await app.inject({
        method: 'POST',
        url: '/v1/ai/images/generations',
        headers: proofHeaders(userSession, 'POST', '/v1/ai/images/generations', img1Payload),
        payload: img1Payload,
      });
      expect(img1.statusCode).toBe(200);
      expect(img1.json().data).toHaveLength(2);
      expect(img1.json().quota.daily_image_limit).toBe(3);
      expect(img1.json().quota.images_used_today).toBe(2);
      expect(img1.json().quota.images_remaining_today).toBe(1);
      expect(seenImageCalls[0].response_format).toBe('b64_json');
      expect(seenImageCalls[0].model).toBe('gemini-web-image');

      // Test relative /images/... fallback conversion to b64_json
      upstreamImageMode = 'rel_url';
      const img2Payload = { prompt: 'Studio watch photography', n: 1 };
      const img2 = await app.inject({
        method: 'POST',
        url: '/v1/ai/images/generations',
        headers: proofHeaders(userSession, 'POST', '/v1/ai/images/generations', img2Payload),
        payload: img2Payload,
      });
      expect(img2.statusCode).toBe(200);
      expect(img2.json().data[0].b64_json).toBe(tinyPngB64);
      expect(img2.json().quota.images_used_today).toBe(3);

      // Exceeding 3/day returns 429 image_quota_exceeded
      upstreamImageMode = 'ok';
      const imgBlockedPayload = { prompt: 'One too many', n: 1 };
      const imgBlocked = await app.inject({
        method: 'POST',
        url: '/v1/ai/images/generations',
        headers: proofHeaders(userSession, 'POST', '/v1/ai/images/generations', imgBlockedPayload),
        payload: imgBlockedPayload,
      });
      expect(imgBlocked.statusCode).toBe(429);
      expect(imgBlocked.json().code).toBe('image_quota_exceeded');

      // Admin user has unlimited image quota and can test upstream errors cleanly
      const adminSession = (
        await app.inject({
          method: 'POST',
          url: '/v1/auth/google',
          payload: { access_token: 'admin-tok' },
        })
      ).json();

      upstreamImageMode = '401';
      const err401Payload = { prompt: 'Auth error test', n: 1 };
      const err401 = await app.inject({
        method: 'POST',
        url: '/v1/ai/images/generations',
        headers: proofHeaders(adminSession, 'POST', '/v1/ai/images/generations', err401Payload),
        payload: err401Payload,
      });
      expect(err401.statusCode).toBe(502);
      expect(err401.json().code).toBe('upstream_auth_error');

      upstreamImageMode = '502';
      const err502Payload = { prompt: 'Failover busy test', n: 1 };
      const err502 = await app.inject({
        method: 'POST',
        url: '/v1/ai/images/generations',
        headers: proofHeaders(adminSession, 'POST', '/v1/ai/images/generations', err502Payload),
        payload: err502Payload,
      });
      expect(err502.statusCode).toBe(502);
      expect(err502.json().code).toBe('upstream_error');

      // Timeout handling unit test
      await expect(
        generateImagesViaApi(
          { prompt: 'Timeout test', n: 1 },
          {
            timeoutMs: 1000,
            fetchFn: (_url, init) =>
              new Promise((_resolve, reject) => {
                init?.signal?.addEventListener('abort', () => reject(new Error('Aborted')));
              }),
          },
        ),
      ).rejects.toBeInstanceOf(ImageGenApiError);

      // Multimodal detection & NIM automatic failover on 502
      expect(hasImageUrlParts([{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'data:...' } }] }])).toBe(
        true,
      );
      expect(resolveNimFallbackModels('z-ai/glm-5.3-flash', true)[0]).toBe(
        'nvidia/nemotron-3.5-super-vl-120b-a12b',
      );
      expect(resolveNimFallbackModels('nvidia/nemotron-3.5-lightning-30b-a3b', true)).toEqual([
        'nvidia/nemotron-3.5-super-vl-120b-a12b',
        'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning',
        'qwen/qwen4-35b-a3b',
      ]);
      const failoverChatPayload = {
        model: 'gemini-4-ultra',
        stream: false,
        messages: [{ role: 'user', content: 'Test failover' }],
      };
      const chatRes = await app.inject({
        method: 'POST',
        url: '/v1/ai/chat/completions',
        headers: proofHeaders(adminSession, 'POST', '/v1/ai/chat/completions', failoverChatPayload),
        payload: failoverChatPayload,
      });
      expect(chatRes.statusCode).toBe(200);
      expect(chatRes.json().choices[0].message.content).toBe('Failover succeeded!');
      expect(seenChatModels).toEqual(['z-ai/glm-5.3-flash', 'qwen/qwen4-35b-a3b']);

      // Cloudflare Workers AI free FLUX.1 Schnell (JSON result.image + binary response + fallback)
      const cfCalls: Array<{ url: string; body: any }> = [];
      let cfMode: 'json' | 'binary' | 'fail' = 'json';
      const cfEnv = {
        CLOUDFLARE_ACCOUNT_ID: 'acc_cf_test_1234567890abcdef123456',
        CLOUDFLARE_API_TOKEN: 'cf_tok_test_secret',
        IMAGE_API_KEY: 'gk_fallback_tok',
        IMAGE_API_BASE_URL: 'https://img-mock.local',
      };
      const cfFetch = (async (url: string, init?: any) => {
        const parsedBody = init?.body ? JSON.parse(String(init.body)) : {};
        cfCalls.push({ url: String(url), body: parsedBody });
        if (String(url).includes('api.cloudflare.com')) {
          if (cfMode === 'fail') {
            return new Response(
              JSON.stringify({ success: false, errors: [{ message: 'CF temporary busy' }] }),
              { status: 503, headers: { 'Content-Type': 'application/json' } },
            );
          }
          if (cfMode === 'binary') {
            return new Response(Buffer.from(tinyPngB64, 'base64'), {
              status: 200,
              headers: { 'Content-Type': 'image/png' },
            });
          }
          return new Response(
            JSON.stringify({ success: true, result: { image: tinyPngB64 } }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        return new Response(
          JSON.stringify({
            created: 1,
            model: 'gemini-web-image',
            provider: 'gemini-web',
            data: [{ url: null, b64_json: tinyPngB64, revised_prompt: null }],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }) as typeof fetch;

      const cfJsonRes = await generateImagesViaApi(
        { prompt: 'Mountain cabin at dusk', n: 1 },
        { fetchFn: cfFetch, env: cfEnv },
      );
      expect(cfJsonRes.provider).toBe('cloudflare-flux');
      expect(cfJsonRes.model).toBe('@cf/black-forest-labs/flux-1-schnell');
      expect(cfJsonRes.data[0].b64_json).toBe(tinyPngB64);
      expect(cfCalls[0].body.steps).toBe(6);

      cfMode = 'binary';
      const cfBinRes = await generateImagesViaApi(
        { prompt: 'Snowy pine forest', n: 1, provider: 'cloudflare' },
        { fetchFn: cfFetch, env: cfEnv },
      );
      expect(cfBinRes.provider).toBe('cloudflare-flux');
      expect(cfBinRes.data[0].b64_json).toBe(tinyPngB64);

      cfMode = 'fail';
      const cfFallbackRes = await generateImagesViaApi(
        { prompt: 'Ceramic mug fallback test', n: 1 },
        { fetchFn: cfFetch, env: cfEnv },
      );
      expect(cfFallbackRes.provider).toBe('gemini-web');
    } finally {
      await app.close();
      await db.close();
      if (prevImgKey === undefined) delete process.env.IMAGE_API_KEY;
      else process.env.IMAGE_API_KEY = prevImgKey;
      if (prevImgUrl === undefined) delete process.env.IMAGE_API_BASE_URL;
      else process.env.IMAGE_API_BASE_URL = prevImgUrl;
      if (prevNimKey === undefined) delete process.env.NVIDIA_NIM_API_KEY;
      else process.env.NVIDIA_NIM_API_KEY = prevNimKey;
      if (prevAdmin === undefined) delete process.env.ADMIN_EMAILS;
      else process.env.ADMIN_EMAILS = prevAdmin;
    }
  });

  it('keeps Cloud Runs executing after client SSE disconnect, supports tool patches & images, and replays missed events on reconnect', async () => {
    const db = await createDatabase();
    process.env.JWT_SECRET = 'test-cloud-runs-jwt-secret-123';
    process.env.NVIDIA_NIM_API_KEY = 'nvapi-cloud-runs-test-key';
    process.env.CLOUDFLARE_ACCOUNT_ID = 'cf_acc_test_1234567890abcdef123456';
    process.env.CLOUDFLARE_API_TOKEN = 'cf_tok_test_secret';

    const tinyPngB64 =
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2Z0AAAAASUVORK5CYII=';

    let stepCall = 0;
    let reviewCalls = 0;
    let coordinatorContext = '';
    let releaseReviewers!: () => void;
    const waitForDisconnect = new Promise<void>((resolve) => { releaseReviewers = resolve; });
    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.includes('api.cloudflare.com') && url.includes('whisper')) {
        return new Response(
          JSON.stringify({ success: true, result: { text: 'Salom Kai, Cloudflare Whisper tayyor!' } }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.includes('api.cloudflare.com')) {
        return new Response(JSON.stringify({ success: true, result: { image: tinyPngB64 } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.includes('integrate.api.nvidia.com')) {
        const sent = JSON.parse(String(init?.body ?? '{}'));
        const first = String(sent.messages?.[0]?.content || '');
        if (first.includes('You are a read-only peer reviewer')) {
          reviewCalls++;
          expect(sent.tools).toBeUndefined();
          await waitForDisconnect;
          return Response.json({
            choices: [{ message: { content: first.includes('implementation plan')
              ? 'Implement a small greeting module.'
              : 'Verify the exported function and check the patch path.' } }],
            usage: { total_tokens: 20 },
          });
        }
        coordinatorContext ||= JSON.stringify(sent.messages || []);
        stepCall += 1;
        if (stepCall === 1) {
          // Slow streamed tool-call turn so SSE client disconnects mid-flight!
          const encoder = new TextEncoder();
          const stream = new ReadableStream({
            async start(controller) {
              controller.enqueue(
                encoder.encode(
                  `data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: 'Planning cloud edit carefully...' } }] })}\n\n`,
                ),
              );
              await new Promise((r) => setTimeout(r, 140));
              controller.enqueue(
                encoder.encode(
                  `data: ${JSON.stringify({
                    choices: [
                      {
                        delta: {
                          tool_calls: [
                            {
                              index: 0,
                              id: 'tc_patch_1',
                              function: {
                                name: 'propose_file_patch',
                                arguments: JSON.stringify({
                                  path: 'src/hello.ts',
                                  action: 'upsert',
                                  content: 'export const greeting = "Hello from Cloud v1.0.7";\n',
                                  summary: 'Create hello.ts in cloud run',
                                }),
                              },
                            },
                            {
                              index: 1,
                              id: 'tc_img_1',
                              function: {
                                name: 'generate_image',
                                arguments: JSON.stringify({
                                  prompt: 'Minimalist glowing blue cloud icon',
                                  n: 1,
                                }),
                              },
                            },
                          ],
                        },
                      },
                    ],
                  })}\n\n`,
                ),
              );
              controller.enqueue(encoder.encode('data: [DONE]\n\n'));
              controller.close();
            },
          });
          return new Response(stream, {
            status: 200,
            headers: { 'Content-Type': 'text/event-stream' },
          });
        }

        // Second step produces final answer after tool execution while client is still offline
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: 'Cloud task finished cleanly while you were offline! Created src/hello.ts and rendered icon.',
                },
              },
            ],
            usage: { total_tokens: 420 },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      throw new Error(`Unexpected fetch URL in cloud run test: ${url}`);
    };

    // Seed a stale 'running' crash row BEFORE booting app to verify boot recovery
    await db.query(`INSERT INTO users(id, email, display_name) VALUES ('usr_a', 'usera@gmail.com', 'User A')`);
    await db.query(`INSERT INTO users(id, email, display_name) VALUES ('usr_b', 'userb@gmail.com', 'User B')`);
    await db.query(
      `INSERT INTO runs(id, user_id, idempotency_key, model_id, status, last_seq) VALUES ('crun_stale_1', 'usr_a', 'idem_stale_1', 'gemini-4-neon', 'running', 1)`,
    );

    const app = await buildCloudApp(db, { fetchFn: mockFetch });
    const baseUrl = await app.listen({ port: 0, host: '127.0.0.1' });

    try {
      // Stale run should have been reconciled cleanly on boot
      const staleRow = await db.query<any>(`SELECT status, ended_at FROM runs WHERE id = 'crun_stale_1'`);
      expect(staleRow.rows[0].status).toBe('failed');
      expect(staleRow.rows[0].ended_at).toBeTruthy();

      const proofA = await issueDeviceProof(db, { userId: 'usr_a' });
      const proofB = await issueDeviceProof(db, { userId: 'usr_b' });
      const sessionA = {
        access_token: signAccessToken('usr_a', 'usera@gmail.com', 900, proofA.device_id),
        device_id: proofA.device_id,
        client_binding_secret: proofA.client_binding_secret,
      };
      const sessionB = {
        access_token: signAccessToken('usr_b', 'userb@gmail.com', 900, proofB.device_id),
        device_id: proofB.device_id,
        client_binding_secret: proofB.client_binding_secret,
      };

      // Security SSRF + Path checks
      await expect(assertSafePublicUrl('http://127.0.0.1:43111/secret', true)).rejects.toThrow();
      await expect(assertSafePublicUrl('http://169.254.169.254/latest/meta-data', true)).rejects.toThrow();
      await expect(assertSafePublicUrl('http://[::1]:8080/', true)).rejects.toThrow();
      expect(sanitizeCloudRelativePath('../../etc/passwd')).toBeNull();
      expect(sanitizeCloudRelativePath('src/./ok.ts')).toBe('src/ok.ts');

      // Start durable cloud run
      const startPayload = {
        idempotency_key: 'idem_durable_1',
        model_id: 'gemini-4-neon',
        reasoning_effort: 'high',
        user_prompt: 'Create src/hello.ts and an icon',
        teamwork_mode: true,
        workspace_context: { workspace_name: 'demo-repo', tree_lines: ['package.json'] },
      };
      const startRes = await app.inject({
        method: 'POST',
        url: '/v1/ai/runs',
        headers: proofHeaders(sessionA, 'POST', '/v1/ai/runs', startPayload),
        payload: startPayload,
      });
      expect(startRes.statusCode).toBe(201);
      const started = startRes.json();
      expect(started.idempotent_replay).toBe(false);
      const runId = started.run_id as string;

      // Idempotency replay returns same run_id without launching duplicate work
      const replayPayload = {
        idempotency_key: 'idem_durable_1',
        model_id: 'gemini-4-neon',
        user_prompt: 'Create src/hello.ts and an icon',
      };
      const replayStart = await app.inject({
        method: 'POST',
        url: '/v1/ai/runs',
        headers: proofHeaders(sessionA, 'POST', '/v1/ai/runs', replayPayload),
        payload: replayPayload,
      });
      expect(replayStart.statusCode).toBe(200);
      expect(replayStart.json().idempotent_replay).toBe(true);
      expect(replayStart.json().run_id).toBe(runId);

      // Connect real SSE listener, read initial events, then abort connection mid-flight (simulate internet drop)
      const sseAbort = new AbortController();
      const ssePath = `/v1/ai/runs/${runId}/events?after_seq=0`;
      const sseResp = await fetch(`${baseUrl}${ssePath}`, {
        headers: proofHeaders(sessionA, 'GET', ssePath),
        signal: sseAbort.signal,
      });
      expect(sseResp.status).toBe(200);
      const sseReader = sseResp.body!.getReader();
      const decoder = new TextDecoder();
      let initialChunk = '';
      while (!initialChunk.includes('"run_started"')) {
        const { done, value } = await sseReader.read();
        if (done) break;
        initialChunk += decoder.decode(value, { stream: true });
      }
      expect(initialChunk).toContain('"seq":1');
      for (let i = 0; i < 30 && reviewCalls < 2; i++) {
        await new Promise((resolve) => setTimeout(resolve, 15));
      }
      // Both independent requests must exist before either can return.
      const concurrentReviewers = reviewCalls;
      // Drop connection abruptly!
      sseAbort.abort();
      await sseReader.cancel().catch(() => {});
      releaseReviewers();
      expect(concurrentReviewers).toBe(2);

      // Wait for detached Cloud background execution to finish completely in Postgres
      let completedRun: any = null;
      for (let i = 0; i < 40; i++) {
        const detail = await app.inject({
          method: 'GET',
          url: `/v1/ai/runs/${runId}`,
          headers: proofHeaders(sessionA, 'GET', `/v1/ai/runs/${runId}`),
        });
        if (detail.json().run?.status === 'completed') {
          completedRun = detail.json().run;
          break;
        }
        await new Promise((r) => setTimeout(r, 30));
      }
      expect(completedRun).not.toBeNull();
      expect(completedRun.status).toBe('completed');
      expect(completedRun.final_text).toContain('Cloud task finished cleanly');
      expect(completedRun.pending_patches).toHaveLength(1);
      expect(completedRun.pending_patches[0].path).toBe('src/hello.ts');
      expect(completedRun.pending_patches[0].status).toBe('pending');
      expect(completedRun.generated_images).toHaveLength(1);

      // Tenant isolation check (User B gets 404)
      const tenantBlocked = await app.inject({
        method: 'GET',
        url: `/v1/ai/runs/${runId}`,
        headers: proofHeaders(sessionB, 'GET', `/v1/ai/runs/${runId}`),
      });
      expect(tenantBlocked.statusCode).toBe(404);

      // Reconnect catch-up after offline gap (after_seq=1) replays ALL missed events without duplicating seq=1!
      const syncPath = `/v1/ai/runs/sync?run_id=${encodeURIComponent(runId)}&after_seq=1`;
      const syncRes = await app.inject({
        method: 'GET',
        url: syncPath,
        headers: proofHeaders(sessionA, 'GET', syncPath),
      });
      expect(syncRes.statusCode).toBe(200);
      const syncJson = syncRes.json();
      expect(syncJson.run.status).toBe('completed');
      const seqs = syncJson.events.map((e: any) => e.seq);
      expect(seqs[0]).toBe(2);
      const kinds = syncJson.events.map((e: any) => e.kind);
      expect(kinds).toContain('file_patch');
      expect(kinds).toContain('image_generation_completed');
      expect(kinds).toContain('run_completed');
      const teamTerminal = syncJson.events.filter((e: any) => e.kind === 'subagent_completed');
      expect(teamTerminal.map((e: any) => e.payload_json.task_id).sort())
        .toEqual(['cloud-review-plan', 'cloud-review-verify']);
      expect(teamTerminal.every((e: any) => e.payload_json.status === 'completed')).toBe(true);
      expect(coordinatorContext).toContain('Implement a small greeting module.');
      expect(coordinatorContext).toContain('Verify the exported function');
      expect(syncJson.messages.some((m: any) => m.role === 'assistant' && m.content.includes('Cloud task finished'))).toBe(true);

      // Acknowledge patch applied locally
      const patchId = completedRun.pending_patches[0].id;
      const ackPath = `/v1/ai/runs/${runId}/patches/${patchId}/ack`;
      const ackPayload = { status: 'applied' };
      const ackRes = await app.inject({
        method: 'POST',
        url: ackPath,
        headers: proofHeaders(sessionA, 'POST', ackPath, ackPayload),
        payload: ackPayload,
      });
      expect(ackRes.statusCode).toBe(200);
      expect(ackRes.json().pending_patches[0].status).toBe('applied');

      // Replay SSE endpoint starting after_seq=1 returns all missed events and closes on terminal event
      const replaySsePath = `/v1/ai/runs/${runId}/events?after_seq=1`;
      const replaySse = await app.inject({
        method: 'GET',
        url: replaySsePath,
        headers: proofHeaders(sessionA, 'GET', replaySsePath),
      });
      expect(replaySse.statusCode).toBe(200);
      expect(replaySse.body).not.toContain('"seq":1,"kind":"run_started"');
      expect(replaySse.body).toContain('"kind":"run_completed"');

      // Nullish optional fields + compressed workspace images + handoff from local work without 400 validation errors
      const nullishHandoffPayload = {
        idempotency_key: 'idem_durable_nullish_img_1',
        conversation_id: null,
        title: null,
        bot_id: null,
        permission_profile: null,
        reasoning_effort: 'high',
        temperature: 0.92,
        user_prompt: 'Create src/hello.ts from the UI screenshot',
        handoff_from_local: true,
        partial_assistant_text: 'Started reading component...',
        workspace_context: {
          workspace_name: 'demo-repo',
          tree_lines: ['package.json', 'assets/mock.jpg'],
          files: [{ path: 'package.json', content: '{"name":"demo"}' }],
          images: [{ path: 'assets/mock.jpg', data_url: 'data:image/jpeg;base64,/9j/4AAQ', mime_type: 'image/jpeg' }],
        },
      };
      const nullishStartRes = await app.inject({
        method: 'POST',
        url: '/v1/ai/runs',
        headers: proofHeaders(sessionA, 'POST', '/v1/ai/runs', nullishHandoffPayload),
        payload: nullishHandoffPayload,
      });
      expect(nullishStartRes.statusCode).toBe(201);
      expect(nullishStartRes.json().run.id).toMatch(/^crun_/);

      // Voice STT prefers Cloudflare Whisper Large v3 Turbo cleanly when configured
      const sttPayload = {
        audio_base64: Buffer.from('RIFF....WAVEfmt ').toString('base64'),
        format: 'wav',
      };
      const sttRes = await app.inject({
        method: 'POST',
        url: '/v1/voice/transcribe',
        headers: proofHeaders(sessionA, 'POST', '/v1/voice/transcribe', sttPayload),
        payload: sttPayload,
      });
      expect(sttRes.statusCode).toBe(200);
      expect(sttRes.json().text).toBe('Salom Kai, Cloudflare Whisper tayyor!');
      expect(sttRes.json().provider).toBe('cloudflare-whisper');
    } finally {
      await app.close();
      await db.close();
    }
  });

  it('continues /v1/ai/runs automatically when goal_mode is active and strips completion sentinel', async () => {
    const db = await createDatabase();
    process.env.JWT_SECRET = 'test-cloud-runs-goal-jwt-123';
    process.env.NVIDIA_NIM_API_KEY = 'nvapi-cloud-goal-test-key';

    let stepCall = 0;
    const seenBodies: string[] = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.includes('integrate.api.nvidia.com')) {
        stepCall += 1;
        seenBodies.push(String(init?.body || ''));
        if (stepCall === 1) {
          return new Response(
            JSON.stringify({
              choices: [
                {
                  finish_reason: 'stop',
                  message: {
                    content: '1-qism yakunlandi, keyin davom ettiraman.',
                  },
                },
              ],
              usage: { total_tokens: 120 },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        return new Response(
          JSON.stringify({
            choices: [
              {
                finish_reason: 'stop',
                message: {
                  content: 'Barcha bosqichlar yakunlandi.\n<!-- GOAL_COMPLETE -->',
                },
              },
            ],
            usage: { total_tokens: 210 },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      throw new Error(`Unexpected fetch URL in goal_mode cloud test: ${url}`);
    };

    await db.query(`INSERT INTO users(id, email, display_name) VALUES ('usr_goal', 'goal@gmail.com', 'Goal User')`);
    const app = await buildCloudApp(db, { fetchFn: mockFetch });
    const proofGoal = await issueDeviceProof(db, { userId: 'usr_goal' });
    const goalSession = {
      access_token: signAccessToken('usr_goal', 'goal@gmail.com', 900, proofGoal.device_id),
      device_id: proofGoal.device_id,
      client_binding_secret: proofGoal.client_binding_secret,
    };

    try {
      const startPayload = {
        idempotency_key: 'idem_cloud_goal_1',
        model_id: 'gemini-4-neon',
        user_prompt: 'Build and verify all parts before finishing',
        goal_mode: true,
      };
      const startRes = await app.inject({
        method: 'POST',
        url: '/v1/ai/runs',
        headers: proofHeaders(goalSession, 'POST', '/v1/ai/runs', startPayload),
        payload: startPayload,
      });
      expect(startRes.statusCode).toBe(201);
      const runId = startRes.json().run_id as string;

      let detailJson: any = null;
      for (let i = 0; i < 40; i++) {
        const res = await app.inject({
          method: 'GET',
          url: `/v1/ai/runs/${runId}`,
          headers: proofHeaders(goalSession, 'GET', `/v1/ai/runs/${runId}`),
        });
        const parsed = res.json();
        if (parsed.run?.status === 'completed' || parsed.run?.status === 'failed') {
          detailJson = parsed;
          break;
        }
        await new Promise((r) => setTimeout(r, 25));
      }

      expect(detailJson).not.toBeNull();
      expect(detailJson.run.status).toBe('completed');
      expect(detailJson.run.final_text).toContain('Barcha bosqichlar yakunlandi.');
      expect(detailJson.run.final_text).not.toContain('<!-- GOAL_COMPLETE -->');
      expect(stepCall).toBe(2);
      expect(seenBodies[1]).toContain('GOAL');
      const syncPath = `/v1/ai/runs/sync?run_id=${encodeURIComponent(runId)}&after_seq=0`;
      const syncRes = await app.inject({
        method: 'GET',
        url: syncPath,
        headers: proofHeaders(goalSession, 'GET', syncPath),
      });
      const eventKinds = (syncRes.json().events || []).map((e: any) => e.kind);
      expect(eventKinds).toContain('goal_continuation_enforced');
    } finally {
      await app.close();
      await db.close();
    }
  });

  it('routes NVIDIA NIM -> OpenCode with Circuit Breaker failover, safe sampling bounds, and never uses gpt-oss 120B', async () => {
    const breaker = new ProviderCircuitBreaker();
    const seenUrls: string[] = [];
    const seenModels: string[] = [];

    // Ensure RunCrate is completely removed and gpt-oss 120B remains excluded from OpenCode routing tables
    const catalog = getProviderModelCatalog();
    expect(Object.keys(catalog)).toEqual([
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
    for (const models of [...Object.values(OPENCODE_MODEL_MAP), catalog.nvidia_nim, catalog.opencode]) {
      expect(models.some((m) => m.toLowerCase().includes('gpt-oss'))).toBe(false);
    }

    // Verify null sampling params are stripped and bounded safely at the deterministic 0.4 default
    const safeFromNull = buildNimUpstreamPayload(
      { model: 'gemini-4-kripton', messages: [], temperature: null, top_p: null },
      'z-ai/glm-5.3-flash',
      'high',
    );
    expect(safeFromNull.temperature).toBe(0.4);
    expect(safeFromNull.top_p).toBe(0.95);
    expect(safeFromNull.max_tokens).toBe(16_384);

    const clampedHigh = buildNimUpstreamPayload(
      { model: 'gemini-4-kripton', messages: [], temperature: 1.9, top_p: 1.0, max_tokens: 256 },
      'z-ai/glm-5.3-flash',
      'medium',
    );
    expect(clampedHigh.temperature).toBe(1.0);
    expect(clampedHigh.top_p).toBe(0.95);
    expect(clampedHigh.max_tokens).toBe(2048);

    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      const body = init?.body ? JSON.parse(String(init.body)) : {};
      seenUrls.push(url);
      seenModels.push(String(body.model || ''));

      if (url.startsWith('https://integrate.api.nvidia.com/v1')) {
        expect(typeof body.temperature).toBe('number');
        expect(body.temperature).toBeGreaterThanOrEqual(0.05);
        expect(body.temperature).toBeLessThanOrEqual(1.0);
        return new Response(JSON.stringify({ error: { message: 'NVIDIA NIM busy rate limit' } }), {
          status: 429,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.startsWith('https://opencode.ai/zen/v1')) {
        expect(body.chat_template_kwargs).toBeUndefined();
        return new Response(
          JSON.stringify({
            choices: [{ message: { content: 'Handled via Tier 2 relay failover!' } }],
            usage: { total_tokens: 55 },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response('unexpected', { status: 500 });
    };

    const res1 = await dispatchMultiProviderChat({
      fetchFn: mockFetch,
      body: { model: 'gemini-4-kripton', messages: [{ role: 'user', content: 'Design system' }], temperature: null },
      requestedModel: 'gemini-4-kripton',
      effectiveEffort: 'high',
      hasImages: false,
      breaker,
      backoffOpts: { baseMs: 0, maxMs: 0 },
      env: {
        NVIDIA_NIM_API_KEY: 'nim_test_1',
        OPENCODE_API_KEY: 'oc_test_1',
      },
    });
    expect(res1.upstreamResp?.status).toBe(200);
    expect(res1.provider).toBe('opencode');
    expect(res1.providerTier).toBe('tier2-relay');
    expect(res1.failoverCount).toBe(1);
    expect(seenModels).toEqual(['z-ai/glm-5.3-flash', 'deepseek-v4.1-flash-free']);
    expect(breaker.isOpen('nvidia_nim')).toBe(true);
    expect(breaker.isOpen('opencode')).toBe(false);

    // Subsequent non-vision call skips open NVIDIA NIM directly to OpenCode
    seenModels.length = 0;
    const res2 = await dispatchMultiProviderChat({
      fetchFn: mockFetch,
      body: { model: 'gemini-4-neon', messages: [{ role: 'user', content: 'Quick check' }] },
      requestedModel: 'gemini-4-neon',
      effectiveEffort: 'low',
      hasImages: false,
      breaker,
      backoffOpts: { baseMs: 0, maxMs: 0 },
      env: {
        NVIDIA_NIM_API_KEY: 'nim_test_1',
        OPENCODE_API_KEY: 'oc_test_1',
      },
    });
    expect(res2.provider).toBe('opencode');
    expect(res2.failoverCount).toBe(0);
    expect(seenModels).toEqual(['nemotron-3.5-lightning-free']);

    // Vision requests hit NVIDIA NIM first when healthy (without hitting OpenCode)
    const freshBreaker = new ProviderCircuitBreaker();
    const visionModels: string[] = [];
    const visionFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      const body = JSON.parse(String(init?.body || '{}'));
      visionModels.push(`${url}::${body.model}`);
      return new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    };
    const resVision = await dispatchMultiProviderChat({
      fetchFn: visionFetch,
      body: { model: 'gemini-4-hydrogen', messages: [{ role: 'user', content: 'img' }] },
      requestedModel: 'gemini-4-hydrogen',
      effectiveEffort: 'low',
      hasImages: true,
      breaker: freshBreaker,
      backoffOpts: { baseMs: 0, maxMs: 0 },
      env: {
        OPENCODE_API_KEY: 'oc_test_1',
        NVIDIA_NIM_API_KEY: 'nim_test_1',
      },
    });
    expect(resVision.provider).toBe('nvidia_nim');
    expect(visionModels.some((s) => s.includes('opencode.ai'))).toBe(false);
    expect(visionModels[0]).toContain('qwen/qwen4-35b-a3b');
  });

  it('enforces client proof anti-abuse and exposes Admin users/chats audit only to ADMIN_EMAILS', async () => {
    const db = await createDatabase();
    const prevOpenCode = process.env.OPENCODE_API_KEY;
    const prevNim = process.env.NVIDIA_NIM_API_KEY;
    const prevAdmins = process.env.ADMIN_EMAILS;

    delete process.env.OPENCODE_API_KEY;
    process.env.NVIDIA_NIM_API_KEY = 'nim_audit_key';
    process.env.ADMIN_EMAILS = 'qosimovaumida345@gmail.com';

    const app = await buildCloudApp(db, {
      verifyGoogleToken: async ({ id_token }) => {
        if (id_token === 'admin') return { email: 'qosimovaumida345@gmail.com', name: 'Kai Admin' };
        if (id_token === 'alice') return { email: 'alice.audit@gmail.com', name: 'Alice' };
        throw new Error('bad tok');
      },
      fetchFn: async () =>
        new Response(
          JSON.stringify({
            choices: [{ message: { content: 'Audit logged reply', reasoning_content: 'Thought step' } }],
            usage: { prompt_tokens: 15, completion_tokens: 25, total_tokens: 40 },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
    });

    try {
      const adminSess = (
        await app.inject({ method: 'POST', url: '/v1/auth/google', payload: { id_token: 'admin' } })
      ).json();
      const aliceSess = (
        await app.inject({
          method: 'POST',
          url: '/v1/auth/google',
          payload: { id_token: 'alice', client_app: 'gemini-bots-desktop', client_version: '1.0.8' },
        })
      ).json();
      expect(aliceSess.device_id).toMatch(/^dev_/);
      expect(aliceSess.client_binding_secret).toMatch(/^cbs_/);

      const chatPayload = {
        model: 'gemini-4-neon',
        messages: [{ role: 'user', content: 'Audit this secret message for Kai' }],
        stream: false,
      };

      // 1. Missing client proof headers -> 403
      const missingProof = await app.inject({
        method: 'POST',
        url: '/v1/ai/chat/completions',
        headers: { authorization: `Bearer ${aliceSess.access_token}` },
        payload: chatPayload,
      });
      expect(missingProof.statusCode).toBe(403);
      expect(missingProof.json().code).toBe('unauthorized_client_app');

      // 2. Spoofed non-Studio client header (e.g. curl/8.0) -> 403
      const curlSpoof = await app.inject({
        method: 'POST',
        url: '/v1/ai/chat/completions',
        headers: buildSignedProofHeaders({
          accessToken: aliceSess.access_token,
          deviceId: aliceSess.device_id,
          secret: aliceSess.client_binding_secret,
          method: 'POST',
          path: '/v1/ai/chat/completions',
          body: chatPayload,
          clientHeader: 'curl/8.4.0',
        }),
        payload: chatPayload,
      });
      expect(curlSpoof.statusCode).toBe(403);
      expect(curlSpoof.json().code).toBe('unauthorized_client_app');

      // 3. Tampered payload body -> 403 client_proof_invalid
      const signedForOriginal = proofHeaders(aliceSess, 'POST', '/v1/ai/chat/completions', chatPayload);
      const tampered = await app.inject({
        method: 'POST',
        url: '/v1/ai/chat/completions',
        headers: signedForOriginal,
        payload: { ...chatPayload, model: 'gemini-4-kripton' },
      });
      expect(tampered.statusCode).toBe(403);
      expect(tampered.json().code).toBe('client_proof_invalid');

      // 4. Expired timestamp -> 403 client_proof_expired
      const expired = await app.inject({
        method: 'POST',
        url: '/v1/ai/chat/completions',
        headers: buildSignedProofHeaders({
          accessToken: aliceSess.access_token,
          deviceId: aliceSess.device_id,
          secret: aliceSess.client_binding_secret,
          method: 'POST',
          path: '/v1/ai/chat/completions',
          body: chatPayload,
          timestampSec: Math.floor(Date.now() / 1000) - 600,
        }),
        payload: chatPayload,
      });
      expect(expired.statusCode).toBe(403);
      expect(expired.json().code).toBe('client_proof_expired');

      // 5. Valid signed request succeeds via NVIDIA NIM (tier3-core) & replay nonce is rejected
      const replayHeaders = proofHeaders(aliceSess, 'POST', '/v1/ai/chat/completions', chatPayload);
      const okChat = await app.inject({
        method: 'POST',
        url: '/v1/ai/chat/completions',
        headers: replayHeaders,
        payload: chatPayload,
      });
      expect(okChat.statusCode).toBe(200);
      expect(okChat.headers['x-studio-provider-tier']).toBe('tier3-core');

      const replayed = await app.inject({
        method: 'POST',
        url: '/v1/ai/chat/completions',
        headers: replayHeaders,
        payload: chatPayload,
      });
      expect(replayed.statusCode).toBe(403);
      expect(replayed.json().code).toBe('client_proof_replay');

      // 6. Non-admin gets 403 on ALL new Admin endpoints
      for (const ep of [
        '/v1/admin/users',
        `/v1/admin/users/${aliceSess.user.id}/chats`,
        '/v1/admin/chats',
        '/v1/admin/providers/health',
      ]) {
        const denied = await app.inject({
          method: 'GET',
          url: ep,
          headers: { authorization: `Bearer ${aliceSess.access_token}` },
        });
        expect(denied.statusCode).toBe(403);
      }

      // 7. Admin views users, Alice's chats, global feed, and provider health
      const usersRes = await app.inject({
        method: 'GET',
        url: '/v1/admin/users?sort=chats&q=alice',
        headers: { authorization: `Bearer ${adminSess.access_token}` },
      });
      expect(usersRes.statusCode).toBe(200);
      expect(usersRes.json().users).toHaveLength(1);
      expect(usersRes.json().users[0].email).toBe('alice.audit@gmail.com');
      expect(usersRes.json().users[0].total_chats).toBe(1);
      expect(usersRes.json().users[0].active_devices).toBe(1);

      const userChatsRes = await app.inject({
        method: 'GET',
        url: `/v1/admin/users/${aliceSess.user.id}/chats`,
        headers: { authorization: `Bearer ${adminSess.access_token}` },
      });
      expect(userChatsRes.statusCode).toBe(200);
      expect(userChatsRes.json().chats[0].user_message).toBe('Audit this secret message for Kai');
      expect(userChatsRes.json().chats[0].assistant_response).toBe('Audit logged reply');
      expect(userChatsRes.json().chats[0].provider_tier).toBe('tier3-core');

      const healthRes = await app.inject({
        method: 'GET',
        url: '/v1/admin/providers/health',
        headers: { authorization: `Bearer ${adminSess.access_token}` },
      });
      expect(healthRes.statusCode).toBe(200);
      expect(healthRes.json().providers.some((p: any) => p.provider === 'runcrate')).toBe(false);
      expect(healthRes.json().providers.find((p: any) => p.provider === 'nvidia_nim').success_count).toBe(1);

      // 8. Admin revokes Alice's device -> Alice immediately gets 403 client_proof_revoked
      const revokeRes = await app.inject({
        method: 'POST',
        url: `/v1/admin/devices/${aliceSess.device_id}/revoke`,
        headers: { authorization: `Bearer ${adminSess.access_token}` },
      });
      expect(revokeRes.statusCode).toBe(200);

      const postRevoke = await app.inject({
        method: 'POST',
        url: '/v1/ai/chat/completions',
        headers: proofHeaders(aliceSess, 'POST', '/v1/ai/chat/completions', chatPayload),
        payload: chatPayload,
      });
      expect(postRevoke.statusCode).toBe(403);
      expect(postRevoke.json().code).toBe('client_proof_revoked');
    } finally {
      if (prevOpenCode === undefined) delete process.env.OPENCODE_API_KEY;
      else process.env.OPENCODE_API_KEY = prevOpenCode;
      if (prevNim === undefined) delete process.env.NVIDIA_NIM_API_KEY;
      else process.env.NVIDIA_NIM_API_KEY = prevNim;
      if (prevAdmins === undefined) delete process.env.ADMIN_EMAILS;
      else process.env.ADMIN_EMAILS = prevAdmins;
      await app.close();
      await db.close();
    }
  });

  it('supports Admin Live Provider/Model Routing, auto-purges RunCrate/disabled models, unified user chat visibility, composable Cloud modes, and sandbox verifier', async () => {
    const db = await createDatabase();
    const prevOpenCode = process.env.OPENCODE_API_KEY;
    const prevNim = process.env.NVIDIA_NIM_API_KEY;
    const prevAdmins = process.env.ADMIN_EMAILS;

    process.env.OPENCODE_API_KEY = 'oc_route_key';
    process.env.NVIDIA_NIM_API_KEY = 'nim_route_key';
    process.env.ADMIN_EMAILS = 'qosimovaumida345@gmail.com';

    const hitUrls: string[] = [];
    const hitModels: string[] = [];

    const app = await buildCloudApp(db, {
      verifyGoogleToken: async ({ id_token }) => {
        if (id_token === 'admin') return { email: 'qosimovaumida345@gmail.com', name: 'Kai Admin' };
        if (id_token === 'bob') return { email: 'bob.user@gmail.com', name: 'Bob' };
        throw new Error('bad tok');
      },
      fetchFn: async (url: any, init?: any) => {
        hitUrls.push(String(url));
        const parsed = init?.body ? JSON.parse(String(init.body)) : {};
        if (parsed.model) hitModels.push(String(parsed.model));
        return new Response(
          JSON.stringify({
            choices: [{ message: { content: 'Live routed response ok' } }],
            usage: { prompt_tokens: 10, completion_tokens: 12, total_tokens: 22 },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      },
    });

    try {
      const adminSess = (
        await app.inject({ method: 'POST', url: '/v1/auth/google', payload: { id_token: 'admin' } })
      ).json();
      const bobSess = (
        await app.inject({
          method: 'POST',
          url: '/v1/auth/google',
          payload: { id_token: 'bob', client_app: 'gemini-bots-desktop', client_version: '1.1.0' },
        })
      ).json();

      // 1. Admin reads & updates live provider + model routing
      const getRoutingRes = await app.inject({
        method: 'GET',
        url: '/v1/admin/providers/routing',
        headers: { authorization: `Bearer ${adminSess.access_token}` },
      });
      expect(getRoutingRes.statusCode).toBe(200);
      expect(getRoutingRes.json().routing.mode).toBe('auto');
      expect(Object.keys(getRoutingRes.json().catalog)).toEqual([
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

      // Disabling opencode automatically purges opencode-exclusive overrides
      const purgeRes = await app.inject({
        method: 'PUT',
        url: '/v1/admin/providers/routing',
        headers: { authorization: `Bearer ${adminSess.access_token}` },
        payload: {
          mode: 'auto',
          disabled_providers: ['opencode'],
          global_model_override: 'deepseek-v4.1-flash-free',
          model_overrides: {
            'gemini-4-kripton': 'mimo-v2.6-flash-free',
            'gemini-4-neon': 'qwen/qwen4-35b-a3b',
          },
        },
      });
      expect(purgeRes.statusCode).toBe(200);
      expect(purgeRes.json().routing.global_model_override).toBeNull();
      expect(purgeRes.json().routing.model_overrides).toEqual({
        'gemini-4-neon': 'qwen/qwen4-35b-a3b',
      });

      // Legacy runcrate rows in Postgres are auto-healed when AdminRoutingStore loads
      await db.query(
        `UPDATE admin_routing_config
            SET mode = 'pinned',
                pinned_provider = 'runcrate',
                provider_order_json = '["runcrate","opencode","nvidia_nim"]'::jsonb,
                disabled_providers_json = '["runcrate"]'::jsonb,
                global_model_override = 'zai-org/GLM-5.3',
                model_overrides_json = '{"gemini-4-kripton":"deepseek-ai/DeepSeek-V4.1-Flash"}'::jsonb
          WHERE id = 'default'`,
      );
      const healedStore = new AdminRoutingStore();
      const healedConfig = await healedStore.load(db);
      expect(healedConfig.mode).toBe('auto');
      expect(healedConfig.pinned_provider).toBeNull();
      expect(healedConfig.provider_order).toEqual([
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
      expect(healedConfig.disabled_providers).toEqual([]);
      expect(healedConfig.global_model_override).toBeNull();
      expect(healedConfig.model_overrides).toEqual({});

      const putRoutingRes = await app.inject({
        method: 'PUT',
        url: '/v1/admin/providers/routing',
        headers: { authorization: `Bearer ${adminSess.access_token}` },
        payload: {
          mode: 'pinned',
          pinned_provider: 'opencode',
          disabled_providers: [],
          global_model_override: 'opencode-live-override-v1',
          model_overrides: {},
        },
      });
      expect(putRoutingRes.statusCode).toBe(200);
      expect(putRoutingRes.json().routing.mode).toBe('pinned');
      expect(putRoutingRes.json().routing.pinned_provider).toBe('opencode');

      // 2. Chat completion routes immediately to pinned opencode + override model
      const chatPayload = {
        model: 'gemini-4-neon',
        messages: [{ role: 'user', content: 'Test live pinned route' }],
        stream: false,
      };
      const chatRes = await app.inject({
        method: 'POST',
        url: '/v1/ai/chat/completions',
        headers: proofHeaders(bobSess, 'POST', '/v1/ai/chat/completions', chatPayload),
        payload: chatPayload,
      });
      expect(chatRes.statusCode).toBe(200);
      expect(hitUrls[0]).toContain('opencode.ai');
      expect(hitModels[0]).toBe('opencode-live-override-v1');

      // 3. Composable Cloud Run flags (boost + teamwork + swarm + council + full workspace)
      const cloudRunPayload = {
        idempotency_key: 'idem_bob_cloud_1',
        conversation_id: 'conv_bob_1',
        user_prompt: 'Inspect repo and verify everything cleanly',
        model_id: 'gemini-4-neon',
        goal_mode: true,
        boost_mode: true,
        teamwork_mode: true,
        swarm_mode: true,
        council_mode: true,
        workspace_context: {
          workspace_name: 'demo',
          files: [{ path: 'src/index.js', content: 'export const v = 1;\n' }],
        },
      };
      const runRes = await app.inject({
        method: 'POST',
        url: '/v1/ai/runs',
        headers: proofHeaders(bobSess, 'POST', '/v1/ai/runs', cloudRunPayload),
        payload: cloudRunPayload,
      });
      expect(runRes.statusCode).toBe(201);
      expect(runRes.json().run.id).toMatch(/^crun_/);

      // 4. Unified admin chats merges both chat completions & runs for Bob
      const unifiedChatsRes = await app.inject({
        method: 'GET',
        url: '/v1/admin/chats?limit=30',
        headers: { authorization: `Bearer ${adminSess.access_token}` },
      });
      expect(unifiedChatsRes.statusCode).toBe(200);
      const bobChats = unifiedChatsRes.json().chats.filter((c: any) => c.user_email === 'bob.user@gmail.com');
      expect(bobChats.length).toBeGreaterThanOrEqual(2);

      // 5. Ephemeral Cloud sandbox verifier catches broken JS/JSON and passes clean code
      const validFiles = new Map<string, string>([
        ['ok.js', 'const sum = (a, b) => a + b;\nconsole.log(sum(2, 3));\n'],
        ['cfg.json', '{"ok": true}'],
      ]);
      const okVerify = await runCloudWorkspaceVerify(validFiles);
      expect(okVerify.ok).toBe(true);
      expect(okVerify.errors).toHaveLength(0);

      const badFiles = new Map<string, string>([
        ['broken.js', 'function oops( { return 1; }\n'],
        ['bad.json', '{ "missing": '],
      ]);
      const badVerify = await runCloudWorkspaceVerify(badFiles);
      expect(badVerify.ok).toBe(false);
      expect(badVerify.errors.some((e) => e.path === 'broken.js')).toBe(true);
      expect(badVerify.errors.some((e) => e.path === 'bad.json')).toBe(true);
    } finally {
      if (prevOpenCode === undefined) delete process.env.OPENCODE_API_KEY;
      else process.env.OPENCODE_API_KEY = prevOpenCode;
      if (prevNim === undefined) delete process.env.NVIDIA_NIM_API_KEY;
      else process.env.NVIDIA_NIM_API_KEY = prevNim;
      if (prevAdmins === undefined) delete process.env.ADMIN_EMAILS;
      else process.env.ADMIN_EMAILS = prevAdmins;
      await app.close();
      await db.close();
    }
  });

  it('executes surgical edit_workspace_file, textual <tool_call>/<invoke>, real diffs, compaction, stall watchdog retry, steering & checkpoint boot resume', async () => {
    // 1. Unit checks for real unified diff, textual tool parsing, gibberish guard, and compaction
    const realDiff = buildRealUnifiedDiff(
      'src/app.ts',
      'const a = 1;\nconst b = 2;\nconst c = 3;\n',
      'const a = 1;\nconst b = 99;\nconst c = 3;\n',
      'upsert',
    );
    expect(realDiff.addedLines).toBe(1);
    expect(realDiff.removedLines).toBe(1);
    expect(realDiff.unifiedDiff).toContain('-const b = 2;');
    expect(realDiff.unifiedDiff).toContain('+const b = 99;');

    const txtParsed = extractTextualToolCallsAndSanitize(
      'Checking...\n<tool_call>{"name":"edit_workspace_file","arguments":{"path":"src/index.js","edits":[{"target":"v = 1","replacement":"v = 2"}],"summary":"bump"}}</tool_call>\n<invoke name="update_cloud_plan"><parameter name="steps">[{"title":"Edit","status":"done"}]</parameter></invoke>',
    );
    expect(txtParsed.cleanText).toBe('Checking...');
    expect(txtParsed.extractedToolCalls.map((t) => t.function.name)).toEqual([
      'edit_workspace_file',
      'update_cloud_plan',
    ]);

    const collapsedText = `${'abc '.repeat(90)}롤 몆 مصر отесть ブロ 的主张 র্তหญิง`;
    expect(detectMultilingualGibberish(collapsedText, 0)).toBe(true);

    const compacted = compactCloudMessages(
      [
        { role: 'system', content: 'sys' },
        { role: 'user', content: 'fix repo' },
        { role: 'assistant', content: 'step 1', tool_calls: [{ id: '1', type: 'function', function: { name: 'read_workspace_file', arguments: '{}' } }] },
        { role: 'tool', tool_call_id: '1', content: 'X'.repeat(5000) },
        { role: 'user', content: 'recent note' },
      ],
      { maxContextChars: 4200, modifiedPaths: ['src/index.js'] },
    );
    expect(JSON.stringify(compacted).length).toBeLessThanOrEqual(4200);

    // 2. End-to-end Cloud Run with stall watchdog retry, XML tool call, surgical edit, verification stop-gate & live steering
    const db = await createDatabase();
    const prevNim = process.env.NVIDIA_NIM_API_KEY;
    const prevOc = process.env.OPENCODE_API_KEY;
    const prevGeminiKeys = process.env.GEMINI_API_KEYS;
    const prevGeminiKey = process.env.GEMINI_API_KEY;
    const prevGoogleKeys = process.env.GOOGLE_API_KEYS;
    const prevGoogleKey = process.env.GOOGLE_API_KEY;
    process.env.NVIDIA_NIM_API_KEY = 'nim_watchdog_key';
    delete process.env.OPENCODE_API_KEY;
    delete process.env.GEMINI_API_KEYS;
    delete process.env.GEMINI_API_KEY;
    delete process.env.GOOGLE_API_KEYS;
    delete process.env.GOOGLE_API_KEY;

    let turnAttempt = 0;
    const seenUserMessages: string[] = [];
    const encoder = new TextEncoder();

    const app = await buildCloudApp(db, {
      verifyGoogleToken: async () => ({ email: 'kai.cloud@gmail.com', name: 'Kai' }),
      cloudRunOptions: {
        connectTimeoutMs: 500,
        chunkStallTimeoutMs: 120,
        turnTimeoutMs: 3000,
        heartbeatIntervalMs: 80,
        retryBaseMs: 20,
      },
      fetchFn: async (_url, init) => {
        turnAttempt += 1;
        const reqBody = init?.body ? JSON.parse(String(init.body)) : {};
        seenUserMessages.push(JSON.stringify(reqBody.messages || []));

        // Turn 1: Stall indefinitely after initial header so chunkStallTimeoutMs triggers & retries!
        if (turnAttempt === 1) {
          const hangingStream = new ReadableStream({
            start() {
              // Intentionally emit zero chunks and never close -> stall watchdog must abort and retry
            },
          });
          return new Response(hangingStream, {
            status: 200,
            headers: { 'Content-Type': 'text/event-stream' },
          });
        }

        // Turn 2 (retry): Model emits textual <tool_call> edit with intentional syntax error first to test verify stop-gate
        if (turnAttempt === 2) {
          const sse = [
            `data: ${JSON.stringify({
              choices: [
                {
                  delta: {
                    content:
                      '<tool_call>{"name":"edit_workspace_file","arguments":{"path":"src/calc.js","edits":[{"target":"return a + b;","replacement":"return a + b; ("}],"summary":"Broken edit first"}}</tool_call>',
                  },
                  finish_reason: 'stop',
                },
              ],
            })}\n\n`,
            'data: [DONE]\n\n',
          ].join('');
          return new Response(sse, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
        }

        // Turn 3: Model tries to finish immediately, triggering auto-verification failure loop
        if (turnAttempt === 3) {
          return new Response(
            JSON.stringify({
              choices: [{ message: { content: 'Done early' }, finish_reason: 'stop' }],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }

        // Turn 4: Fixes syntax error via surgical edit_workspace_file AND coalesces patch on same file
        if (turnAttempt === 4) {
          return new Response(
            JSON.stringify({
              choices: [
                {
                  message: {
                    content: '',
                    tool_calls: [
                      {
                        id: 'tc_fix_calc',
                        type: 'function',
                        function: {
                          name: 'edit_workspace_file',
                          arguments: JSON.stringify({
                            path: 'src/calc.js',
                            edits: [{ target: 'return a + b; (', replacement: 'return a * b;' }],
                            summary: 'Fix syntax & multiply cleanly',
                          }),
                        },
                      },
                    ],
                  },
                  finish_reason: 'tool_calls',
                },
              ],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }

        // Turn 5: Final verified response
        const finalStream = new ReadableStream({
          start(controller) {
            controller.enqueue(
              encoder.encode(
                `data: ${JSON.stringify({
                  choices: [{ delta: { content: 'All fixed cleanly!' }, finish_reason: 'stop' }],
                })}\n\n`,
              ),
            );
            controller.enqueue(encoder.encode('data: [DONE]\n\n'));
            controller.close();
          },
        });
        return new Response(finalStream, {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream' },
        });
      },
    });

    try {
      const auth = (
        await app.inject({
          method: 'POST',
          url: '/v1/auth/google',
          payload: { id_token: 'kai', client_app: 'gemini-bots-desktop', client_version: '1.1.2' },
        })
      ).json();

      const startPayload = {
        idempotency_key: 'idem_cloud_overhaul_1',
        model_id: 'gemini-4-neon',
        permission_profile: 'full_access',
        user_prompt: 'Fix src/calc.js multiply logic cleanly',
        workspace_context: {
          workspace_name: 'demo-repo',
          files: [
            { path: 'src/calc.js', content: 'export function mul(a, b) {\n  return a + b;\n}\n' },
            { path: 'src/other.js', content: 'export const x = 1;\n' },
            { path: 'package.json', content: '{"name":"demo-repo"}\n' },
          ],
        },
      };
      const startRes = await app.inject({
        method: 'POST',
        url: '/v1/ai/runs',
        headers: proofHeaders(auth, 'POST', '/v1/ai/runs', startPayload),
        payload: startPayload,
      });
      expect(startRes.statusCode).toBe(201);
      const runId = startRes.json().run_id as string;

      // Test live Cloud steering endpoint while run is active
      const steerPayload = { message: 'Keep mul pure without logs' };
      const steerRes = await app.inject({
        method: 'POST',
        url: `/v1/ai/runs/${runId}/steer`,
        headers: proofHeaders(auth, 'POST', `/v1/ai/runs/${runId}/steer`, steerPayload),
        payload: steerPayload,
      });
      expect(steerRes.statusCode).toBe(200);
      expect(steerRes.json().queued).toBe(true);

      let detail: any = null;
      for (let i = 0; i < 80; i++) {
        const res = await app.inject({
          method: 'GET',
          url: `/v1/ai/runs/${runId}`,
          headers: proofHeaders(auth, 'GET', `/v1/ai/runs/${runId}`),
        });
        const j = res.json();
        if (j.run?.status === 'completed' || j.run?.status === 'failed') {
          detail = j.run;
          break;
        }
        await new Promise((r) => setTimeout(r, 30));
      }

      expect(detail).not.toBeNull();
      expect(detail.status).toBe('completed');
      expect(detail.permission_profile).toBe('full_access');
      // Patch was coalesced to 1 clean latest patch for src/calc.js with real diff!
      expect(detail.pending_patches).toHaveLength(1);
      expect(detail.pending_patches[0].path).toBe('src/calc.js');
      expect(detail.pending_patches[0].content).toContain('return a * b;');
      expect(detail.pending_patches[0].unified_diff).toContain('-  return a + b;');
      expect(detail.pending_patches[0].unified_diff).toContain('+  return a * b;');

      // Steering note reached the model prompts
      expect(seenUserMessages.some((m) => m.includes('Keep mul pure without logs'))).toBe(true);

      // 3. Simulate server restart on an in-flight checkpoint -> recoverStaleRunsOnBoot() auto-resumes!
      const bootMgr = new CloudRunManager(
        db,
        async () =>
          new Response(
            JSON.stringify({
              choices: [{ message: { content: 'Resumed cleanly after restart!' }, finish_reason: 'stop' }],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          ),
        true,
        new ProviderCircuitBreaker(),
        undefined,
        { retryBaseMs: 10 },
      );
      const checkpointRunId = 'crun_resume_test_1';
      await db.query(
        `INSERT INTO runs(
           id, user_id, conversation_id, idempotency_key, model_id, status,
           execution_mode, permission_profile, user_prompt, checkpoint_json, resume_count, last_seq
         ) VALUES ($1,$2,$3,'idem_resume_1','gemini-4-neon','running','execute','full_access','Continue',$4,0,2)`,
        [
          checkpointRunId,
          auth.user.id,
          detail.conversation_id,
          JSON.stringify({
            version: 1,
            step: 0,
            convId: detail.conversation_id,
            effort: 'medium',
            executionMode: 'execute',
            permissionProfile: 'full_access',
            messages: [
              { role: 'system', content: 'sys' },
              { role: 'user', content: 'Continue task' },
            ],
            workspaceTreeLines: ['src/calc.js'],
            originalFiles: { 'src/calc.js': 'export const a = 1;\n' },
            modifiedFiles: {},
            pendingPatches: [],
            generatedImages: [],
            citations: [],
            planSteps: [],
            fullText: '',
            reasoningText: '',
            goalNudges: 0,
            lengthContinues: 0,
            verifyNudges: 0,
            stubNudges: 0,
            dirtySinceLastVerify: false,
            lastProviderTier: 'tier3-core',
            totalRunTokens: 0,
            startedAtMs: Date.now(),
            inputMeta: {
              userId: auth.user.id,
              userEmail: 'kai.cloud@gmail.com',
              modelId: 'gemini-4-neon',
              userPrompt: 'Continue task',
            },
          }),
        ],
      );
      const handled = await bootMgr.recoverStaleRunsOnBoot();
      expect(handled).toBe(1);

      let resumedRow: any = null;
      for (let i = 0; i < 40; i++) {
        const r = await bootMgr.getRunDetail(auth.user.id, checkpointRunId);
        if (r?.status === 'completed') {
          resumedRow = r;
          break;
        }
        await new Promise((res) => setTimeout(res, 25));
      }
      expect(resumedRow).not.toBeNull();
      expect(resumedRow.status).toBe('completed');
      expect(resumedRow.resume_count).toBe(1);
      expect(resumedRow.final_text).toBe('Resumed cleanly after restart!');
      await bootMgr.shutdownAll();
    } finally {
      if (prevNim === undefined) delete process.env.NVIDIA_NIM_API_KEY;
      else process.env.NVIDIA_NIM_API_KEY = prevNim;
      if (prevOc === undefined) delete process.env.OPENCODE_API_KEY;
      else process.env.OPENCODE_API_KEY = prevOc;
      if (prevGeminiKeys === undefined) delete process.env.GEMINI_API_KEYS;
      else process.env.GEMINI_API_KEYS = prevGeminiKeys;
      if (prevGeminiKey === undefined) delete process.env.GEMINI_API_KEY;
      else process.env.GEMINI_API_KEY = prevGeminiKey;
      if (prevGoogleKeys === undefined) delete process.env.GOOGLE_API_KEYS;
      else process.env.GOOGLE_API_KEYS = prevGoogleKeys;
      if (prevGoogleKey === undefined) delete process.env.GOOGLE_API_KEY;
      else process.env.GOOGLE_API_KEY = prevGoogleKey;
      await app.close();
      await db.close();
    }
  });

  it('executes update_focus and real Cloud Sandbox runs both isolated and via remote sandboxUrl', async () => {
    const db = await createDatabase();
    const prevNim = process.env.NVIDIA_NIM_API_KEY;
    const prevOc = process.env.OPENCODE_API_KEY;
    const prevGeminiKeys = process.env.GEMINI_API_KEYS;
    const prevGeminiKey = process.env.GEMINI_API_KEY;
    const prevGoogleKeys = process.env.GOOGLE_API_KEYS;
    const prevGoogleKey = process.env.GOOGLE_API_KEY;
    process.env.NVIDIA_NIM_API_KEY = 'nim_sbx_key';
    delete process.env.OPENCODE_API_KEY;
    delete process.env.GEMINI_API_KEYS;
    delete process.env.GEMINI_API_KEY;
    delete process.env.GOOGLE_API_KEYS;
    delete process.env.GOOGLE_API_KEY;

    let turn = 0;
    const sandboxCalls: Array<{ url: string; method: string }> = [];

    const app = await buildCloudApp(db, {
      verifyGoogleToken: async () => ({ email: 'kai.sbx@gmail.com', name: 'Kai' }),
      cloudRunOptions: {
        sandboxUrl: 'https://sandbox.mock.local',
        sandboxAuthToken: 'sbx_tok',
        retryBaseMs: 10,
      },
      fetchFn: async (input, init) => {
        const url = String(input);
        const method = String(init?.method || 'GET').toUpperCase();
        if (url.startsWith('https://sandbox.mock.local')) {
          sandboxCalls.push({ url, method });
          if (url.endsWith('/v1/sandboxes') && method === 'POST') {
            return new Response(JSON.stringify({ id: 'sbx_cloud_1' }), { status: 201 });
          }
          if (url.includes('/checkout')) {
            return new Response(JSON.stringify({ checked_out_files: ['app.js'] }), { status: 200 });
          }
          if (url.includes('/exec')) {
            return new Response(
              JSON.stringify({ exit_code: 0, stdout: 'SANDBOX_PASS=1', stderr: '', timed_out: false }),
              { status: 200 },
            );
          }
          return new Response(JSON.stringify({ destroyed: true }), { status: 200 });
        }

        turn += 1;
        if (turn === 1) {
          return new Response(
            JSON.stringify({
              choices: [
                {
                  message: {
                    content: '',
                    tool_calls: [
                      {
                        id: 'tc_focus_1',
                        type: 'function',
                        function: {
                          name: 'update_focus',
                          arguments: JSON.stringify({ focus: 'Running Cloud sandbox tests' }),
                        },
                      },
                      {
                        id: 'tc_sbx_1',
                        type: 'function',
                        function: {
                          name: 'run_cloud_sandbox',
                          arguments: JSON.stringify({ executable: 'node', args: ['-v'] }),
                        },
                      },
                    ],
                  },
                  finish_reason: 'tool_calls',
                },
              ],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }

        return new Response(
          JSON.stringify({
            choices: [{ message: { content: 'Sandbox verified!' }, finish_reason: 'stop' }],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      },
    });

    try {
      const auth = (
        await app.inject({
          method: 'POST',
          url: '/v1/auth/google',
          payload: { id_token: 'kai', client_app: 'gemini-bots-desktop', client_version: '1.1.2' },
        })
      ).json();

      const startPayload = {
        idempotency_key: 'idem_sbx_cloud_1',
        model_id: 'gemini-4-neon',
        user_prompt: 'Verify app.js in cloud sandbox',
        workspace_context: {
          workspace_name: 'sbx-demo',
          files: [{ path: 'app.js', content: 'console.log("ok");\n' }],
        },
      };
      const startRes = await app.inject({
        method: 'POST',
        url: '/v1/ai/runs',
        headers: proofHeaders(auth, 'POST', '/v1/ai/runs', startPayload),
        payload: startPayload,
      });
      expect(startRes.statusCode).toBe(201);
      const runId = startRes.json().run_id as string;

      let detail: any = null;
      for (let i = 0; i < 60; i++) {
        const res = await app.inject({
          method: 'GET',
          url: `/v1/ai/runs/${runId}`,
          headers: proofHeaders(auth, 'GET', `/v1/ai/runs/${runId}`),
        });
        const j = res.json();
        if (j.run?.status === 'completed' || j.run?.status === 'failed') {
          detail = j.run;
          break;
        }
        await new Promise((r) => setTimeout(r, 25));
      }

      const syncPath = `/v1/ai/runs/sync?run_id=${encodeURIComponent(runId)}&after_seq=0`;
      const syncRes = await app.inject({
        method: 'GET',
        url: syncPath,
        headers: proofHeaders(auth, 'GET', syncPath),
      });
      const events: any[] = syncRes.json().events || [];

      expect(detail?.status).toBe('completed');
      expect(events.some((e) => e.kind === 'focus_updated')).toBe(true);
      expect(events.some((e) => e.kind === 'cloud_sandbox_executed')).toBe(true);
      expect(sandboxCalls.some((c) => c.url.endsWith('/v1/sandboxes/sbx_cloud_1/exec'))).toBe(true);
      expect(sandboxCalls.some((c) => c.method === 'DELETE')).toBe(true);
    } finally {
      if (prevNim === undefined) delete process.env.NVIDIA_NIM_API_KEY;
      else process.env.NVIDIA_NIM_API_KEY = prevNim;
      if (prevOc === undefined) delete process.env.OPENCODE_API_KEY;
      else process.env.OPENCODE_API_KEY = prevOc;
      if (prevGeminiKeys === undefined) delete process.env.GEMINI_API_KEYS;
      else process.env.GEMINI_API_KEYS = prevGeminiKeys;
      if (prevGeminiKey === undefined) delete process.env.GEMINI_API_KEY;
      else process.env.GEMINI_API_KEY = prevGeminiKey;
      if (prevGoogleKeys === undefined) delete process.env.GOOGLE_API_KEYS;
      else process.env.GOOGLE_API_KEYS = prevGoogleKeys;
      if (prevGoogleKey === undefined) delete process.env.GOOGLE_API_KEY;
      else process.env.GOOGLE_API_KEY = prevGoogleKey;
      await app.close();
      await db.close();
    }
  });

  it('offloads Cloud Runs via HMAC to external Cloudflare Worker, enforces RAM guardrail, and exposes /v1/cloud-runs/health', async () => {
    const { signWorkerRequest } = await import('../src/workerBridge.js');
    const db = await createDatabase();
    const workerDispatches: Array<{ url: string; headers: any; body: any }> = [];

    const app = await buildCloudApp(db, {
      verifyGoogleToken: async () => ({ email: 'worker.kai@gmail.com', name: 'Kai' }),
      cloudRunOptions: {
        workerUrl: 'https://worker.cf.example',
        workerSecret: 'super-worker-secret-abc',
        publicBaseUrl: 'https://render-api.example',
        sandboxUrl: 'https://sandbox.leapcell.example',
        memoryLimitMb: 512,
        memoryWarnMb: 370,
        memoryCriticalMb: 430,
        memoryUsageProvider: () => ({
          rss: 112 * 1024 * 1024,
          heapUsed: 48 * 1024 * 1024,
          heapTotal: 64 * 1024 * 1024,
        }),
      },
      fetchFn: async (input, init) => {
        const url = String(input);
        if (url === 'https://worker.cf.example/v1/worker/runs/dispatch') {
          workerDispatches.push({
            url,
            headers: init?.headers || {},
            body: JSON.parse(String(init?.body || '{}')),
          });
          return new Response(
            JSON.stringify({ ok: true, accepted: true, workflow_id: 'wf_crun_1' }),
            { status: 202, headers: { 'Content-Type': 'application/json' } },
          );
        }
        if (url === 'https://worker.cf.example/healthz') {
          return new Response(JSON.stringify({ ok: true, runtime: 'cloudflare_workflows' }), { status: 200 });
        }
        if (url === 'https://sandbox.leapcell.example/healthz') {
          return new Response(JSON.stringify({ ok: true, active_sandboxes: 0 }), { status: 200 });
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      },
    });

    try {
      const auth = (
        await app.inject({
          method: 'POST',
          url: '/v1/auth/google',
          payload: { id_token: 'kai', client_app: 'gemini-bots-desktop', client_version: '1.3.0' },
        })
      ).json();

      const startPayload = {
        idempotency_key: 'idem_cf_worker_1',
        model_id: 'gemini-4-kripton',
        user_prompt: 'Refactor module safely in worker',
      };
      const startRes = await app.inject({
        method: 'POST',
        url: '/v1/ai/runs',
        headers: proofHeaders(auth, 'POST', '/v1/ai/runs', startPayload),
        payload: startPayload,
      });
      expect(startRes.statusCode).toBe(201);
      const runId = startRes.json().run_id;
      expect(workerDispatches).toHaveLength(1);
      expect(workerDispatches[0].body.callback_base_url).toBe('https://render-api.example');

      // Queue live steering and let worker poll /control
      const steerPayload = { message: 'Add strict error handling' };
      const steerRes = await app.inject({
        method: 'POST',
        url: `/v1/ai/runs/${runId}/steer`,
        headers: proofHeaders(auth, 'POST', `/v1/ai/runs/${runId}/steer`, steerPayload),
        payload: steerPayload,
      });
      expect(steerRes.statusCode).toBe(200);

      // Unsigned internal worker callback rejected
      const unauthCb = await app.inject({
        method: 'GET',
        url: `/v1/internal/worker/runs/${runId}/control`,
      });
      expect(unauthCb.statusCode).toBe(401);

      const ctrlPath = `/v1/internal/worker/runs/${runId}/control`;
      const ctrlRes = await app.inject({
        method: 'GET',
        url: ctrlPath,
        headers: signWorkerRequest('super-worker-secret-abc', 'GET', ctrlPath, ''),
      });
      expect(ctrlRes.statusCode).toBe(200);
      expect(ctrlRes.json().steering_messages).toEqual(['Add strict error handling']);

      const completePath = `/v1/internal/worker/runs/${runId}/complete`;
      const completeBody = {
        final_text: 'Refactored in Cloudflare Worker cleanly.',
        total_tokens: 321,
        pending_patches: [],
      };
      const completeRes = await app.inject({
        method: 'POST',
        url: completePath,
        headers: {
          'Content-Type': 'application/json',
          ...signWorkerRequest('super-worker-secret-abc', 'POST', completePath, JSON.stringify(completeBody)),
        },
        payload: completeBody,
      });
      expect(completeRes.statusCode).toBe(200);

      const healthRes = await app.inject({
        method: 'GET',
        url: '/v1/cloud-runs/health',
        headers: proofHeaders(auth, 'GET', '/v1/cloud-runs/health'),
      });
      expect(healthRes.statusCode).toBe(200);
      const hj = healthRes.json();
      expect(hj.worker_mode).toBe('cloudflare_workflow');
      expect(hj.worker_probe.reachable).toBe(true);
      expect(hj.sandbox_probe.reachable).toBe(true);
      expect(hj.memory.pressure).toBe('ok');
      expect(hj.memory.rss_mb).toBe(112);

      // RAM critical guardrail protects local inline execution when no external worker exists
      const hotDb = await createDatabase();
      const hotApp = await buildCloudApp(hotDb, {
        verifyGoogleToken: async () => ({ email: 'hot.kai@gmail.com', name: 'Hot' }),
        cloudRunOptions: {
          memoryLimitMb: 512,
          memoryWarnMb: 370,
          memoryCriticalMb: 430,
          memoryUsageProvider: () => ({
            rss: 465 * 1024 * 1024,
            heapUsed: 300 * 1024 * 1024,
            heapTotal: 360 * 1024 * 1024,
          }),
        },
      });
      try {
        const hotAuth = (
          await hotApp.inject({
            method: 'POST',
            url: '/v1/auth/google',
            payload: { id_token: 'kai', client_app: 'gemini-bots-desktop', client_version: '1.3.0' },
          })
        ).json();
        const blockedPayload = {
          idempotency_key: 'idem_hot_ram_1',
          model_id: 'gemini-4-kripton',
          user_prompt: 'Trigger inline OOM check',
        };
        const blockedRes = await hotApp.inject({
          method: 'POST',
          url: '/v1/ai/runs',
          headers: proofHeaders(hotAuth, 'POST', '/v1/ai/runs', blockedPayload),
          payload: blockedPayload,
        });
        expect(blockedRes.statusCode).toBe(503);
        expect(blockedRes.json().code).toBe('cloud_ram_guardrail');
      } finally {
        await hotApp.close();
        await hotDb.close();
      }
    } finally {
      await app.close();
      await db.close();
    }
  });

  it('preserves active cloudflare_workflow runs across boot, offloads >720KB workspaces to DB, streams worker LLM turns without double billing, and gates prod PKCE', async () => {
    const { signWorkerRequest } = await import('../src/workerBridge.js');
    const db = await createDatabase();
    let capturedDispatchPayload: any = null;
    let workerReviewCalls = 0;
    const workerContexts: string[] = [];
    const workerFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.endsWith('/v1/worker/runs/dispatch')) {
        capturedDispatchPayload = JSON.parse(String(init?.body || '{}'));
        return new Response(
          JSON.stringify({ ok: true, accepted: true, run_id: capturedDispatchPayload.run_id, workflow_id: 'wf_reattach_1' }),
          { status: 202, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.startsWith('https://integrate.api.nvidia.com/v1')) {
        const sent = JSON.parse(String(init?.body ?? '{}'));
        const first = String(sent.messages?.[0]?.content || '');
        if (first.includes('You are a read-only peer reviewer')) {
          workerReviewCalls++;
          expect(sent.tools).toBeUndefined();
          return Response.json({
            choices: [{ message: { content: first.includes('implementation plan')
              ? 'Inspect workspace files in bounded groups.'
              : 'Verify UTF-8 byte limits and unchanged source.' } }],
            usage: { total_tokens: 20 },
          });
        }
        workerContexts.push(JSON.stringify(sent.messages || []));
        const enc = new TextEncoder();
        const stream = new ReadableStream({
          start(controller) {
            controller.enqueue(enc.encode('data: {"choices":[{"delta":{"content":"<think>check plan</think>Done!"}}]}\n\n'));
            controller.enqueue(enc.encode('data: {"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"total_tokens":150}}\n\n'));
            controller.enqueue(enc.encode('data: [DONE]\n\n'));
            controller.close();
          },
        });
        return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
      }
      if (url.endsWith('/healthz')) {
        return new Response(JSON.stringify({ ok: true, version: '1.1.0' }), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    };

    // Seed an active cloudflare_workflow run BEFORE boot: must survive restart!
    await db.query(`INSERT INTO users(id, email, display_name) VALUES ('usr_wf', 'wf@gmail.com', 'WF User')`);
    await db.query(
      `INSERT INTO runs(id, user_id, idempotency_key, model_id, status, last_seq, worker_mode, last_heartbeat_at)
       VALUES ('crun_wf_alive', 'usr_wf', 'idem_wf_alive', 'gemini-4-kripton', 'running', 2, 'cloudflare_workflow', NOW())`,
    );

    const app = await buildCloudApp(db, {
      verifyGoogleToken: async () => ({ email: 'wf@gmail.com', name: 'WF User' }),
      fetchFn: workerFetch,
      cloudRunOptions: {
        workerUrl: 'https://worker.example.workers.dev',
        workerSecret: 'sec_wave1_test',
        sandboxAuthToken: 'super-secret-sandbox-token',
      },
    });

    try {
      const aliveRow = await db.query<any>(`SELECT status FROM runs WHERE id = 'crun_wf_alive'`);
      expect(aliveRow.rows[0].status).toBe('running');

      const authRes = await app.inject({
        method: 'POST',
        url: '/v1/auth/google',
        payload: { id_token: 'wf', client_app: 'gemini-bots-desktop', client_version: '1.4.3' },
      });
      const auth = authRes.json();

      // Oversized >720KB workspace must offload files to DB & strip sandbox_auth_token from dispatch payload
      const bigBody = 'x'.repeat(400_000);
      const bigStartPayload = {
        idempotency_key: 'idem_big_ws_1',
        model_id: 'gemini-4-kripton',
        user_prompt: 'Inspect big workspace',
        teamwork_mode: true,
        workspace_context: {
          workspace_name: 'big-repo',
          tree_lines: ['src/a.ts', 'src/b.ts', 'src/c.ts'],
          files: [
            { path: 'src/a.ts', content: bigBody },
            { path: 'src/b.ts', content: bigBody },
            { path: 'src/c.ts', content: 'export const ok = true;\n' },
          ],
        },
      };
      const startRes = await app.inject({
        method: 'POST',
        url: '/v1/ai/runs',
        headers: proofHeaders(auth, 'POST', '/v1/ai/runs', bigStartPayload),
        payload: bigStartPayload,
      });
      expect(startRes.statusCode).toBe(201);
      const runId = startRes.json().run.id;
      expect(capturedDispatchPayload).toBeTruthy();
      expect(capturedDispatchPayload.sandbox_auth_token).toBeUndefined();
      expect(Buffer.byteLength(JSON.stringify(capturedDispatchPayload), 'utf8')).toBeLessThanOrEqual(720 * 1024);
      expect(capturedDispatchPayload.workspace_context.files_external).toBe(true);

      // Worker signed endpoints serve files & patch events cleanly
      const filesPath = `/v1/internal/worker/runs/${runId}/files`;
      const filesRes = await app.inject({
        method: 'GET',
        url: filesPath,
        headers: signWorkerRequest('sec_wave1_test', 'GET', filesPath, ''),
      });
      expect(filesRes.statusCode).toBe(200);
      expect(filesRes.json().total).toBe(3);

      // Streaming /llm-turn splits <think> and avoids double token billing on complete
      const turnPath = `/v1/internal/worker/runs/${runId}/llm-turn`;
      const turnBody = {
        model_id: 'gemini-4-kripton',
        messages: [{ role: 'user', content: 'Check' }],
      };
      const turnRes = await app.inject({
        method: 'POST',
        url: turnPath,
        headers: {
          'Content-Type': 'application/json',
          ...signWorkerRequest('sec_wave1_test', 'POST', turnPath, JSON.stringify(turnBody)),
        },
        payload: turnBody,
      });
      expect(turnRes.statusCode).toBe(200);
      expect(turnRes.json().content).toBe('Done!');
      expect(turnRes.json().reasoning).toContain('check plan');
      const replayedTurn = await app.inject({
        method: 'POST',
        url: turnPath,
        headers: {
          'Content-Type': 'application/json',
          ...signWorkerRequest('sec_wave1_test', 'POST', turnPath, JSON.stringify(turnBody)),
        },
        payload: turnBody,
      });
      expect(replayedTurn.statusCode).toBe(200);
      expect(workerReviewCalls).toBe(2);
      expect(workerContexts).toHaveLength(2);
      expect(workerContexts.every((ctx) =>
        ctx.includes('Inspect workspace files in bounded groups.') && ctx.includes('Verify UTF-8 byte limits'))).toBe(true);

      const compPath = `/v1/internal/worker/runs/${runId}/complete`;
      const compBody = { final_text: 'Done!', total_tokens: 300, pending_patches: [] };
      const compRes = await app.inject({
        method: 'POST',
        url: compPath,
        headers: {
          'Content-Type': 'application/json',
          ...signWorkerRequest('sec_wave1_test', 'POST', compPath, JSON.stringify(compBody)),
        },
        payload: compBody,
      });
      expect(compRes.statusCode).toBe(200);

      const qAfter = await app.inject({
        method: 'GET',
        url: '/v1/account/quota',
        headers: proofHeaders(auth, 'GET', '/v1/account/quota'),
      });
      expect(qAfter.json().tokens_used_today).toBe(340);

      // Prod gate on /v1/auth/pkce/authorize
      const prevNodeEnv = process.env.NODE_ENV;
      process.env.NODE_ENV = 'production';
      try {
        const blockedPkce = await app.inject({
          method: 'POST',
          url: '/v1/auth/pkce/authorize',
          payload: {
            email: 'attacker@evil.test',
            code_challenge: 'challenge_123456',
            redirect_uri: 'http://127.0.0.1:43111/cb',
          },
        });
        expect(blockedPkce.statusCode).toBe(403);
      } finally {
        process.env.NODE_ENV = prevNodeEnv;
      }
    } finally {
      await app.close();
      await db.close();
    }
  });

  it('coordinates bidirectional Device Mesh relay (PC <-> Android), telemetry heartbeats, wait_ms resolution, and cross-user isolation', async () => {
    const db = await createDatabase();
    const app = await buildCloudApp(db, {
      verifyGoogleToken: async ({ id_token }) => ({
        email: id_token === 'user_b' ? 'other.user@gmail.com' : 'mesh.owner@gmail.com',
        name: id_token === 'user_b' ? 'User B' : 'Mesh Owner',
      }),
    });

    try {
      const authA = (
        await app.inject({
          method: 'POST',
          url: '/v1/auth/google',
          payload: { id_token: 'user_a', client_app: 'gemini-bots-desktop', client_version: '1.5.8' },
        })
      ).json();
      const authB = (
        await app.inject({
          method: 'POST',
          url: '/v1/auth/google',
          payload: { id_token: 'user_b', client_app: 'gemini-bots-desktop', client_version: '1.5.8' },
        })
      ).json();

      // Register PC & Android under User A
      const pcRes = await app.inject({
        method: 'POST',
        url: '/v1/devices/register',
        headers: { Authorization: `Bearer ${authA.access_token}` },
        payload: {
          id: 'dev_pc_mesh_1',
          device_type: 'desktop',
          name: 'Kai-Windows11',
          model: 'Windows 11 x64',
          app_version: '1.5.8',
          local_ip: '192.168.1.40',
          telemetry: { active_window: 'Visual Studio Code' },
        },
      });
      expect(pcRes.statusCode).toBe(200);

      const andRes = await app.inject({
        method: 'POST',
        url: '/v1/devices/register',
        headers: { Authorization: `Bearer ${authA.access_token}` },
        payload: {
          id: 'dev_and_mesh_1',
          device_type: 'android',
          name: 'Pixel 9 Pro',
          model: 'Pixel 9 Pro',
          app_version: '1.5.8',
          local_ip: '192.168.1.88',
          lan_port: 43219,
          telemetry: { battery_pct: 64, charging: true, torch_on: false },
        },
      });
      expect(andRes.statusCode).toBe(200);

      // Android updates battery telemetry via heartbeat
      const hbRes = await app.inject({
        method: 'POST',
        url: '/v1/devices/dev_and_mesh_1/heartbeat',
        headers: { Authorization: `Bearer ${authA.access_token}` },
        payload: { telemetry: { battery_pct: 78, charging: false, foreground_app: 'Telegram' } },
      });
      expect(hbRes.statusCode).toBe(200);
      expect(hbRes.json().device.telemetry.battery_pct).toBe(78);

      const listA = await app.inject({
        method: 'GET',
        url: '/v1/devices',
        headers: { Authorization: `Bearer ${authA.access_token}` },
      });
      expect(listA.statusCode).toBe(200);
      expect(listA.json().devices).toHaveLength(2);

      // PC sends command to Phone with wait_ms, Phone completes concurrently
      const pcToPhonePromise = app.inject({
        method: 'POST',
        url: '/v1/devices/dev_and_mesh_1/commands',
        headers: { Authorization: `Bearer ${authA.access_token}` },
        payload: {
          from_device_id: 'dev_pc_mesh_1',
          command_type: 'phone_tool',
          payload: { tool: 'phone_device_control', args: { action: 'torch', enabled: true } },
          wait_ms: 4000,
        },
      });

      let pendingCmdId = '';
      for (let i = 0; i < 20; i++) {
        const pend = await app.inject({
          method: 'GET',
          url: '/v1/devices/dev_and_mesh_1/commands/pending',
          headers: { Authorization: `Bearer ${authA.access_token}` },
        });
        const items = pend.json().commands || [];
        if (items.length > 0) {
          pendingCmdId = items[0].id;
          break;
        }
        await new Promise((r) => setTimeout(r, 20));
      }
      expect(pendingCmdId).toMatch(/^dcmd_/);

      const submitPhone = await app.inject({
        method: 'POST',
        url: `/v1/devices/commands/${pendingCmdId}/result`,
        headers: { Authorization: `Bearer ${authA.access_token}` },
        payload: { status: 'completed', result: { ok: true, torch_on: true } },
      });
      expect(submitPhone.statusCode).toBe(200);

      const waitedResp = await pcToPhonePromise;
      expect(waitedResp.statusCode).toBe(200);
      expect(waitedResp.json().command.status).toBe('completed');
      expect(waitedResp.json().command.result.torch_on).toBe(true);

      // Phone sends remote desktop_prompt to PC
      const phoneToPc = await app.inject({
        method: 'POST',
        url: '/v1/devices/dev_pc_mesh_1/commands',
        headers: { Authorization: `Bearer ${authA.access_token}` },
        payload: {
          from_device_id: 'dev_and_mesh_1',
          command_type: 'desktop_prompt',
          payload: { prompt: 'Open Antigravity IDE on PC' },
        },
      });
      expect(phoneToPc.statusCode).toBe(202);
      const desktopCmdId = phoneToPc.json().command.id;

      await app.inject({
        method: 'POST',
        url: `/v1/devices/commands/${desktopCmdId}/result`,
        headers: { Authorization: `Bearer ${authA.access_token}` },
        payload: { status: 'completed', result: { summary: 'Antigravity opened and ready' } },
      });

      const fetchedCmd = await app.inject({
        method: 'GET',
        url: `/v1/devices/commands/${desktopCmdId}`,
        headers: { Authorization: `Bearer ${authA.access_token}` },
      });
      expect(fetchedCmd.statusCode).toBe(200);
      expect(fetchedCmd.json().command.result.summary).toBe('Antigravity opened and ready');

      // Cross-user isolation checks (User B)
      const listB = await app.inject({
        method: 'GET',
        url: '/v1/devices',
        headers: { Authorization: `Bearer ${authB.access_token}` },
      });
      expect(listB.statusCode).toBe(200);
      expect(listB.json().devices).toHaveLength(0);

      const hijackRegister = await app.inject({
        method: 'POST',
        url: '/v1/devices/register',
        headers: { Authorization: `Bearer ${authB.access_token}` },
        payload: { id: 'dev_and_mesh_1', device_type: 'android', name: 'Evil' },
      });
      expect(hijackRegister.statusCode).toBe(403);

      const crossCmd = await app.inject({
        method: 'POST',
        url: '/v1/devices/dev_pc_mesh_1/commands',
        headers: { Authorization: `Bearer ${authB.access_token}` },
        payload: { command_type: 'desktop_prompt', payload: { prompt: 'whoami' } },
      });
      expect(crossCmd.statusCode).toBe(403);
    } finally {
      await app.close();
      await db.close();
    }
  });

  it('preserves reasoning_effort=off, low temperature=0.1 for Skydive fast gear, and accepts gemini-bots-android client proof', async () => {
    const {
      normalizeCloudReasoningEffort,
      buildNimUpstreamPayload,
      isOfficialClientHeader,
    } = await import('../src/clientProof.js').then(async (cp) => {
      const nimMod = await import('../src/nim.js');
      return { ...cp, ...nimMod };
    });

    expect(isOfficialClientHeader('gemini-bots-android/1.5.8')).toBe(true);
    expect(isOfficialClientHeader('gemini-bots-desktop/1.5.8')).toBe(true);
    expect(normalizeCloudReasoningEffort('off')).toBe('off');
    expect(normalizeCloudReasoningEffort(undefined, { enable_thinking: false })).toBe('off');

    const fastPayload = buildNimUpstreamPayload(
      {
        model: 'gemini-4-hydrogen',
        temperature: 0.1,
        reasoning_effort: 'off',
        messages: [{ role: 'user', content: 'Click Search' }],
      },
      'z-ai/glm-5.3-flash',
      'off',
    );
    expect(fastPayload.reasoning_effort).toBeUndefined();
    expect(fastPayload.temperature).toBe(0.1);
    expect(fastPayload.max_tokens).toBe(16_384);
    expect(fastPayload.chat_template_kwargs).toEqual({
      enable_thinking: false,
      clear_thinking: true,
    });
  });

  it('fails over on HTTP 200 SSE multimodal error streams and bypasses text-only overrides when hasImages=true', async () => {
    const seenModels: string[] = [];
    const mockFetch = (async (_url: string, init?: any) => {
      const parsed = JSON.parse(String(init?.body || '{}'));
      seenModels.push(String(parsed.model));
      if (parsed.model === 'qwen/qwen4-35b-a3b') {
        const enc = new TextEncoder();
        const errStream = new ReadableStream<Uint8Array>({
          start(c) {
            c.enqueue(
              enc.encode(
                'data: {"error":{"message":"Received multimodal data but multimodal processing is not enabled.","type":"invalid_request_error","code":400}}\n\ndata: [DONE]\n\n',
              ),
            );
            c.close();
          },
        });
        return new Response(errStream, {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream; charset=utf-8' },
        });
      }
      const enc = new TextEncoder();
      const okStream = new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(
            enc.encode(
              'data: {"id":"1","choices":[{"index":0,"delta":{"content":"OK_VISION"}}]}\n\ndata: [DONE]\n\n',
            ),
          );
          c.close();
        },
      });
      return new Response(okStream, {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream; charset=utf-8' },
      });
    }) as unknown as typeof fetch;

    const res = await dispatchMultiProviderChat({
      fetchFn: mockFetch,
      body: {
        model: 'gemini-4-hydrogen',
        stream: true,
        messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'data:image/jpeg;base64,AAA' } }] }],
      },
      requestedModel: 'gemini-4-hydrogen',
      effectiveEffort: 'off',
      hasImages: true,
      breaker: new ProviderCircuitBreaker(),
      routingConfig: {
        mode: 'auto',
        pinned_provider: null,
        provider_order: ['nvidia_nim', 'opencode'],
        disabled_providers: [],
        global_model_override: 'z-ai/glm-5.3-flash',
        model_overrides: {},
        updated_by: 'admin@example.com',
        updated_at: null,
      },
      env: {
        NVIDIA_NIM_API_KEY: 'nim_test_key',
      },
    });

    expect(res.upstreamResp?.status).toBe(200);
    expect(res.upstreamModel).toBe('nvidia/nemotron-3.5-super-vl-120b-a12b');
    expect(seenModels).toEqual([
      'qwen/qwen4-35b-a3b',
      'nvidia/nemotron-3.5-super-vl-120b-a12b',
    ]);
    const streamedText = await res.upstreamResp!.text();
    expect(streamedText).toContain('OK_VISION');
  });

  it('enforces verified NIM/OpenCode model IDs, glm-5.3-flash min max_tokens, DEGRADED 400 failover, 503 vision cross-provider failover, and 429 Retry-After backoff', async () => {
    const catalog = getProviderModelCatalog();
    const bannedNimIds = [
      'nvidia/nemotron-3-ultra-550b-a55b',
      'moonshotai/kimi-k3.1-pro',
      'stepfun-ai/step-5-preview',
      'minimaxai/minimax-m3.1-flash',
      'poolside/laguna-xs-2.1',
      'qwen/qwen3.5-397b-a17b',
      'google/gemma-3-12b-it',
      'nvidia/cosmos-reason2-8b',
      'nvidia/nemotron-3.5-lightning',
    ];
    for (const bad of bannedNimIds) {
      expect(catalog.nvidia_nim).not.toContain(bad);
      expect(NIM_FAILOVER_CHAIN).not.toContain(bad);
      expect(NIM_VISION_FAILOVER_CHAIN).not.toContain(bad);
      expect(NIM_VISION_CAPABLE_MODELS.has(bad)).toBe(false);
    }
    expect(NIM_FAILOVER_CHAIN).toEqual([
      'qwen/qwen4-35b-a3b',
      'nvidia/nemotron-3.5-super-vl-120b-a12b',
      'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning',
      'z-ai/glm-5.3-flash',
    ]);
    expect(NIM_VISION_FAILOVER_CHAIN).toEqual([
      'nvidia/nemotron-3.5-super-vl-120b-a12b',
      'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning',
      'qwen/qwen4-35b-a3b',
    ]);
    for (const m of [
      'nvidia/nemotron-3.5-lightning-30b-a3b',
      'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning',
      'qwen/qwen4-35b-a3b',
    ]) {
      expect(UPSTREAM_MODEL_MAX_OUTPUT[m]).toBeGreaterThanOrEqual(16_384);
      expect(LOW_LATENCY_REASONING_MODELS.has(m)).toBe(true);
      expect(GLM_OR_NEMOTRON_TEMPLATE_MODELS.has(m)).toBe(true);
    }

    // Real OpenCode catalog IDs only
    const validOpenCodeIds = new Set([
      'deepseek-v4.1-flash-free',
      'nemotron-3.5-lightning-free',
      'nemotron-3.5-super-vl-free',
      'flint-v1.1-free',
      'mimo-v2.6-flash-free',
      'minimax-m3',
      'glm-5.3-flash',
    ]);
    for (const id of catalog.opencode) {
      expect(validOpenCodeIds.has(id)).toBe(true);
    }
    expect(catalog.opencode).not.toContain('minimax-m3-free');
    expect(catalog.opencode).not.toContain('flint-40b-free');
    expect(OPENCODE_VISION_MODELS).toEqual(['nemotron-3.5-super-vl-free']);

    // Canonical display IDs and supports_vision match actual upstream capabilities
    const byId = Object.fromEntries(STUDIO_MODEL_SPECS.map((m) => [m.id, m]));
    expect(Object.keys(byId).sort()).toEqual([
      'claude-fable-5-2',
      'claude-opus-5-5',
      'gemini-4-argon',
      'gemini-4-carbon',
      'gemini-4-hydrogen',
      'gemini-4-kripton',
      'gemini-4-neon',
    ]);
    expect(byId['gemini-4-kripton'].supports_vision).toBe(false);
    expect(byId['gemini-4-carbon'].supports_vision).toBe(true);
    expect(byId['gemini-4-neon'].supports_vision).toBe(false);
    expect(byId['gemini-4-argon'].supports_vision).toBe(false);
    expect(byId['gemini-4-hydrogen'].supports_vision).toBe(true);
    expect(byId['claude-opus-5-5'].supports_vision).toBe(true);
    expect(byId['claude-fable-5-2'].supports_vision).toBe(true);

    // glm-5.3-flash minimum max_tokens >= 2048 floor
    expect(
      buildNimUpstreamPayload({ model: 'gemini-4-kripton', messages: [], max_tokens: 128 }, 'z-ai/glm-5.3-flash', 'high').max_tokens,
    ).toBe(2048);
    expect(
      buildNimUpstreamPayload({ model: 'gemini-4-kripton', messages: [], max_tokens: 4096 }, 'z-ai/glm-5.3-flash', 'high').max_tokens,
    ).toBe(4096);
    expect(
      buildNimUpstreamPayload({ model: 'gemini-4-kripton', messages: [], max_tokens: 64000 }, 'z-ai/glm-5.3-flash', 'high').max_tokens,
    ).toBe(16_384);

    // DEGRADED HTTP 400 failover on NIM
    const degradedModels: string[] = [];
    const degradedRes = await dispatchMultiProviderChat({
      fetchFn: (async (_url: string, init?: any) => {
        const parsed = JSON.parse(String(init?.body || '{}'));
        degradedModels.push(parsed.model);
        if (degradedModels.length === 1) {
          return new Response(
            JSON.stringify({ detail: 'Function is DEGRADED and cannot be invoked' }),
            { status: 400, headers: { 'Content-Type': 'application/json' } },
          );
        }
        return new Response(
          JSON.stringify({ choices: [{ message: { content: 'Recovered after DEGRADED' } }] }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }) as unknown as typeof fetch,
      body: { model: 'gemini-4-carbon', messages: [{ role: 'user', content: 'hi' }] },
      requestedModel: 'gemini-4-carbon',
      effectiveEffort: 'low',
      hasImages: false,
      breaker: new ProviderCircuitBreaker(),
      backoffOpts: { baseMs: 0, maxMs: 0 },
      env: { NVIDIA_NIM_API_KEY: 'nim_test_key' },
    });
    expect(degradedRes.upstreamResp?.status).toBe(200);
    expect(degradedModels).toEqual(['qwen/qwen4-35b-a3b', 'nvidia/nemotron-3.5-super-vl-120b-a12b']);

    // HTTP 503 content safety screening cross-provider vision failover -> OpenCode nemotron-3.5-super-vl-free
    const vision503Calls: string[] = [];
    const vision503Res = await dispatchMultiProviderChat({
      fetchFn: (async (url: string, init?: any) => {
        const parsed = JSON.parse(String(init?.body || '{}'));
        const isOpenCode = String(url).includes('opencode.ai');
        vision503Calls.push(`${isOpenCode ? 'opencode' : 'nim'}:${parsed.model}`);
        if (!isOpenCode) {
          return new Response(
            JSON.stringify({ error: { message: 'content safety screening is temporarily unavailable' } }),
            { status: 503, headers: { 'Content-Type': 'application/json' } },
          );
        }
        return new Response(
          JSON.stringify({ choices: [{ message: { content: 'OpenCode VL fallback ok' } }] }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }) as unknown as typeof fetch,
      body: {
        model: 'claude-fable-5-2',
        messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,AAA' } }] }],
      },
      requestedModel: 'claude-fable-5-2',
      effectiveEffort: 'low',
      hasImages: true,
      breaker: new ProviderCircuitBreaker(),
      routingConfig: {
        mode: 'auto',
        pinned_provider: null,
        provider_order: ['nvidia_nim', 'opencode'],
        disabled_providers: [],
        global_model_override: 'flint-v1.1-free', // text-only OpenCode override must be bypassed for vision
        model_overrides: {},
        updated_by: null,
        updated_at: null,
      },
      backoffOpts: { baseMs: 0, maxMs: 0 },
      env: { NVIDIA_NIM_API_KEY: 'nim_test_key', OPENCODE_API_KEY: 'oc_test_key' },
    });
    expect(vision503Res.upstreamResp?.status).toBe(200);
    expect(vision503Res.provider).toBe('opencode');
    expect(vision503Res.upstreamModel).toBe('nemotron-3.5-super-vl-free');
    expect(vision503Calls).toEqual([
      'nim:nvidia/nemotron-3.5-super-vl-120b-a12b',
      'nim:nvidia/nemotron-3-nano-omni-30b-a3b-reasoning',
      'nim:qwen/qwen4-35b-a3b',
      'opencode:nemotron-3.5-super-vl-free',
    ]);

    // Bounded exponential backoff & Retry-After parsing + OpenCode glm-5.3-flash min max_tokens
    expect(parseRetryAfterMs('0.25', 1500)).toBe(250);
    expect(parseRetryAfterMs('120', 1500)).toBe(1500);
    expect(parseRetryAfterMs('invalid', 1500)).toBeNull();
    expect(computeBackoffDelayMs(0, null, { baseMs: 100, maxMs: 1000 })).toBe(100);
    expect(computeBackoffDelayMs(1, null, { baseMs: 100, maxMs: 1000 })).toBe(200);
    expect(computeBackoffDelayMs(4, null, { baseMs: 100, maxMs: 1000 })).toBe(1000);
    expect(computeBackoffDelayMs(0, '0.05', { baseMs: 500, maxMs: 1000 })).toBe(50);

    let seenGlmOpenCodeMaxTokens: number | undefined;
    const t0 = Date.now();
    const retryAfterRes = await dispatchMultiProviderChat({
      fetchFn: (async (url: string, init?: any) => {
        const parsed = JSON.parse(String(init?.body || '{}'));
        if (String(url).includes('integrate.api.nvidia.com')) {
          return new Response(JSON.stringify({ error: 'rate limited' }), {
            status: 429,
            headers: { 'Content-Type': 'application/json', 'Retry-After': '0.03' },
          });
        }
        seenGlmOpenCodeMaxTokens = parsed.max_tokens;
        return new Response(
          JSON.stringify({ choices: [{ message: { content: 'After Retry-After ok' } }] }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }) as unknown as typeof fetch,
      body: { model: 'gemini-4-kripton', max_tokens: 100, messages: [{ role: 'user', content: 'hi' }] },
      requestedModel: 'gemini-4-kripton',
      effectiveEffort: 'low',
      hasImages: false,
      breaker: new ProviderCircuitBreaker(),
      routingConfig: {
        mode: 'auto',
        pinned_provider: null,
        provider_order: ['nvidia_nim', 'opencode'],
        disabled_providers: [],
        global_model_override: 'glm-5.3-flash',
        model_overrides: {},
        updated_by: null,
        updated_at: null,
      },
      backoffOpts: { baseMs: 500, maxMs: 1000 },
      env: { NVIDIA_NIM_API_KEY: 'nim_test_key', OPENCODE_API_KEY: 'oc_test_key' },
    });
    const elapsedMs = Date.now() - t0;
    expect(retryAfterRes.upstreamResp?.status).toBe(200);
    expect(retryAfterRes.provider).toBe('opencode');
    expect(elapsedMs).toBeGreaterThanOrEqual(20);
    expect(elapsedMs).toBeLessThan(400);
    expect(seenGlmOpenCodeMaxTokens).toBe(2048);
  });
});


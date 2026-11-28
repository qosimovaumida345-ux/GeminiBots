import { describe, expect, it, beforeAll, afterAll } from 'vitest';
import Stripe from 'stripe';
import { createDatabase, type DbAdapter } from '../src/db.js';
import { buildCloudApp } from '../src/app.js';
import { applyStripeWebhookEvent, reserveCreditsForRun } from '../src/billing.js';
import { computePkceChallenge } from '../src/auth.js';
import { claimScheduleSlot } from '../src/worker.js';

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

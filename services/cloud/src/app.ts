import crypto from 'node:crypto';
import Fastify from 'fastify';
import cors from '@fastify/cors';
import { z } from 'zod';
import { createDatabase, type DbAdapter } from './db.js';
import { createPkceCode, exchangePkceCode, rotateRefreshToken, verifyAccessToken } from './auth.js';
import {
  PLAN_CATALOG,
  applyStripeWebhookEvent,
  reserveCreditsForRun,
  settleCreditsForRun,
  verifyStripeWebhookSignature,
} from './billing.js';

export async function buildCloudApp(db: DbAdapter) {
  const app = Fastify({ logger: false });
  await app.register(cors, { origin: true });

  // Capture raw body for Stripe webhook HMAC verification.
  app.addContentTypeParser('application/json', { parseAs: 'buffer' }, (req, body, done) => {
    (req as any).rawBody = body;
    try {
      const json = JSON.parse(body.toString('utf8') || '{}');
      done(null, json);
    } catch (err: any) {
      done(err, undefined);
    }
  });

  function requireUser(req: any): { userId: string; email: string } {
    const auth = req.headers.authorization || '';
    const token = auth.startsWith('Bearer ') ? auth.slice(7) : '';
    const decoded = verifyAccessToken(token);
    if (!decoded) {
      throw Object.assign(new Error('Ruxsat rad etildi (token yaroqsiz)'), { statusCode: 401 });
    }
    return { userId: decoded.sub, email: decoded.email };
  }

  app.get('/healthz', async () => ({ ok: true, service: 'gemini-bots-cloud', version: '0.1.0' }));

  app.get('/readyz', async (_req, reply) => {
    try {
      await db.ping();
      return { ready: true, database: 'connected' };
    } catch (err: any) {
      return reply.code(503).send({ ready: false, database: 'disconnected', error: err.message });
    }
  });

  // Auth PKCE endpoints
  app.post('/v1/auth/pkce/authorize', async (req, reply) => {
    const schema = z.object({
      email: z.string().email(),
      display_name: z.string().min(1).optional(),
      code_challenge: z.string().min(10),
      redirect_uri: z.string().url(),
    });
    const body = schema.parse(req.body);
    let userId: string;
    const found = await db.query<{ id: string }>('SELECT id FROM users WHERE email = $1', [body.email]);
    if (found.rows.length > 0) {
      userId = found.rows[0].id;
    } else {
      userId = `usr_${crypto.randomUUID()}`;
      await db.query('INSERT INTO users(id, email, display_name) VALUES ($1,$2,$3)', [
        userId,
        body.email,
        body.display_name || body.email.split('@')[0],
      ]);
      await db.query(
        'INSERT INTO entitlements(user_id, plan_code, monthly_credit_cents, sandbox_minutes_remaining, allowed_models_json) VALUES ($1,$2,$3,$4,$5)',
        [
          userId,
          'free',
          PLAN_CATALOG.free.monthlyCreditCents,
          PLAN_CATALOG.free.sandboxMinutes,
          JSON.stringify(PLAN_CATALOG.free.allowedModels),
        ],
      );
    }
    const code = await createPkceCode(db, userId, body.code_challenge, body.redirect_uri);
    return reply.send({ code, user_id: userId });
  });

  app.post('/v1/auth/pkce/token', async (req, reply) => {
    const body = z
      .object({
        code: z.string().optional(),
        code_verifier: z.string().optional(),
        refresh_token: z.string().optional(),
        device_name: z.string().default('Gemini Bots Desktop'),
      })
      .parse(req.body);
    try {
      if (body.refresh_token) {
        return reply.send(await rotateRefreshToken(db, body.refresh_token));
      }
      if (!body.code || !body.code_verifier) {
        return reply.code(400).send({ error: 'code va code_verifier kerak' });
      }
      return reply.send(await exchangePkceCode(db, body.code, body.code_verifier, body.device_name));
    } catch (err: any) {
      return reply.code(401).send({ error: err.message });
    }
  });

  // Account-entitled models catalog
  app.get('/v1/models', async (req, reply) => {
    const { userId } = requireUser(req);
    const res = await db.query<{ plan_code: string; allowed_models_json: any }>(
      'SELECT plan_code, allowed_models_json FROM entitlements WHERE user_id = $1',
      [userId],
    );
    const row = res.rows[0];
    const allowed: string[] = Array.isArray(row?.allowed_models_json)
      ? row.allowed_models_json
      : JSON.parse(row?.allowed_models_json || '[]');
    return reply.send({
      plan: row?.plan_code || 'free',
      models: allowed.map((id) => ({ id, capability: 'coding_chat', streaming: true, tools: true })),
    });
  });

  // Runs with idempotency_key, entitlement check & atomic credit reservation
  app.post('/v1/runs', async (req, reply) => {
    const { userId } = requireUser(req);
    const body = z
      .object({
        idempotency_key: z.string().min(4),
        model_id: z.string().min(1),
        max_cost_cents: z.number().int().positive().max(10000).default(50),
        conversation_id: z.string().optional(),
      })
      .parse(req.body);

    // Check existing idempotent run for this account
    const existing = await db.query('SELECT * FROM runs WHERE user_id = $1 AND idempotency_key = $2', [
      userId,
      body.idempotency_key,
    ]);
    if (existing.rows.length > 0) {
      return reply.send({ run: existing.rows[0], idempotent_replay: true });
    }

    // Enforce entitlement on direct model_id request!
    const ent = await db.query<{ allowed_models_json: any }>(
      'SELECT allowed_models_json FROM entitlements WHERE user_id = $1',
      [userId],
    );
    const allowed: string[] = Array.isArray(ent.rows[0]?.allowed_models_json)
      ? ent.rows[0].allowed_models_json
      : JSON.parse(ent.rows[0]?.allowed_models_json || '[]');
    if (!allowed.includes(body.model_id)) {
      return reply.code(403).send({ error: `Model ('${body.model_id}') joriy tarifingizda ochiq emas` });
    }

    const runId = `crun_${crypto.randomUUID()}`;
    const createdRun = await db.withTransaction(async (tx) => {
      const ok = await reserveCreditsForRun(tx, userId, runId, body.max_cost_cents);
      if (!ok) {
        return null;
      }
      await tx.query(
        `INSERT INTO runs(id, user_id, conversation_id, idempotency_key, model_id, status, reserved_credits_cents, last_seq)
         VALUES ($1,$2,$3,$4,$5,'running',$6,1)`,
        [runId, userId, body.conversation_id || null, body.idempotency_key, body.model_id, body.max_cost_cents],
      );
      await tx.query(
        `INSERT INTO run_events(run_id, seq, kind, summary, payload_json) VALUES ($1,1,'run_started','Bulut vazifasi boshlandi',$2)`,
        [runId, JSON.stringify({ model_id: body.model_id })],
      );
      const r = await tx.query('SELECT * FROM runs WHERE id = $1', [runId]);
      return r.rows[0];
    });
    if (!createdRun) {
      return reply.code(402).send({ error: 'Oylik kredit limiti yetarli emas' });
    }
    return reply.code(201).send({ run: createdRun, idempotent_replay: false });
  });

  app.get('/v1/runs/:id/events', async (req, reply) => {
    const { userId } = requireUser(req);
    const { id } = req.params as { id: string };
    const lastSeq = Number((req.query as any).last_seq || 0);

    const runCheck = await db.query('SELECT id FROM runs WHERE id = $1 AND user_id = $2', [id, userId]);
    if (runCheck.rows.length === 0) {
      return reply.code(404).send({ error: 'Run topilmadi' });
    }

    const events = await db.query(
      'SELECT run_id, seq, kind, summary, payload_json, created_at FROM run_events WHERE run_id = $1 AND seq > $2 ORDER BY seq ASC',
      [id, lastSeq],
    );
    reply.raw.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    });
    for (const ev of events.rows) {
      reply.raw.write(`id: ${ev.seq}\ndata: ${JSON.stringify(ev)}\n\n`);
    }
    reply.raw.end();
  });

  app.post('/v1/runs/:id/approvals', async (req, reply) => {
    const { userId } = requireUser(req);
    const { id } = req.params as { id: string };
    const body = z
      .object({
        tool_call_id: z.string(),
        approval_hash: z.string(),
        approve: z.boolean(),
      })
      .parse(req.body);

    const tc = await db.query<{ approval_hash: string; user_id: string }>(
      'SELECT approval_hash, user_id FROM tool_calls WHERE id = $1 AND run_id = $2',
      [body.tool_call_id, id],
    );
    if (tc.rows.length === 0 || tc.rows[0].user_id !== userId) {
      return reply.code(403).send({ error: 'Begona akkaunt yoki topilmagan tool_call' });
    }
    if (tc.rows[0].approval_hash !== body.approval_hash) {
      return reply.code(409).send({ error: 'Eski approval_hash rad etildi' });
    }
    const existing = await db.query('SELECT id FROM approvals WHERE tool_call_id = $1', [body.tool_call_id]);
    if (existing.rows.length > 0) {
      return reply.code(409).send({ error: 'Ikkinchi qarorga ruxsat berilmaydi' });
    }
    const decision = body.approve ? 'approved' : 'rejected';
    await db.query(
      `INSERT INTO approvals(id, run_id, user_id, tool_call_id, approval_hash, decision, decided_at) VALUES ($1,$2,$3,$4,$5,$6,NOW())`,
      [`cappr_${crypto.randomUUID()}`, id, userId, body.tool_call_id, body.approval_hash, decision],
    );
    return reply.send({ ok: true, decision });
  });

  app.post('/v1/runs/:id/cancel', async (req, reply) => {
    const { userId } = requireUser(req);
    const { id } = req.params as { id: string };
    const res = await db.query<{ reserved_credits_cents: number }>(
      'SELECT reserved_credits_cents FROM runs WHERE id = $1 AND user_id = $2',
      [id, userId],
    );
    if (res.rows.length === 0) return reply.code(404).send({ error: 'Run topilmadi' });
    await db.query(`UPDATE runs SET status = 'canceled', ended_at = NOW() WHERE id = $1`, [id]);
    await settleCreditsForRun(db, userId, id, Number(res.rows[0].reserved_credits_cents), 0);
    return reply.send({ ok: true, status: 'canceled' });
  });

  // Billing endpoints (Price ID always resolved server-side!)
  app.post('/v1/billing/checkout', async (req, reply) => {
    const { userId } = requireUser(req);
    const body = z
      .object({
        plan_code: z.enum(['studio']),
        success_url: z.string().url(),
        cancel_url: z.string().url(),
      })
      .parse(req.body);
    const plan = PLAN_CATALOG[body.plan_code];
    const priceId = process.env[plan.stripePriceEnvKey || ''] || 'price_test_studio_server_configured';
    return reply.send({
      mode: process.env.STRIPE_SECRET_KEY ? 'stripe_test_or_live' : 'unconfigured_needs_stripe_key',
      server_resolved_price_id: priceId,
      user_id: userId,
      note: 'Checkout sahifasiga qaytishning ozi obuna bermaydi; obuna imzolangan Stripe webhook orqali faollashadi.',
    });
  });

  app.post('/v1/billing/portal', async (req, reply) => {
    const { userId } = requireUser(req);
    const sub = await db.query('SELECT * FROM subscriptions WHERE user_id = $1 ORDER BY updated_at DESC LIMIT 1', [userId]);
    const ent = await db.query('SELECT * FROM entitlements WHERE user_id = $1', [userId]);
    return reply.send({
      subscription: sub.rows[0] || null,
      entitlement: ent.rows[0] || null,
      portal_configured: Boolean(process.env.STRIPE_SECRET_KEY),
    });
  });

  app.post('/v1/billing/webhook', async (req, reply) => {
    const sig = req.headers['stripe-signature'] as string | undefined;
    const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET;
    if (!webhookSecret) {
      return reply.code(503).send({ error: 'STRIPE_WEBHOOK_SECRET sozlanmagan' });
    }
    if (!sig) {
      return reply.code(400).send({ error: 'stripe-signature header yoq' });
    }
    try {
      const ev = verifyStripeWebhookSignature((req as any).rawBody, sig, webhookSecret);
      const result = await applyStripeWebhookEvent(db, ev as any);
      return reply.send({ received: true, ...result });
    } catch (err: any) {
      return reply.code(400).send({ error: `Webhook imzosi yaroqsiz: ${err.message}` });
    }
  });

  // Cloud schedules & environments with strict tenant isolation
  app.get('/v1/schedules', async (req, reply) => {
    const { userId } = requireUser(req);
    const res = await db.query('SELECT * FROM schedules WHERE user_id = $1 ORDER BY created_at DESC', [userId]);
    return reply.send({ schedules: res.rows });
  });

  app.post('/v1/schedules', async (req, reply) => {
    const { userId } = requireUser(req);
    const body = z
      .object({
        name: z.string().min(1),
        cron_expr: z.string().min(5),
        timezone: z.string().min(3),
        requires_approval: z.boolean().default(false),
        next_slot_utc: z.string().datetime(),
      })
      .parse(req.body);
    const id = `csch_${crypto.randomUUID()}`;
    await db.query(
      `INSERT INTO schedules(id, user_id, name, cron_expr, timezone, requires_approval, status, next_slot_utc)
       VALUES ($1,$2,$3,$4,$5,$6,'active',$7)`,
      [id, userId, body.name, body.cron_expr, body.timezone, body.requires_approval, body.next_slot_utc],
    );
    return reply.code(201).send({ id });
  });

  app.get('/v1/environments', async (req, reply) => {
    const { userId } = requireUser(req);
    const res = await db.query('SELECT * FROM environments WHERE user_id = $1 ORDER BY created_at DESC', [userId]);
    return reply.send({ environments: res.rows });
  });

  app.post('/v1/environments', async (req, reply) => {
    const { userId } = requireUser(req);
    const body = z.object({ repo_url: z.string().min(1), commit_sha: z.string().min(4) }).parse(req.body);
    const ent = await db.query<{ sandbox_minutes_remaining: number }>(
      'SELECT sandbox_minutes_remaining FROM entitlements WHERE user_id = $1',
      [userId],
    );
    const mins = Number(ent.rows[0]?.sandbox_minutes_remaining ?? 0);
    if (mins <= 0) {
      return reply.code(402).send({ error: 'Sandbox daqiqalari tugagan' });
    }
    const id = `env_${crypto.randomUUID()}`;
    await db.query(
      `INSERT INTO environments(id, user_id, repo_url, commit_sha, status, ttl_minutes) VALUES ($1,$2,$3,$4,'ready',15)`,
      [id, userId, body.repo_url, body.commit_sha],
    );
    return reply.code(201).send({ id, status: 'ready', sandbox_minutes_remaining: mins });
  });

  return app;
}

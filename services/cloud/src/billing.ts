import crypto from 'node:crypto';
import Stripe from 'stripe';
import type { DbAdapter } from './db.js';

export interface PlanSpec {
  code: string;
  name: string;
  monthlyCreditCents: number;
  sandboxMinutes: number;
  allowedModels: string[];
  stripePriceEnvKey?: string;
}

export const PLAN_CATALOG: Record<string, PlanSpec> = {
  free: {
    code: 'free',
    name: 'Free',
    monthlyCreditCents: 200, // $2.00 test/starter credit
    sandboxMinutes: 15,
    allowedModels: ['google/gemini-2.5-flash', 'qwen/qwen2.5-coder-32b-instruct'],
  },
  studio: {
    code: 'studio',
    name: 'Studio',
    monthlyCreditCents: 3000, // $30.00 credit
    sandboxMinutes: 300,
    allowedModels: [
      'google/gemini-2.5-flash',
      'google/gemini-2.5-pro-exp-03-25',
      'qwen/qwen2.5-coder-32b-instruct',
      'anthropic/claude-sonnet-4',
    ],
    stripePriceEnvKey: 'STRIPE_PRICE_STUDIO_MONTHLY',
  },
};

export function verifyStripeWebhookSignature(
  rawBody: Buffer | string,
  signatureHeader: string,
  secret: string,
): Stripe.Event {
  const stripe = new Stripe(process.env.STRIPE_SECRET_KEY || 'sk_test_dummy', {
    apiVersion: '2025-02-24.acacia' as any,
  });
  return stripe.webhooks.constructEvent(rawBody, signatureHeader, secret);
}

/**
 * Handles Stripe webhook events idempotently and safely even when duplicated or delivered out of order.
 */
export async function applyStripeWebhookEvent(
  db: DbAdapter,
  event: { id: string; type: string; created: number; data: { object: any } },
): Promise<{ processed: boolean; reason?: string }> {
  return db.withTransaction(async (tx) => {
    const dup = await tx.query('SELECT event_id FROM stripe_webhook_events WHERE event_id = $1', [event.id]);
    if (dup.rows.length > 0) {
      return { processed: false, reason: 'duplicate_event_ignored' };
    }
    await tx.query('INSERT INTO stripe_webhook_events(event_id, event_type) VALUES ($1,$2)', [
      event.id,
      event.type,
    ]);

    const obj = event.data.object;

    if (event.type === 'checkout.session.completed') {
      const userId = obj.metadata?.user_id || obj.client_reference_id;
      const customerId = obj.customer;
      const subId = obj.subscription;
      const planCode = obj.metadata?.plan_code || 'studio';
      if (!userId || !customerId) {
        return { processed: false, reason: 'missing_user_or_customer' };
      }

      // Enforce ownership: reject checkout claiming a different user's existing stripe_customer_id!
      const ownerCheck = await tx.query<{ id: string }>(
        'SELECT id FROM users WHERE stripe_customer_id = $1 AND id <> $2',
        [customerId, userId],
      );
      if (ownerCheck.rows.length > 0) {
        return { processed: false, reason: 'customer_belongs_to_another_account' };
      }

      await tx.query('UPDATE users SET stripe_customer_id = $2 WHERE id = $1', [userId, customerId]);
      if (subId) {
        await upsertSubscriptionAndEntitlement(tx, userId, subId, customerId, planCode, 'active', false, event.created, obj.current_period_end);
      }
      return { processed: true };
    }

    if (
      event.type === 'customer.subscription.created' ||
      event.type === 'customer.subscription.updated' ||
      event.type === 'customer.subscription.deleted'
    ) {
      const subId = obj.id;
      const customerId = obj.customer;
      const planCode = obj.metadata?.plan_code || 'studio';
      const cancelAtEnd = Boolean(obj.cancel_at_period_end);
      let status: string = obj.status || 'active';
      if (event.type === 'customer.subscription.deleted') status = 'canceled';
      else if (cancelAtEnd && status === 'active') status = 'cancel_at_period_end';

      const uRes = await tx.query<{ id: string }>(
        'SELECT id FROM users WHERE stripe_customer_id = $1 OR id = $2 LIMIT 1',
        [customerId, obj.metadata?.user_id || ''],
      );
      if (uRes.rows.length === 0) {
        return { processed: false, reason: 'unknown_customer' };
      }
      const userId = uRes.rows[0].id;
      await upsertSubscriptionAndEntitlement(
        tx,
        userId,
        subId,
        customerId,
        planCode,
        status,
        cancelAtEnd,
        event.created,
        obj.current_period_end,
      );
      return { processed: true };
    }

    return { processed: false, reason: 'unhandled_event_type' };
  });
}

async function upsertSubscriptionAndEntitlement(
  tx: DbAdapter,
  userId: string,
  subId: string,
  customerId: string,
  planCode: string,
  status: string,
  cancelAtPeriodEnd: boolean,
  eventCreatedSec: number,
  periodEndUnix?: number,
) {
  const existing = await tx.query<{ last_event_created_at: number }>(
    'SELECT last_event_created_at FROM subscriptions WHERE stripe_subscription_id = $1',
    [subId],
  );
  if (existing.rows.length > 0 && Number(existing.rows[0].last_event_created_at) > eventCreatedSec) {
    // Out-of-order older Stripe event must NOT overwrite newer subscription state!
    return;
  }

  const periodEndIso = periodEndUnix ? new Date(periodEndUnix * 1000).toISOString() : null;
  if (existing.rows.length === 0) {
    await tx.query(
      `INSERT INTO subscriptions(id, user_id, stripe_subscription_id, stripe_customer_id, plan_code, status, cancel_at_period_end, current_period_end, last_event_created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      [`sub_${crypto.randomUUID()}`, userId, subId, customerId, planCode, status, cancelAtPeriodEnd, periodEndIso, eventCreatedSec],
    );
  } else {
    await tx.query(
      `UPDATE subscriptions SET plan_code=$2, status=$3, cancel_at_period_end=$4, current_period_end=$5, last_event_created_at=$6, updated_at=NOW()
       WHERE stripe_subscription_id=$1`,
      [subId, planCode, status, cancelAtPeriodEnd, periodEndIso, eventCreatedSec],
    );
  }

  const activeStates = new Set(['trialing', 'active', 'cancel_at_period_end']);
  const effectivePlan = activeStates.has(status) ? PLAN_CATALOG[planCode] || PLAN_CATALOG.studio : PLAN_CATALOG.free;

  await tx.query(
    `INSERT INTO entitlements(user_id, plan_code, monthly_credit_cents, sandbox_minutes_remaining, allowed_models_json)
     VALUES ($1,$2,$3,$4,$5)
     ON CONFLICT(user_id) DO UPDATE SET plan_code=excluded.plan_code, monthly_credit_cents=excluded.monthly_credit_cents, sandbox_minutes_remaining=excluded.sandbox_minutes_remaining, allowed_models_json=excluded.allowed_models_json, updated_at=NOW()`,
    [
      userId,
      effectivePlan.code,
      effectivePlan.monthlyCreditCents,
      effectivePlan.sandboxMinutes,
      JSON.stringify(effectivePlan.allowedModels),
    ],
  );
}

/**
 * Atomically reserves maximum run credit inside a DB transaction so two concurrent runs cannot double-spend the same balance.
 */
export async function reserveCreditsForRun(
  db: DbAdapter,
  userId: string,
  _runId: string,
  maxReserveCents: number,
): Promise<boolean> {
  return db.withTransaction(async (tx) => {
    const ent = await tx.query<{ monthly_credit_cents: number }>(
      'SELECT monthly_credit_cents FROM entitlements WHERE user_id = $1 FOR UPDATE',
      [userId],
    );
    const limit = Number(ent.rows[0]?.monthly_credit_cents ?? 0);

    const usedRes = await tx.query<{ net_used: string | number }>(
      `SELECT COALESCE(SUM(CASE WHEN entry_type IN ('reserve','settle') THEN amount_cents WHEN entry_type IN ('release','grant') THEN -amount_cents ELSE 0 END), 0) AS net_used
       FROM usage_ledger WHERE user_id = $1`,
      [userId],
    );
    const netUsed = Number(usedRes.rows[0]?.net_used ?? 0);
    const remaining = limit - netUsed;
    if (remaining < maxReserveCents) {
      return false;
    }
    // Note: run_id FK is NULL until caller creates the run or passed null when reserving atomically prior to run insert
    await tx.query(
      `INSERT INTO usage_ledger(id, user_id, run_id, entry_type, amount_cents, note) VALUES ($1,$2,NULL,'reserve',$3,'Run startup credit reserve')`,
      [`led_${crypto.randomUUID()}`, userId, maxReserveCents],
    );
    return true;
  });
}

export async function settleCreditsForRun(
  db: DbAdapter,
  userId: string,
  runId: string,
  reservedCents: number,
  actualCostCents: number,
): Promise<void> {
  await db.withTransaction(async (tx) => {
    const refund = Math.max(0, reservedCents - actualCostCents);
    if (refund > 0) {
      await tx.query(
        `INSERT INTO usage_ledger(id, user_id, run_id, entry_type, amount_cents, note) VALUES ($1,$2,$3,'release',$4,'Unused reservation refunded')`,
        [`led_${crypto.randomUUID()}`, userId, run_id_safe(runId), refund],
      );
    }
    await tx.query('UPDATE runs SET settled_credits_cents = $2 WHERE id = $1', [runId, actualCostCents]);
  });
}

function run_id_safe(id: string) {
  return id;
}

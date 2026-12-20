import crypto from 'node:crypto';
import Stripe from 'stripe';
import type { DbAdapter } from './db.js';
import { isAdminEmail } from './auth.js';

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

export const GEMINI_4_MODEL_IDS = [
  'gemini-4-kripton',
  'gemini-4-carbon',
  'gemini-4-neon',
  'gemini-4-argon',
  'gemini-4-hydrogen',
  'claude-opus-5-5',
  'claude-fable-5-2',
] as const;

export type QuotaPlanCode = 'basic' | 'pro' | 'max' | 'ultra';

export interface QuotaPlanSpec {
  code: QuotaPlanCode;
  name: string;
  priceLabel: string;
  priceUzs: number;
  dailyTokenLimit: number;
  dailyImageLimit: number;
  dailyDeepDiveMinutesLimit: number;
  multiplierLabel: string;
  allowedModels: string[];
}

export const QUOTA_PLANS: Record<QuotaPlanCode, QuotaPlanSpec> = {
  basic: {
    code: 'basic',
    name: 'Basic',
    priceLabel: 'Free',
    priceUzs: 0,
    dailyTokenLimit: 5_000_000,
    dailyImageLimit: 3,
    dailyDeepDiveMinutesLimit: 10,
    multiplierLabel: '5M tokens/day',
    allowedModels: [...GEMINI_4_MODEL_IDS],
  },
  pro: {
    code: 'pro',
    name: 'Pro',
    priceLabel: '20k UZS / mo',
    priceUzs: 20_000,
    dailyTokenLimit: 25_000_000,
    dailyImageLimit: 20,
    dailyDeepDiveMinutesLimit: 60,
    multiplierLabel: '25M tokens/day (1x)',
    allowedModels: [...GEMINI_4_MODEL_IDS],
  },
  max: {
    code: 'max',
    name: 'Max',
    priceLabel: '100k UZS / mo',
    priceUzs: 100_000,
    dailyTokenLimit: 125_000_000,
    dailyImageLimit: 60,
    dailyDeepDiveMinutesLimit: 240,
    multiplierLabel: '125M tokens/day (5x Pro)',
    allowedModels: [...GEMINI_4_MODEL_IDS],
  },
  ultra: {
    code: 'ultra',
    name: 'Ultra',
    priceLabel: '200k UZS / mo',
    priceUzs: 200_000,
    dailyTokenLimit: 500_000_000,
    dailyImageLimit: 200,
    dailyDeepDiveMinutesLimit: 600,
    multiplierLabel: '500M tokens/day (20x Pro)',
    allowedModels: [...GEMINI_4_MODEL_IDS],
  },
};

export interface QuotaStatusPayload {
  signed_in: true;
  user_id: string;
  email: string;
  display_name: string;
  is_admin: boolean;
  is_unlimited: boolean;
  plan_code: QuotaPlanCode;
  plan_name: string;
  price_label: string;
  price_uzs: number;
  multiplier_label: string;
  plan_expires_at: string | null;
  daily_token_limit: number | null;
  tokens_used_today: number;
  tokens_remaining_today: number | null;
  daily_image_limit: number | null;
  images_used_today: number;
  images_remaining_today: number | null;
  daily_deepdive_minutes_limit: number | null;
  daily_deepdive_seconds_limit: number | null;
  deepdive_seconds_used_today: number;
  deepdive_seconds_remaining_today: number | null;
  deepdive_percent_used: number;
  requests_today: number;
  percent_used: number;
  usage_date: string;
  allowed_models: string[];
  plans: Array<{
    code: QuotaPlanCode;
    name: string;
    price_label: string;
    price_uzs: number;
    daily_token_limit: number;
    daily_image_limit: number;
    daily_deepdive_minutes_limit: number;
    multiplier_label: string;
  }>;
}

export function resolveQuotaPlanSpec(rawPlanCode?: string | null): QuotaPlanSpec {
  const normalized = (rawPlanCode || '').trim().toLowerCase();
  if (normalized === 'pro' || normalized === 'studio') return QUOTA_PLANS.pro;
  if (normalized === 'max') return QUOTA_PLANS.max;
  if (normalized === 'ultra') return QUOTA_PLANS.ultra;
  return QUOTA_PLANS.basic;
}

export async function getAccountQuotaStatus(
  db: DbAdapter,
  userId: string,
): Promise<QuotaStatusPayload> {
  const userRes = await db.query<{ id: string; email: string; display_name: string }>(
    'SELECT id, email, display_name FROM users WHERE id = $1 LIMIT 1',
    [userId],
  );
  if (userRes.rows.length === 0) {
    throw Object.assign(new Error('Account not found'), { statusCode: 404 });
  }
  const user = userRes.rows[0];
  const email = user.email.trim().toLowerCase();
  const isAdmin = isAdminEmail(email);
  const isUnlimited = isAdmin;

  const entRes = await db.query<{
    plan_code: string;
    plan_expires_at: string | Date | null;
  }>('SELECT plan_code, plan_expires_at FROM entitlements WHERE user_id = $1 LIMIT 1', [userId]);

  let rawPlanCode = entRes.rows[0]?.plan_code || 'basic';
  let planExpiresAt: string | null = entRes.rows[0]?.plan_expires_at
    ? new Date(entRes.rows[0].plan_expires_at).toISOString()
    : null;

  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  if (planExpiresAt && new Date(planExpiresAt).getTime() <= nowMs) {
    await db.query(
      `UPDATE entitlements
       SET plan_code = 'basic',
           plan_expires_at = NULL,
           allowed_models_json = $2,
           updated_at = NOW()
       WHERE user_id = $1 AND plan_expires_at IS NOT NULL AND plan_expires_at <= $3::timestamptz`,
      [userId, JSON.stringify(QUOTA_PLANS.basic.allowedModels), nowIso],
    );
    rawPlanCode = 'basic';
    planExpiresAt = null;
  }

  const planSpec = resolveQuotaPlanSpec(rawPlanCode);

  const usageDate = new Date().toISOString().slice(0, 10);
  const usageRes = await db.query<{
    tokens_used: string | number;
    requests_count: string | number;
  }>(
    'SELECT tokens_used, requests_count FROM daily_token_usage WHERE user_id = $1 AND usage_date = $2::date LIMIT 1',
    [userId, usageDate],
  );
  const tokensUsedToday = Math.max(0, Number(usageRes.rows[0]?.tokens_used ?? 0));
  const requestsToday = Math.max(0, Number(usageRes.rows[0]?.requests_count ?? 0));

  const imgUsageRes = await db.query<{
    images_used: string | number;
  }>(
    'SELECT images_used FROM daily_image_usage WHERE user_id = $1 AND usage_date = $2::date LIMIT 1',
    [userId, usageDate],
  );
  const imagesUsedToday = Math.max(0, Number(imgUsageRes.rows[0]?.images_used ?? 0));

  const ddUsageRes = await db.query<{
    seconds_used: string | number;
  }>(
    'SELECT seconds_used FROM daily_deepdive_usage WHERE user_id = $1 AND usage_date = $2::date LIMIT 1',
    [userId, usageDate],
  );
  const deepdiveSecondsUsedToday = Math.max(0, Number(ddUsageRes.rows[0]?.seconds_used ?? 0));

  const dailyTokenLimit = isUnlimited ? null : planSpec.dailyTokenLimit;
  const tokensRemainingToday =
    dailyTokenLimit === null ? null : Math.max(0, dailyTokenLimit - tokensUsedToday);

  const dailyImageLimit = isUnlimited ? null : planSpec.dailyImageLimit;
  const imagesRemainingToday =
    dailyImageLimit === null ? null : Math.max(0, dailyImageLimit - imagesUsedToday);

  const dailyDeepDiveMinutesLimit = isUnlimited ? null : planSpec.dailyDeepDiveMinutesLimit;
  const dailyDeepDiveSecondsLimit =
    dailyDeepDiveMinutesLimit === null ? null : dailyDeepDiveMinutesLimit * 60;
  const deepdiveSecondsRemainingToday =
    dailyDeepDiveSecondsLimit === null
      ? null
      : Math.max(0, dailyDeepDiveSecondsLimit - deepdiveSecondsUsedToday);

  let deepdivePercentUsed = 0;
  if (!isUnlimited && dailyDeepDiveSecondsLimit !== null && dailyDeepDiveSecondsLimit > 0) {
    const rawDdPct = (deepdiveSecondsUsedToday / dailyDeepDiveSecondsLimit) * 100;
    deepdivePercentUsed = Math.min(100, Math.round(rawDdPct * 100) / 100);
  }

  let percentUsed = 0;
  if (!isUnlimited && dailyTokenLimit !== null && dailyTokenLimit > 0) {
    const rawPct = (tokensUsedToday / dailyTokenLimit) * 100;
    percentUsed = Math.min(100, Math.round(rawPct * 100) / 100);
  }

  return {
    signed_in: true,
    user_id: user.id,
    email,
    display_name: user.display_name,
    is_admin: isAdmin,
    is_unlimited: isUnlimited,
    plan_code: planSpec.code,
    plan_name: isUnlimited ? 'Admin Unlimited' : planSpec.name,
    price_label: isUnlimited ? 'Unlimited' : planSpec.priceLabel,
    price_uzs: isUnlimited ? 0 : planSpec.priceUzs,
    multiplier_label: isUnlimited ? 'Unlimited tokens/day' : planSpec.multiplierLabel,
    plan_expires_at: planExpiresAt,
    daily_token_limit: dailyTokenLimit,
    tokens_used_today: tokensUsedToday,
    tokens_remaining_today: tokensRemainingToday,
    daily_image_limit: dailyImageLimit,
    images_used_today: imagesUsedToday,
    images_remaining_today: imagesRemainingToday,
    daily_deepdive_minutes_limit: dailyDeepDiveMinutesLimit,
    daily_deepdive_seconds_limit: dailyDeepDiveSecondsLimit,
    deepdive_seconds_used_today: deepdiveSecondsUsedToday,
    deepdive_seconds_remaining_today: deepdiveSecondsRemainingToday,
    deepdive_percent_used: deepdivePercentUsed,
    requests_today: requestsToday,
    percent_used: percentUsed,
    usage_date: usageDate,
    allowed_models: [...planSpec.allowedModels],
    plans: Object.values(QUOTA_PLANS).map((p) => ({
      code: p.code,
      name: p.name,
      price_label: p.priceLabel,
      price_uzs: p.priceUzs,
      daily_token_limit: p.dailyTokenLimit,
      daily_image_limit: p.dailyImageLimit,
      daily_deepdive_minutes_limit: p.dailyDeepDiveMinutesLimit,
      multiplier_label: p.multiplierLabel,
    })),
  };
}

export async function recordDailyTokens(
  db: DbAdapter,
  userId: string,
  deltaTokens: number,
): Promise<void> {
  const safeDelta = Math.max(0, Math.trunc(Number.isFinite(deltaTokens) ? deltaTokens : 0));
  const usageDate = new Date().toISOString().slice(0, 10);
  await db.query(
    `INSERT INTO daily_token_usage(user_id, usage_date, tokens_used, requests_count, updated_at)
     VALUES ($1, $2::date, $3, 1, NOW())
     ON CONFLICT (user_id, usage_date) DO UPDATE SET
       tokens_used = daily_token_usage.tokens_used + EXCLUDED.tokens_used,
       requests_count = daily_token_usage.requests_count + 1,
       updated_at = NOW()`,
    [userId, usageDate, safeDelta],
  );
}

export async function recordDailyImages(
  db: DbAdapter,
  userId: string,
  deltaImages: number,
): Promise<void> {
  const safeDelta = Math.max(0, Math.trunc(Number.isFinite(deltaImages) ? deltaImages : 0));
  if (safeDelta === 0) return;
  const usageDate = new Date().toISOString().slice(0, 10);
  await db.query(
    `INSERT INTO daily_image_usage(user_id, usage_date, images_used, requests_count, updated_at)
     VALUES ($1, $2::date, $3, 1, NOW())
     ON CONFLICT (user_id, usage_date) DO UPDATE SET
       images_used = daily_image_usage.images_used + EXCLUDED.images_used,
       requests_count = daily_image_usage.requests_count + 1,
       updated_at = NOW()`,
    [userId, usageDate, safeDelta],
  );
}

export async function recordDailyDeepDiveSeconds(
  db: DbAdapter,
  userId: string,
  opts: {
    elapsedMs?: number;
    minSeconds?: number;
    explicitSeconds?: number;
    nowMs?: number;
  } = {},
): Promise<{ seconds_used_today: number; delta_seconds: number }> {
  const nowMs = typeof opts.nowMs === 'number' && Number.isFinite(opts.nowMs) ? opts.nowMs : Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const usageDate = nowIso.slice(0, 10);

  const prevRes = await db.query<{
    seconds_used: string | number;
    last_activity_at: string | Date | null;
  }>(
    'SELECT seconds_used, last_activity_at FROM daily_deepdive_usage WHERE user_id = $1 AND usage_date = $2::date LIMIT 1',
    [userId, usageDate],
  );
  const prevSeconds = Math.max(0, Number(prevRes.rows[0]?.seconds_used ?? 0));

  let deltaSeconds: number;
  if (typeof opts.explicitSeconds === 'number' && Number.isFinite(opts.explicitSeconds)) {
    deltaSeconds = Math.max(1, Math.min(60, Math.round(opts.explicitSeconds)));
  } else {
    const minSec = Math.max(1, Math.min(60, Math.round(opts.minSeconds ?? 5)));
    const elapsedSec = Math.ceil(Math.max(0, opts.elapsedMs ?? 0) / 1000);
    const turnSec = Math.max(minSec, elapsedSec);
    let activeGapSec = 0;
    const lastRaw = prevRes.rows[0]?.last_activity_at;
    if (lastRaw) {
      const lastMs = new Date(lastRaw).getTime();
      const gapMs = nowMs - lastMs;
      if (Number.isFinite(lastMs) && gapMs > 0 && gapMs <= 60_000) {
        activeGapSec = Math.round(gapMs / 1000);
      }
    }
    deltaSeconds = Math.max(1, Math.min(60, Math.max(turnSec, activeGapSec)));
  }

  await db.query(
    `INSERT INTO daily_deepdive_usage(user_id, usage_date, seconds_used, turns_count, last_activity_at, updated_at)
     VALUES ($1, $2::date, $3, 1, $4::timestamptz, NOW())
     ON CONFLICT (user_id, usage_date) DO UPDATE SET
       seconds_used = daily_deepdive_usage.seconds_used + EXCLUDED.seconds_used,
       turns_count = daily_deepdive_usage.turns_count + 1,
       last_activity_at = EXCLUDED.last_activity_at,
       updated_at = NOW()`,
    [userId, usageDate, deltaSeconds, nowIso],
  );

  return {
    seconds_used_today: prevSeconds + deltaSeconds,
    delta_seconds: deltaSeconds,
  };
}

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

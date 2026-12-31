import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Fastify from 'fastify';
import cors from '@fastify/cors';
import { z } from 'zod';
import { type DbAdapter } from './db.js';
import {
  createPkceCode,
  exchangePkceCode,
  isAdminEmail,
  rotateRefreshToken,
  sha256Hex,
  signAccessToken,
  verifyAccessToken,
  verifyGoogleToken,
  type GoogleTokenInput,
  type VerifiedGoogleIdentity,
} from './auth.js';
import {
  PLAN_CATALOG,
  QUOTA_PLANS,
  applyStripeWebhookEvent,
  getAccountQuotaStatus,
  recordDailyDeepDiveSeconds,
  recordDailyImages,
  recordDailyTokens,
  reserveCreditsForRun,
  resolveQuotaPlanSpec,
  settleCreditsForRun,
  verifyStripeWebhookSignature,
  type QuotaPlanCode,
} from './billing.js';
import {
  DEFAULT_IMAGE_MODEL,
  DEFAULT_CLOUDFLARE_IMAGE_MODEL,
  ImageGenApiError,
  fetchImageApiHealth,
  fetchImageApiModels,
  generateImagesViaApi,
  isCloudflareImageConfigured,
  resolveCloudflareImageConfig,
  resolveImageApiConfig,
} from './imageGen.js';
import { transcribeAudioViaCloudflare, opusSeconds } from './voiceStt.js';
import {
  getGeminiApiKeys,
  getGroqApiKeys,
  getNimApiKeys,
  nimKeyPool,
  parseRetryAfterHeaderMs,
} from './keyPool.js';
import {
  STUDIO_MODEL_SPECS,
  GEMINI_4_NIM_MODEL_MAP,
  NIM_VISION_FALLBACK_MODEL,
  type StudioReasoningEffort,
  type StudioModelSpec,
  resolveNimUpstreamModel,
  resolveModelDefaultMaxOutput,
  normalizeCloudReasoningEffort,
  hasImageUrlParts,
  resolveNimFallbackModels,
  buildNimUpstreamPayload,
  measureInputChars,
} from './nim.js';
import { CloudRunManager, type CloudRunManagerOptions } from './cloudRuns.js';
import { DeviceMeshService } from './deviceMesh.js';
import {
  NonceReplayGuard,
  isClientProofRequired,
  issueDeviceProof,
  parseClientHeader,
  verifyClientProofRequest,
} from './clientProof.js';
import {
  WORKER_SIG_HEADER,
  WORKER_TS_HEADER,
  verifyWorkerRequestSignature,
} from './workerBridge.js';
import {
  ALL_UPSTREAM_PROVIDERS,
  AdminRoutingStore,
  DEFAULT_PROVIDER_429_COOLDOWN_MS,
  ProviderCircuitBreaker,
  dispatchMultiProviderChat,
  providerFailureMessage,
  getProviderBaseUrl,
  getProviderModelCatalog,
  sanitizeProviderErrorText,
  type CloudChatErrorCode,
} from './upstreamRouter.js';
import {
  extractLastUserPrompt,
  getAdminUserChats,
  listAdminRecentChats,
  listAdminUsersWithStats,
  queryCloudTraces,
  recordCloudChatAudit,
} from './chatAudit.js';

export {
  STUDIO_MODEL_SPECS,
  GEMINI_4_NIM_MODEL_MAP,
  resolveNimUpstreamModel,
  resolveModelDefaultMaxOutput,
  normalizeCloudReasoningEffort,
  hasImageUrlParts,
  resolveNimFallbackModels,
  buildNimUpstreamPayload,
  type StudioReasoningEffort,
  type StudioModelSpec,
};

export interface CloudAppDeps {
  verifyGoogleToken?: (input: GoogleTokenInput) => Promise<VerifiedGoogleIdentity>;
  fetchFn?: typeof fetch;
  cloudRunOptions?: CloudRunManagerOptions;
  loggerStream?: NodeJS.WritableStream;
}

const CORRELATION_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;

function resolveCorrelationId(req: any): string {
  const raw = req.headers?.['x-correlation-id'];
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (CORRELATION_ID_RE.test(trimmed)) return trimmed;
  }
  return `trc_${crypto.randomUUID()}`;
}

function readCloudServiceVersion(): string {
  try {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const rootPkgPath = path.resolve(here, '..', '..', '..', 'package.json');
    const parsed = JSON.parse(fs.readFileSync(rootPkgPath, 'utf8'));
    if (typeof parsed?.version === 'string' && parsed.version.trim()) {
      return parsed.version.trim();
    }
  } catch {
    // Fallback when deployed outside the monorepo root
  }
  return '1.7.8';
}

const CLOUD_SERVICE_VERSION = readCloudServiceVersion();
const SAFE_HEADER_MODEL_RE = /^[a-zA-Z0-9._/@:-]{1,96}$/;

const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

function randomCodeGroup(length: number): string {
  let out = '';
  for (let i = 0; i < length; i++) {
    out += CODE_ALPHABET[crypto.randomInt(0, CODE_ALPHABET.length)];
  }
  return out;
}

function extractTranscriptText(payload: any): string | null {
  const msg = payload?.choices?.[0]?.message;
  if (!msg || typeof msg !== 'object') return null;
  const raw =
    typeof msg.content === 'string' && msg.content.trim().length > 0
      ? msg.content
      : typeof msg.reasoning_content === 'string'
        ? msg.reasoning_content
        : typeof msg.reasoning === 'string'
          ? msg.reasoning
          : '';
  const cleaned = raw.trim().replace(/^"+|"+$/g, '').trim();
  return cleaned.length > 0 ? cleaned : null;
}

export async function buildCloudApp(db: DbAdapter, deps: CloudAppDeps = {}) {
  const loggerConfig: Record<string, unknown> = {
    level: process.env.LOG_LEVEL || 'info',
    redact: {
      paths: [
        'req.headers.authorization',
        "req.headers['x-studio-proof']",
        '*.api_key',
        '*.audio_base64',
        '*.messages',
      ],
      censor: '[REDACTED]',
    },
  };
  if (deps.loggerStream) {
    loggerConfig.stream = deps.loggerStream;
  }
  const app = Fastify({ logger: loggerConfig as any, bodyLimit: 32 * 1024 * 1024 });
  await app.register(cors, { origin: true });

  const fetchImpl: typeof fetch = deps.fetchFn ?? fetch;
  const googleVerifier =
    deps.verifyGoogleToken ?? ((input: GoogleTokenInput) => verifyGoogleToken(input, fetchImpl));
  const circuitBreaker = new ProviderCircuitBreaker();
  const routingStore = new AdminRoutingStore();
  await routingStore.load(db);
  const nonceGuard = new NonceReplayGuard();
  const cloudRuns = new CloudRunManager(
    db,
    fetchImpl,
    Boolean(deps.fetchFn),
    circuitBreaker,
    routingStore,
    deps.cloudRunOptions,
  );
  await cloudRuns.recoverStaleRunsOnBoot();
  const deviceMesh = new DeviceMeshService(db);
  app.addHook('onClose', async () => {
    await deviceMesh.shutdownAll();
    await cloudRuns.shutdownAll();
  });

  // Capture raw body for Stripe webhook HMAC verification.
  app.addContentTypeParser(
    'application/json',
    { parseAs: 'buffer', bodyLimit: 32 * 1024 * 1024 },
    (req, body, done) => {
      (req as any).rawBody = body;
      try {
        const json = JSON.parse(body.toString('utf8') || '{}');
        done(null, json);
      } catch (err: any) {
        if (err && typeof err === 'object' && typeof err.statusCode !== 'number') {
          err.statusCode = 400;
        }
        done(err, undefined);
      }
    },
  );

  app.setErrorHandler((err: any, _req, reply) => {
    if (err instanceof z.ZodError) {
      return reply.code(400).send({ error: 'Invalid request payload', issues: err.issues });
    }
    const statusCode = typeof err?.statusCode === 'number' ? err.statusCode : 500;
    const payload: Record<string, unknown> = {
      error: err?.message || 'Internal server error',
    };
    if (typeof err?.code === 'string' && err.code) {
      payload.code = err.code;
    }
    return reply.code(statusCode).send(payload);
  });

  function requireUser(req: any): { userId: string; email: string; did?: string } {
    const auth = req.headers.authorization || '';
    const token = auth.startsWith('Bearer ') ? auth.slice(7) : '';
    const decoded = verifyAccessToken(token);
    if (!decoded) {
      throw Object.assign(new Error('Unauthorized (invalid token)'), { statusCode: 401 });
    }
    return { userId: decoded.sub, email: decoded.email, did: decoded.did };
  }

  async function requireVerifiedStudioClient(req: any): Promise<{
    userId: string;
    email: string;
    deviceId: string | null;
    clientApp: string | null;
  }> {
    const u = requireUser(req);
    if (!isClientProofRequired()) {
      return {
        userId: u.userId,
        email: u.email,
        deviceId: u.did ?? null,
        clientApp: parseClientHeader(req.headers['x-studio-client']).header,
      };
    }
    const verified = await verifyClientProofRequest({
      db,
      req,
      userId: u.userId,
      tokenDeviceId: u.did,
      nonceGuard,
    });
    return {
      userId: u.userId,
      email: u.email,
      deviceId: verified.deviceId,
      clientApp: verified.clientApp,
    };
  }

  async function requireAdmin(req: any): Promise<{ userId: string; email: string }> {
    const { userId, email: tokenEmail, did } = requireUser(req);
    if (did) {
      const devRes = await db.query<{ revoked_at: string | null }>(
        'SELECT revoked_at FROM devices WHERE id = $1 AND user_id = $2 LIMIT 1',
        [did, userId],
      );
      if (devRes.rows.length > 0 && devRes.rows[0].revoked_at) {
        throw Object.assign(new Error('Device session revoked'), { statusCode: 401 });
      }
    }
    const userRes = await db.query<{ email: string }>(
      'SELECT email FROM users WHERE id = $1 LIMIT 1',
      [userId],
    );
    if (userRes.rows.length === 0) {
      throw Object.assign(new Error('Forbidden: admin account not found'), { statusCode: 403 });
    }
    const dbEmail = userRes.rows[0].email.trim().toLowerCase();
    const normalizedTokenEmail = tokenEmail.trim().toLowerCase();
    if (
      dbEmail !== normalizedTokenEmail ||
      !isAdminEmail(normalizedTokenEmail) ||
      !isAdminEmail(dbEmail)
    ) {
      throw Object.assign(new Error('Forbidden: admin privileges required'), { statusCode: 403 });
    }
    return { userId, email: dbEmail };
  }

  async function isVerifiedAdmin(userId: string, tokenEmail: string, did?: string): Promise<boolean> {
    if (did) {
      const devRes = await db.query<{ revoked_at: string | null }>(
        'SELECT revoked_at FROM devices WHERE id = $1 AND user_id = $2 LIMIT 1',
        [did, userId],
      );
      if (devRes.rows.length > 0 && devRes.rows[0].revoked_at) {
        return false;
      }
    }
    const userRes = await db.query<{ email: string }>(
      'SELECT email FROM users WHERE id = $1 LIMIT 1',
      [userId],
    );
    if (userRes.rows.length === 0) return false;
    const dbEmail = userRes.rows[0].email.trim().toLowerCase();
    const normalizedTokenEmail = tokenEmail.trim().toLowerCase();
    return dbEmail === normalizedTokenEmail && isAdminEmail(normalizedTokenEmail) && isAdminEmail(dbEmail);
  }

  app.get('/healthz', { logLevel: 'silent' }, async () => {
    const mem = cloudRuns.getMemoryTelemetry();
    const cfg = cloudRuns.getWorkerConfig();
    return {
      ok: true,
      service: 'gemini-bots-cloud',
      version: CLOUD_SERVICE_VERSION,
      cloud_runs_enabled: true,
      memory_rss_mb: mem.rss_mb,
      memory_pressure: mem.pressure,
      worker_mode: cfg.workerUrl && cfg.workerSecret ? 'cloudflare_workflow' : 'local_inline',
    };
  });

  app.get('/v1/diagnostics/traces', async (req, reply) => {
    const { userId, email, did } = requireUser(req);
    const q = z
      .object({
        trace_id: z.string().trim().min(1).max(128).optional(),
        stage: z.enum(['routing', 'ttft', 'total']).optional(),
        min_ms: z.coerce.number().finite().min(0).max(600_000).optional(),
        limit: z.coerce.number().int().min(1).max(200).optional(),
      })
      .parse(req.query ?? {});
    const admin = await isVerifiedAdmin(userId, email, did);
    const traces = await queryCloudTraces(db, {
      userId: admin ? undefined : userId,
      traceId: q.trace_id,
      stage: q.stage,
      minMs: q.min_ms,
      limit: q.limit,
    });
    return reply.send({ ok: true, traces });
  });

  app.get('/readyz', { logLevel: 'silent' }, async (_req, reply) => {
    try {
      await db.ping();
      return { ready: true, database: 'connected' };
    } catch (err: any) {
      return reply.code(503).send({ ready: false, database: 'disconnected', error: err.message });
    }
  });

  // Google OAuth token exchange -> Cloud JWT session + pending grant activation
  app.post('/v1/auth/google', async (req, reply) => {
    const body = z
      .object({
        id_token: z.string().nullable().optional(),
        access_token: z.string().nullable().optional(),
        device_name: z.string().nullable().optional(),
        client_app: z.string().nullable().optional(),
        client_version: z.string().nullable().optional(),
        device_fingerprint: z.string().nullable().optional(),
      })
      .parse(req.body ?? {});

    const idToken = body.id_token?.trim() || undefined;
    const accessToken = body.access_token?.trim() || undefined;
    const deviceName = body.device_name?.trim() || 'Gemini Bots Desktop';
    const headerMeta = parseClientHeader(
      typeof req.headers['x-studio-client'] === 'string' ? req.headers['x-studio-client'] : undefined,
    );
    const clientApp = body.client_app?.trim() || headerMeta.clientApp;
    const clientVersion = body.client_version?.trim() || headerMeta.clientVersion;
    const fingerprintHash = body.device_fingerprint?.trim() || null;

    if (!idToken && !accessToken) {
      return reply.code(400).send({ error: 'id_token or access_token is required' });
    }

    let identity: VerifiedGoogleIdentity;
    try {
      identity = await googleVerifier({
        id_token: idToken,
        access_token: accessToken,
      });
    } catch (err: any) {
      return reply.code(401).send({ error: err?.message || 'Google token verification failed' });
    }

    const email = identity.email.trim().toLowerCase();
    if (!email) {
      return reply.code(401).send({ error: 'Google account email missing' });
    }
    const displayName = identity.name?.trim() || email.split('@')[0];

    const session = await db.withTransaction(async (tx) => {
      const existing = await tx.query<{ id: string; display_name: string }>(
        'SELECT id, display_name FROM users WHERE LOWER(email) = $1 LIMIT 1',
        [email],
      );

      let userId: string;
      if (existing.rows.length > 0) {
        userId = existing.rows[0].id;
        await tx.query('UPDATE users SET display_name = $2 WHERE id = $1', [userId, displayName]);
      } else {
        const inserted = await tx.query<{ id: string }>(
          `INSERT INTO users(id, email, display_name)
           VALUES ($1, $2, $3)
           ON CONFLICT(email) DO UPDATE SET display_name = EXCLUDED.display_name
           RETURNING id`,
          [`usr_${crypto.randomUUID()}`, email, displayName],
        );
        userId = inserted.rows[0].id;
      }

      await tx.query(
        `INSERT INTO entitlements(user_id, plan_code, monthly_credit_cents, sandbox_minutes_remaining, allowed_models_json)
         VALUES ($1, 'basic', 0, 0, $2)
         ON CONFLICT(user_id) DO NOTHING`,
        [userId, JSON.stringify(QUOTA_PLANS.basic.allowedModels)],
      );

      const pendingRes = await tx.query<{
        email: string;
        plan_code: string;
        duration_days: number | null;
      }>('SELECT email, plan_code, duration_days FROM pending_plan_grants WHERE LOWER(email) = $1 LIMIT 1', [
        email,
      ]);

      if (pendingRes.rows.length > 0) {
        const grant = pendingRes.rows[0];
        const planSpec = resolveQuotaPlanSpec(grant.plan_code);
        const durationDays =
          grant.duration_days !== null && grant.duration_days !== undefined
            ? Number(grant.duration_days)
            : null;
        const planExpiresAt =
          planSpec.code === 'basic'
            ? null
            : durationDays && durationDays > 0
              ? new Date(Date.now() + durationDays * 86_400_000).toISOString()
              : null;

        await tx.query(
          `INSERT INTO entitlements(user_id, plan_code, monthly_credit_cents, sandbox_minutes_remaining, allowed_models_json, plan_expires_at, updated_at)
           VALUES ($1, $2, 0, 0, $3, $4, NOW())
           ON CONFLICT(user_id) DO UPDATE SET
             plan_code = EXCLUDED.plan_code,
             allowed_models_json = EXCLUDED.allowed_models_json,
             plan_expires_at = EXCLUDED.plan_expires_at,
             updated_at = NOW()`,
          [userId, planSpec.code, JSON.stringify(planSpec.allowedModels), planExpiresAt],
        );

        await tx.query('DELETE FROM pending_plan_grants WHERE LOWER(email) = $1', [email]);
      }

      const deviceId = `dev_${crypto.randomUUID()}`;
      const refreshToken = `rt_${crypto.randomBytes(24).toString('hex')}`;
      await tx.query(
        'INSERT INTO devices(id, user_id, device_name, refresh_token_hash) VALUES ($1,$2,$3,$4)',
        [deviceId, userId, deviceName, sha256Hex(refreshToken)],
      );

      return {
        userId,
        deviceId,
        refreshToken,
        accessToken: signAccessToken(userId, email, 900, deviceId),
      };
    });

    const deviceProof = await issueDeviceProof(db, {
      userId: session.userId,
      deviceId: session.deviceId,
      clientApp,
      clientVersion,
      fingerprintHash,
    });
    const account = await getAccountQuotaStatus(db, session.userId);
    return reply.send({
      access_token: session.accessToken,
      refresh_token: session.refreshToken,
      expires_in: 900,
      device_id: deviceProof.device_id,
      client_binding_secret: deviceProof.client_binding_secret,
      user: {
        id: session.userId,
        email,
        display_name: displayName,
        is_admin: isAdminEmail(email),
      },
      account,
    });
  });

  app.post('/v1/auth/logout', async (req, reply) => {
    const body = z
      .object({
        refresh_token: z.string().nullable().optional(),
      })
      .optional()
      .parse(req.body ?? {});
    const auth = req.headers.authorization || '';
    const bearer = auth.startsWith('Bearer ') ? auth.slice(7) : '';
    const decoded = bearer ? verifyAccessToken(bearer) : null;
    const refreshToken = body?.refresh_token?.trim() || '';

    if (refreshToken) {
      const hash = sha256Hex(refreshToken);
      const revRows = decoded
        ? await db.query<{ id: string }>(
            'SELECT id FROM devices WHERE user_id = $1 AND refresh_token_hash = $2',
            [decoded.sub, hash],
          )
        : await db.query<{ id: string }>('SELECT id FROM devices WHERE refresh_token_hash = $1', [
            hash,
          ]);
      if (decoded) {
        await db.query(
          'UPDATE devices SET revoked_at = NOW() WHERE user_id = $1 AND refresh_token_hash = $2 AND revoked_at IS NULL',
          [decoded.sub, hash],
        );
      } else {
        await db.query(
          'UPDATE devices SET revoked_at = NOW() WHERE refresh_token_hash = $1 AND revoked_at IS NULL',
          [hash],
        );
      }
      for (const r of revRows.rows) {
        await db.query(
          'UPDATE device_proof_keys SET revoked_at = NOW() WHERE device_id = $1 AND revoked_at IS NULL',
          [r.id],
        );
      }
      if (decoded?.did) {
        await db.query(
          'UPDATE device_proof_keys SET revoked_at = NOW() WHERE device_id = $1 AND user_id = $2 AND revoked_at IS NULL',
          [decoded.did, decoded.sub],
        );
      }
    } else if (decoded) {
      await db.query(
        'UPDATE devices SET revoked_at = NOW() WHERE user_id = $1 AND revoked_at IS NULL',
        [decoded.sub],
      );
      await db.query(
        'UPDATE device_proof_keys SET revoked_at = NOW() WHERE user_id = $1 AND revoked_at IS NULL',
        [decoded.sub],
      );
    }

    return reply.send({ ok: true });
  });

  // Current account quota & UZS plan status (exposed on /v1/account/quota + /v1/account + /v1/billing/account for runtime compatibility)
  const handleGetAccountQuota = async (req: any, reply: any) => {
    const { userId } = requireUser(req);
    const quota = await getAccountQuotaStatus(db, userId);
    return reply.send(quota);
  };
  app.get('/v1/account/quota', handleGetAccountQuota);
  app.get('/v1/account', handleGetAccountQuota);
  app.get('/v1/billing/account', handleGetAccountQuota);

  app.get('/v1/ai/models', async (_req, reply) => {
    return reply.send({ object: 'list', data: STUDIO_MODEL_SPECS });
  });

  // Cloud AI Chat Completions Proxy (Multi-provider NVIDIA NIM -> OpenCode + Device Proof + Quota + Audit)
  app.post('/v1/ai/chat/completions', async (req, reply) => {
    const traceId = resolveCorrelationId(req);
    reply.header('X-Correlation-Id', traceId);
    reply.header('X-Studio-Trace-Id', traceId);
    const reqStartedMs = Date.now();
    const { userId, email, deviceId, clientApp } = await requireVerifiedStudioClient(req);
    const body = z
      .object({
        model: z.string().trim().min(1),
        messages: z.array(z.any()).min(1),
        deepdive: z.boolean().optional(),
        stream: z.boolean().nullable().optional(),
        stream_options: z.record(z.any()).nullable().optional(),
      })
      .passthrough()
      .parse(req.body);

    const msUntilNextUtcMidnight = () => {
      const now = new Date();
      const next = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1);
      return Math.max(1_000, next - now.getTime());
    };

    const sendChatError = (opts: {
      httpStatus: number;
      error: string;
      code: CloudChatErrorCode;
      provider?: string | null;
      model?: string | null;
      providerTier?: string;
      providerStatus?: number | null;
      attempts?: number;
      failovers?: number;
      latencyMs?: number;
      routeMs?: number;
      retryable: boolean;
      retryAfterMs?: number | null;
      cooldownUntilMs?: number | null;
      providerCooldowns?: Record<string, number>;
      quota?: Record<string, unknown>;
    }) => {
      const nowMs = Date.now();
      const providerCooldowns =
        opts.providerCooldowns ?? circuitBreaker.getProviderCooldowns(ALL_UPSTREAM_PROVIDERS, nowMs);
      const isGlobalBlock =
        opts.code === 'all_providers_cooldown' || opts.code === 'provider_circuit_open';
      let retryAfterMs =
        typeof opts.retryAfterMs === 'number' && Number.isFinite(opts.retryAfterMs) && opts.retryAfterMs > 0
          ? Math.round(opts.retryAfterMs)
          : null;
      if (retryAfterMs === null && isGlobalBlock) {
        const vals = Object.values(providerCooldowns).filter((v) => v > 0);
        if (vals.length > 0) {
          retryAfterMs = Math.min(...vals);
        }
      } else if (
        retryAfterMs === null &&
        opts.provider &&
        typeof providerCooldowns[opts.provider] === 'number' &&
        providerCooldowns[opts.provider] > 0 &&
        (opts.httpStatus === 429 || opts.httpStatus === 503)
      ) {
        retryAfterMs = Math.round(providerCooldowns[opts.provider]);
      }
      const cooldownUntilMs =
        typeof opts.cooldownUntilMs === 'number' && Number.isFinite(opts.cooldownUntilMs)
          ? Math.round(opts.cooldownUntilMs)
          : retryAfterMs !== null &&
              (opts.httpStatus === 429 ||
                isGlobalBlock ||
                (opts.httpStatus === 503 &&
                  Boolean(opts.provider && providerCooldowns[opts.provider] > 0)))
            ? nowMs + retryAfterMs
            : null;
      const attempts = opts.attempts ?? 0;
      const failovers = opts.failovers ?? 0;
      const latencyMs = opts.latencyMs ?? 0;
      const routeMs = opts.routeMs ?? Math.max(0, nowMs - reqStartedMs - latencyMs);
      const headerProvider = opts.provider || 'none';
      const headerModel =
        opts.model && SAFE_HEADER_MODEL_RE.test(opts.model) ? opts.model : 'none';

      reply.header('X-Studio-Trace-Id', traceId);
      reply.header('X-Studio-Provider', headerProvider);
      reply.header('X-Studio-Model', headerModel);
      reply.header('X-Studio-Provider-Tier', opts.providerTier || 'none');
      reply.header('X-Studio-Failover-Count', String(failovers));
      reply.header('X-Studio-Upstream-Latency-Ms', String(latencyMs));
      reply.header('X-Studio-Route-Ms', String(routeMs));
      if (retryAfterMs !== null && (opts.httpStatus === 429 || opts.httpStatus === 503 || cooldownUntilMs !== null)) {
        reply.header('Retry-After', String(Math.max(1, Math.ceil(retryAfterMs / 1000))));
      }

      const payload: Record<string, unknown> = {
        error: opts.error,
        code: opts.code,
        trace_id: traceId,
        provider: opts.provider ?? null,
        model: opts.model ?? null,
        provider_status: opts.providerStatus ?? null,
        attempts,
        failovers,
        retryable: opts.retryable,
        retry_after_ms: retryAfterMs,
        cooldown_until_ms: cooldownUntilMs,
        provider_cooldowns: providerCooldowns,
      };
      if (opts.quota) {
        payload.quota = opts.quota;
      }
      return reply.code(opts.httpStatus).send(payload);
    };

    const account = await getAccountQuotaStatus(db, userId);
    if (
      !account.is_unlimited &&
      account.daily_token_limit !== null &&
      account.tokens_used_today >= account.daily_token_limit
    ) {
      const waitMs = msUntilNextUtcMidnight();
      return sendChatError({
        httpStatus: 429,
        error: 'Daily token quota exceeded. Upgrade your plan or wait until tomorrow UTC.',
        code: 'quota_exceeded',
        retryable: false,
        retryAfterMs: waitMs,
        cooldownUntilMs: Date.now() + waitMs,
        quota: account as unknown as Record<string, unknown>,
      });
    }
    if (
      body.deepdive &&
      !account.is_unlimited &&
      account.daily_deepdive_seconds_limit !== null &&
      account.deepdive_seconds_used_today >= account.daily_deepdive_seconds_limit
    ) {
      const waitMs = msUntilNextUtcMidnight();
      return sendChatError({
        httpStatus: 429,
        error: `Daily DeepDive limit reached (${Math.ceil(account.deepdive_seconds_used_today / 60)}/${account.daily_deepdive_minutes_limit} min used today on ${account.plan_name} plan). Upgrade your plan or wait until tomorrow UTC.`,
        code: 'deepdive_quota_exceeded',
        retryable: false,
        retryAfterMs: waitMs,
        cooldownUntilMs: Date.now() + waitMs,
        quota: account as unknown as Record<string, unknown>,
      });
    }

    const inputChars = measureInputChars(body.messages);
    const lastUserPrompt = extractLastUserPrompt(body.messages);
    const effectiveEffort = normalizeCloudReasoningEffort(
      (body as any).reasoning_effort,
      (body as any).chat_template_kwargs,
    );
    const hasImages = hasImageUrlParts(body.messages);

    let clientClosed = false;
    const abortController = new AbortController();
    const markClientClosed = () => {
      if (!reply.raw.writableEnded) {
        clientClosed = true;
        abortController.abort();
      }
    };
    reply.raw.on('close', markClientClosed);
    req.raw.on('aborted', markClientClosed);

    const dispatch = await dispatchMultiProviderChat({
      fetchFn: fetchImpl,
      body,
      requestedModel: body.model,
      effectiveEffort,
      hasImages,
      breaker: circuitBreaker,
      routingConfig: routingStore.get(),
      signal: abortController.signal,
    });

    if (dispatch.provider) {
      reply.header('X-Studio-Provider', dispatch.provider);
    }
    if (dispatch.upstreamModel && SAFE_HEADER_MODEL_RE.test(dispatch.upstreamModel)) {
      reply.header('X-Studio-Model', dispatch.upstreamModel);
    }
    reply.header('X-Studio-Provider-Tier', dispatch.providerTier);
    reply.header('X-Studio-Failover-Count', String(dispatch.failoverCount));
    reply.header('X-Studio-Upstream-Latency-Ms', String(dispatch.latencyMs));
    if (typeof dispatch.routeMs === 'number') {
      reply.header('X-Studio-Route-Ms', String(dispatch.routeMs));
    }
    if (dispatch.effortRequested) {
      reply.header('X-Studio-Effort-Requested', dispatch.effortRequested);
    }
    if (dispatch.effortApplied) {
      reply.header('X-Studio-Effort-Applied', dispatch.effortApplied);
    }
    if (dispatch.effortStatus) {
      reply.header('X-Studio-Effort-Status', dispatch.effortStatus);
    }

    const auditBase = {
      userId,
      userEmail: email,
      deviceId,
      clientApp,
      modelId: body.model,
      providerTier: dispatch.providerTier,
      userMessage: body.deepdive ? '[DeepDive]' : lastUserPrompt,
      traceId,
      resolvedProvider: dispatch.provider,
      resolvedModel: dispatch.upstreamModel,
      failoverCount: dispatch.failoverCount,
      routingMs: typeof dispatch.routeMs === 'number' ? dispatch.routeMs : null,
    };

    const dispatchAttempts =
      typeof dispatch.attempts === 'number'
        ? dispatch.attempts
        : dispatch.provider
          ? dispatch.failoverCount + 1
          : 0;
    const providerCooldowns =
      dispatch.providerCooldowns ??
      circuitBreaker.getProviderCooldowns(ALL_UPSTREAM_PROVIDERS, Date.now());

    if (dispatch.noProvidersConfigured) {
      const totalMs = Date.now() - reqStartedMs;
      await recordCloudChatAudit(db, {
        ...auditBase,
        assistantResponse: '',
        latencyMs: totalMs,
        totalMs,
        ttftMs: null,
        status: 'failed',
        errorCode: 'no_providers_configured',
      });
      req.log.warn(
        {
          trace_id: traceId,
          status: 'failed',
          error_code: 'no_providers_configured',
          failover_count: dispatch.failoverCount,
          routing_ms: auditBase.routingMs,
          total_ms: totalMs,
        },
        'chat completion failed: no providers configured',
      );
      return sendChatError({
        httpStatus: 503,
        error: 'No Cloud AI upstream providers are configured on cloud proxy',
        code: 'no_providers_configured',
        provider: null,
        model: null,
        providerTier: dispatch.providerTier,
        providerStatus: null,
        attempts: 0,
        failovers: dispatch.failoverCount,
        latencyMs: dispatch.latencyMs,
        routeMs: typeof dispatch.routeMs === 'number' ? dispatch.routeMs : totalMs,
        retryable: false,
        retryAfterMs: null,
        cooldownUntilMs: null,
        providerCooldowns,
      });
    }

    const { upstreamResp, lastNetworkErr } = dispatch;
    if (!upstreamResp) {
      const totalMs = Date.now() - reqStartedMs;
      const errText = String(lastNetworkErr?.message || '');
      const isCanceled = clientClosed || Boolean(dispatch.canceled);
      const isTimeout =
        !isCanceled &&
        (Boolean(dispatch.timedOut) ||
          lastNetworkErr?.name === 'AbortError' ||
          /timeout|timed out/i.test(errText));
      const status = isCanceled ? 'canceled' : 'failed';
      const errorCode: CloudChatErrorCode = isCanceled
        ? 'client_canceled'
        : isTimeout
          ? 'upstream_timeout'
          : 'upstream_network_error';
      const httpStatus = isCanceled ? 499 : isTimeout ? 504 : 502;
      await recordCloudChatAudit(db, {
        ...auditBase,
        assistantResponse: '',
        latencyMs: totalMs,
        totalMs,
        ttftMs: null,
        status,
        errorCode,
      });
      req.log.warn(
        {
          trace_id: traceId,
          status,
          error_code: errorCode,
          resolved_provider: dispatch.provider,
          resolved_model: dispatch.upstreamModel,
          failover_count: dispatch.failoverCount,
          attempt_trace: dispatch.attemptTrace ?? [],
          routing_ms: auditBase.routingMs,
          total_ms: totalMs,
        },
        'chat completion failed: no upstream response',
      );
      return sendChatError({
        httpStatus,
        error: isCanceled
          ? 'Request was canceled by client.'
          : providerFailureMessage(isTimeout ? 504 : 502, isTimeout ? 'timeout' : errText),
        code: errorCode,
        provider: dispatch.provider,
        model: dispatch.upstreamModel,
        providerTier: dispatch.providerTier,
        providerStatus: isCanceled ? null : isTimeout ? 504 : null,
        attempts: dispatchAttempts,
        failovers: dispatch.failoverCount,
        latencyMs: dispatch.latencyMs,
        routeMs: typeof dispatch.routeMs === 'number' ? dispatch.routeMs : totalMs,
        retryable: !isCanceled,
        retryAfterMs: dispatch.retryAfterMs ?? null,
        cooldownUntilMs: dispatch.cooldownUntilMs ?? null,
        providerCooldowns,
      });
    }

    if (!upstreamResp.ok) {
      const errText = await upstreamResp.text().catch(() => '');
      const status = upstreamResp.status;
      const totalMs = Date.now() - reqStartedMs;
      const headerRetryAfterMs = parseRetryAfterHeaderMs(
        upstreamResp.headers.get('retry-after'),
        600_000,
      );
      let parsedErrBody: Record<string, any> | null = null;
      try {
        const maybe = JSON.parse(errText);
        if (maybe && typeof maybe === 'object') parsedErrBody = maybe;
      } catch {
        parsedErrBody = null;
      }

      const isCanceled = clientClosed || Boolean(dispatch.canceled);
      let errorCode: CloudChatErrorCode;
      let clientStatus: number;
      let retryable: boolean;
      let errorMessage: string;

      if (isCanceled) {
        errorCode = 'client_canceled';
        clientStatus = 499;
        retryable = false;
        errorMessage = 'Request was canceled by client.';
      } else if (status === 413) {
        errorCode = 'request_too_large';
        clientStatus = 413;
        retryable = false;
        errorMessage = providerFailureMessage(413);
      } else if (dispatch.errorCode === 'all_providers_cooldown') {
        errorCode = 'all_providers_cooldown';
        clientStatus = status === 503 ? 503 : 429;
        retryable = true;
        errorMessage =
          typeof parsedErrBody?.error === 'string'
            ? sanitizeProviderErrorText(parsedErrBody.error)
            : providerFailureMessage(clientStatus);
      } else if (dispatch.errorCode === 'provider_circuit_open') {
        errorCode = 'provider_circuit_open';
        clientStatus = 503;
        retryable = true;
        errorMessage =
          typeof parsedErrBody?.error === 'string'
            ? sanitizeProviderErrorText(parsedErrBody.error)
            : providerFailureMessage(503);
      } else if (dispatch.errorCode === 'local_rate_limited') {
        errorCode = 'local_rate_limited';
        clientStatus = 429;
        retryable = true;
        errorMessage =
          typeof parsedErrBody?.error === 'string'
            ? sanitizeProviderErrorText(parsedErrBody.error)
            : providerFailureMessage(429);
      } else if (dispatch.errorCode === 'unsupported_capability') {
        errorCode = 'unsupported_capability';
        clientStatus = status >= 400 && status < 500 ? status : 422;
        retryable = false;
        errorMessage =
          typeof parsedErrBody?.error === 'string'
            ? sanitizeProviderErrorText(parsedErrBody.error)
            : 'No available AI model supports the requested capabilities.';
      } else if (dispatch.wafBlocked) {
        errorCode = 'upstream_waf_blocked';
        clientStatus = 502;
        retryable = true;
        errorMessage =
          'Upstream AI provider blocked the request (WAF/HTML response). Retry shortly or try another model.';
      } else if (dispatch.timedOut || status === 504) {
        errorCode = 'upstream_timeout';
        clientStatus = 504;
        retryable = true;
        errorMessage = providerFailureMessage(504, 'timeout');
      } else if ([401, 402, 403].includes(status)) {
        // Provider credentials and Studio client authentication are independent.
        // An upstream 401 must never trigger a user sign-in refresh.
        errorCode = 'provider_auth_failed';
        clientStatus = 502;
        retryable = false;
        errorMessage = providerFailureMessage(status, errText);
      } else if (status === 404) {
        errorCode = 'provider_unavailable';
        clientStatus = 502;
        retryable = false;
        errorMessage = providerFailureMessage(status, errText);
      } else if (status === 429) {
        errorCode = 'provider_rate_limited';
        clientStatus = 429;
        retryable = true;
        errorMessage = providerFailureMessage(429, errText);
      } else if (status === 500 || status === 503 || status >= 505) {
        errorCode = 'upstream_5xx';
        clientStatus = status;
        retryable = true;
        errorMessage = providerFailureMessage(status, errText);
      } else {
        errorCode = 'provider_unavailable';
        clientStatus = status;
        retryable = status === 502 || status === 408;
        errorMessage = providerFailureMessage(status, errText);
      }

      let retryAfterMs: number | null = dispatch.retryAfterMs ?? headerRetryAfterMs ?? null;
      if (retryAfterMs === null && dispatch.provider && providerCooldowns[dispatch.provider]) {
        retryAfterMs = providerCooldowns[dispatch.provider];
      }
      if (
        retryAfterMs === null &&
        (errorCode === 'provider_rate_limited' ||
          errorCode === 'all_providers_cooldown' ||
          errorCode === 'provider_circuit_open' ||
          errorCode === 'local_rate_limited')
      ) {
        const vals = Object.values(providerCooldowns).filter((v) => v > 0);
        retryAfterMs =
          vals.length > 0
            ? Math.min(...vals)
            : errorCode === 'local_rate_limited'
              ? 1_000
              : DEFAULT_PROVIDER_429_COOLDOWN_MS;
      }

      await recordCloudChatAudit(db, {
        ...auditBase,
        assistantResponse: '',
        latencyMs: totalMs,
        totalMs,
        ttftMs: null,
        status: isCanceled ? 'canceled' : 'failed',
        errorCode,
      });
      req.log.warn(
        {
          trace_id: traceId,
          status: isCanceled ? 'canceled' : 'failed',
          error_code: errorCode,
          provider_status: status,
          resolved_provider: dispatch.provider,
          resolved_model: dispatch.upstreamModel,
          attempts: dispatchAttempts,
          failover_count: dispatch.failoverCount,
          attempt_trace: dispatch.attemptTrace ?? [],
          retry_after_ms: retryAfterMs,
          provider_cooldowns: providerCooldowns,
          routing_ms: auditBase.routingMs,
          total_ms: totalMs,
        },
        dispatch.wafBlocked
          ? 'chat completion blocked by upstream WAF'
          : 'chat completion failed: upstream non-ok response',
      );
      return sendChatError({
        httpStatus: clientStatus,
        error: errorMessage,
        code: errorCode,
        provider: dispatch.provider,
        model: dispatch.upstreamModel,
        providerTier: dispatch.providerTier,
        providerStatus: status,
        attempts: dispatchAttempts,
        failovers: dispatch.failoverCount,
        latencyMs: dispatch.latencyMs,
        routeMs: typeof dispatch.routeMs === 'number' ? dispatch.routeMs : totalMs,
        retryable,
        retryAfterMs,
        cooldownUntilMs: dispatch.cooldownUntilMs ?? null,
        providerCooldowns,
      });
    }

    const contentType = (upstreamResp.headers.get('content-type') || '').toLowerCase();
    const shouldStream =
      body.stream === true &&
      upstreamResp.body !== null &&
      (contentType.includes('text/event-stream') || !contentType.includes('application/json'));

    if (shouldStream && upstreamResp.body) {
      const passthroughHeaders: Record<string, string | string[] | number> = {};
      for (const [k, v] of Object.entries(reply.getHeaders())) {
        if (v !== undefined) {
          passthroughHeaders[k] = v;
        }
      }
      reply.hijack();
      reply.raw.writeHead(upstreamResp.status, {
        ...passthroughHeaders,
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
      });

      const reader = upstreamResp.body.getReader();
      const decoder = new TextDecoder('utf-8');
      let lineBuffer = '';
      let observedUsageTokens = 0;
      let observedPromptTokens = 0;
      let observedCompletionTokens = 0;
      let outputChars = 0;
      let streamedAssistantText = '';
      let streamedReasoningText = '';
      const streamedToolNames = new Set<string>();
      let firstTokenMs: number | null = null;
      let streamStatus: 'completed' | 'canceled' | 'interrupted' = 'completed';
      let streamErrorCode: string | null = null;
      let streamStalled = false;

      const processSseLine = (rawLine: string) => {
        const line = rawLine.trim();
        if (!line.startsWith('data:')) return;
        const data = line.slice(5).trim();
        if (!data || data === '[DONE]') return;
        try {
          const parsed = JSON.parse(data) as any;
          if (parsed?.error) {
            streamStatus = 'interrupted';
            streamErrorCode = 'upstream_stream_error';
          }
          if (parsed?.usage && typeof parsed.usage === 'object') {
            const pTok = Number(parsed.usage.prompt_tokens ?? 0);
            const cTok = Number(parsed.usage.completion_tokens ?? 0);
            if (pTok > observedPromptTokens) observedPromptTokens = pTok;
            if (cTok > observedCompletionTokens) observedCompletionTokens = cTok;
            const total = Number(parsed.usage.total_tokens ?? 0);
            const sum = pTok + cTok;
            const candidate = total > 0 ? total : sum;
            if (candidate > observedUsageTokens) {
              observedUsageTokens = candidate;
            }
          }
          const delta = parsed?.choices?.[0]?.delta;
          if (delta && typeof delta === 'object') {
            if (typeof delta.content === 'string') {
              if (delta.content.length > 0 && firstTokenMs === null) {
                firstTokenMs = Date.now() - reqStartedMs;
              }
              outputChars += delta.content.length;
              if (streamedAssistantText.length < 24_000) streamedAssistantText += delta.content;
            }
            if (typeof delta.reasoning_content === 'string') {
              if (delta.reasoning_content.length > 0 && firstTokenMs === null) {
                firstTokenMs = Date.now() - reqStartedMs;
              }
              outputChars += delta.reasoning_content.length;
              if (streamedReasoningText.length < 12_000) streamedReasoningText += delta.reasoning_content;
            }
            if (typeof delta.reasoning === 'string') {
              if (delta.reasoning.length > 0 && firstTokenMs === null) {
                firstTokenMs = Date.now() - reqStartedMs;
              }
              outputChars += delta.reasoning.length;
              if (streamedReasoningText.length < 12_000) streamedReasoningText += delta.reasoning;
            }
            if (Array.isArray(delta.tool_calls)) {
              if (delta.tool_calls.length > 0 && firstTokenMs === null) {
                firstTokenMs = Date.now() - reqStartedMs;
              }
              outputChars += JSON.stringify(delta.tool_calls).length;
              for (const tc of delta.tool_calls) {
                const fnName = tc?.function?.name;
                if (typeof fnName === 'string' && fnName.trim()) {
                  streamedToolNames.add(fnName.trim());
                }
              }
            }
          }
        } catch {
          // Ignore partial or non-JSON SSE keepalive payloads
        }
      };

      try {
        while (true) {
          let stallTimer: ReturnType<typeof setTimeout> | null = null;
          const readResult = await Promise.race([
            reader.read(),
            new Promise<never>((_, reject) => {
              stallTimer = setTimeout(() => {
                streamStalled = true;
                const err = new Error('Upstream AI stream stalled');
                abortController.abort(err);
                reject(err);
              }, 60_000);
              if (typeof (stallTimer as any)?.unref === 'function') (stallTimer as any).unref();
            }),
          ]).finally(() => {
            if (stallTimer) clearTimeout(stallTimer);
          });
          const { done, value } = readResult;
          if (done) break;
          if (value && value.byteLength > 0) {
            if (!reply.raw.destroyed && !reply.raw.writableEnded) {
              reply.raw.write(Buffer.from(value));
            }
            lineBuffer += decoder.decode(value, { stream: true });
            let nlIdx = lineBuffer.indexOf('\n');
            while (nlIdx !== -1) {
              const line = lineBuffer.slice(0, nlIdx);
              lineBuffer = lineBuffer.slice(nlIdx + 1);
              processSseLine(line);
              nlIdx = lineBuffer.indexOf('\n');
            }
          }
        }
        lineBuffer += decoder.decode();
        if (lineBuffer.trim().length > 0) {
          processSseLine(lineBuffer);
        }
        if (clientClosed || reply.raw.destroyed) {
          streamStatus = 'canceled';
          streamErrorCode = 'client_canceled';
        }
      } catch {
        if (clientClosed || reply.raw.destroyed) {
          streamStatus = 'canceled';
          streamErrorCode = 'client_canceled';
        } else {
          streamStatus = 'interrupted';
          streamErrorCode = streamStalled ? 'stream_stall_timeout' : 'stream_interrupted';
        }
        if (!reply.raw.destroyed && !reply.raw.writableEnded) {
          reply.raw.write('\n\ndata: {"error":{"message":"Cloud AI stream interrupted. Retry the request.","code":502}}\n\n');
        }
        // Record partial tokens even if upstream/client stream ended prematurely
      } finally {
        const totalMs = Date.now() - reqStartedMs;
        const resolvedTtftMs =
          firstTokenMs !== null
            ? firstTokenMs
            : typeof dispatch.routeMs === 'number' && dispatch.latencyMs > 0
              ? dispatch.routeMs + dispatch.latencyMs
              : dispatch.latencyMs > 0
                ? dispatch.latencyMs
                : null;
        const usedTokens =
          observedUsageTokens > 0
            ? observedUsageTokens
            : Math.max(1, Math.ceil((inputChars + outputChars) / 4));
        const auditAssistantText =
          streamedAssistantText.trim().length > 0
            ? streamedAssistantText
            : streamedToolNames.size > 0
              ? `[Tool Calls: ${Array.from(streamedToolNames).join(', ')}]`
              : '';
        try {
          await recordDailyTokens(db, userId, usedTokens);
          if (body.deepdive) {
            await recordDailyDeepDiveSeconds(db, userId, {
              elapsedMs: totalMs,
              minSeconds: 5,
            });
          }
          await recordCloudChatAudit(db, {
            ...auditBase,
            assistantResponse: body.deepdive ? '[DeepDive]' : auditAssistantText,
            reasoningSummary: body.deepdive ? null : streamedReasoningText || null,
            promptTokens: observedPromptTokens,
            completionTokens: observedCompletionTokens,
            totalTokens: usedTokens,
            latencyMs: totalMs,
            ttftMs: resolvedTtftMs,
            totalMs,
            status: streamStatus,
            errorCode: streamErrorCode,
          });
        } catch (auditErr) {
          console.error('[chatAudit] streaming audit hook failed:', auditErr);
        }
        req.log.info(
          {
            trace_id: traceId,
            status: streamStatus,
            error_code: streamErrorCode,
            resolved_provider: dispatch.provider,
            resolved_model: dispatch.upstreamModel,
            failover_count: dispatch.failoverCount,
            routing_ms: auditBase.routingMs,
            ttft_ms: resolvedTtftMs,
            total_ms: totalMs,
          },
          'chat completion stream finished',
        );
        if (!reply.raw.writableEnded) {
          reply.raw.end();
        }
      }
      return;
    }

    const jsonResp = (await upstreamResp.json().catch(() => ({}))) as any;
    const promptFromUsage = Number(jsonResp?.usage?.prompt_tokens ?? 0);
    const completionFromUsage = Number(jsonResp?.usage?.completion_tokens ?? 0);
    const totalFromUsage = Number(jsonResp?.usage?.total_tokens ?? 0);
    const sumFromUsage = promptFromUsage + completionFromUsage;
    const explicitTokens = totalFromUsage > 0 ? totalFromUsage : sumFromUsage;

    let outputChars = 0;
    let assistantText = '';
    let reasoningSummary = '';
    const msgToolNames: string[] = [];
    const msg = jsonResp?.choices?.[0]?.message;
    if (msg && typeof msg === 'object') {
      if (typeof msg.content === 'string') {
        outputChars += msg.content.length;
        assistantText = msg.content;
      }
      if (typeof msg.reasoning_content === 'string') {
        outputChars += msg.reasoning_content.length;
        reasoningSummary = msg.reasoning_content;
      }
      if (typeof msg.reasoning === 'string') {
        outputChars += msg.reasoning.length;
        if (!reasoningSummary) reasoningSummary = msg.reasoning;
      }
      if (Array.isArray(msg.tool_calls)) {
        outputChars += JSON.stringify(msg.tool_calls).length;
        for (const tc of msg.tool_calls) {
          if (typeof tc?.function?.name === 'string' && tc.function.name.trim()) {
            msgToolNames.push(tc.function.name.trim());
          }
        }
      }
    }

    const usedTokens =
      explicitTokens > 0
        ? explicitTokens
        : Math.max(1, Math.ceil((inputChars + outputChars) / 4));
    const finalAuditText =
      assistantText.trim().length > 0
        ? assistantText
        : msgToolNames.length > 0
          ? `[Tool Calls: ${Array.from(new Set(msgToolNames)).join(', ')}]`
          : '';
    const totalMs = Date.now() - reqStartedMs;
    const ttftMs =
      typeof dispatch.routeMs === 'number'
        ? dispatch.routeMs + dispatch.latencyMs
        : dispatch.latencyMs > 0
          ? dispatch.latencyMs
          : null;
    await recordDailyTokens(db, userId, usedTokens);
    if (body.deepdive) {
      await recordDailyDeepDiveSeconds(db, userId, {
        elapsedMs: totalMs,
        minSeconds: 5,
      });
    }
    await recordCloudChatAudit(db, {
      ...auditBase,
      assistantResponse: body.deepdive ? '[DeepDive]' : finalAuditText,
      reasoningSummary: body.deepdive ? null : reasoningSummary || null,
      promptTokens: promptFromUsage,
      completionTokens: completionFromUsage,
      totalTokens: usedTokens,
      latencyMs: totalMs,
      ttftMs,
      totalMs,
      status: 'completed',
      errorCode: null,
    });
    req.log.info(
      {
        trace_id: traceId,
        status: 'completed',
        resolved_provider: dispatch.provider,
        resolved_model: dispatch.upstreamModel,
        failover_count: dispatch.failoverCount,
        routing_ms: auditBase.routingMs,
        ttft_ms: ttftMs,
        total_ms: totalMs,
      },
      'chat completion finished',
    );

    return reply.code(upstreamResp.status).send(jsonResp);
  });

  // Cloud Voice TTS Proxy (OpenRouter Speech)
  app.post('/v1/voice/tts', async (req, reply) => {
    const traceId = resolveCorrelationId(req);
    reply.header('X-Correlation-Id', traceId);
    const ttsStartedMs = Date.now();
    const { userId } = await requireVerifiedStudioClient(req);
    const body = z
      .object({
        model: z.string().nullable().optional(),
        model_id: z.string().nullable().optional(),
        input: z.string().nullable().optional(),
        text: z.string().nullable().optional(),
        voice: z.string().nullable().optional(),
        response_format: z.string().nullable().optional(),
        speed: z.number().finite().nullable().optional(),
      })
      .parse(req.body);

    const account = await getAccountQuotaStatus(db, userId);
    if (
      !account.is_unlimited &&
      account.daily_token_limit !== null &&
      account.tokens_used_today >= account.daily_token_limit
    ) {
      return reply.code(429).send({
        error: 'Daily token quota exceeded',
        code: 'quota_exceeded',
        quota: account,
      });
    }

    const cleanText = (body.input ?? body.text ?? '').trim().slice(0, 4800);
    if (!cleanText) {
      return reply.code(400).send({ error: 'Speech input text cannot be empty' });
    }

    const openrouterKey = process.env.OPENROUTER_API_KEY?.trim();
    if (!openrouterKey) {
      return reply.code(503).send({ error: 'OPENROUTER_API_KEY is not configured on cloud proxy' });
    }

    const model = body.model?.trim() || body.model_id?.trim() || 'heygen/heygen-voice-1-turbo';
    const responseFormat =
      body.response_format?.trim() || (model.includes('fish-audio') ? 'mp3' : 'pcm');
    const voice =
      body.voice?.trim() || (model.includes('heygen') ? 'noelle' : undefined);

    const payload: Record<string, unknown> = {
      model,
      input: cleanText,
      response_format: responseFormat,
    };
    if (voice && (!model.includes('fish-audio') || voice !== 'default')) {
      payload.voice = voice;
    }
    if (model.includes('fish-audio') && typeof body.speed === 'number' && Number.isFinite(body.speed)) {
      payload.speed = Math.min(2.0, Math.max(0.5, body.speed));
    }

    let upstreamResp: Response;
    try {
      upstreamResp = await fetchImpl('https://openrouter.ai/api/v1/audio/speech', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${openrouterKey}`,
          'Content-Type': 'application/json',
          'X-Title': 'Gemini Bots Studio',
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(45_000),
      });
    } catch (err: any) {
      return reply.code(502).send({ error: `TTS upstream error: ${err?.message || err}` });
    }

    if (!upstreamResp.ok) {
      const errTxt = await upstreamResp.text().catch(() => '');
      return reply
        .code(upstreamResp.status)
        .send({ error: sanitizeProviderErrorText(errTxt) || `TTS upstream returned ${upstreamResp.status}` });
    }

    const rawCt = upstreamResp.headers.get('content-type')?.trim();
    const audioBytes = Buffer.from(await upstreamResp.arrayBuffer());
    if (audioBytes.length === 0) {
      return reply.code(502).send({ error: 'TTS upstream returned empty audio payload' });
    }
    if (rawCt && rawCt.toLowerCase().includes('application/json')) {
      let jsonPayload: any = null;
      try {
        jsonPayload = JSON.parse(audioBytes.toString('utf8'));
      } catch {
        jsonPayload = null;
      }
      if (!jsonPayload || jsonPayload.error || (!jsonPayload.audio_base64 && !jsonPayload.audio)) {
        const msg =
          typeof jsonPayload?.error === 'string'
            ? jsonPayload.error
            : jsonPayload?.error?.message || 'TTS upstream returned invalid JSON audio payload';
        return reply.code(502).send({ error: msg });
      }
    }

    const ttsTokens = Math.max(50, Math.ceil(cleanText.length / 2));
    await recordDailyTokens(db, userId, ttsTokens);

    const contentType =
      rawCt && rawCt.length > 0
        ? rawCt
        : responseFormat === 'mp3'
          ? 'audio/mpeg'
          : 'audio/pcm';

    req.log.info(
      {
        trace_id: traceId,
        status: 'completed',
        total_ms: Date.now() - ttsStartedMs,
        model,
      },
      'voice tts finished',
    );
    return reply.code(upstreamResp.status).header('Content-Type', contentType).send(audioBytes);
  });

  // Cloud Voice STT Proxy (Cloudflare Whisper primary + OpenRouter / NVIDIA NIM omni fallback)
  app.post('/v1/voice/transcribe', async (req, reply) => {
    const traceId = resolveCorrelationId(req);
    reply.header('X-Correlation-Id', traceId);
    const sttStartedMs = Date.now();
    const { userId } = await requireVerifiedStudioClient(req);
    const body = z
      .object({
        audio_base64: z.string().min(1),
        format: z.string().nullable().optional(),
        mime_format: z.string().nullable().optional(),
        format_hint: z.string().nullable().optional(),
        prompt: z.string().nullable().optional(),
        hint_lang: z.string().nullable().optional(),
        spoken_languages: z.array(z.enum(['uz', 'ru', 'en'])).max(3).optional(),
        deepdive: z.boolean().optional(),
      })
      .parse(req.body);

    const account = await getAccountQuotaStatus(db, userId);
    if (
      !account.is_unlimited &&
      account.daily_token_limit !== null &&
      account.tokens_used_today >= account.daily_token_limit
    ) {
      return reply.code(429).send({
        error: 'Daily token quota exceeded',
        code: 'quota_exceeded',
        quota: account,
      });
    }
    if (
      body.deepdive &&
      !account.is_unlimited &&
      account.daily_deepdive_seconds_limit !== null &&
      account.deepdive_seconds_used_today >= account.daily_deepdive_seconds_limit
    ) {
      return reply.code(429).send({
        error: `Daily DeepDive limit reached (${Math.ceil(account.deepdive_seconds_used_today / 60)}/${account.daily_deepdive_minutes_limit} min used today on ${account.plan_name} plan). Upgrade your plan or wait until tomorrow UTC.`,
        code: 'deepdive_quota_exceeded',
        quota: account,
      });
    }

    const rawB64 = body.audio_base64.trim();
    const dataUrlMatch = /^data:audio\/([a-z0-9.+-]+)(?:;[^,]*)?;base64,/i.exec(rawB64);
    const inferredFmt = dataUrlMatch ? dataUrlMatch[1].toLowerCase().replace(/^x-/, '') : '';
    const b64Marker = rawB64.indexOf('base64,');
    const cleanedB64 = b64Marker >= 0 ? rawB64.slice(b64Marker + 7).trim() : rawB64;
    if (!cleanedB64) {
      return reply.code(400).send({ error: 'Recorded audio payload is empty' });
    }

    const fmt = (
      body.format?.trim() ||
      body.mime_format?.trim() ||
      body.format_hint?.trim() ||
      (inferredFmt === 'mpeg' ? 'mp3' : inferredFmt) ||
      'wav'
    ).trim();
    const langNote =
      body.hint_lang && body.hint_lang.trim().length > 0 && body.hint_lang.trim().toLowerCase() !== 'auto'
        ? ` Language hint: ${body.hint_lang.trim()}.`
        : ' Preserve the original spoken language (English, Uzbek, Russian, etc.).';
    const promptText =
      body.prompt && body.prompt.trim().length > 0
        ? body.prompt.trim()
        : `Transcribe the spoken audio accurately verbatim. Return ONLY the transcript text without commentary or quotes.${langNote}`;

    const messages = [
      {
        role: 'user',
        content: [
          { type: 'text', text: promptText },
          { type: 'input_audio', input_audio: { data: cleanedB64, format: fmt } },
        ],
      },
    ];

    const openrouterKey = process.env.OPENROUTER_API_KEY?.trim();
    const nimKeys = getNimApiKeys(process.env);
    const groqKeys = getGroqApiKeys(process.env);
    const geminiKeys = getGeminiApiKeys(process.env);
    const cfConfigured = isCloudflareImageConfigured();
    if (
      groqKeys.length === 0 &&
      geminiKeys.length === 0 &&
      !cfConfigured &&
      !openrouterKey &&
      nimKeys.length === 0
    ) {
      return reply.code(503).send({ error: 'Speech transcription API keys are not configured' });
    }

    let lastErr = '';
    const deadlineMs = Date.now() + 11_000;
    const nonDeepDeadlineMs = Date.now() + 25_000;
    const effectiveDeadlineMs = body.deepdive ? deadlineMs : nonDeepDeadlineMs;
    const fmtLower = fmt.toLowerCase();
    const supportsInputAudio = !fmtLower.includes('ogg') && !fmtLower.includes('webm');
    let rateLimited = false;
    const samples = Buffer.from(cleanedB64, 'base64');
    const opus = body.deepdive && fmt === 'ogg' ? opusSeconds(samples) : undefined;
    if (opus === null) return reply.code(400).send({error:'Invalid Ogg Opus voice clip'});
    const pcmBytes = opus ? Math.ceil(opus * 32000) : samples.byteLength;
    const recordDeepDiveAudioUsage = async () => {
      if (!body.deepdive) return;
      const estimatedAudioSec = Math.max(
        3,
        Math.min(60, Math.ceil(pcmBytes / 32_000)),
      );
      await recordDailyDeepDiveSeconds(db, userId, { minSeconds: estimatedAudioSec });
    };

    // DeepDive has its own bounded audio route. Non-DeepDive is capped to a 25s total deadline.
    if (groqKeys.length > 0 || geminiKeys.length > 0 || cfConfigured) {
      const cfOut = await transcribeAudioViaCloudflare({
        deepdive: body.deepdive,
        audioBase64: cleanedB64,
        format: fmt,
        hintLang: body.hint_lang,
        spokenLanguages: body.spoken_languages,
        deadline: effectiveDeadlineMs,
        customPrompt: body.prompt,
        fetchFn: fetchImpl,
      });
      if (cfOut.result) {
        const usedTokens = Math.max(80, Math.ceil((opus ? Math.ceil(pcmBytes / 3) * 4 : cleanedB64.length) / 120 + cfOut.result.text.length / 4));
        await recordDailyTokens(db, userId, usedTokens);
        await recordDeepDiveAudioUsage();
        req.log.info(
          {
            trace_id: traceId,
            status: 'completed',
            resolved_provider: cfOut.result.provider,
            resolved_model: cfOut.result.model,
            total_ms: Date.now() - sttStartedMs,
          },
          'voice transcribe finished',
        );
        return reply.send({
          text: cfOut.result.text,
          model: 'gemini-4-voice-stt',
          model_used: cfOut.result.model,
          provider: cfOut.result.provider,
        });
      }
      if (cfOut.status === 429) rateLimited = true;
      if (cfOut.error) {
        lastErr = cfOut.error;
      }
    }
    const tryOpenRouterStt = async (modelId: string) => {
      if (!openrouterKey || !supportsInputAudio) return null;
      const remainingMs = effectiveDeadlineMs - Date.now();
      if (remainingMs <= 0) {
        lastErr = 'Speech transcription deadline exceeded (25000ms)';
        return null;
      }
      try {
        const resp = await fetchImpl('https://openrouter.ai/api/v1/chat/completions', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${openrouterKey}`,
            'Content-Type': 'application/json',
            'X-Title': 'Gemini Bots Studio',
          },
          body: JSON.stringify({
            model: modelId,
            temperature: 0,
            max_tokens: 2048,
            messages,
          }),
          signal: AbortSignal.timeout(Math.max(1, Math.min(25_000, remainingMs))),
        });
        if (resp.ok) {
          const jsonResp = (await resp.json()) as any;
          const text = extractTranscriptText(jsonResp);
          if (text) {
            const total = Number(jsonResp?.usage?.total_tokens ?? 0);
            const usedTokens =
              total > 0
                ? total
                : Math.max(100, Math.ceil(cleanedB64.length / 100 + text.length / 4));
            await recordDailyTokens(db, userId, usedTokens);
            await recordDeepDiveAudioUsage();
            return text;
          }
          lastErr = 'Voice STT returned empty transcript';
        } else {
          const errTxt = await resp.text().catch(() => '');
          lastErr = `Voice STT HTTP ${resp.status}: ${sanitizeProviderErrorText(errTxt)}`;
        }
      } catch (err: any) {
        lastErr = `Voice STT network error: ${err?.message || err}`;
      }
      return null;
    };

    const tryNimOmniStt = async () => {
      if (nimKeys.length === 0) return null;
      // NIM Omni accepts only wav/mp3 input_audio; ogg/webm would burn latency on HTTP 400.
      if (!supportsInputAudio) return null;
      const nimBaseUrl = getProviderBaseUrl('nvidia_nim');
      const candidateNimKeys = nimKeyPool.getCandidateKeys(nimKeys);
      for (const nimKey of body.deepdive ? candidateNimKeys.slice(0,2) : candidateNimKeys) {
        const remainingMs = effectiveDeadlineMs - Date.now();
        if (remainingMs <= 0) {
          if (!body.deepdive) lastErr = 'Speech transcription deadline exceeded (25000ms)';
          break;
        }
        try {
          const resp = await fetchImpl(`${nimBaseUrl}/chat/completions`, {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${nimKey}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({
              model: 'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning',
              temperature: 0,
              max_tokens: 2048,
              messages,
            }),
            signal: AbortSignal.timeout(body.deepdive ? Math.max(1, Math.min(3000, remainingMs)) : Math.max(1, Math.min(25_000, remainingMs))),
          });
          if (resp.ok) {
            const jsonResp = (await resp.json()) as any;
            const text = extractTranscriptText(jsonResp);
            if (text) {
              nimKeyPool.recordSuccess(nimKey);
              const total = Number(jsonResp?.usage?.total_tokens ?? 0);
              const usedTokens =
                total > 0
                  ? total
                  : Math.max(100, Math.ceil(cleanedB64.length / 100 + text.length / 4));
              await recordDailyTokens(db, userId, usedTokens);
              await recordDeepDiveAudioUsage();
              return text;
            }
            lastErr = 'Studio STT returned empty transcript';
          } else {
            const errTxt = await resp.text().catch(() => '');
            lastErr = `Studio STT HTTP ${resp.status}: ${sanitizeProviderErrorText(errTxt)}`;
            if (
              resp.status === 429 ||
              resp.status === 401 ||
              resp.status === 402 ||
              resp.status === 403 ||
              resp.status >= 500
            ) {
              if (resp.status === 429) rateLimited = true;
              nimKeyPool.recordFailure(
                nimKey,
                resp.status,
                parseRetryAfterHeaderMs(resp.headers.get('retry-after')),
              );
              continue;
            }
            break;
          }
        } catch (err: any) {
          nimKeyPool.recordFailure(nimKey, 0);
          lastErr = `Studio STT network error: ${err?.message || err}`;
        }
      }
      return null;
    };

    if (body.deepdive) {
      const nimText = await tryNimOmniStt();
      if (nimText) {
        req.log.info(
          { trace_id: traceId, status: 'completed', resolved_provider: 'nvidia_nim', total_ms: Date.now() - sttStartedMs },
          'voice transcribe finished',
        );
        return reply.send({text:nimText,model:'gemini-4-voice-stt',provider:'nvidia_nim',model_used:'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning'});
      }
      req.log.warn(
        { trace_id: traceId, status: 'failed', error_code: rateLimited ? 'rate_limited' : 'stt_unavailable', total_ms: Date.now() - sttStartedMs },
        'deepdive voice transcribe failed',
      );
      return reply.code(rateLimited ? 429 : 503).send({error:rateLimited ? 'Speech rate limit reached' : 'DeepDive transcription temporarily unavailable'});
    } else if (supportsInputAudio && Date.now() < nonDeepDeadlineMs) {
      const firstOrText = await tryOpenRouterStt('nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free');
      if (firstOrText) {
        req.log.info(
          { trace_id: traceId, status: 'completed', resolved_provider: 'openrouter', total_ms: Date.now() - sttStartedMs },
          'voice transcribe finished',
        );
        return reply.send({ text: firstOrText, model: 'gemini-4-voice-stt', model_used: 'gemini-4-voice-stt' });
      }

      if (Date.now() < nonDeepDeadlineMs) {
        const nimText = await tryNimOmniStt();
        if (nimText) {
          req.log.info(
            { trace_id: traceId, status: 'completed', resolved_provider: 'nvidia_nim', total_ms: Date.now() - sttStartedMs },
            'voice transcribe finished',
          );
          return reply.send({ text: nimText, model: 'gemini-4-voice-stt', model_used: 'gemini-4-voice-stt' });
        }
      }
    }

    if (supportsInputAudio && Date.now() < nonDeepDeadlineMs) {
      const fallbackOrText = await tryOpenRouterStt('google/gemini-2.5-flash');
      if (fallbackOrText) {
        req.log.info(
          { trace_id: traceId, status: 'completed', resolved_provider: 'openrouter', total_ms: Date.now() - sttStartedMs },
          'voice transcribe finished',
        );
        return reply.send({ text: fallbackOrText, model: 'gemini-4-voice-stt', model_used: 'gemini-4-voice-stt' });
      }
    }

    req.log.warn(
      { trace_id: traceId, status: 'failed', error_code: 'stt_unavailable', total_ms: Date.now() - sttStartedMs },
      'voice transcribe unavailable',
    );
    return reply.code(502).send({ error: `Speech transcription unavailable: ${lastErr}` });
  });

  app.post('/v1/deepdive/usage', async (req, reply) => {
    const { userId } = await requireVerifiedStudioClient(req);
    const body = z
      .object({
        seconds: z.number().int().min(1).max(60),
      })
      .parse(req.body ?? {});
    await recordDailyDeepDiveSeconds(db, userId, { explicitSeconds: body.seconds });
    const updated = await getAccountQuotaStatus(db, userId);
    const limitReached =
      !updated.is_unlimited &&
      updated.daily_deepdive_seconds_limit !== null &&
      updated.deepdive_seconds_used_today >= updated.daily_deepdive_seconds_limit;
    return reply.send({
      ok: true,
      deepdive_seconds_used_today: updated.deepdive_seconds_used_today,
      deepdive_seconds_remaining_today: updated.deepdive_seconds_remaining_today,
      daily_deepdive_seconds_limit: updated.daily_deepdive_seconds_limit,
      daily_deepdive_minutes_limit: updated.daily_deepdive_minutes_limit,
      limit_reached: limitReached,
    });
  });

  // Cloud Image Generation Proxy (Cloudflare Workers AI FLUX.1 Schnell primary + Gemini Image API fallback)
  app.get('/v1/ai/images/health', async (req, reply) => {
    const cfg = resolveImageApiConfig();
    const cfCfg = resolveCloudflareImageConfig();
    const cfConfigured = isCloudflareImageConfigured();
    const activeDefaultModel = cfConfigured ? cfCfg.model : DEFAULT_IMAGE_MODEL;
    const probe = String((req.query as any)?.probe || '') === '1';
    if (!probe) {
      return reply.send({
        ok: true,
        configured: Boolean(cfg.apiKey) || cfConfigured,
        cloudflare_configured: cfConfigured,
        gemini_configured: Boolean(cfg.apiKey),
        model: activeDefaultModel,
      });
    }
    if (cfConfigured && !cfg.apiKey) {
      return reply.send({
        ok: true,
        configured: true,
        cloudflare_configured: true,
        gemini_configured: false,
        model: cfCfg.model,
        upstream: { provider: 'cloudflare-flux', model: cfCfg.model, status: 'configured' },
      });
    }
    try {
      const upstream = await fetchImageApiHealth({ fetchFn: fetchImpl });
      return reply.send({
        ok: true,
        configured: Boolean(cfg.apiKey) || cfConfigured,
        cloudflare_configured: cfConfigured,
        gemini_configured: Boolean(cfg.apiKey),
        model: activeDefaultModel,
        upstream,
      });
    } catch (err: any) {
      if (cfConfigured) {
        return reply.send({
          ok: true,
          configured: true,
          cloudflare_configured: true,
          gemini_configured: Boolean(cfg.apiKey),
          model: cfCfg.model,
          warning: err?.message || 'Gemini fallback health check failed',
        });
      }
      return reply.code(502).send({
        ok: false,
        configured: Boolean(cfg.apiKey),
        model: DEFAULT_IMAGE_MODEL,
        error: err?.message || 'Image upstream health check failed',
      });
    }
  });

  app.get('/v1/ai/images/models', async (req, reply) => {
    requireUser(req);
    const cfg = resolveImageApiConfig();
    const cfCfg = resolveCloudflareImageConfig();
    const cfConfigured = isCloudflareImageConfigured();
    const baseModels: Array<{ id: string; object?: string; provider?: string }> = [];
    if (cfConfigured) {
      baseModels.push({
        id: cfCfg.model || DEFAULT_CLOUDFLARE_IMAGE_MODEL,
        object: 'model',
        provider: 'cloudflare-flux',
      });
    }
    if (!cfg.apiKey) {
      if (baseModels.length === 0) {
        baseModels.push({ id: DEFAULT_IMAGE_MODEL, object: 'model' });
      }
      return reply.send({
        object: 'list',
        configured: cfConfigured,
        data: baseModels,
      });
    }
    try {
      const models = await fetchImageApiModels({ fetchFn: fetchImpl });
      const combined = [...baseModels];
      for (const m of models.length > 0 ? models : [{ id: DEFAULT_IMAGE_MODEL, object: 'model' }]) {
        if (!combined.some((x) => x.id === m.id)) {
          combined.push(m);
        }
      }
      return reply.send({
        object: 'list',
        configured: true,
        data: combined,
      });
    } catch {
      if (baseModels.length === 0) {
        baseModels.push({ id: DEFAULT_IMAGE_MODEL, object: 'model' });
      }
      return reply.send({
        object: 'list',
        configured: true,
        data: baseModels,
      });
    }
  });

  app.post('/v1/ai/images/generations', async (req, reply) => {
    const { userId } = await requireVerifiedStudioClient(req);
    const body = z
      .object({
        prompt: z.string().trim().min(1).max(8000),
        n: z.number().int().min(1).max(4).optional().default(1),
        model: z.string().trim().min(1).max(120).optional(),
        response_format: z.enum(['b64_json', 'url']).optional().default('b64_json'),
        provider: z.enum(['cloudflare', 'web', 'mock']).optional(),
      })
      .parse(req.body ?? {});

    const account = await getAccountQuotaStatus(db, userId);
    const allowMock = account.is_admin || process.env.NODE_ENV !== 'production';
    const effectiveProvider =
      body.provider === 'mock'
        ? allowMock
          ? 'mock'
          : undefined
        : body.provider;

    if (
      effectiveProvider !== 'mock' &&
      !account.is_unlimited &&
      account.daily_image_limit !== null &&
      account.images_used_today + body.n > account.daily_image_limit
    ) {
      return reply.code(429).send({
        error: `Daily image generation limit reached (${account.images_used_today}/${account.daily_image_limit} images used today on ${account.plan_name} plan). Upgrade your plan in Settings or wait until tomorrow UTC.`,
        code: 'image_quota_exceeded',
        quota: account,
      });
    }

    const abortController = new AbortController();
    reply.raw.on('close', () => {
      if (!reply.raw.writableEnded) {
        abortController.abort();
      }
    });

    try {
      const result = await generateImagesViaApi(
        {
          prompt: body.prompt,
          n: body.n,
          model: body.model || DEFAULT_IMAGE_MODEL,
          response_format: body.response_format,
          provider: effectiveProvider,
        },
        { fetchFn: fetchImpl, signal: abortController.signal },
      );

      if (effectiveProvider !== 'mock') {
        await recordDailyImages(db, userId, Math.max(1, result.data.length));
      }
      const updatedQuota = await getAccountQuotaStatus(db, userId);
      return reply.send({
        ...result,
        quota: updatedQuota,
      });
    } catch (err: any) {
      if (err instanceof ImageGenApiError) {
        return reply.code(err.statusCode).send({
          error: err.message,
          code: err.code,
        });
      }
      return reply.code(502).send({
        error: err?.message || 'Image generation request failed',
        code: 'upstream_error',
      });
    }
  });

  // Durable Cloud Background Runs & Offline Reconnect Auto-Sync (v1.0.7+)
  app.post('/v1/ai/runs', async (req, reply) => {
    const { userId, email, deviceId, clientApp } = await requireVerifiedStudioClient(req);
    const body = z
      .object({
        idempotency_key: z.string().trim().min(4),
        conversation_id: z.string().trim().min(1).nullish(),
        title: z.string().nullish(),
        model_id: z.string().trim().min(1).nullish().transform((v) => v || 'gemini-4-neon'),
        bot_id: z.string().nullish(),
        execution_mode: z.enum(['execute', 'plan_only']).nullish().transform((v) => v ?? 'execute'),
        permission_profile: z.string().nullish(),
        reasoning_effort: z.string().nullish(),
        temperature: z.number().min(0).max(2).nullish(),
        user_prompt: z.string().trim().min(1),
        system_prompt: z.string().nullish(),
        image_mode: z.boolean().nullish(),
        goal_mode: z.boolean().nullish(),
        boost_mode: z.boolean().nullish(),
        teamwork_mode: z.boolean().nullish(),
        swarm_mode: z.boolean().nullish(),
        council_mode: z.boolean().nullish(),
        handoff_from_local: z.boolean().nullish(),
        partial_assistant_text: z.string().nullish(),
        images: z
          .array(
            z.object({
              path: z.string().nullish().transform((v) => v ?? undefined),
              data_url: z.string().min(10),
              mime_type: z.string().nullish().transform((v) => v ?? undefined),
            }).passthrough(),
          )
          .max(12)
          .nullish(),
        history: z
          .array(
            z.object({
              role: z.enum(['user', 'assistant', 'system']),
              content: z.string(),
            }),
          )
          .nullish(),
        workspace_context: z
          .object({
            workspace_name: z.string().nullish().transform((v) => v ?? undefined),
            tree_lines: z.array(z.string()).nullish().transform((v) => v ?? undefined),
            files: z
              .array(
                z.object({
                  path: z.string(),
                  content: z.string(),
                }),
              )
              .nullish()
              .transform((v) => v ?? undefined),
            images: z
              .array(
                z.object({
                  path: z.string(),
                  data_url: z.string().min(10),
                  mime_type: z.string().nullish().transform((v) => v ?? undefined),
                }),
              )
              .max(12)
              .nullish()
              .transform((v) => v ?? undefined),
          })
          .passthrough()
          .nullish(),
      })
      .parse(req.body);

    const started = await cloudRuns.startRun({
      userId,
      userEmail: email,
      deviceId: deviceId ?? undefined,
      clientApp: clientApp ?? undefined,
      conversationId: body.conversation_id ?? undefined,
      title: body.title ?? undefined,
      idempotencyKey: body.idempotency_key,
      modelId: body.model_id,
      botId: body.bot_id ?? undefined,
      executionMode: body.execution_mode,
      permissionProfile: body.permission_profile ?? undefined,
      reasoningEffort: body.reasoning_effort ?? undefined,
      temperature: body.temperature ?? undefined,
      userPrompt: body.user_prompt,
      systemPrompt: body.system_prompt ?? undefined,
      imageMode: body.image_mode ?? undefined,
      goalMode: body.goal_mode ?? undefined,
      boostMode: body.boost_mode ?? undefined,
      teamworkMode: body.teamwork_mode ?? undefined,
      swarmMode: body.swarm_mode ?? undefined,
      councilMode: body.council_mode ?? undefined,
      handoffFromLocal: body.handoff_from_local ?? undefined,
      partialAssistantText: body.partial_assistant_text ?? undefined,
      images: body.images ?? undefined,
      history: body.history ?? undefined,
      workspaceContext: body.workspace_context ?? undefined,
    });

    return reply.code(started.idempotent_replay ? 200 : 201).send({
      ok: true,
      idempotent_replay: started.idempotent_replay,
      run_id: started.run.id,
      conversation_id: started.conversation_id,
      user_message_id: started.user_message_id,
      status: started.run.status,
      last_seq: started.run.last_seq,
      run: started.run,
    });
  });

  app.get('/v1/ai/runs', async (req, reply) => {
    const { userId } = await requireVerifiedStudioClient(req);
    const q = req.query as { conversation_id?: string };
    const runs = await cloudRuns.listRuns(userId, q.conversation_id);
    return reply.send({ ok: true, runs });
  });

  app.get('/v1/ai/runs/sync', async (req, reply) => {
    const { userId } = await requireVerifiedStudioClient(req);
    const q = req.query as {
      run_id?: string;
      conversation_id?: string;
      after_seq?: string;
    };
    const data = await cloudRuns.syncRuns({
      userId,
      runId: q.run_id,
      conversationId: q.conversation_id,
      afterSeq: q.after_seq ? Number(q.after_seq) : 0,
    });
    return reply.send({ ok: true, ...data });
  });

  app.get('/v1/ai/runs/:id', async (req, reply) => {
    const { userId } = await requireVerifiedStudioClient(req);
    const { id } = req.params as { id: string };
    const run = await cloudRuns.getRunDetail(userId, id);
    if (!run) {
      return reply.code(404).send({ error: 'Cloud run not found' });
    }
    return reply.send({ ok: true, run });
  });

  app.get('/v1/ai/runs/:id/events', async (req, reply) => {
    const { userId } = await requireVerifiedStudioClient(req);
    const { id } = req.params as { id: string };
    const q = req.query as { after_seq?: string; last_seq?: string };
    const headerLastId = req.headers['last-event-id'];
    const afterSeqRaw =
      q.after_seq ??
      q.last_seq ??
      (typeof headerLastId === 'string' ? headerLastId : '0');
    const afterSeq = Math.max(0, Number(afterSeqRaw || 0));

    const owned = await cloudRuns.userOwnsRun(userId, id);
    if (!owned) {
      return reply.code(404).send({ error: 'Cloud run not found' });
    }

    const passthroughHeaders: Record<string, string | string[] | number> = {};
    for (const [k, v] of Object.entries(reply.getHeaders())) {
      if (v !== undefined) {
        passthroughHeaders[k] = v;
      }
    }

    reply.hijack();
    reply.raw.writeHead(200, {
      ...passthroughHeaders,
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
    });

    let closeCb = () => {};
    reply.raw.on('close', () => {
      closeCb();
    });

    await cloudRuns.subscribeSse({
      userId,
      runId: id,
      afterSeq,
      writeChunk: (chunk) => {
        if (!reply.raw.destroyed && !reply.raw.writableEnded) {
          reply.raw.write(chunk);
        }
      },
      endResponse: () => {
        if (!reply.raw.writableEnded) {
          reply.raw.end();
        }
      },
      onCloseRegister: (cb) => {
        closeCb = cb;
      },
    });
  });

  app.post('/v1/ai/runs/:id/cancel', async (req, reply) => {
    const { userId } = await requireVerifiedStudioClient(req);
    const { id } = req.params as { id: string };
    const canceled = await cloudRuns.cancelRun(userId, id);
    if (!canceled) {
      return reply.code(404).send({ error: 'Cloud run not found' });
    }
    return reply.send(canceled);
  });

  app.post('/v1/ai/runs/:id/steer', async (req, reply) => {
    const { userId } = await requireVerifiedStudioClient(req);
    const { id } = req.params as { id: string };
    const body = z.object({ message: z.string().trim().min(1) }).parse(req.body);
    const steered = await cloudRuns.steerRun(userId, id, body.message);
    if (!steered) {
      return reply.code(404).send({ error: 'Cloud run not found' });
    }
    return reply.send(steered);
  });

  function requireVerifiedWorker(req: any) {
    const cfg = cloudRuns.getWorkerConfig();
    if (!cfg.workerSecret) {
      throw Object.assign(new Error('CLOUD_WORKER_SECRET not configured'), {
        statusCode: 503,
        code: 'worker_secret_not_configured',
      });
    }
    const rawBody: Buffer | string = (req as any).rawBody ?? '';
    const check = verifyWorkerRequestSignature({
      secret: cfg.workerSecret,
      method: req.method,
      pathAndQuery: req.url,
      rawBody,
      timestampHeader: req.headers[WORKER_TS_HEADER] as string | undefined,
      signatureHeader: req.headers[WORKER_SIG_HEADER] as string | undefined,
    });
    if (!check.valid) {
      throw Object.assign(new Error(`Unauthorized worker request (${check.reason || 'invalid'})`), {
        statusCode: 401,
        code: check.reason || 'unauthorized_worker',
      });
    }
  }

  app.get('/v1/cloud-runs/health', async (req, reply) => {
    await requireVerifiedStudioClient(req);
    const diag = await cloudRuns.getHealthDiagnostics();
    return reply.send({ ok: true, ...diag });
  });

  app.post('/v1/internal/worker/heartbeat', async (req, reply) => {
    requireVerifiedWorker(req);
    const body = z
      .object({
        version: z.string().optional(),
      })
      .parse(req.body ?? {});
    return reply.send(cloudRuns.recordWorkerHeartbeat(body.version));
  });

  app.post('/v1/internal/worker/runs/:id/events', async (req, reply) => {
    requireVerifiedWorker(req);
    const { id } = req.params as { id: string };
    const body = z
      .object({
        kind: z.string().trim().min(1),
        summary: z.string().default(''),
        payload: z.record(z.any()).optional(),
      })
      .parse(req.body ?? {});
    const res = await cloudRuns.ingestWorkerEvent(id, body);
    if (res.notFound) return reply.code(404).send({ error: 'Cloud run not found' });
    return reply.send(res);
  });

  app.get('/v1/internal/worker/runs/:id/control', async (req, reply) => {
    requireVerifiedWorker(req);
    const { id } = req.params as { id: string };
    const res = await cloudRuns.getWorkerRunControl(id);
    if (!res.found) return reply.code(404).send({ error: 'Cloud run not found' });
    return reply.send({ ok: true, ...res });
  });

  app.post('/v1/internal/worker/runs/:id/complete', async (req, reply) => {
    requireVerifiedWorker(req);
    const { id } = req.params as { id: string };
    const body = z
      .object({
        final_text: z.string(),
        reasoning_summary: z.string().nullable().optional(),
        pending_patches: z.array(z.any()).optional(),
        generated_images: z.array(z.any()).optional(),
        citations: z.array(z.any()).optional(),
        provider_tier: z.string().optional(),
        total_tokens: z.number().optional(),
        started_at_ms: z.number().optional(),
      })
      .parse(req.body ?? {});
    const res = await cloudRuns.completeRunFromWorker(id, body as any);
    if (res.notFound) return reply.code(404).send({ error: 'Cloud run not found' });
    return reply.send(res);
  });

  app.post('/v1/internal/worker/runs/:id/fail', async (req, reply) => {
    requireVerifiedWorker(req);
    const { id } = req.params as { id: string };
    const body = z
      .object({
        error: z.string().min(1),
        canceled: z.boolean().optional(),
        partial_content: z.string().optional(),
        reasoning_summary: z.string().nullable().optional(),
        pending_patches: z.array(z.any()).optional(),
      })
      .parse(req.body ?? {});
    const res = await cloudRuns.failRunFromWorker(id, body as any);
    if (res.notFound) return reply.code(404).send({ error: 'Cloud run not found' });
    return reply.send(res);
  });

  app.post('/v1/internal/worker/runs/:id/llm-turn', async (req, reply) => {
    requireVerifiedWorker(req);
    const { id } = req.params as { id: string };
    const body = z
      .object({
        model_id: z.string().min(1),
        messages: z.array(z.record(z.any())),
        tools: z.array(z.record(z.any())).optional(),
        effort: z.string().optional(),
        temperature: z.number().optional(),
      })
      .parse(req.body ?? {});
    const res = await cloudRuns.executeWorkerLlmTurn(id, body);
    return reply.send({ ok: true, ...res });
  });

  app.get('/v1/internal/worker/runs/:id/files', async (req, reply) => {
    requireVerifiedWorker(req);
    const { id } = req.params as { id: string };
    const q = req.query as { prefix?: string; pattern?: string; limit?: string };
    const out = await cloudRuns.listWorkerRunFiles(id, {
      prefix: q.prefix,
      pattern: q.pattern,
      limit: q.limit ? Number(q.limit) : undefined,
    });
    if (!out) return reply.code(404).send({ error: 'Cloud run not found' });
    return reply.send({ ok: true, ...out });
  });

  app.get('/v1/internal/worker/runs/:id/file', async (req, reply) => {
    requireVerifiedWorker(req);
    const { id } = req.params as { id: string };
    const q = req.query as { path?: string; start_line?: string; max_lines?: string };
    const out = await cloudRuns.readWorkerRunFile(id, String(q.path || ''), {
      startLine: q.start_line ? Number(q.start_line) : undefined,
      maxLines: q.max_lines ? Number(q.max_lines) : undefined,
    });
    if (!out) return reply.code(404).send({ error: 'File or run not found' });
    return reply.send({ ok: true, ...out });
  });

  app.post('/v1/internal/worker/runs/:id/patches', async (req, reply) => {
    requireVerifiedWorker(req);
    const { id } = req.params as { id: string };
    const body = z
      .object({
        action: z.enum(['write', 'edit']),
        path: z.string().min(1),
        content: z.string().optional(),
        target: z.string().optional(),
        replacement: z.string().optional(),
      })
      .parse(req.body ?? {});
    const out = await cloudRuns.applyWorkerWorkspacePatch(id, body);
    if (out.notFound) return reply.code(404).send({ error: 'Cloud run not found' });
    if (!out.ok) return reply.code(400).send(out);
    return reply.send(out);
  });

  app.post('/v1/internal/worker/runs/:id/verify', async (req, reply) => {
    requireVerifiedWorker(req);
    const { id } = req.params as { id: string };
    const body = z
      .object({
        executable: z.string().min(1),
        args: z.array(z.string()).default([]),
        timeout_ms: z.number().int().optional(),
      })
      .parse(req.body ?? {});
    const out = await cloudRuns.verifyWorkerWorkspace(id, body);
    if (!out) return reply.code(404).send({ error: 'Cloud run not found' });
    return reply.send(out);
  });

  app.post('/v1/ai/runs/:id/patches/:patchId/ack', async (req, reply) => {
    const { userId } = await requireVerifiedStudioClient(req);
    const { id, patchId } = req.params as { id: string; patchId: string };
    const body = z
      .object({
        status: z.enum(['applied', 'rejected']),
      })
      .parse(req.body);
    const updated = await cloudRuns.ackPatch(userId, id, patchId, body.status);
    if (!updated) {
      return reply.code(404).send({ error: 'Cloud run not found' });
    }
    return reply.send({ ok: true, pending_patches: updated });
  });

  // Single-use activation code redemption
  app.post('/v1/billing/redeem', async (req, reply) => {
    const { userId } = requireUser(req);
    const body = z.object({ code: z.string().trim().min(3) }).parse(req.body);
    const normalizedCode = body.code.toUpperCase();
    const codeHash = sha256Hex(normalizedCode);

    await db.withTransaction(async (tx) => {
      const userRes = await tx.query<{ email: string }>(
        'SELECT email FROM users WHERE id = $1 LIMIT 1',
        [userId],
      );
      if (userRes.rows.length === 0) {
        throw Object.assign(new Error('Account not found'), { statusCode: 404 });
      }
      const userEmail = userRes.rows[0].email.trim().toLowerCase();

      const codeRes = await tx.query<{
        id: string;
        plan_code: string;
        duration_days: number;
        target_email: string | null;
        redeemed_at: string | Date | null;
        expires_at: string | Date | null;
      }>('SELECT id, plan_code, duration_days, target_email, redeemed_at, expires_at FROM activation_codes WHERE code_hash = $1 LIMIT 1', [
        codeHash,
      ]);

      if (codeRes.rows.length === 0) {
        throw Object.assign(new Error('Invalid activation code'), { statusCode: 404 });
      }
      const codeRow = codeRes.rows[0];

      if (codeRow.redeemed_at) {
        throw Object.assign(new Error('Activation code has already been redeemed'), {
          statusCode: 409,
        });
      }
      if (codeRow.expires_at && new Date(codeRow.expires_at).getTime() < Date.now()) {
        throw Object.assign(new Error('Activation code has expired'), { statusCode: 410 });
      }
      if (codeRow.target_email && codeRow.target_email.trim().toLowerCase() !== userEmail) {
        throw Object.assign(new Error('Activation code is bound to another email address'), {
          statusCode: 403,
        });
      }

      const claimed = await tx.query<{ id: string }>(
        `UPDATE activation_codes
         SET redeemed_by_user_id = $2,
             redeemed_by_email = $3,
             redeemed_at = NOW()
         WHERE id = $1 AND redeemed_at IS NULL
         RETURNING id`,
        [codeRow.id, userId, userEmail],
      );
      if (claimed.rows.length === 0) {
        throw Object.assign(new Error('Activation code has already been redeemed'), {
          statusCode: 409,
        });
      }

      const planSpec = resolveQuotaPlanSpec(codeRow.plan_code);
      const durationDays = Number(codeRow.duration_days ?? 30);
      const planExpiresAt =
        planSpec.code === 'basic'
          ? null
          : durationDays > 0
            ? new Date(Date.now() + durationDays * 86_400_000).toISOString()
            : null;

      await tx.query(
        `INSERT INTO entitlements(user_id, plan_code, monthly_credit_cents, sandbox_minutes_remaining, allowed_models_json, plan_expires_at, updated_at)
         VALUES ($1, $2, 0, 0, $3, $4, NOW())
         ON CONFLICT(user_id) DO UPDATE SET
           plan_code = EXCLUDED.plan_code,
           allowed_models_json = EXCLUDED.allowed_models_json,
           plan_expires_at = EXCLUDED.plan_expires_at,
           updated_at = NOW()`,
        [userId, planSpec.code, JSON.stringify(planSpec.allowedModels), planExpiresAt],
      );
    });

    const account = await getAccountQuotaStatus(db, userId);
    return reply.send({ ok: true, account });
  });

  // Admin: direct plan assignment by Gmail (immediate or pending before first login)
  app.post('/v1/admin/grant-plan', async (req, reply) => {
    const admin = await requireAdmin(req);
    const body = z
      .object({
        email: z.string().trim().email(),
        plan_code: z
          .string()
          .transform((s) => s.trim().toLowerCase())
          .pipe(z.enum(['basic', 'pro', 'max', 'ultra'])),
        duration_days: z.number().int().positive().max(3650).nullable().optional(),
      })
      .parse(req.body);

    const targetEmail = body.email.trim().toLowerCase();
    const planSpec = QUOTA_PLANS[body.plan_code as QuotaPlanCode];
    const durationDays =
      planSpec.code === 'basic'
        ? null
        : body.duration_days !== undefined && body.duration_days !== null
          ? body.duration_days
          : null;

    const status = await db.withTransaction(async (tx) => {
      const existing = await tx.query<{ id: string }>(
        'SELECT id FROM users WHERE LOWER(email) = $1 LIMIT 1',
        [targetEmail],
      );

      if (existing.rows.length > 0) {
        const targetUserId = existing.rows[0].id;
        const planExpiresAt =
          durationDays && durationDays > 0
            ? new Date(Date.now() + durationDays * 86_400_000).toISOString()
            : null;

        await tx.query(
          `INSERT INTO entitlements(user_id, plan_code, monthly_credit_cents, sandbox_minutes_remaining, allowed_models_json, plan_expires_at, updated_at)
           VALUES ($1, $2, 0, 0, $3, $4, NOW())
           ON CONFLICT(user_id) DO UPDATE SET
             plan_code = EXCLUDED.plan_code,
             allowed_models_json = EXCLUDED.allowed_models_json,
             plan_expires_at = EXCLUDED.plan_expires_at,
             updated_at = NOW()`,
          [targetUserId, planSpec.code, JSON.stringify(planSpec.allowedModels), planExpiresAt],
        );

        await tx.query('DELETE FROM pending_plan_grants WHERE LOWER(email) = $1', [targetEmail]);
        return 'applied' as const;
      }

      await tx.query(
        `INSERT INTO pending_plan_grants(email, plan_code, duration_days, granted_by_email, updated_at)
         VALUES ($1, $2, $3, $4, NOW())
         ON CONFLICT(email) DO UPDATE SET
           plan_code = EXCLUDED.plan_code,
           duration_days = EXCLUDED.duration_days,
           granted_by_email = EXCLUDED.granted_by_email,
           updated_at = NOW()`,
        [targetEmail, planSpec.code, durationDays, admin.email],
      );
      return 'pending' as const;
    });

    return reply.send({
      ok: true,
      email: targetEmail,
      plan_code: planSpec.code,
      status,
    });
  });

  // Admin: generate cryptographically random single-use activation code
  app.post('/v1/admin/codes', async (req, reply) => {
    const admin = await requireAdmin(req);
    const body = z
      .object({
        plan_code: z
          .string()
          .transform((s) => s.trim().toLowerCase())
          .pipe(z.enum(['basic', 'pro', 'max', 'ultra'])),
        duration_days: z.number().int().positive().max(3650).nullable().optional(),
        target_email: z.preprocess(
          (val) => (typeof val === 'string' && val.trim() === '' ? undefined : val),
          z.string().trim().email().optional().nullable(),
        ),
        expires_in_days: z.number().int().positive().max(3650).optional().nullable(),
      })
      .parse(req.body);

    const durationDays = body.duration_days ?? 30;
    const planPrefix = body.plan_code.toUpperCase();
    const rand1 = randomCodeGroup(6);
    const rand2 = randomCodeGroup(6);
    const code = `GB-${planPrefix}-${rand1}-${rand2}`;
    const codePreview = `GB-${planPrefix}-...${rand2.slice(-4)}`;
    const codeHash = sha256Hex(code);
    const targetEmail = body.target_email ? body.target_email.trim().toLowerCase() : null;
    const expiresAt =
      body.expires_in_days && body.expires_in_days > 0
        ? new Date(Date.now() + body.expires_in_days * 86_400_000).toISOString()
        : null;

    await db.query(
      `INSERT INTO activation_codes(id, code_hash, code_preview, plan_code, duration_days, target_email, created_by_user_id, expires_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [
        `act_${crypto.randomUUID()}`,
        codeHash,
        codePreview,
        body.plan_code,
        durationDays,
        targetEmail,
        admin.userId,
        expiresAt,
      ],
    );

    return reply.code(201).send({
      ok: true,
      code,
      code_preview: codePreview,
      plan_code: body.plan_code,
      duration_days: durationDays,
      target_email: targetEmail,
    });
  });

  // Admin: list last 50 created activation codes with redemption status
  app.get('/v1/admin/codes', async (req, reply) => {
    await requireAdmin(req);
    const res = await db.query<{
      id: string;
      code_preview: string;
      plan_code: string;
      duration_days: number;
      target_email: string | null;
      created_by_user_id: string | null;
      redeemed_by_user_id: string | null;
      redeemed_by_email: string | null;
      redeemed_at: string | Date | null;
      expires_at: string | Date | null;
      created_at: string | Date;
    }>(
      `SELECT id, code_preview, plan_code, duration_days, target_email,
              created_by_user_id, redeemed_by_user_id, redeemed_by_email,
              redeemed_at, expires_at, created_at
       FROM activation_codes
       ORDER BY created_at DESC
       LIMIT 50`,
    );

    return reply.send({
      codes: res.rows.map((row) => ({
        ...row,
        is_redeemed: Boolean(row.redeemed_at),
      })),
    });
  });

  // Admin: list users with quota usage, chat counts & client proof devices
  app.get('/v1/admin/users', async (req, reply) => {
    await requireAdmin(req);
    const q = (req.query || {}) as { q?: string; sort?: string; limit?: string };
    const users = await listAdminUsersWithStats(db, {
      q: q.q,
      sort: q.sort,
      limit: q.limit ? Number(q.limit) : undefined,
    });
    return reply.send({ ok: true, users });
  });

  // Admin: inspect specific user's chat audit history & bound devices
  app.get('/v1/admin/users/:userId/chats', async (req, reply) => {
    await requireAdmin(req);
    const { userId } = req.params as { userId: string };
    const q = (req.query || {}) as { q?: string; limit?: string; offset?: string };
    const data = await getAdminUserChats(db, userId, {
      q: q.q,
      limit: q.limit ? Number(q.limit) : undefined,
      offset: q.offset ? Number(q.offset) : undefined,
    });
    if (!data) {
      return reply.code(404).send({ error: 'User not found' });
    }
    return reply.send({ ok: true, ...data });
  });

  // Admin: global recent chat audit feed
  app.get('/v1/admin/chats', async (req, reply) => {
    await requireAdmin(req);
    const q = (req.query || {}) as { q?: string; limit?: string };
    const chats = await listAdminRecentChats(db, {
      q: q.q,
      limit: q.limit ? Number(q.limit) : undefined,
    });
    return reply.send({ ok: true, chats });
  });

  // Admin: revoke a device proof key immediately
  app.post('/v1/admin/devices/:deviceId/revoke', async (req, reply) => {
    await requireAdmin(req);
    const { deviceId } = req.params as { deviceId: string };
    await db.query(
      'UPDATE device_proof_keys SET revoked_at = NOW() WHERE device_id = $1 AND revoked_at IS NULL',
      [deviceId],
    );
    await db.query(
      'UPDATE devices SET revoked_at = NOW() WHERE id = $1 AND revoked_at IS NULL',
      [deviceId],
    );
    return reply.send({ ok: true, device_id: deviceId, revoked: true });
  });

  // Admin: live upstream failover circuit-breaker health & routing config
  app.get('/v1/admin/providers/health', async (req, reply) => {
    await requireAdmin(req);
    return reply.send({
      ok: true,
      providers: circuitBreaker.getHealthReport(),
      client_proof_required: isClientProofRequired(),
      routing: routingStore.get(),
      catalog: getProviderModelCatalog(),
      studio_models: STUDIO_MODEL_SPECS.map((m) => ({ id: m.id, name: m.name })),
    });
  });

  app.get('/v1/admin/providers/routing', async (req, reply) => {
    await requireAdmin(req);
    return reply.send({
      ok: true,
      routing: routingStore.get(),
      catalog: getProviderModelCatalog(),
      studio_models: STUDIO_MODEL_SPECS.map((m) => ({ id: m.id, name: m.name })),
    });
  });

  app.put('/v1/admin/providers/routing', async (req, reply) => {
    const admin = await requireAdmin(req);
    const providerIdSchema = z.enum([
      'nvidia_nim',
      'gemini_free',
      'cloudflare_ai',
      'groq_free',
      'zai_free',
      'opencode',
    ]);
    const body = z
      .object({
        mode: z.enum(['auto', 'pinned']).optional(),
        pinned_provider: providerIdSchema.nullable().optional(),
        provider_order: z.array(providerIdSchema).optional(),
        disabled_providers: z.array(providerIdSchema).optional(),
        global_model_override: z.string().nullable().optional(),
        model_overrides: z.record(z.string(), z.string()).optional(),
        reset_breakers: z.boolean().optional(),
      })
      .parse(req.body ?? {});

    const routing = await routingStore.save(db, body, admin.email);
    if (body.reset_breakers !== false) {
      circuitBreaker.reset();
    }
    return reply.send({
      ok: true,
      routing,
      providers: circuitBreaker.getHealthReport(),
      catalog: getProviderModelCatalog(),
      studio_models: STUDIO_MODEL_SPECS.map((m) => ({ id: m.id, name: m.name })),
    });
  });

  // Auth PKCE endpoints
  app.post('/v1/auth/pkce/authorize', async (req, reply) => {
    const isProdRuntime =
      process.env.NODE_ENV === 'production' ||
      Boolean(process.env.RENDER) ||
      Boolean(process.env.DATABASE_URL?.trim());
    if (isProdRuntime && process.env.ALLOW_DEV_PKCE_BYPASS !== 'true') {
      const mintSecret = (process.env.PKCE_MINT_SECRET || '').trim();
      const providedSecret = String(req.headers['x-pkce-mint-secret'] || '');
      const valid =
        mintSecret.length > 0 &&
        providedSecret.length > 0 &&
        crypto.timingSafeEqual(
          crypto.createHash('sha256').update(providedSecret).digest(),
          crypto.createHash('sha256').update(mintSecret).digest(),
        );
      if (!valid) {
        return reply.code(403).send({
          error: 'Direct PKCE authorization is disabled in production; authenticate via /v1/auth/google/verify',
        });
      }
    }
    const schema = z.object({
      email: z.string().email(),
      display_name: z.string().min(1).optional(),
      code_challenge: z.string().min(10),
      redirect_uri: z.string().url(),
    });
    const body = schema.parse(req.body);
    let code: string;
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
    try {
      code = await createPkceCode(db, userId, body.code_challenge, body.redirect_uri);
    } catch (err: any) {
      return reply.code(400).send({ error: err?.message || 'Invalid redirect_uri' });
    }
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
    const headerMeta = parseClientHeader(
      typeof req.headers['x-studio-client'] === 'string' ? req.headers['x-studio-client'] : undefined,
    );
    const clientMeta = {
      clientApp: headerMeta.clientApp,
      clientVersion: headerMeta.clientVersion,
    };
    try {
      if (body.refresh_token) {
        return reply.send(await rotateRefreshToken(db, body.refresh_token, clientMeta));
      }
      if (!body.code || !body.code_verifier) {
        return reply.code(400).send({ error: 'code and code_verifier are required' });
      }
      return reply.send(
        await exchangePkceCode(db, body.code, body.code_verifier, body.device_name, clientMeta),
      );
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
      return reply.code(403).send({ error: `Model '${body.model_id}' is not enabled on your current plan` });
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
        `INSERT INTO run_events(run_id, seq, kind, summary, payload_json) VALUES ($1,1,'run_started','Cloud task started',$2)`,
        [runId, JSON.stringify({ model_id: body.model_id })],
      );
      const r = await tx.query('SELECT * FROM runs WHERE id = $1', [runId]);
      return r.rows[0];
    });
    if (!createdRun) {
      return reply.code(402).send({ error: 'Insufficient monthly credit limit' });
    }
    return reply.code(201).send({ run: createdRun, idempotent_replay: false });
  });

  app.get('/v1/runs/:id/events', async (req, reply) => {
    const { userId } = requireUser(req);
    const { id } = req.params as { id: string };
    const lastSeq = Number((req.query as any).last_seq || 0);

    const runCheck = await db.query('SELECT id FROM runs WHERE id = $1 AND user_id = $2', [id, userId]);
    if (runCheck.rows.length === 0) {
      return reply.code(404).send({ error: 'Run not found' });
    }

    const events = await db.query(
      'SELECT run_id, seq, kind, summary, payload_json, created_at FROM run_events WHERE run_id = $1 AND seq > $2 ORDER BY seq ASC',
      [id, lastSeq],
    );
    reply.hijack();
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
      return reply.code(403).send({ error: 'Account mismatch or unknown tool_call' });
    }
    if (tc.rows[0].approval_hash !== body.approval_hash) {
      return reply.code(409).send({ error: 'Stale approval_hash rejected' });
    }
    const existing = await db.query('SELECT id FROM approvals WHERE tool_call_id = $1', [body.tool_call_id]);
    if (existing.rows.length > 0) {
      return reply.code(409).send({ error: 'Second decision is not permitted' });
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
    const updated = await db.query<{ reserved_credits_cents: number }>(
      `UPDATE runs
       SET status = 'canceled', ended_at = NOW(), updated_at = NOW()
       WHERE id = $1 AND user_id = $2 AND status IN ('queued', 'running')
       RETURNING reserved_credits_cents`,
      [id, userId],
    );
    if (updated.rows.length === 0) {
      const exists = await db.query<{ status: string }>(
        'SELECT status FROM runs WHERE id = $1 AND user_id = $2',
        [id, userId],
      );
      if (exists.rows.length === 0) return reply.code(404).send({ error: 'Run not found' });
      return reply.send({ ok: true, status: exists.rows[0].status, already_settled: true });
    }
    await settleCreditsForRun(db, userId, id, Number(updated.rows[0].reserved_credits_cents), 0);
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

  // Bidirectional Device Mesh Relay (Windows Desktop <-> Android Companion APK)
  app.post('/v1/devices/register', async (req, reply) => {
    const { userId } = requireUser(req);
    const body = z
      .object({
        id: z.string().min(1).max(120).optional(),
        device_type: z.enum(['desktop', 'android']),
        name: z.string().min(1).max(120),
        model: z.string().max(160).nullable().optional(),
        app_version: z.string().max(40).nullable().optional(),
        local_ip: z.string().max(80).nullable().optional(),
        lan_port: z.number().int().min(1).max(65535).nullable().optional(),
        telemetry: z.record(z.any()).optional(),
      })
      .parse(req.body);
    const device = await deviceMesh.registerDevice(userId, body);
    return reply.send({ ok: true, device });
  });

  app.post('/v1/devices/:id/heartbeat', async (req, reply) => {
    const { userId } = requireUser(req);
    const { id } = req.params as { id: string };
    const body = z
      .object({
        app_version: z.string().max(40).nullable().optional(),
        local_ip: z.string().max(80).nullable().optional(),
        lan_port: z.number().int().min(1).max(65535).nullable().optional(),
        status: z.enum(['online', 'busy', 'offline']).nullable().optional(),
        telemetry: z.record(z.any()).optional(),
      })
      .parse(req.body ?? {});
    const device = await deviceMesh.heartbeatDevice(userId, id, body);
    return reply.send({ ok: true, device });
  });

  app.get('/v1/devices', async (req, reply) => {
    const { userId } = requireUser(req);
    const devices = await deviceMesh.listUserDevices(userId);
    return reply.send({ devices });
  });

  app.get('/v1/devices/:id/stream', async (req, reply) => {
    const { userId } = requireUser(req);
    const { id } = req.params as { id: string };
    await deviceMesh.assertOwnedDevice(userId, id);

    const passthroughHeaders: Record<string, string | string[] | number> = {};
    for (const [k, v] of Object.entries(reply.getHeaders())) {
      if (v !== undefined) passthroughHeaders[k] = v;
    }

    reply.hijack();
    reply.raw.writeHead(200, {
      ...passthroughHeaders,
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
    });

    let closeCb = () => {};
    reply.raw.on('close', () => closeCb());

    await deviceMesh.subscribeDeviceStream({
      userId,
      deviceId: id,
      writeChunk: (chunk) => {
        if (!reply.raw.destroyed && !reply.raw.writableEnded) {
          reply.raw.write(chunk);
        }
      },
      endResponse: () => {
        if (!reply.raw.writableEnded) reply.raw.end();
      },
      onCloseRegister: (cb) => {
        closeCb = cb;
      },
    });
  });

  app.get('/v1/devices/:id/commands/pending', async (req, reply) => {
    const { userId } = requireUser(req);
    const { id } = req.params as { id: string };
    const commands = await deviceMesh.listPendingCommands(userId, id);
    return reply.send({ commands });
  });

  app.post('/v1/devices/:id/commands', async (req, reply) => {
    const { userId } = requireUser(req);
    const { id } = req.params as { id: string };
    const body = z
      .object({
        from_device_id: z.string().max(120).nullable().optional(),
        command_type: z.string().min(1).max(80),
        payload: z.record(z.any()).optional(),
        wait_ms: z.number().int().min(0).max(25_000).optional(),
      })
      .parse(req.body);
    const out = await deviceMesh.enqueueCommand(userId, id, body);
    return reply.code(out.waited_completed ? 200 : 202).send({ ok: true, command: out.command });
  });

  app.get('/v1/devices/commands/:cmdId', async (req, reply) => {
    const { userId } = requireUser(req);
    const { cmdId } = req.params as { cmdId: string };
    const command = await deviceMesh.getCommand(userId, cmdId);
    return reply.send({ command });
  });

  app.post('/v1/devices/commands/:cmdId/result', async (req, reply) => {
    const { userId } = requireUser(req);
    const { cmdId } = req.params as { cmdId: string };
    const body = z
      .object({
        status: z.enum(['running', 'completed', 'failed']),
        result: z.record(z.any()).nullable().optional(),
        error_message: z.string().max(2000).nullable().optional(),
      })
      .parse(req.body);
    const command = await deviceMesh.submitCommandResult(userId, cmdId, body);
    return reply.send({ ok: true, command });
  });

  return app;
}

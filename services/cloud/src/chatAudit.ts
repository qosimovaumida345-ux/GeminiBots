import crypto from 'node:crypto';
import type { DbAdapter } from './db.js';
import { isAdminEmail } from './auth.js';

export function extractLastUserPrompt(messages: any[]): string {
  if (!Array.isArray(messages)) return '';
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (!msg || typeof msg !== 'object') continue;
    if (String(msg.role || '').toLowerCase() !== 'user') continue;
    const content = msg.content;
    if (typeof content === 'string') {
      return content.trim().slice(0, 12_000);
    }
    if (Array.isArray(content)) {
      const texts: string[] = [];
      for (const part of content) {
        if (part && typeof part === 'object') {
          if (typeof part.text === 'string' && part.text.trim()) {
            texts.push(part.text.trim());
          } else if (part.type === 'image_url') {
            texts.push('[image]');
          }
        }
      }
      return texts.join('\n').trim().slice(0, 12_000);
    }
  }
  return '';
}

export async function recordCloudChatAudit(
  db: DbAdapter,
  entry: {
    userId: string;
    userEmail: string;
    conversationId?: string | null;
    deviceId?: string | null;
    clientApp?: string | null;
    modelId: string;
    providerTier: string;
    userMessage: string;
    assistantResponse: string;
    reasoningSummary?: string | null;
    promptTokens?: number;
    completionTokens?: number;
    totalTokens?: number;
    latencyMs?: number;
    status?: string;
    traceId?: string | null;
    resolvedProvider?: string | null;
    resolvedModel?: string | null;
    failoverCount?: number;
    ttftMs?: number | null;
    routingMs?: number | null;
    totalMs?: number | null;
    errorCode?: string | null;
  },
): Promise<void> {
  try {
    const latencyRounded = Math.max(0, Math.round(entry.latencyMs ?? entry.totalMs ?? 0));
    const totalRounded =
      entry.totalMs !== undefined && entry.totalMs !== null
        ? Math.max(0, Math.round(entry.totalMs))
        : latencyRounded;
    await db.query(
      `INSERT INTO cloud_chat_audit(
         id, user_id, user_email, conversation_id, device_id, client_app,
         model_id, provider_tier, user_message, assistant_response, reasoning_summary,
         prompt_tokens, completion_tokens, total_tokens, latency_ms, status,
         trace_id, resolved_provider, resolved_model, failover_count,
         ttft_ms, routing_ms, total_ms, error_code
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24)`,
      [
        `caud_${crypto.randomUUID()}`,
        entry.userId,
        entry.userEmail.trim().toLowerCase(),
        entry.conversationId ?? null,
        entry.deviceId ?? null,
        entry.clientApp ?? null,
        entry.modelId,
        entry.providerTier || 'tier3-core',
        (entry.userMessage || '').slice(0, 12_000),
        (entry.assistantResponse || '').slice(0, 24_000),
        entry.reasoningSummary ? entry.reasoningSummary.slice(0, 12_000) : null,
        Math.max(0, Math.round(entry.promptTokens ?? 0)),
        Math.max(0, Math.round(entry.completionTokens ?? 0)),
        Math.max(0, Math.round(entry.totalTokens ?? 0)),
        latencyRounded,
        entry.status || 'completed',
        entry.traceId ?? null,
        entry.resolvedProvider ?? null,
        entry.resolvedModel ?? null,
        Math.max(0, Math.round(entry.failoverCount ?? 0)),
        entry.ttftMs !== undefined && entry.ttftMs !== null
          ? Math.max(0, Math.round(entry.ttftMs))
          : null,
        entry.routingMs !== undefined && entry.routingMs !== null
          ? Math.max(0, Math.round(entry.routingMs))
          : null,
        totalRounded,
        entry.errorCode ?? null,
      ],
    );
  } catch (err) {
    // Audit persistence must never fail a user chat completion.
    console.error('[chatAudit] failed to persist chat audit:', err);
  }
}

export interface RedactedTraceRow {
  id: string;
  trace_id: string | null;
  user_id: string;
  model_id: string;
  provider_tier: string;
  resolved_provider: string | null;
  resolved_model: string | null;
  failover_count: number;
  ttft_ms: number | null;
  routing_ms: number | null;
  total_ms: number;
  status: string;
  error_code: string | null;
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
  created_at: string;
}

export async function queryCloudTraces(
  db: DbAdapter,
  opts: {
    userId?: string;
    traceId?: string;
    stage?: 'routing' | 'ttft' | 'total';
    minMs?: number;
    limit?: number;
  } = {},
): Promise<RedactedTraceRow[]> {
  const limit = Math.min(200, Math.max(1, Number(opts.limit || 50)));
  const params: any[] = [];
  const clauses: string[] = [];

  if (opts.userId) {
    params.push(opts.userId);
    clauses.push(`user_id = $${params.length}`);
  }
  if (opts.traceId && opts.traceId.trim()) {
    params.push(opts.traceId.trim());
    clauses.push(`trace_id = $${params.length}`);
  }

  const stageColumn =
    opts.stage === 'routing'
      ? 'routing_ms'
      : opts.stage === 'ttft'
        ? 'ttft_ms'
        : opts.stage === 'total'
          ? 'COALESCE(total_ms, latency_ms, 0)'
          : null;

  if (stageColumn && opts.stage !== 'total') {
    clauses.push(`${stageColumn} IS NOT NULL`);
  }
  if (typeof opts.minMs === 'number' && Number.isFinite(opts.minMs) && opts.minMs >= 0) {
    params.push(Math.round(opts.minMs));
    clauses.push(`${stageColumn ?? 'COALESCE(total_ms, latency_ms, 0)'} >= $${params.length}`);
  }

  params.push(limit);
  const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
  const res = await db.query<any>(
    `SELECT id, trace_id, user_id, model_id, provider_tier, resolved_provider, resolved_model,
            failover_count, ttft_ms, routing_ms, total_ms, latency_ms, status, error_code,
            prompt_tokens, completion_tokens, total_tokens, created_at
     FROM cloud_chat_audit
     ${whereSql}
     ORDER BY created_at DESC
     LIMIT $${params.length}`,
    params,
  );

  return res.rows.map((r) => ({
    id: String(r.id),
    trace_id: r.trace_id ? String(r.trace_id) : null,
    user_id: String(r.user_id),
    model_id: String(r.model_id || 'gemini-4-neon'),
    provider_tier: String(r.provider_tier || 'none'),
    resolved_provider: r.resolved_provider ? String(r.resolved_provider) : null,
    resolved_model: r.resolved_model ? String(r.resolved_model) : null,
    failover_count: Number(r.failover_count ?? 0),
    ttft_ms: r.ttft_ms === null || r.ttft_ms === undefined ? null : Number(r.ttft_ms),
    routing_ms: r.routing_ms === null || r.routing_ms === undefined ? null : Number(r.routing_ms),
    total_ms:
      r.total_ms === null || r.total_ms === undefined
        ? Number(r.latency_ms ?? 0)
        : Number(r.total_ms),
    status: String(r.status || 'completed'),
    error_code: r.error_code ? String(r.error_code) : null,
    prompt_tokens: Number(r.prompt_tokens ?? 0),
    completion_tokens: Number(r.completion_tokens ?? 0),
    total_tokens: Number(r.total_tokens ?? 0),
    created_at: toIsoString(r.created_at),
  }));
}

export interface UnifiedAuditChatRow {
  id: string;
  user_id: string;
  user_email: string;
  conversation_id: string | null;
  device_id: string | null;
  client_app: string | null;
  model_id: string;
  provider_tier: string;
  user_message: string;
  assistant_response: string;
  reasoning_summary: string | null;
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
  latency_ms: number;
  status: string;
  created_at: string;
}

function toIsoString(val: unknown): string {
  if (!val) return new Date(0).toISOString();
  const d = new Date(val as any);
  return Number.isNaN(d.getTime()) ? new Date(0).toISOString() : d.toISOString();
}

function buildAuditDedupKey(row: {
  user_id: string;
  conversation_id: string | null;
  user_message: string;
}): string {
  return `${row.user_id}::${row.conversation_id || ''}::${String(row.user_message || '').trim().slice(0, 120)}`;
}

async function loadUnifiedAuditChats(
  db: DbAdapter,
  opts: { userId?: string; limit?: number } = {},
): Promise<UnifiedAuditChatRow[]> {
  const rowCap = opts.limit ?? 1500;
  const auditSql = opts.userId
    ? `SELECT id, user_id, user_email, conversation_id, device_id, client_app,
              model_id, provider_tier, user_message, assistant_response, reasoning_summary,
              prompt_tokens, completion_tokens, total_tokens, latency_ms, status, created_at
       FROM cloud_chat_audit
       WHERE user_id = $1
       ORDER BY created_at DESC
       LIMIT $2`
    : `SELECT id, user_id, user_email, conversation_id, device_id, client_app,
              model_id, provider_tier, user_message, assistant_response, reasoning_summary,
              prompt_tokens, completion_tokens, total_tokens, latency_ms, status, created_at
       FROM cloud_chat_audit
       ORDER BY created_at DESC
       LIMIT $1`;
  const auditRes = await db.query<any>(auditSql, opts.userId ? [opts.userId, rowCap] : [rowCap]);

  const merged: UnifiedAuditChatRow[] = auditRes.rows.map((c) => ({
    id: String(c.id),
    user_id: String(c.user_id),
    user_email: String(c.user_email || '').trim().toLowerCase(),
    conversation_id: c.conversation_id ? String(c.conversation_id) : null,
    device_id: c.device_id ? String(c.device_id) : null,
    client_app: c.client_app ? String(c.client_app) : null,
    model_id: String(c.model_id || 'gemini-4-neon'),
    provider_tier: String(c.provider_tier || 'tier3-core'),
    user_message: String(c.user_message || ''),
    assistant_response: String(c.assistant_response || ''),
    reasoning_summary: c.reasoning_summary ? String(c.reasoning_summary) : null,
    prompt_tokens: Number(c.prompt_tokens || 0),
    completion_tokens: Number(c.completion_tokens || 0),
    total_tokens: Number(c.total_tokens || 0),
    latency_ms: Number(c.latency_ms || 0),
    status: String(c.status || 'completed'),
    created_at: toIsoString(c.created_at),
  }));

  const seenAuditBuckets = new Map<string, number[]>();
  const rememberBucket = (row: UnifiedAuditChatRow) => {
    const k = buildAuditDedupKey(row);
    const ts = new Date(row.created_at).getTime();
    const arr = seenAuditBuckets.get(k) || [];
    arr.push(ts);
    seenAuditBuckets.set(k, arr);
  };
  const hasDuplicateInBuckets = (row: UnifiedAuditChatRow) => {
    const k = buildAuditDedupKey(row);
    const ts = new Date(row.created_at).getTime();
    const arr = seenAuditBuckets.get(k);
    if (!arr) return false;
    return arr.some((existingTs) => Math.abs(existingTs - ts) <= 180_000);
  };
  for (const row of merged) {
    rememberBucket(row);
  }

  // Merge historical & active durable Cloud Runs from `runs` (pre-005 or non-completed runs)
  try {
    const runsSql = opts.userId
      ? `SELECT r.id, r.user_id, u.email AS user_email, r.conversation_id, r.model_id,
                r.user_prompt, r.final_text, r.error_message, r.reasoning_summary,
                r.status, r.created_at, r.ended_at
         FROM runs r
         JOIN users u ON u.id = r.user_id
         WHERE r.user_id = $1
         ORDER BY r.created_at DESC
         LIMIT 800`
      : `SELECT r.id, r.user_id, u.email AS user_email, r.conversation_id, r.model_id,
                r.user_prompt, r.final_text, r.error_message, r.reasoning_summary,
                r.status, r.created_at, r.ended_at
         FROM runs r
         JOIN users u ON u.id = r.user_id
         ORDER BY r.created_at DESC
         LIMIT 800`;
    const runsRes = await db.query<any>(runsSql, opts.userId ? [opts.userId] : []);
    for (const r of runsRes.rows) {
      const prompt = String(r.user_prompt || '').trim();
      if (!prompt) continue;
      const createdAtIso = toIsoString(r.created_at);
      const endedMs = r.ended_at ? new Date(r.ended_at).getTime() : 0;
      const startMs = new Date(createdAtIso).getTime();
      const row: UnifiedAuditChatRow = {
        id: `run_${r.id}`,
        user_id: String(r.user_id),
        user_email: String(r.user_email || '').trim().toLowerCase(),
        conversation_id: r.conversation_id ? String(r.conversation_id) : null,
        device_id: null,
        client_app: 'cloud-run',
        model_id: String(r.model_id || 'gemini-4-neon'),
        provider_tier: 'cloud-run',
        user_message: prompt.slice(0, 12_000),
        assistant_response: String(r.final_text || r.error_message || '').slice(0, 24_000),
        reasoning_summary: r.reasoning_summary ? String(r.reasoning_summary).slice(0, 12_000) : null,
        prompt_tokens: 0,
        completion_tokens: 0,
        total_tokens: 0,
        latency_ms: endedMs > startMs ? endedMs - startMs : 0,
        status: String(r.status || 'completed'),
        created_at: createdAtIso,
      };
      if (!hasDuplicateInBuckets(row)) {
        merged.push(row);
        rememberBucket(row);
      }
    }
  } catch (err) {
    console.error('[chatAudit] fallback runs lookup error:', err);
  }

  // Merge any persisted conversation message turns not covered by cloud_chat_audit or runs
  try {
    const msgsSql = opts.userId
      ? `SELECT m.id, m.conversation_id, m.user_id, u.email AS user_email, m.role, m.content,
                m.model_id, m.reasoning_summary, m.created_at
         FROM messages m
         JOIN users u ON u.id = m.user_id
         WHERE m.user_id = $1
         ORDER BY m.created_at ASC
         LIMIT 2000`
      : `SELECT m.id, m.conversation_id, m.user_id, u.email AS user_email, m.role, m.content,
                m.model_id, m.reasoning_summary, m.created_at
         FROM messages m
         JOIN users u ON u.id = m.user_id
         ORDER BY m.created_at ASC
         LIMIT 2000`;
    const msgsRes = await db.query<any>(msgsSql, opts.userId ? [opts.userId] : []);
    const byConv = new Map<string, any[]>();
    for (const m of msgsRes.rows) {
      const key = `${m.user_id}::${m.conversation_id}`;
      const list = byConv.get(key) || [];
      list.push(m);
      byConv.set(key, list);
    }
    for (const list of byConv.values()) {
      for (let i = 0; i < list.length; i++) {
        const cur = list[i];
        if (String(cur.role || '').toLowerCase() !== 'user') continue;
        const next = list[i + 1];
        const hasAssistant = next && String(next.role || '').toLowerCase() === 'assistant';
        const row: UnifiedAuditChatRow = {
          id: `msg_${cur.id}`,
          user_id: String(cur.user_id),
          user_email: String(cur.user_email || '').trim().toLowerCase(),
          conversation_id: cur.conversation_id ? String(cur.conversation_id) : null,
          device_id: null,
          client_app: 'cloud-history',
          model_id: String((hasAssistant ? next.model_id : cur.model_id) || 'gemini-4-neon'),
          provider_tier: 'cloud-history',
          user_message: String(cur.content || '').slice(0, 12_000),
          assistant_response: hasAssistant ? String(next.content || '').slice(0, 24_000) : '',
          reasoning_summary:
            hasAssistant && next.reasoning_summary ? String(next.reasoning_summary).slice(0, 12_000) : null,
          prompt_tokens: 0,
          completion_tokens: 0,
          total_tokens: 0,
          latency_ms: 0,
          status: hasAssistant ? 'completed' : 'pending',
          created_at: toIsoString(hasAssistant ? next.created_at : cur.created_at),
        };
        if (!row.user_message.trim()) continue;
        if (!hasDuplicateInBuckets(row)) {
          merged.push(row);
          rememberBucket(row);
        }
      }
    }
  } catch (err) {
    console.error('[chatAudit] fallback messages lookup error:', err);
  }

  merged.sort((a, b) => b.created_at.localeCompare(a.created_at));
  return merged;
}

export interface AdminUserSummary {
  id: string;
  email: string;
  display_name: string;
  is_admin: boolean;
  plan_code: string;
  plan_expires_at: string | null;
  tokens_used_today: number;
  requests_today: number;
  total_chats: number;
  last_chat_at: string | null;
  last_model_id: string | null;
  last_provider_tier: string | null;
  active_devices: number;
  total_devices: number;
  last_client_app: string | null;
  last_seen_at: string | null;
  created_at: string;
}

export async function listAdminUsersWithStats(
  db: DbAdapter,
  opts: { q?: string; sort?: string; limit?: number } = {},
): Promise<AdminUserSummary[]> {
  const todayUtc = new Date().toISOString().slice(0, 10);
  const queryText = (opts.q || '').trim().toLowerCase();
  const sortMode = (opts.sort || 'last_active').trim().toLowerCase();
  const limit = Math.min(250, Math.max(1, Number(opts.limit || 100)));

  const usersRes = await db.query<{
    id: string;
    email: string;
    display_name: string;
    created_at: string | Date;
    plan_code: string | null;
    plan_expires_at: string | Date | null;
  }>(
    `SELECT u.id, u.email, u.display_name, u.created_at, e.plan_code, e.plan_expires_at
     FROM users u
     LEFT JOIN entitlements e ON e.user_id = u.id
     ORDER BY u.created_at DESC`,
  );

  const usageRes = await db.query<{
    user_id: string;
    tokens_used: string | number;
    requests_count: string | number;
    updated_at: string | Date;
  }>(
    `SELECT user_id, tokens_used, requests_count, updated_at
     FROM daily_token_usage
     WHERE usage_date = $1`,
    [todayUtc],
  );
  const usageByUser = new Map<string, { tokens: number; requests: number; updatedAt: string | null }>();
  for (const r of usageRes.rows) {
    usageByUser.set(r.user_id, {
      tokens: Number(r.tokens_used || 0),
      requests: Number(r.requests_count || 0),
      updatedAt: r.updated_at ? new Date(r.updated_at).toISOString() : null,
    });
  }

  const unifiedChats = await loadUnifiedAuditChats(db, { limit: 3000 });
  const chatStats = new Map<
    string,
    {
      count: number;
      lastAt: string | null;
      lastModel: string | null;
      lastTier: string | null;
      lastClientApp: string | null;
    }
  >();
  for (const c of unifiedChats) {
    const existing = chatStats.get(c.user_id);
    const iso = c.created_at || null;
    if (!existing) {
      chatStats.set(c.user_id, {
        count: 1,
        lastAt: iso,
        lastModel: c.model_id,
        lastTier: c.provider_tier,
        lastClientApp: c.client_app,
      });
    } else {
      existing.count += 1;
      if (iso && (!existing.lastAt || iso > existing.lastAt)) {
        existing.lastAt = iso;
        existing.lastModel = c.model_id;
        existing.lastTier = c.provider_tier;
        if (c.client_app) existing.lastClientApp = c.client_app;
      }
    }
  }

  const devRes = await db.query<{
    device_id: string;
    user_id: string;
    client_app: string;
    client_version: string;
    revoked_at: string | Date | null;
    last_seen_at: string | Date;
  }>(
    `SELECT device_id, user_id, client_app, client_version, revoked_at, last_seen_at
     FROM device_proof_keys`,
  );
  const legacyDevRes = await db
    .query<{
      id: string;
      user_id: string;
      device_name: string;
      revoked_at: string | Date | null;
      created_at: string | Date;
    }>(`SELECT id, user_id, device_name, revoked_at, created_at FROM devices`)
    .catch(() => ({ rows: [] as any[] }));

  const seenDeviceIds = new Set<string>();
  const devStats = new Map<
    string,
    { active: number; total: number; lastSeenAt: string | null; lastClientApp: string | null }
  >();
  for (const d of devRes.rows) {
    seenDeviceIds.add(d.device_id);
    const cur = devStats.get(d.user_id) || {
      active: 0,
      total: 0,
      lastSeenAt: null,
      lastClientApp: null,
    };
    cur.total += 1;
    if (!d.revoked_at) cur.active += 1;
    const seenIso = d.last_seen_at ? new Date(d.last_seen_at).toISOString() : null;
    if (seenIso && (!cur.lastSeenAt || seenIso > cur.lastSeenAt)) {
      cur.lastSeenAt = seenIso;
      cur.lastClientApp = `${d.client_app}/${d.client_version}`;
    }
    devStats.set(d.user_id, cur);
  }
  for (const ld of legacyDevRes.rows) {
    if (seenDeviceIds.has(ld.id)) continue;
    const cur = devStats.get(ld.user_id) || {
      active: 0,
      total: 0,
      lastSeenAt: null,
      lastClientApp: null,
    };
    cur.total += 1;
    if (!ld.revoked_at) cur.active += 1;
    const seenIso = ld.created_at ? new Date(ld.created_at).toISOString() : null;
    if (seenIso && (!cur.lastSeenAt || seenIso > cur.lastSeenAt)) {
      cur.lastSeenAt = seenIso;
      cur.lastClientApp = ld.device_name || 'desktop-device';
    }
    devStats.set(ld.user_id, cur);
  }

  let items: AdminUserSummary[] = usersRes.rows.map((u) => {
    const emailLower = u.email.trim().toLowerCase();
    const rawPlan = (u.plan_code || 'basic').toLowerCase();
    const planCode = rawPlan === 'free' ? 'basic' : rawPlan;
    const usage = usageByUser.get(u.id);
    const chats = chatStats.get(u.id);
    const devs = devStats.get(u.id);
    const createdAt = u.created_at ? new Date(u.created_at).toISOString() : new Date().toISOString();
    const lastSeenCandidates = [chats?.lastAt, devs?.lastSeenAt, usage?.updatedAt].filter(
      Boolean,
    ) as string[];
    const lastSeenAt = lastSeenCandidates.sort().reverse()[0] || createdAt;

    return {
      id: u.id,
      email: emailLower,
      display_name: u.display_name,
      is_admin: isAdminEmail(emailLower),
      plan_code: planCode,
      plan_expires_at: u.plan_expires_at ? new Date(u.plan_expires_at).toISOString() : null,
      tokens_used_today: usage?.tokens ?? 0,
      requests_today: usage?.requests ?? 0,
      total_chats: chats?.count ?? 0,
      last_chat_at: chats?.lastAt ?? null,
      last_model_id: chats?.lastModel ?? null,
      last_provider_tier: chats?.lastTier ?? null,
      active_devices: devs?.active ?? 0,
      total_devices: devs?.total ?? 0,
      last_client_app: devs?.lastClientApp ?? chats?.lastClientApp ?? null,
      last_seen_at: lastSeenAt,
      created_at: createdAt,
    };
  });

  if (queryText) {
    items = items.filter(
      (u) =>
        u.email.includes(queryText) ||
        u.display_name.toLowerCase().includes(queryText) ||
        u.id.toLowerCase().includes(queryText) ||
        u.plan_code.toLowerCase().includes(queryText) ||
        (u.last_client_app || '').toLowerCase().includes(queryText),
    );
  }

  items.sort((a, b) => {
    if (sortMode === 'tokens') return b.tokens_used_today - a.tokens_used_today;
    if (sortMode === 'chats') return b.total_chats - a.total_chats;
    if (sortMode === 'email') return a.email.localeCompare(b.email);
    if (sortMode === 'newest') return b.created_at.localeCompare(a.created_at);
    return (b.last_seen_at || b.created_at).localeCompare(a.last_seen_at || a.created_at);
  });

  return items.slice(0, limit);
}

export async function getAdminUserChats(
  db: DbAdapter,
  userId: string,
  opts: { q?: string; limit?: number; offset?: number } = {},
) {
  const userRes = await db.query<{
    id: string;
    email: string;
    display_name: string;
    created_at: string | Date;
    plan_code: string | null;
  }>(
    `SELECT u.id, u.email, u.display_name, u.created_at, e.plan_code
     FROM users u
     LEFT JOIN entitlements e ON e.user_id = u.id
     WHERE u.id = $1
     LIMIT 1`,
    [userId],
  );
  if (userRes.rows.length === 0) return null;
  const userRow = userRes.rows[0];

  const devRes = await db.query<any>(
    `SELECT device_id, client_app, client_version, fingerprint_hash, revoked_at, last_seen_at, created_at
     FROM device_proof_keys
     WHERE user_id = $1
     ORDER BY last_seen_at DESC`,
    [userId],
  );
  const legacyDevRes = await db
    .query<any>(
      `SELECT id, device_name, revoked_at, created_at
       FROM devices
       WHERE user_id = $1
       ORDER BY created_at DESC`,
      [userId],
    )
    .catch(() => ({ rows: [] as any[] }));

  const devicesList = devRes.rows.map((d) => ({
    device_id: d.device_id,
    client_app: d.client_app,
    client_version: d.client_version,
    revoked_at: d.revoked_at ? new Date(d.revoked_at).toISOString() : null,
    last_seen_at: new Date(d.last_seen_at).toISOString(),
    created_at: new Date(d.created_at).toISOString(),
  }));
  const seenDevSet = new Set(devicesList.map((d) => d.device_id));
  for (const ld of legacyDevRes.rows) {
    if (seenDevSet.has(ld.id)) continue;
    devicesList.push({
      device_id: ld.id,
      client_app: ld.device_name || 'desktop-device',
      client_version: 'legacy',
      revoked_at: ld.revoked_at ? new Date(ld.revoked_at).toISOString() : null,
      last_seen_at: new Date(ld.created_at).toISOString(),
      created_at: new Date(ld.created_at).toISOString(),
    });
  }

  let chats = await loadUnifiedAuditChats(db, { userId, limit: 1500 });
  const q = (opts.q || '').trim().toLowerCase();
  const limit = Math.min(200, Math.max(1, Number(opts.limit || 100)));
  const offset = Math.max(0, Number(opts.offset || 0));

  if (q) {
    chats = chats.filter(
      (c) =>
        String(c.user_message || '').toLowerCase().includes(q) ||
        String(c.assistant_response || '').toLowerCase().includes(q) ||
        String(c.model_id || '').toLowerCase().includes(q),
    );
  }

  return {
    user: {
      id: userRow.id,
      email: userRow.email.toLowerCase(),
      display_name: userRow.display_name,
      plan_code: userRow.plan_code === 'free' ? 'basic' : userRow.plan_code || 'basic',
      is_admin: isAdminEmail(userRow.email),
      created_at: new Date(userRow.created_at).toISOString(),
    },
    devices: devicesList,
    total_chats: chats.length,
    chats: chats.slice(offset, offset + limit),
  };
}

export async function listAdminRecentChats(
  db: DbAdapter,
  opts: { q?: string; limit?: number } = {},
) {
  const limit = Math.min(200, Math.max(1, Number(opts.limit || 80)));
  const q = (opts.q || '').trim().toLowerCase();
  let rows = await loadUnifiedAuditChats(db, { limit: 1500 });
  if (q) {
    rows = rows.filter(
      (c) =>
        String(c.user_email || '').toLowerCase().includes(q) ||
        String(c.user_message || '').toLowerCase().includes(q) ||
        String(c.assistant_response || '').toLowerCase().includes(q) ||
        String(c.model_id || '').toLowerCase().includes(q),
    );
  }
  return rows.slice(0, limit);
}

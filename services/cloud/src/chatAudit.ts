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
  },
): Promise<void> {
  try {
    await db.query(
      `INSERT INTO cloud_chat_audit(
         id, user_id, user_email, conversation_id, device_id, client_app,
         model_id, provider_tier, user_message, assistant_response, reasoning_summary,
         prompt_tokens, completion_tokens, total_tokens, latency_ms, status
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)`,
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
        Math.max(0, Math.round(entry.latencyMs ?? 0)),
        entry.status || 'completed',
      ],
    );
  } catch {
    // Audit persistence must never fail a user chat completion.
  }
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

  const chatsRes = await db.query<{
    user_id: string;
    model_id: string;
    provider_tier: string;
    client_app: string | null;
    created_at: string | Date;
  }>(
    `SELECT user_id, model_id, provider_tier, client_app, created_at
     FROM cloud_chat_audit
     ORDER BY created_at DESC
     LIMIT 3000`,
  );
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
  for (const c of chatsRes.rows) {
    const existing = chatStats.get(c.user_id);
    const iso = c.created_at ? new Date(c.created_at).toISOString() : null;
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
    user_id: string;
    client_app: string;
    client_version: string;
    revoked_at: string | Date | null;
    last_seen_at: string | Date;
  }>(
    `SELECT user_id, client_app, client_version, revoked_at, last_seen_at
     FROM device_proof_keys`,
  );
  const devStats = new Map<
    string,
    { active: number; total: number; lastSeenAt: string | null; lastClientApp: string | null }
  >();
  for (const d of devRes.rows) {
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

  const chatsRes = await db.query<any>(
    `SELECT id, user_id, user_email, conversation_id, device_id, client_app,
            model_id, provider_tier, user_message, assistant_response, reasoning_summary,
            prompt_tokens, completion_tokens, total_tokens, latency_ms, status, created_at
     FROM cloud_chat_audit
     WHERE user_id = $1
     ORDER BY created_at DESC`,
    [userId],
  );

  const q = (opts.q || '').trim().toLowerCase();
  const limit = Math.min(200, Math.max(1, Number(opts.limit || 100)));
  const offset = Math.max(0, Number(opts.offset || 0));

  let chats = chatsRes.rows;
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
    devices: devRes.rows.map((d) => ({
      device_id: d.device_id,
      client_app: d.client_app,
      client_version: d.client_version,
      revoked_at: d.revoked_at ? new Date(d.revoked_at).toISOString() : null,
      last_seen_at: new Date(d.last_seen_at).toISOString(),
      created_at: new Date(d.created_at).toISOString(),
    })),
    total_chats: chats.length,
    chats: chats.slice(offset, offset + limit).map((c) => ({
      ...c,
      created_at: new Date(c.created_at).toISOString(),
    })),
  };
}

export async function listAdminRecentChats(
  db: DbAdapter,
  opts: { q?: string; limit?: number } = {},
) {
  const limit = Math.min(200, Math.max(1, Number(opts.limit || 80)));
  const q = (opts.q || '').trim().toLowerCase();
  const res = await db.query<any>(
    `SELECT id, user_id, user_email, conversation_id, device_id, client_app,
            model_id, provider_tier, user_message, assistant_response, reasoning_summary,
            prompt_tokens, completion_tokens, total_tokens, latency_ms, status, created_at
     FROM cloud_chat_audit
     ORDER BY created_at DESC
     LIMIT 400`,
  );
  let rows = res.rows;
  if (q) {
    rows = rows.filter(
      (c) =>
        String(c.user_email || '').toLowerCase().includes(q) ||
        String(c.user_message || '').toLowerCase().includes(q) ||
        String(c.assistant_response || '').toLowerCase().includes(q) ||
        String(c.model_id || '').toLowerCase().includes(q),
    );
  }
  return rows.slice(0, limit).map((c) => ({
    ...c,
    created_at: new Date(c.created_at).toISOString(),
  }));
}

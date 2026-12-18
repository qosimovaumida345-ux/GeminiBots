import type { DbAdapter } from './db.js';
import {
  applySafeSamplingDefaults,
  buildNimUpstreamPayload,
  GEMINI_4_NIM_MODEL_MAP,
  NIM_FAILOVER_CHAIN,
  NIM_VISION_CAPABLE_MODELS,
  NIM_VISION_FALLBACK_MODEL,
  resolveNimFallbackModels,
  resolveNimUpstreamModel,
  type StudioReasoningEffort,
} from './nim.js';

export type UpstreamProviderId = 'nvidia_nim' | 'opencode';
export type PublicProviderTier = 'tier2-relay' | 'tier3-core';

export const ALL_UPSTREAM_PROVIDERS: UpstreamProviderId[] = ['nvidia_nim', 'opencode'];

export const REMOVED_PROVIDER_MODELS = new Set<string>([
  'zai-org/GLM-5.3',
  'deepseek-ai/DeepSeek-V4.1-Flash',
  'Qwen/Qwen3.8-Flash',
  'zai-org/GLM-5.3-Flash',
]);

export interface AdminRoutingConfig {
  mode: 'auto' | 'pinned';
  pinned_provider: UpstreamProviderId | null;
  provider_order: UpstreamProviderId[];
  disabled_providers: UpstreamProviderId[];
  global_model_override: string | null;
  model_overrides: Record<string, string>;
  updated_by: string | null;
  updated_at: string | null;
}

export interface AdminRoutingPatch {
  mode?: 'auto' | 'pinned';
  pinned_provider?: UpstreamProviderId | null;
  provider_order?: UpstreamProviderId[];
  disabled_providers?: UpstreamProviderId[];
  global_model_override?: string | null;
  model_overrides?: Record<string, string>;
}

export interface ProviderHealthEntry {
  provider: UpstreamProviderId;
  tier: PublicProviderTier;
  configured: boolean;
  state: 'closed' | 'open';
  opened_until: string | null;
  last_status: number | null;
  last_error: string | null;
  fail_count: number;
  success_count: number;
  last_latency_ms: number | null;
}

const PROVIDER_PUBLIC_TIER: Record<UpstreamProviderId, PublicProviderTier> = {
  nvidia_nim: 'tier3-core',
  opencode: 'tier2-relay',
};

// Note: Intentionally excludes lower-tier gpt-oss 120B across all tiers.
export const OPENCODE_MODEL_MAP: Record<string, string[]> = {
  'gemini-4-kripton': ['deepseek-v4.1-flash-free', 'minimax-m3-free'],
  'gemini-4-ultra': ['deepseek-v4.1-flash-free', 'minimax-m3-free'],
  'gemini-4-carbon': ['deepseek-v4.1-flash-free', 'minimax-m3-free'],
  'claude-opus-5-5': ['deepseek-v4.1-flash-free', 'minimax-m3-free'],
  'gemini-4-apex': ['deepseek-v4.1-flash-free', 'minimax-m3-free'],
  'gemini-4-neon': ['minimax-m3-free', 'flint-40b-free'],
  'gemini-4-argon': ['minimax-m3-free', 'flint-40b-free'],
  'gemini-4-hydrogen': ['nemotron-3.5-lightning-free', 'minimax-m3-free'],
  'claude-fable-5-2': ['nemotron-3.5-lightning-free', 'minimax-m3-free'],
  'gemini-4-vision': ['nemotron-3.5-lightning-free', 'minimax-m3-free'],
};

function stripBrandPrefix(model: string): string {
  const lower = model.trim().toLowerCase();
  if (lower.startsWith('google/')) return lower.slice('google/'.length);
  if (lower.startsWith('anthropic/')) return lower.slice('anthropic/'.length);
  return lower;
}

export function resolveOpenCodeModels(requestedModel: string): string[] {
  const key = stripBrandPrefix(requestedModel);
  return OPENCODE_MODEL_MAP[key] || ['deepseek-v4.1-flash-free', 'minimax-m3-free'];
}

export function getProviderModelCatalog(): Record<UpstreamProviderId, string[]> {
  const unique = (items: string[]) => Array.from(new Set(items.map((s) => s.trim()).filter(Boolean)));
  return {
    nvidia_nim: unique([
      ...Object.values(GEMINI_4_NIM_MODEL_MAP),
      ...NIM_FAILOVER_CHAIN,
      NIM_VISION_FALLBACK_MODEL,
    ]),
    opencode: unique(Object.values(OPENCODE_MODEL_MAP).flat()),
  };
}

function isUpstreamProviderId(val: unknown): val is UpstreamProviderId {
  return val === 'nvidia_nim' || val === 'opencode';
}

function sanitizeOverrideModelsForEnabledProviders(
  globalModel: string | null,
  modelOverrides: Record<string, string>,
  disabledProviders: UpstreamProviderId[],
): { global_model_override: string | null; model_overrides: Record<string, string> } {
  const catalog = getProviderModelCatalog();
  const enabledProviders = ALL_UPSTREAM_PROVIDERS.filter((p) => !disabledProviders.includes(p));
  const enabledModels = new Set<string>(enabledProviders.flatMap((p) => catalog[p]));
  const disabledExclusiveModels = new Set<string>(
    disabledProviders.flatMap((p) => catalog[p]).filter((m) => !enabledModels.has(m)),
  );
  const isModelAllowed = (modelId: string | null | undefined): boolean => {
    const trimmed = (modelId ?? '').trim();
    if (!trimmed) return false;
    if (REMOVED_PROVIDER_MODELS.has(trimmed)) return false;
    if (disabledExclusiveModels.has(trimmed)) return false;
    return true;
  };
  const cleanGlobal = isModelAllowed(globalModel) ? (globalModel as string).trim() : null;
  const cleanOverrides: Record<string, string> = {};
  for (const [k, v] of Object.entries(modelOverrides)) {
    if (isModelAllowed(v)) {
      cleanOverrides[k] = v.trim();
    }
  }
  return {
    global_model_override: cleanGlobal,
    model_overrides: cleanOverrides,
  };
}

function parseJsonField<T>(raw: unknown, fallback: T): T {
  if (raw === null || raw === undefined) return fallback;
  if (typeof raw === 'string') {
    try {
      return JSON.parse(raw) as T;
    } catch {
      return fallback;
    }
  }
  return raw as T;
}

function normalizeProviderOrder(raw: unknown, fallback: UpstreamProviderId[]): UpstreamProviderId[] {
  const list = Array.isArray(raw) ? raw.filter(isUpstreamProviderId) : [];
  const out: UpstreamProviderId[] = [];
  for (const p of [...list, ...fallback, ...ALL_UPSTREAM_PROVIDERS]) {
    if (!out.includes(p)) out.push(p);
  }
  return out;
}

function normalizeModelOverrides(raw: unknown): Record<string, string> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    const cleanKey = stripBrandPrefix(k);
    const cleanVal = typeof v === 'string' ? v.trim() : '';
    if (cleanKey && cleanVal) {
      out[cleanKey] = cleanVal;
    }
  }
  return out;
}

export function defaultAdminRoutingConfig(): AdminRoutingConfig {
  return {
    mode: 'auto',
    pinned_provider: null,
    provider_order: [...ALL_UPSTREAM_PROVIDERS],
    disabled_providers: [],
    global_model_override: null,
    model_overrides: {},
    updated_by: null,
    updated_at: null,
  };
}

export class AdminRoutingStore {
  private current: AdminRoutingConfig = defaultAdminRoutingConfig();

  get(): AdminRoutingConfig {
    return {
      ...this.current,
      provider_order: [...this.current.provider_order],
      disabled_providers: [...this.current.disabled_providers],
      model_overrides: { ...this.current.model_overrides },
    };
  }

  async load(db: DbAdapter): Promise<AdminRoutingConfig> {
    try {
      const res = await db.query<{
        mode: string | null;
        pinned_provider: string | null;
        provider_order_json: unknown;
        disabled_providers_json: unknown;
        global_model_override: string | null;
        model_overrides_json: unknown;
        updated_by: string | null;
        updated_at: string | Date | null;
      }>(`SELECT * FROM admin_routing_config WHERE id = 'default' LIMIT 1`);
      if (res.rows.length > 0) {
        const row = res.rows[0];
        const pinned = isUpstreamProviderId(row.pinned_provider) ? row.pinned_provider : null;
        const mode: 'auto' | 'pinned' = row.mode === 'pinned' && pinned ? 'pinned' : 'auto';
        const orderRaw = parseJsonField<unknown[]>(row.provider_order_json, ALL_UPSTREAM_PROVIDERS);
        const disabledRaw = parseJsonField<unknown[]>(row.disabled_providers_json, []);
        const overridesRaw = parseJsonField<Record<string, unknown>>(row.model_overrides_json, {});
        const globalOverride =
          typeof row.global_model_override === 'string' && row.global_model_override.trim()
            ? row.global_model_override.trim()
            : null;
        const hadLegacyRunCrateOrder =
          Array.isArray(orderRaw) &&
          orderRaw.some((item) => String(item).toLowerCase() === 'runcrate');
        const disabledList = Array.from(new Set(disabledRaw.filter(isUpstreamProviderId)));
        const sanitizedModels = sanitizeOverrideModelsForEnabledProviders(
          globalOverride,
          normalizeModelOverrides(overridesRaw),
          disabledList,
        );
        this.current = {
          mode,
          pinned_provider: pinned,
          provider_order: hadLegacyRunCrateOrder
            ? [...ALL_UPSTREAM_PROVIDERS]
            : normalizeProviderOrder(orderRaw, ALL_UPSTREAM_PROVIDERS),
          disabled_providers: disabledList,
          global_model_override: sanitizedModels.global_model_override,
          model_overrides: sanitizedModels.model_overrides,
          updated_by: row.updated_by || null,
          updated_at: row.updated_at ? new Date(row.updated_at).toISOString() : null,
        };
      }
    } catch {
      // Keep default routing config if migration is unavailable during partial bootstrap
    }
    return this.get();
  }

  async save(
    db: DbAdapter,
    patch: AdminRoutingPatch,
    adminEmail: string,
  ): Promise<AdminRoutingConfig> {
    const prev = this.get();
    const nextPinned =
      patch.pinned_provider !== undefined
        ? isUpstreamProviderId(patch.pinned_provider)
          ? patch.pinned_provider
          : null
        : prev.pinned_provider;
    const requestedMode = patch.mode ?? prev.mode;
    const nextMode: 'auto' | 'pinned' =
      requestedMode === 'pinned' && nextPinned ? 'pinned' : 'auto';
    const nextOrder =
      patch.provider_order !== undefined
        ? normalizeProviderOrder(patch.provider_order, prev.provider_order)
        : prev.provider_order;
    const nextDisabled =
      patch.disabled_providers !== undefined
        ? Array.from(new Set(patch.disabled_providers.filter(isUpstreamProviderId))).filter(
            (p) => !(nextMode === 'pinned' && p === nextPinned),
          )
        : prev.disabled_providers.filter((p) => !(nextMode === 'pinned' && p === nextPinned));
    const rawGlobalModel =
      patch.global_model_override !== undefined
        ? typeof patch.global_model_override === 'string' && patch.global_model_override.trim()
          ? patch.global_model_override.trim()
          : null
        : prev.global_model_override;
    const rawModelOverrides =
      patch.model_overrides !== undefined
        ? normalizeModelOverrides(patch.model_overrides)
        : prev.model_overrides;
    const sanitized = sanitizeOverrideModelsForEnabledProviders(
      rawGlobalModel,
      rawModelOverrides,
      nextDisabled,
    );
    const nextGlobalModel = sanitized.global_model_override;
    const nextModelOverrides = sanitized.model_overrides;

    const nowIso = new Date().toISOString();
    await db.query(
      `INSERT INTO admin_routing_config(
         id, mode, pinned_provider, provider_order_json, disabled_providers_json,
         global_model_override, model_overrides_json, updated_by, updated_at
       ) VALUES ('default', $1, $2, $3, $4, $5, $6, $7, NOW())
       ON CONFLICT(id) DO UPDATE SET
         mode = EXCLUDED.mode,
         pinned_provider = EXCLUDED.pinned_provider,
         provider_order_json = EXCLUDED.provider_order_json,
         disabled_providers_json = EXCLUDED.disabled_providers_json,
         global_model_override = EXCLUDED.global_model_override,
         model_overrides_json = EXCLUDED.model_overrides_json,
         updated_by = EXCLUDED.updated_by,
         updated_at = NOW()`,
      [
        nextMode,
        nextPinned,
        JSON.stringify(nextOrder),
        JSON.stringify(nextDisabled),
        nextGlobalModel,
        JSON.stringify(nextModelOverrides),
        adminEmail.trim().toLowerCase(),
      ],
    );

    this.current = {
      mode: nextMode,
      pinned_provider: nextPinned,
      provider_order: nextOrder,
      disabled_providers: nextDisabled,
      global_model_override: nextGlobalModel,
      model_overrides: nextModelOverrides,
      updated_by: adminEmail.trim().toLowerCase(),
      updated_at: nowIso,
    };
    return this.get();
  }
}

interface BreakerRecord {
  openedUntilMs: number;
  lastStatus: number | null;
  lastError: string | null;
  failCount: number;
  successCount: number;
  lastLatencyMs: number | null;
}

export class ProviderCircuitBreaker {
  private readonly records = new Map<UpstreamProviderId, BreakerRecord>();

  private getOrCreate(provider: UpstreamProviderId): BreakerRecord {
    let rec = this.records.get(provider);
    if (!rec) {
      rec = {
        openedUntilMs: 0,
        lastStatus: null,
        lastError: null,
        failCount: 0,
        successCount: 0,
        lastLatencyMs: null,
      };
      this.records.set(provider, rec);
    }
    return rec;
  }

  isOpen(provider: UpstreamProviderId, nowMs = Date.now()): boolean {
    const rec = this.records.get(provider);
    if (!rec) return false;
    return rec.openedUntilMs > nowMs;
  }

  recordSuccess(provider: UpstreamProviderId, latencyMs: number): void {
    const rec = this.getOrCreate(provider);
    rec.openedUntilMs = 0;
    rec.lastStatus = 200;
    rec.lastError = null;
    rec.successCount += 1;
    rec.lastLatencyMs = Math.max(0, Math.round(latencyMs));
  }

  recordFailure(
    provider: UpstreamProviderId,
    status: number,
    errorText: string,
    nowMs = Date.now(),
  ): void {
    const rec = this.getOrCreate(provider);
    const consecutive = rec.lastStatus === 200 ? 1 : (((rec as any).consecutiveFailures || 0) + 1);
    (rec as any).consecutiveFailures = consecutive;
    rec.lastStatus = status;
    rec.lastError = errorText.slice(0, 240);
    rec.failCount += 1;

    if (status === 401 || status === 402 || status === 403) {
      rec.openedUntilMs = nowMs + 15 * 60 * 1000;
    } else if (status === 429) {
      rec.openedUntilMs = nowMs + 45_000;
    } else if ((status >= 500 || status === 0) && consecutive >= 3) {
      rec.openedUntilMs = nowMs + 90_000;
    } else if (status >= 400 && status < 500 && consecutive >= 4) {
      rec.openedUntilMs = nowMs + 60_000;
    }
  }

  reset(provider?: UpstreamProviderId): void {
    if (provider) {
      const rec = this.records.get(provider);
      if (rec) {
        rec.openedUntilMs = 0;
        rec.lastError = null;
        rec.lastStatus = null;
      }
      return;
    }
    for (const rec of this.records.values()) {
      rec.openedUntilMs = 0;
      rec.lastError = null;
      rec.lastStatus = null;
    }
  }

  getHealthReport(env: NodeJS.ProcessEnv = process.env, nowMs = Date.now()): ProviderHealthEntry[] {
    const providers: UpstreamProviderId[] = [...ALL_UPSTREAM_PROVIDERS];
    return providers.map((provider) => {
      const rec = this.getOrCreate(provider);
      const configured = Boolean(getProviderApiKey(provider, env));
      const open = rec.openedUntilMs > nowMs;
      return {
        provider,
        tier: PROVIDER_PUBLIC_TIER[provider],
        configured,
        state: open ? 'open' : 'closed',
        opened_until: open ? new Date(rec.openedUntilMs).toISOString() : null,
        last_status: rec.lastStatus,
        last_error: rec.lastError,
        fail_count: rec.failCount,
        success_count: rec.successCount,
        last_latency_ms: rec.lastLatencyMs,
      };
    });
  }
}

export function getProviderApiKey(
  provider: UpstreamProviderId,
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  const val = provider === 'opencode' ? env.OPENCODE_API_KEY : env.NVIDIA_NIM_API_KEY;
  const trimmed = val?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : null;
}

export function getProviderBaseUrl(
  provider: UpstreamProviderId,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const raw =
    provider === 'opencode'
      ? env.OPENCODE_BASE_URL || 'https://opencode.ai/zen/v1'
      : env.NVIDIA_NIM_BASE_URL || 'https://integrate.api.nvidia.com/v1';
  return raw.trim().replace(/\/+$/, '');
}

export function looksLikeHtmlErrorPayload(raw: string): boolean {
  const sample = String(raw || '').slice(0, 4096).toLowerCase();
  return (
    sample.includes('<!doctype html') ||
    sample.includes('<html') ||
    sample.includes('</html>') ||
    (sample.includes('<head') && sample.includes('<title')) ||
    (sample.includes('<body') && sample.includes('<h1')) ||
    (sample.includes('<style') &&
      (sample.includes('blocked') ||
        sample.includes('forbidden') ||
        sample.includes('cloudflare') ||
        sample.includes('access denied')))
  );
}

function summarizeHtmlErrorText(raw: string): string {
  const preStripped = String(raw || '')
    .slice(0, 300_000)
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ')
    .replace(/<noscript\b[^>]*>[\s\S]*?<\/noscript>/gi, ' ');
  const bounded = preStripped.slice(0, 32_000);
  const titleMatch = /<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(bounded);
  const h1Match = /<h1\b[^>]*>([\s\S]*?)<\/h1>/i.exec(bounded);
  const cleanTag = (s?: string) =>
    String(s || '')
      .replace(/<[^>]+>/g, ' ')
      .replace(/&amp;/g, '&')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"')
      .replace(/&#39;/g, "'")
      .replace(/&nbsp;/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();

  const title = cleanTag(titleMatch?.[1]);
  const h1 = cleanTag(h1Match?.[1]);
  const stripped = cleanTag(bounded);
  const lower = stripped.toLowerCase();
  const idMatch = /\b(?:request|ray|incident)\s*(?:id|#)?[:#\s]+([a-z0-9_-]{6,48})\b/i.exec(stripped);

  const headline =
    title && h1 && title.toLowerCase() !== h1.toLowerCase()
      ? `${title}: ${h1}`
      : title || h1 || '';

  let reason = headline || stripped.slice(0, 160) || 'Upstream returned an HTML error page';
  if (lower.includes('web application firewall') || /\bwaf\b/.test(lower)) {
    reason = headline ? `${headline} — Blocked by website firewall (WAF)` : 'Blocked by website firewall (WAF)';
  } else if (lower.includes('cloudflare') && (lower.includes('blocked') || lower.includes('attention required'))) {
    reason = headline ? `${headline} — Blocked by Cloudflare protection` : 'Blocked by Cloudflare protection';
  } else if (lower.includes('verify you are human') || lower.includes('turnstile')) {
    reason = headline ? `${headline} — Blocked by anti-bot verification challenge` : 'Blocked by anti-bot verification challenge';
  } else if (lower.includes('access denied') || lower.includes('you have been blocked')) {
    reason = headline ? `${headline} — Access blocked by upstream server` : 'Access blocked by upstream server';
  }

  const full = idMatch?.[1] && !reason.includes(idMatch[1]) ? `${reason} (ID: ${idMatch[1]})` : reason;
  return full.length > 280 ? `${full.slice(0, 277)}...` : full;
}

export function sanitizeProviderErrorText(raw: string): string {
  const input = String(raw || '');
  const condensed = looksLikeHtmlErrorPayload(input) ? summarizeHtmlErrorText(input) : input;
  return condensed
    .replace(/https?:\/\/api\.runcrate\.ai[^\s"']*/gi, 'Gemini 4 Studio')
    .replace(/https?:\/\/opencode\.ai[^\s"']*/gi, 'Gemini 4 Studio')
    .replace(/https?:\/\/integrate\.api\.nvidia\.com[^\s"']*/gi, 'Gemini 4 Studio')
    .replace(/RUNCRATE_API_KEY|OPENCODE_API_KEY|NVIDIA_NIM_API_KEY/g, 'Cloud AI service key')
    .replace(/\b(?:runcrate|opencode|nvidia[_ -]?nim)\b/gi, 'Gemini 4 Studio');
}

function buildOpenAiCompatiblePayload(
  body: Record<string, unknown>,
  upstreamModel: string,
  effectiveEffort: StudioReasoningEffort,
): Record<string, unknown> {
  const payload: Record<string, unknown> = { ...body };
  delete payload.chat_template_kwargs;
  delete payload.enable_thinking;
  payload.model = upstreamModel;
  applySafeSamplingDefaults(payload);
  if (typeof payload.max_tokens === 'number' && Number.isFinite(payload.max_tokens) && payload.max_tokens > 0) {
    payload.max_tokens = Math.max(1, Math.floor(payload.max_tokens));
  } else {
    delete payload.max_tokens;
  }
  if (effectiveEffort !== 'off') {
    payload.reasoning_effort = effectiveEffort === 'xhigh' || effectiveEffort === 'max' || effectiveEffort === 'adaptive' ? 'high' : effectiveEffort;
  } else {
    delete payload.reasoning_effort;
  }
  if (payload.stream === true) {
    payload.stream_options = { include_usage: true };
  } else {
    delete payload.stream_options;
    if (payload.stream === null) {
      delete payload.stream;
    }
  }
  return payload;
}

export interface MultiProviderDispatchResult {
  upstreamResp: Response | null;
  lastNetworkErr: any;
  provider: UpstreamProviderId | null;
  providerTier: PublicProviderTier | 'none';
  upstreamModel: string | null;
  failoverCount: number;
  latencyMs: number;
  noProvidersConfigured: boolean;
}

function shouldFailoverStatus(
  status: number,
  bodyText = '',
  hasImages = false,
  hasMoreProviders = false,
): boolean {
  if ([402, 403, 404, 408, 429, 500, 502, 503, 504].includes(status)) {
    return true;
  }
  if (status === 401 && hasMoreProviders) {
    return true;
  }
  if (hasImages && (status === 400 || status === 422)) {
    return true;
  }
  if (status === 400 && /model|not found|unsupported|unknown/i.test(bodyText)) {
    return true;
  }
  return false;
}

async function peekSseStreamForImmediateError(
  resp: Response,
  peekTimeoutMs = 250,
): Promise<{ ok: true; response: Response } | { ok: false; errorText: string }> {
  const contentType = (resp.headers.get('content-type') || '').toLowerCase();
  if (!resp.body || !contentType.includes('text/event-stream')) {
    return { ok: true, response: resp };
  }
  const reader = resp.body.getReader();
  let pendingRead: Promise<ReadableStreamReadResult<Uint8Array>> | null = reader.read();

  let timer: ReturnType<typeof setTimeout> | undefined;
  const raceResult = await Promise.race<
    | { kind: 'read'; res: ReadableStreamReadResult<Uint8Array> }
    | { kind: 'timeout' }
    | { kind: 'err' }
  >([
    pendingRead.then(
      (res) => ({ kind: 'read' as const, res }),
      () => ({ kind: 'err' as const }),
    ),
    new Promise<{ kind: 'timeout' }>((resolve) => {
      timer = setTimeout(() => resolve({ kind: 'timeout' as const }), peekTimeoutMs);
      if (typeof (timer as any)?.unref === 'function') (timer as any).unref();
    }),
  ]);
  if (timer) clearTimeout(timer);

  if (raceResult.kind === 'read') {
    pendingRead = null;
    const first = raceResult.res;
    const firstChunk = first.value;
    const decoded = firstChunk ? new TextDecoder().decode(firstChunk, { stream: false }) : '';
    const hasJsonError =
      /"error"\s*:\s*\{/i.test(decoded) &&
      !/"choices"\s*:\s*\[/i.test(decoded);
    if (hasJsonError) {
      await reader.cancel().catch(() => {});
      return { ok: false, errorText: decoded };
    }
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        if (firstChunk && firstChunk.byteLength > 0) {
          controller.enqueue(firstChunk);
        }
        if (first.done) {
          controller.close();
        }
      },
      async pull(controller) {
        const next = await reader.read();
        if (next.done) {
          controller.close();
          return;
        }
        if (next.value && next.value.byteLength > 0) {
          controller.enqueue(next.value);
        }
      },
      async cancel(reason) {
        await reader.cancel(reason).catch(() => {});
      },
    });
    return {
      ok: true,
      response: new Response(stream, {
        status: resp.status,
        statusText: resp.statusText,
        headers: resp.headers,
      }),
    };
  }

  if (raceResult.kind === 'err') {
    pendingRead = null;
    await reader.cancel().catch(() => {});
    return { ok: true, response: resp };
  }

  // Timeout before first chunk arrived: preserve the still-pending first read for downstream consumer / stall watchdog
  const passthroughStream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      const next = pendingRead ? await pendingRead : await reader.read();
      pendingRead = null;
      if (next.done) {
        controller.close();
        return;
      }
      if (next.value && next.value.byteLength > 0) {
        controller.enqueue(next.value);
      }
    },
    async cancel(reason) {
      pendingRead = null;
      await reader.cancel(reason).catch(() => {});
    },
  });
  return {
    ok: true,
    response: new Response(passthroughStream, {
      status: resp.status,
      statusText: resp.statusText,
      headers: resp.headers,
    }),
  };
}

export async function dispatchMultiProviderChat(params: {
  fetchFn: typeof fetch;
  body: Record<string, unknown>;
  requestedModel: string;
  effectiveEffort: StudioReasoningEffort;
  hasImages: boolean;
  breaker: ProviderCircuitBreaker;
  routingConfig?: AdminRoutingConfig;
  signal?: AbortSignal;
  env?: NodeJS.ProcessEnv;
}): Promise<MultiProviderDispatchResult> {
  const env = params.env ?? process.env;
  const routing = params.routingConfig;
  const isPinned = routing?.mode === 'pinned' && Boolean(routing.pinned_provider);
  const disabledSet = new Set<UpstreamProviderId>(routing?.disabled_providers ?? []);
  const baseOrder =
    routing?.provider_order && routing.provider_order.length > 0
      ? routing.provider_order
      : ALL_UPSTREAM_PROVIDERS;
  const order: UpstreamProviderId[] =
    isPinned && routing?.pinned_provider
      ? [routing.pinned_provider]
      : baseOrder.filter((p) => !disabledSet.has(p));

  const configured = order.filter((p) => {
    if (!getProviderApiKey(p, env)) return false;
    if (!isPinned && p === 'opencode' && params.hasImages) return false;
    return true;
  });

  if (configured.length === 0) {
    return {
      upstreamResp: null,
      lastNetworkErr: new Error('No Cloud AI upstream providers are configured'),
      provider: null,
      providerTier: 'none',
      upstreamModel: null,
      failoverCount: 0,
      latencyMs: 0,
      noProvidersConfigured: true,
    };
  }

  let candidateProviders = isPinned
    ? configured
    : configured.filter((p) => !params.breaker.isOpen(p));
  if (candidateProviders.length === 0) {
    // Half-open probe: prefer nvidia_nim fallback first, otherwise try configured list
    candidateProviders = [...configured]
      .sort((a, b) => (a === 'nvidia_nim' ? 1 : b === 'nvidia_nim' ? -1 : 0))
      .reverse();
  }

  const canonicalKey = stripBrandPrefix(params.requestedModel);
  const rawOverrideModel = (
    routing?.model_overrides?.[canonicalKey] ||
    routing?.global_model_override ||
    ''
  ).trim();
  const overrideModel =
    rawOverrideModel && !REMOVED_PROVIDER_MODELS.has(rawOverrideModel) ? rawOverrideModel : '';
  const catalog = getProviderModelCatalog();

  let lastResp: Response | null = null;
  let lastProvider: UpstreamProviderId | null = null;
  let lastModel: string | null = null;
  let lastNetworkErr: any = null;
  let attempts = 0;

  for (let pIdx = 0; pIdx < candidateProviders.length; pIdx++) {
    const provider = candidateProviders[pIdx];
    const hasMoreProviders = pIdx + 1 < candidateProviders.length;
    const apiKey = getProviderApiKey(provider, env);
    if (!apiKey) continue;
    const baseUrl = getProviderBaseUrl(provider, env);
    const defaultModels =
      provider === 'opencode'
        ? resolveOpenCodeModels(params.requestedModel)
        : resolveNimFallbackModels(resolveNimUpstreamModel(params.requestedModel), params.hasImages);
    const ownCatalog = new Set(catalog[provider]);
    const otherCatalog = new Set(
      ALL_UPSTREAM_PROVIDERS.filter((p) => p !== provider).flatMap((p) => catalog[p]),
    );
    const rawUsableOverride =
      overrideModel && (!otherCatalog.has(overrideModel) || ownCatalog.has(overrideModel))
        ? overrideModel
        : '';
    const usableOverride =
      provider === 'nvidia_nim' &&
      params.hasImages &&
      rawUsableOverride &&
      !NIM_VISION_CAPABLE_MODELS.has(rawUsableOverride)
        ? ''
        : rawUsableOverride;
    const models = usableOverride
      ? isPinned
        ? [usableOverride]
        : [usableOverride, ...defaultModels.filter((m) => m !== usableOverride)]
      : defaultModels;

    let providerErroredStatus = 0;
    let providerErrSummary = '';

    for (const modelId of models) {
      if (params.signal?.aborted) break;
      attempts += 1;
      const started = Date.now();
      const payload =
        provider === 'nvidia_nim'
          ? buildNimUpstreamPayload(params.body, modelId, params.effectiveEffort)
          : buildOpenAiCompatiblePayload(params.body, modelId, params.effectiveEffort);

      const attemptController = new AbortController();
      const onOuterAbort = () => attemptController.abort(params.signal?.reason);
      if (params.signal) {
        if (params.signal.aborted) break;
        params.signal.addEventListener('abort', onOuterAbort, { once: true });
      }
      const attemptTimeoutMs = 25_000;
      const attemptTimer = setTimeout(() => {
        attemptController.abort(new Error(`Upstream attempt timed out after ${attemptTimeoutMs}ms`));
      }, attemptTimeoutMs);
      if (typeof (attemptTimer as any)?.unref === 'function') (attemptTimer as any).unref();
      let keepAbortWired = false;

      try {
        const resp = await params.fetchFn(`${baseUrl}/chat/completions`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${apiKey}`,
            'Content-Type': 'application/json',
            ...(provider === 'opencode' ? { 'X-Title': 'Gemini Bots Studio' } : {}),
          },
          body: JSON.stringify(payload),
          signal: attemptController.signal,
        });

        const latencyMs = Date.now() - started;
        if (resp.ok) {
          const sseCheck = await peekSseStreamForImmediateError(resp, params.hasImages ? 500 : 50);
          if (!sseCheck.ok) {
            const errPreview = sseCheck.errorText;
            const bufferedResp = new Response(errPreview, {
              status: 400,
              statusText: 'Bad Request',
              headers: resp.headers,
            });
            lastResp = bufferedResp;
            lastProvider = provider;
            lastModel = modelId;
            providerErroredStatus = 400;
            providerErrSummary = errPreview || 'Upstream SSE error';
            continue;
          }
          keepAbortWired = true;
          params.breaker.recordSuccess(provider, latencyMs);
          return {
            upstreamResp: sseCheck.response,
            lastNetworkErr: null,
            provider,
            providerTier: PROVIDER_PUBLIC_TIER[provider],
            upstreamModel: modelId,
            failoverCount: Math.max(0, attempts - 1),
            latencyMs,
            noProvidersConfigured: false,
          };
        }

        const errPreview = await resp.text().catch(() => '');
        const bufferedResp = new Response(errPreview, {
          status: resp.status,
          statusText: resp.statusText,
          headers: resp.headers,
        });
        lastResp = bufferedResp;
        lastProvider = provider;
        lastModel = modelId;
        providerErroredStatus = resp.status;
        providerErrSummary = errPreview || `HTTP ${resp.status}`;

        if ([401, 402, 403].includes(resp.status) && hasMoreProviders) {
          params.breaker.recordFailure(provider, resp.status, providerErrSummary);
          break;
        }
        if (resp.status === 429) {
          params.breaker.recordFailure(provider, resp.status, providerErrSummary);
          if (hasMoreProviders) break;
          continue;
        }
        if (shouldFailoverStatus(resp.status, errPreview, params.hasImages, hasMoreProviders)) {
          continue;
        }
        // Non-retriable client error (e.g. malformed messages payload)
        return {
          upstreamResp: bufferedResp,
          lastNetworkErr: null,
          provider,
          providerTier: PROVIDER_PUBLIC_TIER[provider],
          upstreamModel: modelId,
          failoverCount: Math.max(0, attempts - 1),
          latencyMs,
          noProvidersConfigured: false,
        };
      } catch (err) {
        if (params.signal?.aborted) {
          lastNetworkErr = err;
          break;
        }
        lastNetworkErr = err;
        providerErroredStatus = 0;
        providerErrSummary = String((err as any)?.message || err);
        continue;
      } finally {
        clearTimeout(attemptTimer);
        if (!keepAbortWired) {
          params.signal?.removeEventListener('abort', onOuterAbort);
        }
      }
    }

    if (!params.signal?.aborted && (providerErroredStatus >= 500 || providerErroredStatus === 0)) {
      params.breaker.recordFailure(provider, providerErroredStatus, providerErrSummary);
    }
  }

  return {
    upstreamResp: lastResp,
    lastNetworkErr,
    provider: lastProvider,
    providerTier: lastProvider ? PROVIDER_PUBLIC_TIER[lastProvider] : 'none',
    upstreamModel: lastModel,
    failoverCount: Math.max(0, attempts - 1),
    latencyMs: 0,
    noProvidersConfigured: false,
  };
}
